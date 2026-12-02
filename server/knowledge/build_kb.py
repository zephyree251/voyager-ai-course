"""Build a travel knowledge base from the Chinese Wikivoyage dump.

Pipeline: dump -> listing template expansion -> wikitext cleanup -> section
chunking -> traditional/simplified normalisation -> JSONL + gzipped JSON.

Wikivoyage stores every point of interest, restaurant and hotel inside
`{{see ...}}` / `{{eat ...}}` / `{{sleep ...}}` templates. A naive template
stripper deletes the sightseeing, dining and lodging sections entirely, so
listing templates are rendered to plain text before the rest is discarded.
"""
import bz2
import gzip
import io
import json
import os
import re
import xml.etree.ElementTree as ET
from urllib.parse import quote

ROOT = os.path.dirname(os.path.abspath(__file__))
# Point WIKIVOYAGE_DUMP at a downloaded zhwikivoyage-latest-pages-articles.xml.bz2.
DUMP = os.environ.get(
    "WIKIVOYAGE_DUMP",
    os.path.join(ROOT, "zhwikivoyage-latest-pages-articles.xml.bz2"),
)
NS = "{http://www.mediawiki.org/xml/export-0.11/}"

MAX_CHUNK = 700          # hard cap per chunk (characters)
MIN_CHUNK = 40           # drop fragments shorter than this
MAX_CHUNKS_PER_PAGE = 40
BACKGROUND_KEEP = 2      # paragraphs kept from background sections

# Templates that describe a place, a dish or a bed. Their fields are content.
LISTING_TEMPLATES = {
    "see", "do", "eat", "drink", "sleep", "buy", "listing", "go", "around",
    "景点", "观光", "美食", "餐厅", "住宿", "购物"
}
LISTING_FIELDS = [
    ("address", "地址"),
    ("directions", "方位"),
    ("hours", "时间"),
    ("price", "价格"),
    ("phone", "电话"),
]

# Sections worth keeping, grouped by usefulness for itinerary planning.
GRADE_A = {
    "观光", "景点", "景点与活动", "活动", "饮食", "餐饮", "吃", "住宿", "住",
    "购物", "夜生活", "抵达", "到达", "交通", "境内交通", "安全", "周边",
    "下一站", "通讯", "实用信息", "旅行路线", "路线",
}
GRADE_B = {
    "了解", "历史", "地理", "气候", "天气", "文化", "语言", "政治", "人口",
    "民族", "经济", "区划", "分区", "区域", "区", "城市", "其他目的地",
    "特色", "概况", "简介", "地名由来", "族群", "自然生态",
}


def load_ts_characters() -> dict:
    path = os.path.join(ROOT, "TSCharacters.txt")
    table = {}
    with io.open(path, encoding="utf-8") as f:
        for line in f:
            if not line.strip() or line.startswith("#"):
                continue
            parts = line.split("\t")
            if len(parts) < 2:
                continue
            src = parts[0].strip()
            dst = parts[1].split()
            if len(src) == 1 and dst and len(dst[0]) == 1:
                table[src] = dst[0]
    return table


TS_TABLE = load_ts_characters()
TS_TRANS = str.maketrans(TS_TABLE)


def to_simplified(text: str) -> str:
    if not text:
        return ""
    return text.translate(TS_TRANS)


def top_level_template_spans(text: str):
    """Return [(start, end)] for balanced, non-nested {{...}} blocks."""
    spans = []
    stack = []
    i = 0
    n = len(text)
    while i < n - 1:
        pair = text[i:i + 2]
        if pair == "{{":
            stack.append(i)
            i += 2
            continue
        if pair == "}}":
            if stack:
                start = stack.pop()
                if not stack:
                    spans.append((start, i + 2))
            i += 2
            continue
        i += 1
    return spans


def split_pipes(inner: str):
    """Split a template body on pipes that sit outside [[...]] and {{...}}."""
    parts = []
    buf = []
    square = 0
    curly = 0
    i = 0
    n = len(inner)
    while i < n:
        pair = inner[i:i + 2]
        if pair == "[[":
            square += 1
            buf.append(pair)
            i += 2
            continue
        if pair == "]]" and square:
            square -= 1
            buf.append(pair)
            i += 2
            continue
        if pair == "{{":
            curly += 1
            buf.append(pair)
            i += 2
            continue
        if pair == "}}" and curly:
            curly -= 1
            buf.append(pair)
            i += 2
            continue
        if inner[i] == "|" and not square and not curly:
            parts.append("".join(buf))
            buf = []
            i += 1
            continue
        buf.append(inner[i])
        i += 1
    parts.append("".join(buf))
    return parts


