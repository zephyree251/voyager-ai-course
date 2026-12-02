const { itineraryUrl } = require('./ai-config')
const { addDays, formatDate } = require('../utils/date-utils')

const MAX_AI_DAYS = 7
const AI_ERRORS = {
  ai_not_configured: '后端未配置模型密钥',
  model_auth_failed: '模型拒绝鉴权，请检查密钥和服务地址',
  invalid_trip: '行程参数有误，请检查日期、人数和预算',
  busy: '后端繁忙，请稍后重试'
}

function toTripItinerary(days, trip) {
  if (!Array.isArray(days) || days.length !== trip.days) {
    throw new Error('行程天数与旅行日期不符')
  }
  return days.map((day, i) => {
    if (!day || !day.title || !Array.isArray(day.activities) ||
      !day.activities.length || day.activities.some(a => !a || !a.name || !a.time)) {
      throw new Error('行程活动格式不正确')
    }
    return {
      day: i + 1,
      date: formatDate(addDays(trip.startDate, i)),
      title: day.title,
      estimatedCost: Number.isFinite(day.estimatedCost) && day.estimatedCost >= 0 ? day.estimatedCost : null,
      activities: day.activities.map((a, j) => ({ ...a, id: `${trip.id}_${i}_${j}` })),
      tips: day.tips || []
    }
  })
}

function generateOnlineItinerary(trip) {
  const { destination, startDate, endDate, peopleCount, totalBudget, style, pace, accommodationArea, notes } = trip
  return new Promise((resolve, reject) => {
    wx.request({
      url: itineraryUrl,
      method: 'POST',
      timeout: 45000,
      header: { 'content-type': 'application/json' },
      data: { destination, startDate, endDate, peopleCount, totalBudget, style, pace, accommodationArea, notes },
      success(res) {
        if (res.statusCode !== 200) {
          const code = res.data && res.data.error
          let message = AI_ERRORS[code]
          if (res.statusCode === 504) message = '模型响应超时，请重试'
          if (res.statusCode === 429 && !message) message = '模型请求受限，请稍后重试'
          reject(new Error(message || 'AI 生成失败，请查看后端窗口'))
          return
        }
        try {
          resolve(toTripItinerary(res.data && res.data.itinerary, trip))
        } catch (error) {
          reject(error)
        }
      },
      fail(error) {
        const detail = error && error.errMsg || ''
        if (/domain|域名/i.test(detail)) {
          reject(new Error('本机地址被拦截，请检查调试域名校验'))
          return
        }
        if (/timeout/i.test(detail)) {
          reject(new Error('AI 请求超时，请重试'))
          return
        }
        reject(new Error('无法连接 AI 服务，可使用本地模板'))
      }
    })
  })
}

module.exports = { MAX_AI_DAYS, generateOnlineItinerary, toTripItinerary }
