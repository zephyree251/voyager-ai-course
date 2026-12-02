const { backendUrl } = require('./ai-config')

const cache = new Map()
const pending = new Map()

function findDestinationCover(destination) {
  const name = (destination || '').trim().replace(/\s+/g, ' ')
  if (!name) return Promise.resolve(null)
  const key = name.toLowerCase()
  const saved = cache.get(key)
  if (saved && saved.until > Date.now()) return Promise.resolve(saved.cover)
  if (pending.has(key)) return pending.get(key)

  const request = new Promise(resolve => {
    wx.request({
      url: backendUrl + '/api/covers?destination=' + encodeURIComponent(name),
      timeout: 8500,
      success(response) {
        if (response.statusCode !== 200) return resolve(null)
        const data = response.data && response.data.cover
        const cover = data && /^\/api\/covers\/image\/[a-f0-9]{32}$/.test(data.path) &&
          data.author && data.license && data.sourceUrl ? {
            url: backendUrl + data.path,
            author: data.author,
            license: data.license,
            sourceUrl: data.sourceUrl
          } : null
        cache.delete(key)
        if (cache.size >= 64) cache.delete(cache.keys().next().value)
        cache.set(key, { cover, until: Date.now() + (cover ? 15 * 60000 : 60 * 1000) })
        resolve(cover)
      },
      fail() { resolve(null) }
    })
  }).finally(() => pending.delete(key))
  pending.set(key, request)
  return request
}

function forgetDestinationCover(destination) {
  cache.delete((destination || '').trim().replace(/\s+/g, ' ').toLowerCase())
}

module.exports = { findDestinationCover, forgetDestinationCover }