def parse_listing(inner: str) -> dict:
    params = {}
    for part in split_pipes(inner)[1:]:
        if "=" not in part:
            continue
        key, value = part.split("=", 1)
        key = key.strip().lower()
        value = value.strip()
        if key and value:
            params[key] = value
    return params


def render_listing(params: dict) -> str:
    name = params.get("name", "").strip()
    content = params.get("content", "").strip()
    if not name and not content:
        return ""
    facts = []
    for key, label in LISTING_FIELDS:
        value = params.get(key, "").strip()
        if value:
            facts.append(label + "：" + value)
    body = content
    if facts:
        body = (body + " " if body else "") + "；".join(facts)
    if not body:
        return "\n" + name + "\n" if name else ""
    return ("\n" + name + "：" + body + "\n") if name else ("\n" + body + "\n")


def expand_listings(text: str) -> str:
    """Replace listing templates with readable text and drop all other templates."""
    spans = top_level_template_spans(text)
    if not spans:
        return text
    out = []
    last = 0
    for start, end in spans:
        out.append(text[last:start])
        inner = text[start + 2:end - 2]
        name = inner.split("|", 1)[0].strip().lower()
        if name in LISTING_TEMPLATES:
            out.append(render_listing(parse_listing(inner)))
        last = end
    out.append(text[last:])
    return "".join(out)


LINK_RE = re.compile(r"\[\[(?:[^\[\]|]*\|)?([^\[\]|]*)\]\]")
FILE_RE = re.compile(r"\[\[(?:File|Image|文件|檔案|图像|圖像|Category|分类|分類):[^\]]*\]\]", re.I)
EXT_LINK_RE = re.compile(r"\[https?://[^\s\]]+(?:\s+([^\]]*))?\]")
REF_RE = re.compile(r"<ref[^>]*>.*?</ref>|<ref[^>]*/>", re.S | re.I)
TAG_RE = re.compile(r"</?[a-zA-Z][^>]{0,200}>")
TABLE_RE = re.compile(r"\{\|.*?\|\}", re.S)
COMMENT_RE = re.compile(r"<!--.*?-->", re.S)
HEADING_RE = re.compile(r"^(={2,6})\s*(.+?)\s*\1\s*$")


def clean_wikitext(text: str) -> str:
    text = COMMENT_RE.sub("", text)
    text = REF_RE.sub("", text)
    text = TABLE_RE.sub("", text)
    text = expand_listings(text)
    text = FILE_RE.sub("", text)
    text = LINK_RE.sub(lambda m: m.group(1), text)
    text = EXT_LINK_RE.sub(lambda m: m.group(1) or "", text)
    text = TAG_RE.sub("", text)
    text = text.replace("'''", "").replace("''", "")
    text = re.sub(r"^[*#:;]+\s*", "", text, flags=re.M)
    text = re.sub(r"-{[^}]*?\|?([^}|]*)}", lambda m: m.group(1) or "", text)
    text = text.replace("__NOTOC__", "").replace("__TOC__", "")
    text = re.sub(r"[ \t\u00a0]+", " ", text)
    # A heading made only of a template collapses to a bare '=' run; drop the
    # line so its body is attributed to the parent section instead of junk.
    text = re.sub(r"^\s*=+\s*$", "", text, flags=re.M)
    text = re.sub(r"\n{3,}", "\n\n", text)
    return text.strip()


def split_sections(text: str):
    """Yield (heading_level, heading, body)."""
    lines = text.split("\n")
    heading = ""
    level = 0
    buf = []
    for line in lines:
        m = HEADING_RE.match(line.strip())
        if m:
            if buf and "".join(buf).strip():
                yield level, heading, "\n".join(buf)
            level = len(m.group(1))
            heading = m.group(2).strip()
            buf = []
        else:
            buf.append(line)
    if buf and "".join(buf).strip():
        yield level, heading, "\n".join(buf)


def split_long(paragraphs, limit=MAX_CHUNK):
    chunk = ""
    for p in paragraphs:
        p = p.strip()
        if not p:
            continue
        if len(p) > limit:
            sentences = re.split(r"(?<=[。！？；])", p)
            for s in sentences:
                if not s:
                    continue
                if len(chunk) + len(s) > limit and chunk:
                    yield chunk
                    chunk = ""
                chunk += s
        else:
            if len(chunk) + len(p) + 1 > limit and chunk:
                yield chunk
                chunk = ""
            chunk += p + "\n"
    if chunk.strip():
        yield chunk


def norm_heading(head: str) -> str:
    head = to_simplified(clean_wikitext(head))
    head = re.sub(r"\s+", "", head)
    return head


