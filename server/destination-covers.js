const { createHash } = require('node:crypto')

const DAY = 86400000
const MAX_BYTES = 1024 * 1024
const USER_AGENT = 'VoyagerAICourse/1.0 (destination covers; https://github.com/WuSuBuDuoMing/voyager-ai)'
const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp'])
const ALLOWED_LICENSE = /^(?:pd|public-domain|cc0|cc-zero|cc-by(?:-sa)?-\d\.\d(?:-[a-z]{2,8})?)$/i

function wikiRequest(host, params) {
  const url = new URL('https://' + host + '/w/api.php')
  url.search = new URLSearchParams({ action: 'query', format: 'json', formatversion: '2', ...params })
  return url
}

async function findImage(destination, fetchImage) {
  const english = /^[\p{Script=Latin}\d\s.'’()-]+$/u.test(destination)
  const host = english ? 'en.wikipedia.org' : 'zh.wikipedia.org'
  const signal = AbortSignal.timeout(7000)
  const options = { signal, redirect: 'error', headers: { 'User-Agent': USER_AGENT } }
  const getPage = async url => {
    const response = await fetchImage(url, options)
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error('Wikimedia HTTP ' + response.status)
    }
    const data = await response.json()
    if (data.error) throw new Error('Wikimedia API error')
    return data.query?.pages?.[0]
  }
  const page = await getPage(wikiRequest(host, {
    titles: destination, redirects: '1', prop: 'pageimages|pageprops|coordinates',
    piprop: 'name', pilicense: 'free'
  }))
  if (!page?.pageimage || page.ns !== 0 || !page.coordinates?.length ||
      Object.hasOwn(page.pageprops || {}, 'disambiguation')) return null

  const file = await getPage(wikiRequest('commons.wikimedia.org', {
    titles: 'File:' + page.pageimage, redirects: '1', prop: 'imageinfo',
    iiprop: 'url|extmetadata', iiurlwidth: '960',
    iiextmetadatafilter: 'Artist|License|LicenseShortName'
  }))
  const info = file?.imageinfo?.[0]
  const metadata = info?.extmetadata
  if (!ALLOWED_LICENSE.test(metadata?.License?.value || '')) return null
  const artist = (metadata.Artist?.value || '').replace(/<[^>]*>/g, ' ')
    .replace(/&amp;/g, '&').replace(/&nbsp;|&#160;/g, ' ').replace(/\s+/g, ' ').trim()
  if (!artist || !metadata.LicenseShortName?.value || !info.thumburl || !info.descriptionurl) return null
  const imageUrl = new URL(info.thumburl)
  const sourceUrl = new URL(info.descriptionurl)
  if (!['https://upload.wikimedia.org', 'https://thumb.wikimedia.org'].includes(imageUrl.origin) ||
      !imageUrl.pathname.startsWith('/wikipedia/commons/') ||
      sourceUrl.origin !== 'https://commons.wikimedia.org' ||
      !sourceUrl.pathname.startsWith('/wiki/File:')) return null

  const response = await fetchImage(imageUrl, options)
  const type = (response.headers.get('content-type') || '').split(';')[0]
  if (!response.ok || !IMAGE_TYPES.has(type) || Number(response.headers.get('content-length')) > MAX_BYTES) {
    await response.body?.cancel()
    return null
  }
  const chunks = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.length
    if (size > MAX_BYTES) return null
    chunks.push(chunk)
  }
  if (!size) return null
  return {
    id: createHash('sha256').update(imageUrl.href).digest('hex').slice(0, 32),
    author: artist.slice(0, 160),
    license: metadata.LicenseShortName.value.slice(0, 50),
    sourceUrl: sourceUrl.href,
    bytes: Buffer.concat(chunks, size),
    type
  }
}

function createCoverHandler(fetchImage = globalThis.fetch) {
  const cache = new Map()
  const pending = new Map()

  async function lookup(destination) {
    const key = destination.toLowerCase()
    const saved = cache.get(key)
    if (saved && saved.until > Date.now()) return saved.image
    if (pending.has(key)) return pending.get(key)
    if (pending.size >= 4) return null
    const task = (async () => {
      try {
        const image = await findImage(destination, fetchImage)
        cache.delete(key)
        if (cache.size >= 64) cache.delete(cache.keys().next().value)
        cache.set(key, { image, until: Date.now() + (image ? DAY : 30 * 60000) })
        return image
      } catch {
        return null
      } finally {
        pending.delete(key)
      }
    })()
    pending.set(key, task)
    return task
  }

  return async function handleCover(req, res, url) {
    const send = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify(body))
    }
    if (req.method !== 'GET') return send(405, { error: 'method_not_allowed' })
    if (url.pathname === '/api/covers') {
      const destination = (url.searchParams.get('destination') || '').normalize('NFKC').trim().replace(/\s+/g, ' ')
      if (!destination || destination.length > 50 || /[|:#\[\]{}<>/\\\x00-\x1f]/.test(destination)) {
        return send(400, { error: 'invalid_destination' })
      }
      const image = await lookup(destination)
      if (!image) return send(200, { cover: null })
      const { id, author, license, sourceUrl } = image
      return send(200, { cover: { path: '/api/covers/image/' + id, author, license, sourceUrl } })
    }
    const id = /^\/api\/covers\/image\/([a-f0-9]{32})$/.exec(url.pathname)?.[1]
    const entry = id && [...cache.values()].find(item => item.until > Date.now() && item.image?.id === id)
    if (!entry) return send(404, { error: 'not_found' })
    const { type, bytes } = entry.image
    res.writeHead(200, {
      'Content-Type': type, 'Content-Length': bytes.length,
      'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'public, max-age=3600'
    })
    res.end(bytes)
  }
}

module.exports = { createCoverHandler }
