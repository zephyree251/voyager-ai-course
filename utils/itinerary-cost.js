const { formatMoney } = require('./money-utils')

function isCost(amount) {
  return Number.isFinite(amount) && amount >= 0
}

function summarizeItineraryCost(itinerary = []) {
  let cents = 0
  let completeDays = 0
  let hasEstimate = false

  for (const day of itinerary) {
    if (isCost(day.estimatedCost)) {
      cents += Math.round(day.estimatedCost * 100)
      completeDays++
      hasEstimate = true
      continue
    }
    const activities = day.activities || day.items || []
    const costs = activities.map(activity => activity.cost).filter(isCost)
    if (costs.length) {
      hasEstimate = true
      for (const cost of costs) cents += Math.round(cost * 100)
      if (costs.length === activities.length) completeDays++
    }
  }

  return {
    amount: hasEstimate ? cents / 100 : null,
    partial: hasEstimate && completeDays < itinerary.length
  }
}

function itineraryCostText(itinerary) {
  const { amount, partial } = summarizeItineraryCost(itinerary)
  if (amount === null) return '暂无费用估算'
  return (partial ? '部分行程预计 ' : '行程预计 ') + formatMoney(amount)
}

module.exports = { itineraryCostText }