def grade_of(heading: str) -> str:
    """A = planning-relevant, B = background.

    Unknown headings stay A: Wikivoyage section names are free-form (airport
    names, "乘车", "医疗" ...), and truncating them loses real travel content.
    Only the explicit background vocabulary is downgraded.
    """
    h = norm_heading(heading)
    if not h:
        return "A"
    for key in GRADE_A:
        if key in h:
            return "A"
    for key in GRADE_B:
        if key in h:
            return "B"
    return "A"


def iter_pages():
    with bz2.open(DUMP, "rb") as f:
        for event, el in ET.iterparse(f, events=("end",)):
            if el.tag != NS + "page":
                continue
            ns = el.findtext(NS + "ns")
            title = el.findtext(NS + "title") or ""
            if ns == "0" and el.find(NS + "redirect") is None:
                rev = el.find(NS + "revision")
                text = rev.findtext(NS + "text") if rev is not None else ""
                if text:
                    yield title, text
            el.clear()


def main():
    os.makedirs(os.path.join(ROOT, "out"), exist_ok=True)
    docs = []
    seen = set()
    pages = 0
    aliases = {}
    for title, raw in iter_pages():
        pages += 1
        raw = to_simplified(clean_wikitext(raw))
        dest_full = to_simplified(title.strip())
        if dest_full != title.strip():
            # Traditional page titles are kept as query aliases so a user can
            # type 東京 and still reach the simplified 东京 chunks.
            aliases[title.strip()] = dest_full
        dest_root = dest_full.split("/")[0]
        url = "https://zh.wikivoyage.org/wiki/" + quote(title.replace(" ", "_"))
        page_chunks = []
        for level, heading, body in split_sections(raw):
            body = body.strip()
            if not body:
                continue
            head = norm_heading(heading)
            grade = grade_of(heading)
            paras = [p for p in body.split("\n") if p.strip()]
            if grade == "B":
                paras = paras[:BACKGROUND_KEEP]
            for piece in split_long(paras):
                piece = piece.strip()
                if len(piece) < MIN_CHUNK:
                    continue
                doc_id = f"{dest_full}#{head or '概述'}#{len(page_chunks)}"
                if doc_id in seen:
                    continue
                seen.add(doc_id)
                page_chunks.append({
                    "id": doc_id,
                    "destination": dest_full,
                    "destination_root": dest_root,
                    "section": head or "概述",
                    "grade": grade,
                    "order": len(page_chunks),
                    "text": piece,
                    "url": url,
                })
                if len(page_chunks) >= MAX_CHUNKS_PER_PAGE:
                    break
            if len(page_chunks) >= MAX_CHUNKS_PER_PAGE:
                break
        docs.extend(page_chunks)

    # Wikivoyage's lodging templates inject the same boilerplate paragraph into
    # every city. Keep the first copy, drop the rest so BM25 is not flooded.
    deduped = []
    seen_text = set()
    for d in docs:
        key = d["text"]
        if key in seen_text:
            continue
        seen_text.add(key)
        deduped.append(d)
    docs = deduped

    out_jsonl = os.path.join(ROOT, "out", "knowledge.jsonl")
    with io.open(out_jsonl, "w", encoding="utf-8") as f:
        for d in docs:
            f.write(json.dumps(d, ensure_ascii=False) + "\n")

    total_chars = sum(len(d["text"]) for d in docs)
    with gzip.open(os.path.join(ROOT, "out", "knowledge.json.gz"), "wb") as f:
        f.write(json.dumps(docs, ensure_ascii=False).encode("utf-8"))

    with io.open(os.path.join(ROOT, "out", "aliases.json"), "w", encoding="utf-8") as f:
        json.dump(aliases, f, ensure_ascii=False, separators=(",", ":"))

    stats = {
        "pages": pages,
        "aliases": len(aliases),
        "chunks": len(docs),
        "destinations": len({d["destination"] for d in docs}),
        "total_chars": total_chars,
        "json_mb": round(os.path.getsize(out_jsonl) / 1048576, 2),
        "gz_mb": round(os.path.getsize(os.path.join(ROOT, "out", "knowledge.json.gz")) / 1048576, 2),
        "gradeA": sum(1 for d in docs if d["grade"] == "A"),
        "gradeB": sum(1 for d in docs if d["grade"] == "B"),
    }
    print(json.dumps(stats, ensure_ascii=False, indent=2))
    with io.open(os.path.join(ROOT, "out", "stats.json"), "w", encoding="utf-8") as f:
        json.dump(stats, f, ensure_ascii=False, indent=2)


if __name__ == "__main__":
    main()
