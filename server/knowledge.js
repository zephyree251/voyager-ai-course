'use strict'

/**
 * Travel knowledge retrieval over the bundled Wikivoyage corpus.
 *
 * The corpus is a gzipped JSON array of chunks, one per destination section:
 *   { id, destination, destination_root, section, grade, text, url }
 * `grade` is "A" for planning-relevant sections (see/do/eat/get in/stay/safety)
 * and "B" for background (history/geography/climate).
 *
 * Retrieval is deliberately dependency-free: destination-scoped BM25 over
 * Chinese character bigrams. Scoring never scans the whole corpus unless the
 * destination cannot be resolved, which keeps a query in the millisecond range.
 *
 * @module server/knowledge
 */

const fs = require('node:fs')
const path = require('node:path')
const zlib = require('node:zlib')

const KB_FILE = path.join(__dirname, 'knowledge', 'travel-kb.json.gz')
const MANIFEST_FILE = path.join(__dirname, 'knowledge', 'manifest.json')
const ALIAS_FILE = path.join(__dirname, 'knowledge', 'aliases.json')

const K1 = 1.2
const B = 0.75

/** Function words that carry no retrieval signal as bigrams. */
const STOPWORDS = new Set([
  '的', '了', '在', '是', '和', '与', '有', '为', '到', '从', '这', '那', '我', '你', '他',
  '她', '它', '们', '个', '上', '下', '中', '内', '外', '及', '等', '被', '把', '对', '而',
  '并', '或', '但', '很', '都', '也', '就', '又', '还', '要', '会', '可以', '一个', '一些',
  '以及', '然后', '如果', '因为', '所以', '但是', '这个', '那个', '我们', '你们', '他们',
  '之间', '之后', '之前', '同时', '已经', '进行', '通过', '对于', '关于', '由于', '其中'
])

/** Travel styles used by the mini program, expanded into retrieval terms. */
const STYLE_TERMS = {
  relation: ['休闲', '公园', '温泉', '海滩', '茶馆', '散步'],
  relaxation: ['休闲', '公园', '温泉', '海滩', '茶馆', '散步'],
  adventure: ['徒步', '登山', '户外', '自然', '探险', '深度'],
  food: ['美食', '小吃', '餐厅', '市场', '夜市', '火锅', '拉面', '海鲜', '料理'],
  culture: ['博物馆', '寺庙', '神社', '古迹', '历史', '文化', '宫殿'],
  nature: ['自然', '公园', '海滩', '山脉', '湖泊', '森林', '瀑布'],
  shopping: ['购物', '商圈', '市场', '街区', '商场', '百货'],
  photography: ['拍照', '夜景', '观景', '日落', '地标', '展望'],
  family: ['亲子', '动物', '博物馆', '公园', '游乐园', '轻松'],
  couple: ['浪漫', '夜景', '海滩', '咖啡', '游船', '散步'],
  budget: ['免费', '便宜', '平价', '经济', '青年旅舍']
}

/**
 * Sections that answer a given style well. A style match is a stronger signal
 * than a stray body keyword, so it is applied as a multiplier on the BM25 score.
 */
const STYLE_SECTIONS = {
  relation: ['观光', '景点', '活动', '休闲'],
  relaxation: ['观光', '景点', '活动', '休闲'],
  adventure: ['观光', '景点', '活动', '户外'],
  food: ['饮食', '吃', '美食', '市场', '餐厅', '小吃', '用餐'],
  culture: ['观光', '景点', '博物馆', '历史', '文化'],
  nature: ['观光', '景点', '自然', '公园', '户外'],
  shopping: ['购物', '市场', '商圈', '商店'],
  photography: ['观光', '景点', '夜景', '观景', '拍照'],
  family: ['观光', '景点', '活动', '公园'],
  couple: ['观光', '景点', '夜景', '活动'],
  budget: ['饮食', '住宿', '交通', '免费']
}

