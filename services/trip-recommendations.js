const { MOCK_PLACES } = require('../data/mock-places')
const { MOCK_FOOD } = require('../data/mock-food')

// Recover clearly labeled visits and meals from plans saved before categories existed.
function activityKind(activity) {
  if (!activity || !activity.name) return 'other'
  if (activity.kind === 'sight' || activity.kind === 'food') return activity.kind
  const label = activity.name
  if (/乘车|换乘|退房|入住|返程|抵达|前往|自由活动/.test(label)) return 'other'
  const location = activity.location || ''
  if (/早餐|午餐|晚餐|用餐|品尝|午饭|晚饭|早饭|餐厅|面馆|小吃|咖啡馆|吃火锅/.test(label + location)) return 'food'
  if (/游览|参观|打卡|逛|游船|博物馆|美术馆|景区|公园|古镇|古城|寺庙|展望台/.test(label + location)) return 'sight'
  return 'other'
}

function recommendForTrip(trip, kind) {
  if (!trip) return []
  const activities = (trip.itinerary || []).flatMap(day => day.activities || day.items || [])
    .map(activity => typeof activity === 'string' ? { name: activity } : activity)
  const planned = activities.filter(activity => activityKind(activity) === kind).map(activity => ({
    name: activity.location || activity.name,
    description: activity.note
  }))
  const catalog = kind === 'sight' ? MOCK_PLACES : MOCK_FOOD
  const destination = (trip.destination || '').trim().replace(/市$/, '')
  const candidates = planned.length ? planned : catalog.filter(item => item.destination === destination)
  const seen = new Set()
  return candidates.filter(item => {
    const name = item.name.trim()
    if (!name || seen.has(name)) return false
    seen.add(name)
    return true
  }).map((item, index) => ({
    id: `${trip.id}_${kind}_${index}`,
    tripId: trip.id,
    name: item.name,
    type: planned.length ? '行程推荐' : '目的地参考',
    description: item.description || '',
    favorite: false,
    ...(kind === 'sight' ? { visited: false } : { eaten: false })
  }))
}

module.exports = { recommendForTrip }
