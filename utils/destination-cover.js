const COVERS = new Map([
  ['杭州', 'hangzhou'], ['hangzhou', 'hangzhou'],
  ['北京', 'beijing'], ['beijing', 'beijing'],
  ['上海', 'shanghai'], ['shanghai', 'shanghai'],
  ['成都', 'chengdu'], ['chengdu', 'chengdu'],
  ['东京', 'tokyo'], ['東京', 'tokyo'], ['tokyo', 'tokyo']
])

const ATTRIBUTION = {
  hangzhou: ['Nat Krause', '公有领域', 'Hangzhou_from_across_West_Lake.jpg'],
  beijing: ['Paul Louis Daduzi', 'CC BY-SA 3.0', 'Forbidden_City,_taken_through_wall_in_Jingshan_Park.JPG'],
  shanghai: ['Mussi Katz', 'CC0 1.0', 'Shanghai_-_The_Bund.jpg'],
  chengdu: ['Travel Coffee Book', 'CC0 1.0', 'Anshun_Bridge_at_night.jpg'],
  tokyo: ['Zara Seemann', 'CC BY-SA 2.0 DE', 'Tokyo-skyline.jpg']
}

function getPreferredCover(trip) {
  if (trip.coverImage && !isRandomCover(trip.coverImage)) return { url: trip.coverImage }
  const name = (trip.destination || '').trim().toLowerCase()
  const file = COVERS.get(name) || COVERS.get(name.replace(/(?:市|都)$/, ''))
  if (!file) return null
  const [author, license, source] = ATTRIBUTION[file]
  return {
    url: '/assets/covers/' + file + '.jpg', author, license,
    sourceUrl: 'https://commons.wikimedia.org/wiki/File:' + encodeURIComponent(source)
  }
}

function isRandomCover(url) {
  return !!url && /^https?:\/\/picsum\.photos\//i.test(url)
}

function getRandomCover(trip) {
  return isRandomCover(trip.coverImage)
    ? trip.coverImage
    : 'https://picsum.photos/800/400?random=' + encodeURIComponent(trip.id || trip.destination || 'voyager')
}

module.exports = { getPreferredCover, getRandomCover }
