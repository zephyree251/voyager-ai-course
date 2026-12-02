'use strict'

/**
 * Retrieval-augmented generation context for itinerary generation.
 *
 * Three sources are combined, in decreasing authority:
 *
 * 1. Chinese Wikivoyage (`travel-kb.json.gz`) - the primary corpus.
 * 2. English Wikivoyage (`en-kb.json.gz`) - only consulted when the Chinese
 *    corpus is thin for the destination (Kyoto has 14 chunks, Bangkok 6), and
 *    its chunks are already keyed by simplified Chinese destination names, so
 *    no query translation is involved.
 * 3. The hand-written destination catalog under `data/` - carries price ranges
 *    and visit durations that wiki text rarely states.
 *
 * Mixing Chinese and English BM25 scores in one ranked list would be
 * meaningless, so the layers are joined by budget rather than by score: the
 * Chinese layer fills a smaller quota when the destination is thin, and English
 * fills the rest.
 *
 * @module server/rag
 */

const knowledge = require('./knowledge')
const english = require('./knowledge-en')

/** Below these thresholds the Chinese corpus is considered thin. */
const THIN_CHUNKS = 25
const THIN_CHARS = 6000

/** Destination catalog used to enrich retrieval with prices and durations. */
let catalog = null

function loadCatalog() {
  if (catalog) return catalog
  try {
    const { MOCK_PLACES } = require('../data/mock-places')
    const { MOCK_FOOD } = require('../data/mock-food')
    catalog = [
      ...MOCK_PLACES.map(item => ({ ...item, kind: '景点' })),
      ...MOCK_FOOD.map(item => ({ ...item, kind: '美食' }))
    ]
  } catch {
    catalog = []
  }
  return catalog
}

function normalize(value) {
  return String(value || '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
}

/**
 * Score the structured catalog entries for a trip (the pre-existing behaviour,
 * kept as a supplement rather than the main source).
 */
function retrieveFromCatalog(trip, limit) {
  const items = loadCatalog().filter(item => item.destination === trip.destination)
  if (!items.length) return []
  const terms = [trip.style, trip.notes].filter(Boolean).join(' ')
  const queryTerms = normalize(terms).length ? [normalize(terms).slice(0, 2)] : []
  return items
    .map((item, index) => {
      const text = normalize([item.name, item.type, item.description, (item.tags || []).join(' ')].join(' '))
      const score = queryTerms.reduce((sum, term) => sum + (text.includes(term) ? 1 : 0), 0)
      return { item, index, score }
    })
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .slice(0, limit)
    .map(({ item }) => ({
      kind: item.kind,
      source: '项目资料库',
      destination: item.destination,
      title: item.name,
      summary: item.description || '',
      facts: [
        item.type && '类别：' + item.type,
        (item.tags || []).length && '标签：' + item.tags.join('、'),
        item.priceRange && '参考价格：' + item.priceRange,
        item.visitDuration && '参考游览时长：' + item.visitDuration,
        item.tip && '提示：' + item.tip
      ].filter(Boolean)
    }))
}

/**
 * Retrieve travel knowledge for a trip.
 *
 * @param {object} trip - { destination, style, notes, ... }
 * @param {object} [options]
 * @param {number} [options.limit=8]
 * @returns {{ matched: boolean, destination: string, documents: Array<object>, layers: object }}
 */
function retrieveTravelKnowledge(trip, options = {}) {
  const limit = options.limit || 8

  const coverage = knowledge.coverage(trip.destination)
  const thin = coverage.matched && (coverage.chunks < THIN_CHUNKS || coverage.chars < THIN_CHARS)
  const chineseQuota = thin ? Math.max(2, Math.ceil(limit / 2)) : limit

  const guide = knowledge.retrieve(trip, { limit: chineseQuota })
  const documents = guide.hits.map(hit => ({
    kind: '旅行指南',
    source: '中文维基导游',
    destination: hit.destination,
    title: hit.section,
    summary: hit.text,
    url: hit.url,
    grade: hit.grade
  }))

  let englishUsed = 0
  if (thin && documents.length < limit) {
    const destination = guide.destination || String(trip.destination || '')
    const fallback = english.retrieve(destination, trip.style, { limit: limit - documents.length })
    for (const doc of fallback) {
      documents.push({
        kind: '旅行指南',
        source: '英文维基导游',
        lang: 'en',
        destination: doc.destination,
        title: doc.section,
        summary: doc.text,
        url: doc.url,
        grade: doc.grade
      })
      englishUsed += 1
    }
  }

  if (documents.length < limit) {
    documents.push(...retrieveFromCatalog(trip, limit - documents.length))
  }

  return {
    matched: guide.matched,
    destination: guide.destination || String(trip.destination || ''),
    documents: documents.slice(0, limit),
    layers: {
      chinese: guide.hits.length,
      english: englishUsed,
      catalog: Math.max(0, documents.length - guide.hits.length - englishUsed),
      coverage: coverage.matched ? coverage.chunks : 0,
      thin
    }
  }
}

/**
 * Render retrieved documents as a prompt-ready block with numbered sources.
 *
 * @param {{ matched: boolean, destination: string, documents: Array<object> }} result
 * @returns {string}
 */
function formatTravelKnowledge(result) {
  const documents = result && Array.isArray(result.documents) ? result.documents : []
  if (!documents.length) {
    return '本地知识库没有该目的地的资料。不要编造具体地点、地址和价格，优先给出区域性建议。'
  }
  const hasEnglish = documents.some(doc => doc.lang === 'en')
  const lines = []
  documents.forEach((doc, index) => {
    const parts = [doc.kind + '：' + (doc.title || doc.destination)]
    if (doc.destination && doc.destination !== doc.title) parts.push('地点：' + doc.destination)
    if (doc.lang === 'en') parts.push('（英文原文，请译成中文后使用）')
    if (doc.summary) parts.push(String(doc.summary).replace(/\s*\n+\s*/g, ' '))
    if (Array.isArray(doc.facts) && doc.facts.length) parts.push(doc.facts.join('；'))
    if (doc.url) {
      let shown = doc.url
      try {
        shown = decodeURIComponent(doc.url)
      } catch {
        shown = doc.url
      }
      parts.push('来源：' + shown)
    }
    lines.push(`[${index + 1}] ` + parts.join('｜'))
  })
  let header = `以下是从中文维基导游知识库检索到的 ${documents.length} 条资料，仅供参考，可能不是最新信息。引用时请标注编号。`
  if (hasEnglish) {
    header += '其中标注「英文原文」的条目来自英文维基导游，信息通常更详细；请翻译成中文后使用，不要照搬英文。'
  }
  return header + '\n' + lines.join('\n')
}

module.exports = { retrieveTravelKnowledge, formatTravelKnowledge, retrieveFromCatalog }
