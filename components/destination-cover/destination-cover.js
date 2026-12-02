const { getPreferredCover, getRandomCover } = require('../../utils/destination-cover')
const { findDestinationCover, forgetDestinationCover } = require('../../services/cover-service')

Component({
  properties: {
    trip: { type: Object, value: null },
    creditPosition: { type: String, value: 'bottom' }
  },
  data: { cover: null, randomUrl: '' },
  observers: {
    trip(trip) {
      if (!trip || !trip.destination) {
        this.coverRequest = null
        this.setData({ cover: null, randomUrl: '' })
        return
      }
      const request = {}
      this.coverRequest = request
      const preferred = getPreferredCover(trip)
      const randomUrl = getRandomCover(trip)
      this.setData({ cover: preferred, randomUrl })
      if (preferred) return
      findDestinationCover(trip.destination).then(cover => {
        if (this.coverRequest === request) this.setData({ cover: cover || { url: randomUrl } })
      })
    }
  },
  lifetimes: {
    detached() { this.coverRequest = null }
  },
  methods: {
    onImageError(event) {
      const { cover, randomUrl, trip } = this.data
      if (!cover || event.currentTarget.dataset.url !== cover.url) return
      if (cover.url.includes('/api/covers/image/')) forgetDestinationCover(trip.destination)
      this.setData({ cover: cover.url === randomUrl ? null : { url: randomUrl } })
    },
    copySource() {
      const { cover } = this.data
      if (cover && cover.sourceUrl) wx.setClipboardData({ data: cover.sourceUrl })
    }
  }
})
