import type { StoreApi } from '@shared/contracts'

export const unavailableStore: StoreApi = {
  browse: async () => ({
    items: [],
    fetchedAt: new Date().toISOString(),
    source: 'vndb',
    page: 1,
    hasMore: false
  }),
  getRecommendations: async () => ({
    items: [],
    basedOnLibrary: false,
    topInterests: [],
    fetchedAt: new Date().toISOString()
  }),
  getOffersForVn: async () => [],
  lookupDlsiteWork: async () => null,
  openStoreUrl: async (url: string) => {
    if (typeof window !== 'undefined' && url.startsWith('https://')) {
      window.open(url, '_blank', 'noopener,noreferrer')
      return true
    }
    return false
  }
}
