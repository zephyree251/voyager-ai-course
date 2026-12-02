const { test } = require('node:test')
const assert = require('node:assert/strict')
const { retrieve, resolveDestinations, describe, load } = require('../server/knowledge')
const { retrieveTravelKnowledge, formatTravelKnowledge, retrieveFromCatalog } = require('../server/rag')

test('知识库加载：规模、来源与许可', () => {
  const info = describe()
  assert.ok(info.chunks > 10000, 'chunks = ' + info.chunks)
  assert.ok(info.destinations > 1000, 'destinations = ' + info.destinations)
  assert.equal(info.licence, 'CC BY-SA 4.0')
  assert.match(info.source, /Wikivoyage/)
  assert.equal(info.manifest.licenceUrl, 'https://creativecommons.org/licenses/by-sa/4.0/')
})

test('目的地解析支持简体、繁体、行政区后缀与未知城市', () => {
  const index = load()
  assert.deepEqual(resolveDestinations(index, '东京'), ['东京'])
  assert.deepEqual(resolveDestinations(index, '東京'), ['东京'])
  assert.deepEqual(resolveDestinations(index, '东京市'), ['东京'])
  assert.deepEqual(resolveDestinations(index, '不存在的城市'), [])
})

test('检索只返回该目的地的资料', () => {
  const result = retrieve({ destination: '冰岛', style: 'nature', notes: '自驾' }, { limit: 5 })
  assert.equal(result.matched, true)
  assert.ok(result.hits.length >= 3, 'hits = ' + result.hits.length)
  assert.ok(result.hits.every(hit => hit.destination.startsWith('冰岛')))
  assert.ok(result.hits.some(hit => /瀑布|温泉|公园|冰川/.test(hit.text)))
})

test('旅行风格影响召回：美食风格能拿到餐饮内容', () => {
  const result = retrieve({ destination: '东京', style: 'food', notes: '' }, { limit: 6 })
  assert.equal(result.matched, true)
  assert.ok(result.hits.some(hit => /餐|美食|料理|拉面|寿司|小吃/.test(hit.section + hit.text)))
})

test('语料稀疏的目的地仍有兜底内容', () => {
  const result = retrieve({ destination: '京都', style: 'photography', notes: '' }, { limit: 5 })
  assert.equal(result.matched, true)
  assert.ok(result.hits.length > 0)
  assert.ok(result.hits.every(hit => hit.grade === 'A' || hit.grade === 'B'))
})

test('检索结果按分数降序且分数可比较', () => {
  const result = retrieve({ destination: '西安', style: 'culture', notes: '' }, { limit: 5 })
  const scores = result.hits.map(hit => hit.score)
  for (let i = 1; i < scores.length; i++) {
    assert.ok(scores[i - 1] >= scores[i], 'scores must be descending: ' + scores.join(','))
  }
})

test('格式化上下文带编号、来源和免责声明', () => {
  const result = retrieveTravelKnowledge({ destination: '巴黎', style: 'photography' }, { limit: 4 })
  const text = formatTravelKnowledge(result)
  assert.match(text, /\[1\]/)
  assert.match(text, /来源：/)
  assert.match(text, /zh\.wikivoyage\.org/)
  assert.match(text, /仅供参考/)
})

test('未知目的地明确告知模型资料缺失', () => {
  const result = retrieveTravelKnowledge({ destination: '不存在的城市' }, { limit: 4 })
  assert.equal(result.matched, false)
  assert.equal(result.documents.length, 0)
  assert.match(formatTravelKnowledge(result), /没有该目的地的资料/)
})

test('项目内置目录作为结构化补充来源', () => {
  const docs = retrieveFromCatalog({ destination: '东京', style: 'food', notes: '' }, 3)
  assert.ok(Array.isArray(docs))
  for (const doc of docs) {
    assert.equal(doc.source, '项目资料库')
    assert.equal(doc.destination, '东京')
  }
})

test('知识库内容为简体中文且不带模板残片', () => {
  const { docs } = load()
  const traditional = /[臺灣區與這說會個對後點裡國際]/
  for (const doc of docs.slice(0, 500)) {
    assert.equal(traditional.test(doc.text), false, 'traditional characters in ' + doc.id)
    assert.equal(doc.text.includes('{{'), false, 'template residue in ' + doc.id)
  }
})

const english = require('../server/knowledge-en')

test('英文层语料可加载且与中文目的地同名', () => {
  const info = english.describe()
  assert.ok(info.chunks > 10000, 'chunks = ' + info.chunks)
  assert.ok(info.destinations > 1000, 'destinations = ' + info.destinations)
  assert.equal(info.licence, 'CC BY-SA 4.0')
  assert.equal(english.has('京都'), true)
})

test('中文库单薄的目的地会引入英文层', () => {
  const result = retrieveTravelKnowledge({ destination: '京都', style: 'culture' }, { limit: 6 })
  assert.equal(result.matched, true)
  assert.equal(result.layers.thin, true)
  assert.ok(result.layers.english > 0, 'english chunks = ' + result.layers.english)
  assert.ok(result.documents.some(doc => doc.lang === 'en'))
})

test('中文库充足时不调用英文层', () => {
  const result = retrieveTravelKnowledge({ destination: '东京', style: 'food' }, { limit: 6 })
  assert.equal(result.layers.thin, false)
  assert.equal(result.layers.english, 0)
  assert.ok(result.documents.every(doc => doc.lang !== 'en'))
})

test('英文资料在上下文里带翻译提示', () => {
  const result = retrieveTravelKnowledge({ destination: '曼谷', style: 'food' }, { limit: 6 })
  const text = formatTravelKnowledge(result)
  assert.match(text, /英文原文/)
  assert.match(text, /英文维基导游/)
})

test('英文检索按风格偏好章节排序', () => {
  const food = english.retrieve('曼谷', 'food', { limit: 4 })
  assert.ok(food.length > 0)
  assert.ok(food.some(doc => /eat|street food|restaurant/i.test(doc.section)))
})
