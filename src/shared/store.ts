import type { ContentRating } from './types'

export type StoreId =
  | 'dlsite'
  | 'steam'
  | 'jastusa'
  | 'mangagamer'
  | 'denpasoft'
  | 'gog'
  | 'itch'
  | 'johren'
  | 'booth'
  | 'dmm'
  | 'fakku'

export type StoreBrowseMode = 'trending' | 'top-rated' | 'new-releases' | 'search'

export interface StoreDefinition {
  id: StoreId
  name: string
  shortName: string
  tagline: string
  homeUrl: string
  adultHomeUrl?: string
  searchUrlTemplate: string
  accent: string
  adultOnly: boolean
  supportsLivePrice: boolean
  /** Matching `extlinks.name` values returned by VNDB API v2 `/release`. */
  vndbSiteNames: readonly string[]
}

export const STORE_CATALOG: readonly StoreDefinition[] = [
  {
    id: 'dlsite',
    name: 'DLsite',
    shortName: 'DLsite',
    tagline: 'Doujin & commercial Japanese visual novels (live JPY pricing via DLsite API)',
    homeUrl: 'https://www.dlsite.com/home/',
    adultHomeUrl: 'https://www.dlsite.com/maniax/',
    searchUrlTemplate: 'https://www.dlsite.com/home/fsr/=/keyword/{query}',
    accent: '#4f9dff',
    adultOnly: false,
    supportsLivePrice: true,
    vndbSiteNames: ['dlsite']
  },
  {
    id: 'steam',
    name: 'Steam',
    shortName: 'Steam',
    tagline: 'Global storefront with Steam library integration & live pricing',
    homeUrl: 'https://store.steampowered.com/tags/en/Visual+Novel',
    searchUrlTemplate: 'https://store.steampowered.com/search/?term={query}',
    accent: '#66c0f4',
    adultOnly: false,
    supportsLivePrice: true,
    vndbSiteNames: ['steam']
  },
  {
    id: 'jastusa',
    name: 'JAST USA',
    shortName: 'JAST',
    tagline: 'DRM-free localized Japanese visual novels',
    homeUrl: 'https://jastusa.com/games',
    searchUrlTemplate: 'https://jastusa.com/games?search={query}',
    accent: '#ff6f91',
    adultOnly: false,
    supportsLivePrice: false,
    vndbSiteNames: ['jastusa']
  },
  {
    id: 'mangagamer',
    name: 'MangaGamer',
    shortName: 'MangaGamer',
    tagline: 'Classic & modern localized visual novels (DRM-free)',
    homeUrl: 'https://www.mangagamer.com/',
    searchUrlTemplate: 'https://www.mangagamer.com/index.php?mode=search&keyword={query}',
    accent: '#7cd992',
    adultOnly: false,
    supportsLivePrice: false,
    vndbSiteNames: ['mangagamer']
  },
  {
    id: 'gog',
    name: 'GOG',
    shortName: 'GOG',
    tagline: 'DRM-free visual novels and story adventures',
    homeUrl: 'https://www.gog.com/en/games?tags=visual-novel',
    searchUrlTemplate: 'https://www.gog.com/en/games?query={query}',
    accent: '#c084fc',
    adultOnly: false,
    supportsLivePrice: false,
    vndbSiteNames: ['gog']
  },
  {
    id: 'itch',
    name: 'itch.io',
    shortName: 'itch.io',
    tagline: 'Indie & OELVN storefront for independent creators',
    homeUrl: 'https://itch.io/games/genre-visual-novel',
    searchUrlTemplate: 'https://itch.io/search?q={query}',
    accent: '#fa5c5c',
    adultOnly: false,
    supportsLivePrice: false,
    vndbSiteNames: ['itch']
  },
  {
    id: 'johren',
    name: 'Johren',
    shortName: 'Johren',
    tagline: 'Official English-localized Japanese visual novels',
    homeUrl: 'https://www.johren.games/games/',
    searchUrlTemplate: 'https://www.johren.games/games/search/?q={query}',
    accent: '#f5b963',
    adultOnly: false,
    supportsLivePrice: false,
    vndbSiteNames: ['johren']
  },
  {
    id: 'booth',
    name: 'BOOTH',
    shortName: 'BOOTH',
    tagline: 'pixiv-backed indie Japanese doujin games & VNs',
    homeUrl: 'https://booth.pm/en/browse/Games',
    searchUrlTemplate: 'https://booth.pm/en/search/{query}',
    accent: '#fc4d50',
    adultOnly: false,
    supportsLivePrice: false,
    vndbSiteNames: ['booth']
  },
  {
    id: 'denpasoft',
    name: 'Denpasoft',
    shortName: 'Denpasoft',
    tagline: 'Sekai Project 18+ uncut visual novels & patches',
    homeUrl: 'https://denpasoft.com/',
    searchUrlTemplate: 'https://denpasoft.com/?s={query}',
    accent: '#f472b6',
    adultOnly: true,
    supportsLivePrice: false,
    vndbSiteNames: ['denpasoft']
  },
  {
    id: 'dmm',
    name: 'DMM / FANZA',
    shortName: 'FANZA',
    tagline: 'Major Japanese commercial PC visual novel store',
    homeUrl: 'https://dlsoft.dmm.co.jp/',
    searchUrlTemplate: 'https://dlsoft.dmm.co.jp/search/?searchstr={query}',
    accent: '#fb923c',
    adultOnly: true,
    supportsLivePrice: false,
    vndbSiteNames: ['dmm', 'dmm_mono', 'fanza']
  },
  {
    id: 'fakku',
    name: 'FAKKU',
    shortName: 'FAKKU',
    tagline: '18+ localized visual novels & games',
    homeUrl: 'https://www.fakku.net/games',
    searchUrlTemplate: 'https://www.fakku.net/search/{query}',
    accent: '#ef4444',
    adultOnly: true,
    supportsLivePrice: false,
    vndbSiteNames: ['fakku']
  }
] as const

