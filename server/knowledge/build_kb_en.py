"""Build an English supplement for destinations where the Chinese corpus is thin.

Only pages that (a) have a Chinese counterpart via the langlinks table and
(b) carry more usable planning text than the Chinese page are kept, so the
fallback layer adds information instead of noise.

Usage:
    python build_kb_en.py
Environment:
    ENWIKIVOYAGE_DUMP  path to enwikivoyage-latest-pages-articles.xml.bz2
"""
import bz2
import gzip
import io
import json
import os
import re
import sys
import xml.etree.ElementTree as ET
from urllib.parse import quote

ROOT = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, ROOT)

from build_kb import (  # noqa: E402  (shared cleaning logic)
    NS,
    clean_wikitext,
    split_long,
    split_sections,
    to_simplified,
)

ZH_KB = os.path.join(ROOT, "travel-kb.json.gz")
ZH_EN_MAP = os.path.join(ROOT, "zh-en-map.json")
EN_DUMP = os.environ.get(
    "ENWIKIVOYAGE_DUMP",
    os.path.join(ROOT, "enwikivoyage-latest-pages-articles.xml.bz2"),
)
OUT_DIR = os.path.join(ROOT, "out-en")

MAX_CHUNK = 900
MIN_CHUNK = 60
MAX_TOTAL = 50
BACKGROUND_KEEP = 2

# Wikivoyage city pages spend most of their length on airports and rail
# connections. Without per-section quotas the See/Eat/Sleep material - the
# only part a planner needs - never fits inside the chunk budget.
QUOTA = {"see": 12, "eat": 8, "sleep": 6, "move": 5, "safe": 4, "other": 4}

GRADE_A_WORDS = (
    "see", "do", "eat", "drink", "sleep", "buy", "get in", "get around",
    "stay safe", "cope", "connect", "go next", "see and do", "activities",
)
GRADE_B_WORDS = (
    "understand", "talk", "history", "geography", "climate", "culture",
    "districts", "regions", "cities", "other destinations", "orient",
    "background", "people", "politics", "economy",
)


def grade_of(heading: str) -> str:
    h = (heading or "").strip().lower()
    if not h:
        return "A"
    for word in GRADE_A_WORDS:
        if word in h:
            return "A"
    for word in GRADE_B_WORDS:
        if word in h:
            return "B"
    return "A"


def norm_heading(heading: str) -> str:
    return re.sub(r"\s+", " ", (heading or "").strip())


def quota_group(top_heading: str) -> str:
    h = (top_heading or "").lower()
    if re.search(r"\b(see|sight|sights|do|activity|activities)\b", h):
        return "see"
    if re.search(r"\b(eat|drink|buy|food|restaurant|shopping)\b", h):
        return "eat"
    if "sleep" in h:
        return "sleep"
    if re.search(r"\b(get in|get around|by plane|by train|by bus|by car|by boat|airport|railway|subway|metro|taxi)\b", h):
        return "move"
    if re.search(r"\b(stay safe|cope|connect|stay healthy|respect)\b", h):
        return "safe"
    return "other"


def iter_pages(wanted: set):
    """Yield (title, text) for the titles we need, streaming the dump once."""
    with bz2.open(EN_DUMP, "rb") as f:
        for event, el in ET.iterparse(f, events=("end",)):
            if el.tag != NS + "page":
                continue
            if el.findtext(NS + "ns") == "0" and el.find(NS + "redirect") is None:
                title = el.findtext(NS + "title") or ""
                if title in wanted:
                    rev = el.find(NS + "revision")
                    text = rev.findtext(NS + "text") if rev is not None else ""
                    if text:
                        yield title, text
            el.clear()


def load_zh_stats():
    raw = gzip.decompress(open(ZH_KB, "rb").read())
    docs = json.loads(raw.decode("utf-8"))
    stats = {}
    for doc in docs:
        root = doc["destination_root"]
        entry = stats.setdefault(root, {"chunks": 0, "chars": 0})
        entry["chunks"] += 1
        entry["chars"] += len(doc["text"])
    return stats


def build():
    zh_stats = load_zh_stats()
    mapping = json.load(io.open(ZH_EN_MAP, encoding="utf-8"))

    wanted = {}
    for zh_title, en_title in mapping.items():
        dest = to_simplified(zh_title).strip()
        if "/" in dest or not dest:
            continue  # subpages roll up under their parent destination
        wanted[en_title] = dest

    print("english pages to scan:", len(wanted))
    os.makedirs(OUT_DIR, exist_ok=True)

    docs = []
    found = set()
    kept = 0
    skipped_thin = 0
    for title, text in iter_pages(set(wanted)):
        found.add(title)
        dest = wanted[title]
        text = clean_wikitext(text)
        if not text:
            skipped_thin += 1
            continue
        page_chunks = []
        used = {}
        current_top = ""
        stop = False
        for level, heading, body in split_sections(text):
            if stop:
                break
            if level == 2:
                current_top = heading
            body = body.strip()
            if not body:
                continue
            scope = current_top or heading
            head = norm_heading(heading)
            grade = grade_of(scope)
            group = quota_group(scope)
            limit = QUOTA.get(group, 4)
            if used.get(group, 0) >= limit:
                continue
            paras = [p for p in body.split("\n") if p.strip()]
            if grade == "B":
                paras = paras[:BACKGROUND_KEEP]
            for piece in split_long(paras, MAX_CHUNK):
                piece = piece.strip()
                if len(piece) < MIN_CHUNK:
                    continue
                if used.get(group, 0) >= limit:
                    break
                page_chunks.append({
                    "id": f"{dest}@{len(page_chunks)}",
                    "destination": dest,
                    "destination_en": title,
                    "section": head or "Overview",
                    "group": group,
                    "grade": grade,
                    "order": len(page_chunks),
                    "text": piece,
                    "url": "https://en.wikivoyage.org/wiki/" + quote(title.replace(" ", "_")),
                    "lang": "en",
                })
                used[group] = used.get(group, 0) + 1
                if len(page_chunks) >= MAX_TOTAL:
                    stop = True
                    break

        zh = zh_stats.get(dest, {"chunks": 0, "chars": 0})
        en_chars = sum(len(c["text"]) for c in page_chunks)
        # Keep only pages that genuinely add planning material.
        if len(page_chunks) < 5 or en_chars < 1200:
            skipped_thin += 1
            continue
        if en_chars <= zh["chars"] * 0.8 and len(page_chunks) <= zh["chunks"]:
            skipped_thin += 1
            continue
        docs.extend(page_chunks)
        kept += 1

    print("matched:", len(found), "| kept:", kept, "| skipped thin:", skipped_thin)
    total_chars = sum(len(d["text"]) for d in docs)
    out_path = os.path.join(OUT_DIR, "en-kb.json.gz")
    with gzip.open(out_path, "wb") as f:
        f.write(json.dumps(docs, ensure_ascii=False).encode("utf-8"))

    stats = {
        "pages": kept,
        "chunks": len(docs),
        "destinations": len({d["destination"] for d in docs}),
        "chars": total_chars,
        "gz_mb": round(os.path.getsize(out_path) / 1048576, 2),
        "gradeA": sum(1 for d in docs if d["grade"] == "A"),
        "gradeB": sum(1 for d in docs if d["grade"] == "B"),
    }
    print(json.dumps(stats, ensure_ascii=False, indent=2))
    with io.open(os.path.join(OUT_DIR, "stats-en.json"), "w", encoding="utf-8") as f:
        json.dump(stats, f, ensure_ascii=False, indent=2)


if __name__ == "__main__":
    build()