/** Fallback ordering when BM25 cannot fill the context window. */
const SECTION_PRIORITY = [
  '概述', '观光', '景点', '活动', '饮食', '吃', '美食', '抵达', '交通', '购物',
  '住宿', '安全', '下一站', '了解'
]

let cache = null


function priorRank(section) {
  for (let i = 0; i < SECTION_PRIORITY.length; i++) {
    if (section.includes(SECTION_PRIORITY[i])) return SECTION_PRIORITY.length - i
  }
  return 0
}

function normalize(text) {
  return String(text == null ? '' : text)
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '')
}

/**
 * Split text into retrieval terms: latin/digit runs stay whole, Chinese runs
 * become overlapping bigrams (single characters are kept only if on their own).
 * @param {string} text
 * @returns {string[]}
 */
function tokenize(text) {
  const source = normalize(text)
  const tokens = []
  let i = 0
  while (i < source.length) {
    if (/[a-z0-9]/.test(source[i])) {
      let j = i
      while (j < source.length && /[a-z0-9]/.test(source[j])) j++
      const word = source.slice(i, j)
      if (word.length >= 2) tokens.push(word)
      i = j
      continue
    }
    let j = i
    while (j < source.length && !/[a-z0-9]/.test(source[j])) j++
    const run = source.slice(i, j)
    if (run.length === 1) {
      if (!STOPWORDS.has(run)) tokens.push(run)
    } else {
      for (let k = 0; k + 1 < run.length; k++) {
        const bigram = run.slice(k, k + 2)
        if (!STOPWORDS.has(bigram)) tokens.push(bigram)
      }
    }
    i = j
  }
  return tokens
}

function load() {
  if (cache) return cache
  const raw = zlib.gunzipSync(fs.readFileSync(KB_FILE))
  const docs = JSON.parse(raw.toString('utf8'))
  const byRoot = new Map()
  const byDest = new Map()
  docs.forEach((doc, index) => {
    if (!byDest.has(doc.destination)) byDest.set(doc.destination, [])
    byDest.get(doc.destination).push(index)
    if (!byRoot.has(doc.destination_root)) byRoot.set(doc.destination_root, [])
    byRoot.get(doc.destination_root).push(index)
  })
  const roots = [...byRoot.keys()].sort((a, b) => b.length - a.length)
  let manifest = null
  try {
    manifest = JSON.parse(fs.readFileSync(MANIFEST_FILE, 'utf8'))
  } catch {
    manifest = null
  }
  // Traditional titles mapped to their simplified destination, so 東京 and
  // 东京 resolve to the same chunks.
  let aliases = {}
  try {
    aliases = JSON.parse(fs.readFileSync(ALIAS_FILE, 'utf8'))
  } catch {
    aliases = {}
  }
  const rootStats = new Map()
  for (const doc of docs) {
    const root = doc.destination_root
    const entry = rootStats.get(root) || { chunks: 0, chars: 0 }
    entry.chunks += 1
    entry.chars += doc.text.length
    rootStats.set(root, entry)
  }
  cache = { docs, byRoot, byDest, roots, manifest, aliases, rootStats, tokens: new Map() }
  return cache
}

function tokensOf(index, docIndex) {
  const cached = index.tokens.get(docIndex)
  if (cached) return cached
  const tokens = tokenize(index.docs[docIndex].text + ' ' + index.docs[docIndex].section)
  index.tokens.set(docIndex, tokens)
  return tokens
}

/** Strip administrative suffixes so "东京市" still matches "东京". */
function stripSuffix(name) {
  return normalize(name).replace(/(特别行政区|自治区|自治州|地区|城市|省|市|县|区|都|府)$/u, '')
}

/**
 * Resolve the user's destination string to corpus destinations.
 * @param {object} index
 * @param {string} destination
 * @returns {string[]} destination keys ordered by specificity
 */