export const STORE_BY_ID: Record<StoreId, StoreDefinition> = Object.fromEntries(
  STORE_CATALOG.map((store) => [store.id, store])
) as Record<StoreId, StoreDefinition>

export const DLSITE_WORK_ID_REGEX = /^(?:RJ|VJ|BJ)\d{6,8}$/i

export interface StorePrice {
  currency: string
  current: number
  original: number | null
  discountPercent: number
  formatted: string
  originalFormatted: string | null
  onSale: boolean
}

export interface StoreOffer {
  storeId: StoreId
  storeName: string
  url: string
  externalId: string
  title: string
  languages: string[]
  minAge: number | null
  price: StorePrice | null
  siteCategory: string | null
}

export interface StoreCatalogItem {
  id: string
  vndbId: string | null
  dlsiteId: string | null
  title: string
  originalTitle: string | null
  developer: string | null
  releaseDate: string | null
  coverUrl: string | null
  /** Fallback cover URL (e.g. smaller store capsule) if the primary HD cover fails to load. */
  fallbackCoverUrl?: string | null
  /** Widescreen CG/screenshot artwork ideal for hero carousel banners. */
  bannerUrl?: string | null
  description: string | null
  rating: number | null
  contentRating: ContentRating
  languages: string[]
  tags: string[]
  offers: StoreOffer[]
  /** Personalized explanation shown on curated banner slides. */
  matchReason?: string | null
  /** Matching user-preferred genres/tags that drove this recommendation. */
  matchTags?: string[]
  /** 0–100 recommendation match confidence for personalized picks. */
  matchPercent?: number | null
}

export interface StoreRecommendationsResult {
  items: StoreCatalogItem[]
  basedOnLibrary: boolean
  topInterests: string[]
  fetchedAt: string
}

export interface StoreBrowseQuery {
  mode: StoreBrowseMode
  query?: string
  storeFilter?: StoreId | 'all'
  allowAdult: boolean
  page?: number
  limit?: number
}

export interface StoreBrowseResult {
  items: StoreCatalogItem[]
  fetchedAt: string
  source: 'dlsite' | 'steam' | 'vndb' | 'mixed'
  page: number
  hasMore: boolean
  sources?: Array<'dlsite' | 'steam' | 'vndb'>
}

export interface StoreApi {
  browse(query: StoreBrowseQuery): Promise<StoreBrowseResult>
  getRecommendations(options: { allowAdult: boolean; limit?: number }): Promise<StoreRecommendationsResult>
  getOffersForVn(vndbId: string, options: { allowAdult: boolean }): Promise<StoreOffer[]>
  lookupDlsiteWork(workId: string, options: { allowAdult: boolean }): Promise<StoreCatalogItem | null>
  openStoreUrl(url: string): Promise<boolean>
}
