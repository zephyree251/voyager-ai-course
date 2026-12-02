'use strict'

/**
 * English fallback layer for the travel knowledge base.
 *
 * Chinese Wikivoyage covers ~5.6k pages while English covers ~33k, so Chinese
 * destinations such as Kyoto or Bangkok carry only a handful of chunks. This
 * module loads an English corpus that has already been mapped onto simplified
 * Chinese destination names (`destination` is 京都, `destination_en` is Kyoto),
 * which means callers never have to translate a query.
 *
 * Retrieval is intentionally simple: exact destination, then a style-aware
 * section prior. There is no BM25 here because the caller only reaches this
 * layer when the Chinese corpus is too thin to fill the context window, and in
 * that situation "give the planner See/Eat/Sleep material" is the right
 * objective rather than matching arbitrary query words.
 *
 * @module server/knowledge-en
 */

const fs = require('node:fs')
const path = require('node:path')
const zlib = require('node:zlib')

const KB_FILE = path.join(__dirname, 'knowledge', 'en-kb.json.gz')

/** Which section groups answer a given travel style best. */
const STYLE_GROUPS = {
  food: ['eat', 'see'],
  culture: ['see'],
  nature: ['see'],
  couple: ['see', 'eat'],
  family: ['see'],
  shopping: ['eat', 'see'],
  photography: ['see'],
  relaxation: ['see', 'safe'],
  adventure: ['see'],
  budget: ['eat', 'move']
}

const GROUP_PRIORITY = ['see', 'eat', 'other', 'safe', 'sleep', 'move']

let cache = null

function load() {
  if (cache) return cache
  const docs = JSON.parse(zlib.gunzipSync(fs.readFileSync(KB_FILE)).toString('utf8'))
  const byDest = new Map()
  docs.forEach((doc, index) => {
    if (!byDest.has(doc.destination)) byDest.set(doc.destination, [])
    byDest.get(doc.destination).push(index)
  })
  cache = { docs, byDest }
  return cache
}

/**
 * Retrieve English chunks for one destination.
 *
 * @param {string} destination - simplified Chinese destination (e.g. 京都)
 * @param {string} [style] - mini program travel style key
 * @param {object} [options]
 * @param {number} [options.limit=4]
 * @returns {Array<object>} documents shaped like the Chinese corpus entries
 */
function retrieve(destination, style, options = {}) {
  const limit = options.limit || 4
  const { docs, byDest } = load()
  const indexes = byDest.get(destination) || []
  if (!indexes.length) return []

  const preferred = STYLE_GROUPS[style] || []
  const scored = indexes.map(index => {
    const doc = docs[index]
    let score = 0
    const preference = preferred.indexOf(doc.group)
    if (preference === 0) score += 12
    else if (preference > 0) score += 8
    const rank = GROUP_PRIORITY.indexOf(doc.group)
    score += GROUP_PRIORITY.length - (rank < 0 ? GROUP_PRIORITY.length : rank)
    if (doc.grade === 'A') score += 2
    return { index, score }
  })

  scored.sort((a, b) => b.score - a.score || a.index - b.index)

  const perSection = new Map()
  const hits = []
  for (const row of scored) {
    if (hits.length >= limit) break
    const doc = docs[row.index]
    const used = perSection.get(doc.section) || 0
    if (used >= 2) continue
    perSection.set(doc.section, used + 1)
    hits.push({
      kind: '旅行指南',
      source: '英文维基导游',
      lang: 'en',
      destination: doc.destination,
      destinationEn: doc.destination_en,
      section: doc.section,
      grade: doc.grade,
      text: doc.text,
      url: doc.url
    })
  }
  return hits
}

/** Whether this layer has any material for the destination. */
function has(destination) {
  const { byDest } = load()
  return byDest.has(destination)
}

/** Metadata about the bundled English corpus. */
function describe() {
  const index = load()
  return {
    source: 'English Wikivoyage (en.wikivoyage.org)',
    licence: 'CC BY-SA 4.0',
    chunks: index.docs.length,
    destinations: index.byDest.size
  }
}

module.exports = { retrieve, has, describe, load }