function resolveDestinations(index, destination) {
  const raw = String(destination == null ? '' : destination).trim()
  if (!raw) return []
  const hit = new Set()
  const exact = raw.replace(/\s+/g, '')
  const alias = index.aliases[raw] || index.aliases[exact]
  if (alias) {
    if (index.byRoot.has(alias)) return [alias]
    if (index.byDest.has(alias)) return [alias]
  }
  if (index.byRoot.has(exact)) return [exact]
  if (index.byDest.has(exact)) return [exact]
  const stripped = stripSuffix(raw)
  if (stripped && index.byRoot.has(stripped)) return [stripped]
  if (stripped && index.byDest.has(stripped)) return [stripped]
  // "日本东京" contains a known destination, or a known destination starts
  // with the query ("东京" -> "东京都").
  const compact = normalize(raw)
  for (const root of index.roots) {
    if (compact.includes(normalize(root)) && normalize(root).length >= 2) hit.add(root)
  }
  if (hit.size === 0) {
    for (const root of index.roots) {
      if (stripped && normalize(root).includes(stripped) && stripped.length >= 2) hit.add(root)
    }
  }
  return [...hit]
}

function sectionWeight(section, grade, style) {
  let weight = grade === 'A' ? 1 : 0.55
  const styleSections = STYLE_SECTIONS[style] || []
  for (const key of styleSections) {
    if (section.includes(key)) {
      weight *= 1.35
      break
    }
  }
  return weight
}

/**
 * Retrieve the most relevant chunks for a trip.
 *
 * @param {object} trip - { destination, style, notes, pace }
 * @param {object} [options]
 * @param {number} [options.limit=8] - maximum chunks returned
 * @param {boolean} [options.includeBackground=true] - allow grade B chunks
 * @returns {{ hits: Array<object>, destination: string, matched: boolean }}
 */
function retrieve(trip, options = {}) {
  const limit = options.limit || 8
  const includeBackground = options.includeBackground !== false
  const index = load()
  const { docs } = index
  const destinations = resolveDestinations(index, trip.destination)
  if (!destinations.length) return { hits: [], destination: String(trip.destination || ''), matched: false }

  const candidateIdx = []
  const seenIdx = new Set()
  for (const dest of destinations) {
    for (const i of index.byRoot.get(dest) || []) {
      if (!seenIdx.has(i)) {
        seenIdx.add(i)
        candidateIdx.push(i)
      }
    }
    for (const i of index.byDest.get(dest) || []) {
      if (!seenIdx.has(i)) {
        seenIdx.add(i)
        candidateIdx.push(i)
      }
    }
  }

  const styleTerms = STYLE_TERMS[trip.style] || []
  const queryTerms = []
  for (const term of [...styleTerms, ...tokenize(trip.notes)]) {
    if (!queryTerms.includes(term)) queryTerms.push(term)
  }
  if (!queryTerms.length) queryTerms.push(...tokenize(trip.destination))

  // Document frequency is computed over the candidate set only: it is the
  // corpus the model will actually see, and it keeps queries allocation-light.
  const df = new Map()
  const docTokens = new Map()
  let totalLen = 0
  for (const i of candidateIdx) {
    const tokens = tokensOf(index, i)
    docTokens.set(i, tokens)
    totalLen += tokens.length
    const local = new Set(tokens)
    for (const term of queryTerms) {
      if (local.has(term)) df.set(term, (df.get(term) || 0) + 1)
    }
  }
  const N = candidateIdx.length
  const avgdl = N ? totalLen / N : 0
  const minMatch = queryTerms.length >= 4 ? 2 : 1

  const scored = []
  for (const i of candidateIdx) {
    const doc = docs[i]
    if (!includeBackground && doc.grade === 'B') continue
    const tokens = docTokens.get(i)
    if (!tokens.length) continue
    const tf = new Map()
    for (const token of tokens) tf.set(token, (tf.get(token) || 0) + 1)
    let score = 0
    let matched = 0
    for (const term of queryTerms) {
      const freq = tf.get(term)
      if (!freq) continue
      matched++
      const termDf = df.get(term) || 0
      const idf = Math.log(1 + (N - termDf + 0.5) / (termDf + 0.5))
      score += idf * (freq * (K1 + 1)) / (freq + K1 * (1 - B + B * tokens.length / (avgdl || 1)))
    }
    // One stray single-character hit is noise ("面" inside "东面"), so require
    // a second distinct query term when the query is rich enough to have one.
    if (score <= 0 || matched < minMatch) continue
    scored.push({ index: i, score: score * sectionWeight(doc.section, doc.grade, trip.style) })
  }

  scored.sort((a, b) => b.score - a.score)

  const used = new Set()
  const hits = []
  for (const row of scored) {
    if (hits.length >= limit) break
    const doc = docs[row.index]
    // Avoid three near-identical openings from the same destination page.
    const key = doc.destination + '#' + doc.section
    if (used.has(key)) continue
    used.add(key)
    hits.push({
      kind: 'travel-guide',
      destination: doc.destination,
      section: doc.section,
      grade: doc.grade,
      text: doc.text,
      url: doc.url,
      score: Math.round(row.score * 1000) / 1000
    })
  }

  // A destination can simply lack text for the requested style (Wikivoyage
  // coverage is uneven). Fill the remaining slots with the sections a planner
  // needs anyway, so the model still receives grounded material.
  if (hits.length < limit) {
    const fillers = []
    for (const i of candidateIdx) {
      const doc = docs[i]
      const key = doc.destination + '#' + doc.section
      if (used.has(key)) continue
      const rank = priorRank(doc.section)
      if (rank === 0 && doc.grade === 'B') continue
      // Cheap lexical overlap so a section that actually mentions the requested
      // theme beats a merely long one; page order breaks the remaining ties.
      let hits = 0
      for (const term of queryTerms) {
        if (doc.text.includes(term)) hits++
      }
      fillers.push({ doc, key, rank, hits, order: doc.order || 0 })
    }
    fillers.sort((a, b) => b.hits - a.hits || b.rank - a.rank || a.order - b.order)
    for (const filler of fillers) {
      if (hits.length >= limit) break
      if (used.has(filler.key)) continue
      used.add(filler.key)
      const doc = filler.doc
      hits.push({
        kind: 'travel-guide',
        destination: doc.destination,
        section: doc.section,
        grade: doc.grade,
        text: doc.text,
        url: doc.url,
        score: 0,
        reason: 'coverage'
      })
    }
  }

  return { hits, destination: destinations[0], matched: true }
}

/**
 * How much the corpus says about a destination. Callers use this to decide
 * whether the English fallback layer should contribute context.
 *
 * @param {string} destination
 * @returns {{ matched: boolean, chunks: number, chars: number }}
 */
function coverage(destination) {
  const index = load()
  const destinations = resolveDestinations(index, destination)
  if (!destinations.length) return { matched: false, chunks: 0, chars: 0 }
  const seen = new Set()
  let chars = 0
  for (const dest of destinations) {
    for (const [root, stat] of index.rootStats) {
      if (root === dest) {
        chars += stat.chars
        seen.add(root)
      }
    }
    if (index.byDest.has(dest)) seen.add(dest)
  }
  let chunks = 0
  for (const dest of destinations) {
    const stat = index.rootStats.get(dest)
    if (stat) chunks += stat.chunks
    for (const i of index.byDest.get(dest) || []) {
      if (dest !== index.docs[i].destination_root) {
        chunks += 1
        chars += index.docs[i].text.length
      }
    }
  }
  return { matched: true, chunks, chars }
}

/** Metadata about the bundled corpus (source, licence, size). */
function describe() {
  const index = load()
  return {
    source: 'Chinese Wikivoyage (zh.wikivoyage.org)',
    licence: 'CC BY-SA 4.0',
    chunks: index.docs.length,
    destinations: index.roots.length,
    manifest: index.manifest
  }
}

module.exports = { retrieve, describe, coverage, tokenize, resolveDestinations, load }
