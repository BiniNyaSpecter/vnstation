import {
  STORE_BY_ID,
  STORE_CATALOG,
  type StoreApi,
  type StoreBrowseQuery,
  type StoreBrowseResult,
  type StoreCatalogItem,
  type StoreId,
  type StoreOffer,
  type StorePrice,
  type StoreRecommendationsResult
} from '@shared/store'
import type { ContentRating, GameEntry } from '@shared/types'
import type { MetadataCache } from '../db/metadataCache'
import { UserFacingError } from '../errors'
import type { Fetcher } from '../metadata/http'
import type { RequestScheduler } from '../metadata/scheduler'
import {
  ADULT_BACKGROUND_LIMITS,
  isImageSafe,
  isVndbImageUrl,
  ratingFromMinAge,
  ratingFromSignals,
  strictest,
  VNDB_API,
  VNDB_ID
} from '../metadata/vndb'
import { DlsiteClient, dlsiteProductUrl, normalizeDlsiteWorkId } from './dlsiteClient'
import {
  buildLibraryTasteProfile,
  normalizeComparableTitle,
  rankRecommendations,
  type RecommendationCandidate
} from './recommender'
import { SteamStoreClient } from './steamStoreClient'

const BROWSE_TTL_MS = 15 * 60_000
const RECOMMENDATIONS_TTL_MS = 20 * 60_000
const TAG_LOOKUP_TTL_MS = 7 * 24 * 60 * 60_000
const OFFERS_TTL_MS = 6 * 60 * 60_000
const STEAM_PRICE_TTL_MS = 30 * 60_000
const STEAM_APPDETAILS_URL = 'https://store.steampowered.com/api/appdetails'

const ALLOWED_STORE_EXACT_HOSTS = new Set([
  'store.steampowered.com',
  'www.dlsite.com',
  'dlsite.com',
  'jastusa.com',
  'www.jastusa.com',
  'www.mangagamer.com',
  'mangagamer.com',
  'denpasoft.com',
  'www.denpasoft.com',
  'www.gog.com',
  'gog.com',
  'itch.io',
  'www.johren.games',
  'johren.games',
  'booth.pm',
  'dlsoft.dmm.co.jp',
  'dlsoft.dmm.com',
  'www.fakku.net',
  'fakku.net',
  'vndb.org'
])

const ALLOWED_STORE_SUFFIXES = ['.itch.io', '.booth.pm', '.dlsite.com']

const VNDB_SITE_TO_STORE: Record<string, StoreId> = (() => {
  const map: Record<string, StoreId> = {}
  for (const store of STORE_CATALOG) {
    for (const siteName of store.vndbSiteNames) {
      map[siteName.toLowerCase()] = store.id
    }
  }
  return map
})()

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const str = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() !== '' ? value.trim() : null

const num = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null

/**
 * Validates that a URL points strictly to an allowlisted HTTPS visual novel storefront.
 */
export function validateAllowedStoreUrl(raw: string): string {
  const trimmed = raw.trim()
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new UserFacingError('Invalid store link.')
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.port !== '' ||
    parsed.username !== '' ||
    parsed.password !== ''
  ) {
    throw new UserFacingError('Only secure https:// store links can be opened.')
  }
  const host = parsed.hostname.toLowerCase()
  const allowed =
    ALLOWED_STORE_EXACT_HOSTS.has(host) ||
    ALLOWED_STORE_SUFFIXES.some((suffix) => host.endsWith(suffix))
  if (!allowed) {
    throw new UserFacingError(`Store host "${host}" is not in VNStation's allowlisted storefronts.`)
  }
  // Block Steam's open-redirect endpoint (`/linkfilter/?u=...`)
  if (host === 'store.steampowered.com' && parsed.pathname.toLowerCase().startsWith('/linkfilter')) {
    throw new UserFacingError('Redirect links cannot be opened from the store hub.')
  }
  return parsed.toString()
}

function cleanVndbDescription(raw: string | null): string | null {
  if (!raw) return null
  return raw
    .replace(/\[url=[^\]]*\](.*?)\[\/url\]/gi, '$1')
    .replace(/\[\/?(?:b|i|u|s|spoiler|quote|code|raw)\]/gi, '')
    .replace(/\r\n/g, '\n')
    .trim()
    .slice(0, 600)
}

function mapHostToStoreId(url: string): StoreId | null {
  try {
    const host = new URL(url).hostname.toLowerCase()
    if (host === 'store.steampowered.com') return 'steam'
    if (host === 'www.dlsite.com' || host.endsWith('.dlsite.com')) return 'dlsite'
    if (host === 'jastusa.com' || host === 'www.jastusa.com') return 'jastusa'
    if (host === 'www.mangagamer.com' || host === 'mangagamer.com') return 'mangagamer'
    if (host === 'denpasoft.com' || host === 'www.denpasoft.com') return 'denpasoft'
    if (host === 'www.gog.com' || host === 'gog.com') return 'gog'
    if (host === 'itch.io' || host.endsWith('.itch.io')) return 'itch'
    if (host === 'www.johren.games' || host === 'johren.games') return 'johren'
    if (host === 'booth.pm' || host.endsWith('.booth.pm')) return 'booth'
    if (host === 'dlsoft.dmm.co.jp' || host === 'dlsoft.dmm.com') return 'dmm'
    if (host === 'www.fakku.net' || host === 'fakku.net') return 'fakku'
  } catch {
    // ignore
  }
  return null
}

function extractSteamAppId(url: string, fallbackId: string | null): string | null {
  if (fallbackId && /^\d{1,10}$/.test(fallbackId)) return fallbackId
  const match = /\/app\/(\d{1,10})/i.exec(url)
  return match?.[1] ?? null
}

export interface StoreServiceDeps {
  fetcher: Fetcher
  cache: MetadataCache
  scheduler: RequestScheduler
  userAgent: string
  openExternal: (url: string) => Promise<void>
  /** Supplies the user's current local library entries for personalized curation. */
  getLibraryEntries?: () => GameEntry[]
}

export class StoreService implements StoreApi {
  private readonly dlsite: DlsiteClient
  private readonly steamStore: SteamStoreClient
  private readonly inFlightBrowse = new Map<string, Promise<StoreBrowseResult>>()
  private readonly inFlightRecs = new Map<string, Promise<StoreRecommendationsResult>>()

  constructor(private readonly deps: StoreServiceDeps) {
    this.dlsite = new DlsiteClient(deps.fetcher, deps.cache, deps.userAgent)
    this.steamStore = new SteamStoreClient(deps.fetcher, deps.cache, deps.userAgent)
  }

  async openStoreUrl(url: string): Promise<boolean> {
    const safeUrl = validateAllowedStoreUrl(url)
    await this.deps.openExternal(safeUrl)
    return true
  }

  async lookupDlsiteWork(
    workId: string,
    options: { allowAdult: boolean }
  ): Promise<StoreCatalogItem | null> {
    return this.dlsite.lookupWork(workId, options)
  }

  /**
   * Builds a personalized carousel of recommended visual novels curated from the user's
   * local library (favorites, playtime, recency, genres, story tags, studios, and languages),
   * paired with widescreen CG banner artwork and live store offers.
   */
  async getRecommendations(options: {
    allowAdult: boolean
    limit?: number
  }): Promise<StoreRecommendationsResult> {
    const allowAdult = Boolean(options.allowAdult)
    const limit = Math.min(Math.max(options.limit ?? 5, 1), 10)
    const entries = this.deps.getLibraryEntries ? this.deps.getLibraryEntries() : []
    const profile = buildLibraryTasteProfile(entries)
    const topInterests = profile.topTags.slice(0, 5).map((t) => t.label)
    const policy = allowAdult ? 'adult' : 'family'
    const cacheKey = `store:recs:v1:${policy}:${profile.signature}:${limit}`

    const cached = this.deps.cache.get<StoreCatalogItem[]>(cacheKey, RECOMMENDATIONS_TTL_MS)
    if (cached !== null) {
      const enriched = await this.enrichCatalogPrices(cached, { allowAdult })
      return {
        items: enriched,
        basedOnLibrary: profile.hasSignals,
        topInterests,
        fetchedAt: new Date().toISOString()
      }
    }

    const existing = this.inFlightRecs.get(cacheKey)
    if (existing) return existing

    const task = this.computeRecommendations(profile, topInterests, allowAdult, limit, cacheKey)
    this.inFlightRecs.set(cacheKey, task)
    try {
      return await task
    } finally {
      this.inFlightRecs.delete(cacheKey)
    }
  }

  private async computeRecommendations(
    profile: ReturnType<typeof buildLibraryTasteProfile>,
    topInterests: string[],
    allowAdult: boolean,
    limit: number,
    cacheKey: string
  ): Promise<StoreRecommendationsResult> {

    const candidatesById = new Map<string, RecommendationCandidate>()

    // 1. Pull personalized VNDB candidates matching the user's top library story tags
    if (profile.topTags.length > 0) {
      const tagIds = await this.resolveVndbTagIds(profile.topTags.slice(0, 6).map((t) => t.label))
      if (tagIds.length > 0) {
        const tagFilter =
          tagIds.length === 1
            ? ['tag', '=', [tagIds[0], 0, 1.5]]
            : ['or', ...tagIds.map((id) => ['tag', '=', [id, 0, 1.5]])]
        const personalPool = await this.queryVndbCandidates(
          ['and', ['votecount', '>=', 25], tagFilter],
          'rating',
          true,
          35,
          allowAdult
        ).catch(() => [])
        for (const c of personalPool) candidatesById.set(c.id, c)
      }
    }

    // 2. Blend in high-rated discovery spotlight candidates (or primary pool when library is empty)
    if (candidatesById.size < limit * 3) {
      const spotlightPool = await this.queryVndbCandidates(
        ['votecount', '>=', 150],
        'rating',
        true,
        24,
        allowAdult
      ).catch(() => [])
      for (const c of spotlightPool) {
        if (!candidatesById.has(c.id)) candidatesById.set(c.id, c)
      }
    }

    const filteredPool = Array.from(candidatesById.values()).filter(
      (c) => allowAdult || c.contentRating !== 'restricted'
    )

    const ranked = rankRecommendations(filteredPool, profile, Math.min(limit + 3, 12))
    const vnIds = ranked.map((r) => r.candidate.id)
    const offersByVn = await this.fetchOffersForVnIds(vnIds, allowAdult)

    const items: StoreCatalogItem[] = []
    for (const pick of ranked) {
      const vn = pick.candidate
      const offers = offersByVn.get(vn.id) ?? []
      const releaseMinAges = offers
        .map((o) => o.minAge)
        .filter((age): age is number => typeof age === 'number')
      const contentRating = strictest(vn.contentRating, ratingFromMinAge(releaseMinAges))
      if (contentRating === 'restricted' && !allowAdult) continue

      const dlsiteOffer = offers.find((o) => o.storeId === 'dlsite') ?? null
      const safeCover = vn.coverSafe || allowAdult ? vn.coverUrl : null

      items.push({
        id: vn.id,
        vndbId: vn.id,
        dlsiteId: dlsiteOffer ? normalizeDlsiteWorkId(dlsiteOffer.externalId) : null,
        title: vn.title,
        originalTitle: vn.originalTitle,
        developer: vn.developer,
        releaseDate: vn.releaseDate,
        coverUrl: safeCover,
        bannerUrl: vn.bannerUrl ?? safeCover,
        description: vn.description,
        rating: vn.rating,
        contentRating,
        languages: vn.languages,
        tags: vn.tags.slice(0, 6).map((t) => t.name),
        offers,
        matchReason: pick.matchReason,
        matchTags: pick.matchTags,
        matchPercent: pick.matchPercent
      })

      if (items.length >= limit) break
    }

    this.deps.cache.set(cacheKey, items)
    const enriched = await this.enrichCatalogPrices(items, { allowAdult })
    return {
      items: enriched,
      basedOnLibrary: profile.hasSignals,
      topInterests,
      fetchedAt: new Date().toISOString()
    }
  }

  async getOffersForVn(
    vndbId: string,
    options: { allowAdult: boolean }
  ): Promise<StoreOffer[]> {
    const cleanId = vndbId.trim().toLowerCase()
    if (!VNDB_ID.test(cleanId)) {
      throw new UserFacingError('Invalid VNDB visual novel ID.')
    }
    const policy = options.allowAdult ? 'adult' : 'family'
    const cacheKey = `store:offers:v1:${policy}:${cleanId}`
    const cached = this.deps.cache.get<StoreOffer[]>(cacheKey, OFFERS_TTL_MS)
    if (cached !== null) {
      return this.enrichOffersWithLivePrices(cached, options)
    }

    const byVn = await this.fetchOffersForVnIds([cleanId], options.allowAdult)
    const offers = byVn.get(cleanId) ?? []
    this.deps.cache.set(cacheKey, offers)
    return this.enrichOffersWithLivePrices(offers, options)
  }

  async browse(query: StoreBrowseQuery): Promise<StoreBrowseResult> {
    const mode = query.mode
    const searchText = (query.query ?? '').trim()
    const storeFilter = query.storeFilter ?? 'all'
    const allowAdult = Boolean(query.allowAdult)
    const page = Math.max(1, query.page ?? 1)
    const limit = Math.min(Math.max(query.limit ?? 36, 12), 60)

    // Direct DLsite ID or URL lookup (e.g. "RJ294126", "VJ015000", or DLsite product URL)
    if (searchText) {
      const dlsiteId = normalizeDlsiteWorkId(searchText)
      if (dlsiteId) {
        const work = await this.dlsite.lookupWork(dlsiteId, { allowAdult })
        const enrichedItems = work ? await this.enrichStoreItemsWithVndb([work], allowAdult) : []
        return {
          items: enrichedItems,
          fetchedAt: new Date().toISOString(),
          source: 'dlsite',
          page: 1,
          hasMore: false,
          sources: ['dlsite']
        }
      }
    }

    // If an adult-only store filter is requested while adult content is off, return empty cleanly.
    if (storeFilter !== 'all' && STORE_BY_ID[storeFilter]?.adultOnly && !allowAdult) {
      return { items: [], fetchedAt: new Date().toISOString(), source: 'vndb', page, hasMore: false, sources: [] }
    }

    const policy = allowAdult ? 'adult' : 'family'
    const cacheKey = `store:browse:v3:${policy}:${mode}:${storeFilter}:${searchText.toLowerCase()}:p${page}:l${limit}`
    const cached = this.deps.cache.get<{
      items: StoreCatalogItem[]
      hasMore: boolean
      sources: Array<'dlsite' | 'steam' | 'vndb'>
    }>(cacheKey, BROWSE_TTL_MS)
    if (cached !== null) {
      const enriched = await this.enrichCatalogPrices(cached.items, { allowAdult })
      return {
        items: enriched,
        fetchedAt: new Date().toISOString(),
        source: cached.sources.length > 1 ? 'mixed' : (cached.sources[0] ?? 'vndb'),
        page,
        hasMore: cached.hasMore,
        sources: cached.sources
      }
    }

    const existing = this.inFlightBrowse.get(cacheKey)
    if (existing) return existing

    const task = this.computeBrowsePage({
      mode,
      searchText,
      storeFilter,
      allowAdult,
      page,
      limit,
      cacheKey
    })
    this.inFlightBrowse.set(cacheKey, task)
    try {
      return await task
    } finally {
      this.inFlightBrowse.delete(cacheKey)
    }
  }

  private async computeBrowsePage(params: {
    mode: StoreBrowseQuery['mode']
    searchText: string
    storeFilter: StoreId | 'all'
    allowAdult: boolean
    page: number
    limit: number
    cacheKey: string
  }): Promise<StoreBrowseResult> {
    const { mode, searchText, storeFilter, allowAdult, page, limit, cacheKey } = params

    // 1. STORE-FIRST DISCOVERY: Scrape DLsite (rankings/FSR/search) + Steam VN Store in parallel
    const [dlsiteRaw, steamRes] = await Promise.all([
      storeFilter === 'all' || storeFilter === 'dlsite'
        ? this.dlsite
            .browseCatalog({ mode, query: searchText, page, allowAdult, limit: 24 })
            .catch(() => [])
        : Promise.resolve([]),
      storeFilter === 'all' || storeFilter === 'steam'
        ? this.steamStore
            .browseVisualNovels({ mode, query: searchText, page, count: 24, allowAdult })
            .catch(() => ({ items: [], totalCount: 0 }))
        : Promise.resolve({ items: [], totalCount: 0 })
    ])

    const storeFirstItems: StoreCatalogItem[] = []
    const activeSources: Array<'dlsite' | 'steam' | 'vndb'> = []
    if (dlsiteRaw.length > 0) activeSources.push('dlsite')
    if (steamRes.items.length > 0) activeSources.push('steam')

    // Interleave DLsite & Steam store-first discoveries so both storefronts shine near the top
    const maxStoreLen = Math.max(dlsiteRaw.length, steamRes.items.length)
    for (let i = 0; i < maxStoreLen; i++) {
      if (i < dlsiteRaw.length) storeFirstItems.push(dlsiteRaw[i])
      if (i < steamRes.items.length) storeFirstItems.push(steamRes.items[i])
    }

    // 2. ENRICH STORE-FIRST ITEMS WITH VNDB (single batched reverse lookup by DLsite ID & Steam AppID)
    //    AND only run VNDB catalog fill when Store-First didn't already fill the page (e.g., ISP-blocked DLsite or niche store filter).
    const needVndbFill = storeFilter !== 'all' || storeFirstItems.length < limit
    const [enrichedStoreItems, vndbPage] = await Promise.all([
      storeFirstItems.length > 0
        ? this.enrichStoreItemsWithVndb(storeFirstItems.slice(0, limit), allowAdult)
        : Promise.resolve([]),
      needVndbFill
        ? this.queryVndbCatalog(mode, searchText, Math.min(limit, 30), page).catch(() => ({
            results: [],
            more: false
          }))
        : Promise.resolve({ results: [], more: false })
    ])

    const vndbItems: StoreCatalogItem[] = []
    if (vndbPage.results.length > 0) {
      activeSources.push('vndb')
      const vnIds = vndbPage.results.map((vn) => vn.id)
      const offersByVn = await this.fetchOffersForVnIds(vnIds, allowAdult)

      for (const vn of vndbPage.results) {
        const offers = offersByVn.get(vn.id) ?? []
        const releaseMinAges = offers
          .map((o) => o.minAge)
          .filter((age): age is number => typeof age === 'number')
        const contentRating = strictest(vn.contentRating, ratingFromMinAge(releaseMinAges))
        if (contentRating === 'restricted' && !allowAdult) continue

        const filteredOffers =
          storeFilter === 'all'
            ? offers
            : offers.filter((offer) => offer.storeId === storeFilter)
        if (storeFilter !== 'all' && filteredOffers.length === 0) continue

        const dlsiteOffer = offers.find((o) => o.storeId === 'dlsite') ?? null
        vndbItems.push({
          id: vn.id,
          vndbId: vn.id,
          dlsiteId: dlsiteOffer ? normalizeDlsiteWorkId(dlsiteOffer.externalId) : null,
          title: vn.title,
          originalTitle: vn.originalTitle,
          developer: vn.developer,
          releaseDate: vn.releaseDate,
          coverUrl: vn.coverSafe || allowAdult ? vn.coverUrl : null,
          description: vn.description,
          rating: vn.rating,
          contentRating,
          languages: vn.languages,
          tags: vn.tags,
          offers: storeFilter === 'all' ? offers : filteredOffers
        })
      }
    }

    // 4. MERGE & DEDUPLICATE (store-first results prioritized, merging overlapping VNDB/DLsite/Steam cards)
    const merged: StoreCatalogItem[] = []
    const indexByVndb = new Map<string, number>()
    const indexByDlsite = new Map<string, number>()
    const indexBySteam = new Map<string, number>()
    const indexByTitle = new Map<string, number>()

    const upsertMerged = (incoming: StoreCatalogItem): void => {
      const steamId = incoming.offers.find((o) => o.storeId === 'steam')?.externalId ?? null
      const normTitle = normalizeComparableTitle(incoming.title)
      const existingIdx =
        (incoming.vndbId ? indexByVndb.get(incoming.vndbId) : undefined) ??
        (incoming.dlsiteId ? indexByDlsite.get(incoming.dlsiteId) : undefined) ??
        (steamId ? indexBySteam.get(steamId) : undefined) ??
        (normTitle ? indexByTitle.get(normTitle) : undefined)

      if (existingIdx !== undefined) {
        const current = merged[existingIdx]
        const offerMap = new Map<string, StoreOffer>()
        for (const o of current.offers) offerMap.set(`${o.storeId}:${o.externalId}`, o)
        for (const o of incoming.offers) {
          const key = `${o.storeId}:${o.externalId}`
          const prev = offerMap.get(key)
          if (!prev) {
            offerMap.set(key, o)
          } else if (!prev.price && o.price) {
            offerMap.set(key, { ...prev, price: o.price })
          }
        }
        merged[existingIdx] = {
          ...current,
          vndbId: current.vndbId ?? incoming.vndbId,
          dlsiteId: current.dlsiteId ?? incoming.dlsiteId,
          originalTitle: current.originalTitle ?? incoming.originalTitle,
          developer: current.developer ?? incoming.developer,
          releaseDate: current.releaseDate ?? incoming.releaseDate,
          coverUrl: current.coverUrl ?? incoming.coverUrl,
          fallbackCoverUrl: current.fallbackCoverUrl ?? incoming.fallbackCoverUrl,
          description: current.description ?? incoming.description,
          rating: current.rating ?? incoming.rating,
          contentRating: strictest(current.contentRating, incoming.contentRating),
          tags: current.tags.length > 1 ? current.tags : incoming.tags,
          offers: Array.from(offerMap.values())
        }
        if (merged[existingIdx].vndbId) indexByVndb.set(merged[existingIdx].vndbId!, existingIdx)
        if (merged[existingIdx].dlsiteId) indexByDlsite.set(merged[existingIdx].dlsiteId!, existingIdx)
        if (steamId) indexBySteam.set(steamId, existingIdx)
        return
      }

      const idx = merged.length
      merged.push(incoming)
      if (incoming.vndbId) indexByVndb.set(incoming.vndbId, idx)
      if (incoming.dlsiteId) indexByDlsite.set(incoming.dlsiteId, idx)
      if (steamId) indexBySteam.set(steamId, idx)
      if (normTitle) indexByTitle.set(normTitle, idx)
    }

    for (const item of enrichedStoreItems) upsertMerged(item)
    for (const item of vndbItems) upsertMerged(item)

    const items = merged.slice(0, limit)
    const hasMore =
      page < 20 &&
      (dlsiteRaw.length >= 15 ||
        steamRes.totalCount > page * 24 ||
        vndbPage.more ||
        items.length >= Math.min(limit, 24))

    this.deps.cache.set(cacheKey, { items, hasMore, sources: activeSources })
    const enriched = await this.enrichCatalogPrices(items, { allowAdult })
    return {
      items: enriched,
      fetchedAt: new Date().toISOString(),
      source: activeSources.length > 1 ? 'mixed' : (activeSources[0] ?? 'vndb'),
      page,
      hasMore,
      sources: activeSources
    }
  }

  /**
   * Reverse-enriches items discovered directly from DLsite or Steam by querying VNDB `/release`
   * using `extlink` filters (`["dlsite", workId]` / `["steam", appId]`) to attach VNDB IDs,
   * ratings, developers, descriptions, tags, and sibling storefront links.
   */
  private async enrichStoreItemsWithVndb(
    items: readonly StoreCatalogItem[],
    allowAdult: boolean
  ): Promise<StoreCatalogItem[]> {
    const extFilters: unknown[] = []
    for (const item of items) {
      if (item.dlsiteId) {
        extFilters.push(['extlink', '=', ['dlsite', item.dlsiteId]])
      }
      const steamOffer = item.offers.find((o) => o.storeId === 'steam')
      if (steamOffer && /^\d{1,10}$/.test(steamOffer.externalId)) {
        extFilters.push(['extlink', '=', ['steam', steamOffer.externalId]])
      }
    }

    if (extFilters.length === 0) return [...items]

    const batchedFilters = extFilters.slice(0, 30)
    const releaseFilter =
      batchedFilters.length === 1 ? batchedFilters[0] : ['or', ...batchedFilters]

    const payload = await this.vndbPost('/release', {
      filters: releaseFilter,
      fields:
        'id, minage, extlinks{name,id,url}, ' +
        'vns{id,title,alttitle,released,rating,description,developers{name},image{url,thumbnail,sexual,violence},tags{name,category,rating,spoiler}}',
      results: 100
    }).catch(() => null)

    if (!isRecord(payload) || !Array.isArray(payload.results)) return [...items]

    const vnByDlsite = new Map<string, { vn: Record<string, unknown>; minAge: number | null }>()
    const vnBySteam = new Map<string, { vn: Record<string, unknown>; minAge: number | null }>()

    for (const rel of payload.results) {
      if (!isRecord(rel)) continue
      const vns = Array.isArray(rel.vns) ? rel.vns.filter(isRecord) : []
      const primaryVn = vns[0]
      if (!primaryVn || !str(primaryVn.id)) continue
      const relMinAge = num(rel.minage)

      const links = Array.isArray(rel.extlinks) ? rel.extlinks.filter(isRecord) : []
      for (const link of links) {
        const site = (str(link.name) ?? '').toLowerCase()
        const rawId = str(link.id) ?? (num(link.id) !== null ? String(link.id) : null)
        if (site === 'dlsite' && rawId) {
          const norm = normalizeDlsiteWorkId(rawId)
          if (norm) vnByDlsite.set(norm, { vn: primaryVn, minAge: relMinAge })
        } else if (site === 'steam' && rawId) {
          vnBySteam.set(rawId, { vn: primaryVn, minAge: relMinAge })
        }
      }
    }

    // Skip the extra 2nd `/release` round-trip per browse page: the detail modal lazily loads
    // sibling storefronts via `getOffersForVn(item.vndbId)` when opened.
    const enriched: StoreCatalogItem[] = []
    for (const item of items) {
      const steamId = item.offers.find((o) => o.storeId === 'steam')?.externalId ?? null
      const match =
        (item.dlsiteId ? vnByDlsite.get(item.dlsiteId) : undefined) ??
        (steamId ? vnBySteam.get(steamId) : undefined)
      if (!match) {
        if (allowAdult || item.contentRating !== 'restricted') enriched.push(item)
        continue
      }
      const { vn, minAge } = match

      const vndbId = str(vn.id)
      const devs = Array.isArray(vn.developers) ? vn.developers.filter(isRecord) : []
      const devName = devs[0] ? str(devs[0].name) : null
      const rawTags = Array.isArray(vn.tags) ? vn.tags.filter(isRecord) : []
      const allTags = rawTags
        .map((t) => ({
          name: str(t.name) ?? '',
          category: str(t.category) ?? 'cont',
          rating: num(t.rating) ?? 0,
          spoiler: num(t.spoiler) ?? 0
        }))
        .filter((t) => t.name !== '')
      const parsedTags = allTags
        .filter((t) => t.spoiler === 0 && t.category !== 'ero' && t.rating >= 1.5)
        .sort((a, b) => b.rating - a.rating)
        .slice(0, 6)
        .map((t) => t.name)

      const img = isRecord(vn.image) ? vn.image : null
      const imageFlags = img
        ? { sexual: num(img.sexual) ?? 0, violence: num(img.violence) ?? 0 }
        : null
      const vndbRating = strictest(
        ratingFromSignals(imageFlags, allTags),
        minAge !== null ? ratingFromMinAge([minAge]) : 'unrated'
      )
      const mergedRating = strictest(item.contentRating, vndbRating)
      if (mergedRating === 'restricted' && !allowAdult) continue

      const imgUrl = img ? (str(img.thumbnail) ?? str(img.url)) : null
      const safeVndbCover =
        imgUrl &&
        isVndbImageUrl(imgUrl) &&
        (allowAdult || isImageSafe({ sexual: num(img?.sexual) ?? 0, violence: num(img?.violence) ?? 0 }))
          ? imgUrl
          : null

      enriched.push({
        ...item,
        vndbId: vndbId ?? item.vndbId,
        originalTitle: str(vn.alttitle) ?? item.originalTitle,
        developer: item.developer ?? devName,
        releaseDate: item.releaseDate ?? str(vn.released),
        coverUrl: item.coverUrl ?? safeVndbCover,
        description: cleanVndbDescription(str(vn.description)) ?? item.description,
        rating: item.rating ?? (num(vn.rating) !== null ? Math.round(num(vn.rating)!) : null),
        contentRating: mergedRating,
        tags: parsedTags.length > 0 ? parsedTags : item.tags
      })
    }
    return enriched
  }

  private async vndbPost(path: string, body: Record<string, unknown>): Promise<unknown> {
    const isTest = Boolean(process.env['VITEST']) || process.env['NODE_ENV'] === 'test'
    return this.deps.scheduler.run(async () => {
      const res = await this.deps.fetcher(`${VNDB_API}${path}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': this.deps.userAgent
        },
        body: JSON.stringify(body),
        ...(isTest ? {} : { signal: AbortSignal.timeout(15_000) })
      })
      if (res.status === 429) {
        throw new UserFacingError('VNDB rate limit reached — please wait a moment and try again.')
      }
      if (!res.ok) {
        throw new UserFacingError(`Store catalog request failed (${res.status}).`)
      }
      return res.json()
    })
  }

  private async resolveVndbTagIds(tagNames: readonly string[]): Promise<string[]> {
    const ids: string[] = []
    const uncached: string[] = []

    for (const name of tagNames) {
      const clean = name.trim()
      if (!clean) continue
      const key = `vndb:tagid:v1:${clean.toLowerCase()}`
      const cached = this.deps.cache.get<{ id: string | null }>(key, TAG_LOOKUP_TTL_MS)
      if (cached !== null) {
        if (cached.id && !ids.includes(cached.id)) ids.push(cached.id)
      } else {
        uncached.push(clean)
      }
    }

    if (uncached.length === 0) return ids

    const filter =
      uncached.length === 1
        ? ['name', '=', uncached[0]]
        : ['or', ...uncached.map((name) => ['name', '=', name])]

    const payload = await this.vndbPost('/tag', {
      filters: filter,
      fields: 'id, name',
      results: uncached.length
    }).catch(() => null)

    const foundByLower = new Map<string, string>()
    if (isRecord(payload) && Array.isArray(payload.results)) {
      for (const row of payload.results) {
        if (!isRecord(row)) continue
        const id = str(row.id)
        const name = str(row.name)
        if (id && name) foundByLower.set(name.toLowerCase(), id)
      }
    }

    for (const name of uncached) {
      const matchedId = foundByLower.get(name.toLowerCase()) ?? null
      this.deps.cache.set(`vndb:tagid:v1:${name.toLowerCase()}`, { id: matchedId })
      if (matchedId && !ids.includes(matchedId)) ids.push(matchedId)
    }

    return ids
  }

  private pickBestBannerScreenshot(
    screenshotsRaw: unknown,
    allowAdult: boolean
  ): string | null {
    if (!Array.isArray(screenshotsRaw)) return null
    let bestUrl: string | null = null
    let bestScore = -1

    for (const s of screenshotsRaw) {
      if (!isRecord(s)) continue
      const url = str(s.url)
      if (!url || !isVndbImageUrl(url)) continue
      const sexual = num(s.sexual) ?? 0
      const violence = num(s.violence) ?? 0
      const safe = allowAdult
        ? sexual < ADULT_BACKGROUND_LIMITS.sexual && violence < ADULT_BACKGROUND_LIMITS.violence
        : isImageSafe({ sexual, violence })
      if (!safe) continue

      const dims = Array.isArray(s.dims) ? s.dims : []
      const w = num(dims[0]) ?? 0
      const h = num(dims[1]) ?? 0
      if (w > 0 && h > 0 && w <= h) continue // Skip portrait screenshots for widescreen hero banner

      const aspect = w > 0 && h > 0 ? w / h : 1.77
      const score = (w >= 1200 ? 3 : w >= 800 ? 2 : 1) + (aspect >= 1.45 && aspect <= 2.1 ? 2 : 0) - sexual * 2
      if (score > bestScore) {
        bestScore = score
        bestUrl = url
      }
    }
    return bestUrl
  }

  private async queryVndbCandidates(
    filters: unknown[],
    sort: string,
    reverse: boolean,
    results: number,
    allowAdult: boolean
  ): Promise<RecommendationCandidate[]> {
    const payload = await this.vndbPost('/vn', {
      filters,
      fields:
        'id, title, alttitle, released, languages, rating, votecount, description, ' +
        'developers{name}, image{url,thumbnail,sexual,violence}, ' +
        'screenshots{url,sexual,violence,dims}, tags{name,category,rating,spoiler}',
      sort,
      reverse,
      results
    })

    if (!isRecord(payload) || !Array.isArray(payload.results)) return []

    const parsed: RecommendationCandidate[] = []
    for (const row of payload.results) {
      if (!isRecord(row)) continue
      const id = str(row.id)
      const title = str(row.title)
      if (!id || !title || !VNDB_ID.test(id)) continue

      const img = isRecord(row.image) ? row.image : null
      const imgUrl = img ? (str(img.url) ?? str(img.thumbnail)) : null
      const coverUrl = imgUrl && isVndbImageUrl(imgUrl) ? imgUrl : null
      const imageFlags = img
        ? { sexual: num(img.sexual) ?? 0, violence: num(img.violence) ?? 0 }
        : null
      const coverSafe = imageFlags ? isImageSafe(imageFlags) : true

      const rawTags = Array.isArray(row.tags) ? row.tags : []
      const parsedTags = rawTags
        .filter(isRecord)
        .map((t) => ({
          name: str(t.name) ?? '',
          category: str(t.category) ?? 'cont',
          rating: num(t.rating) ?? 0,
          spoiler: num(t.spoiler) ?? 0
        }))
        .filter((t) => t.name !== '')

      const contentRating = ratingFromSignals(imageFlags, parsedTags)
      const displayTags = parsedTags
        .filter((t) => t.spoiler === 0 && t.category !== 'ero' && t.rating >= 1.2)
        .sort((a, b) => b.rating - a.rating)
        .slice(0, 12)
        .map((t) => ({ name: t.name, rating: t.rating, category: t.category }))

      const devs = Array.isArray(row.developers) ? row.developers : []
      const firstDev = devs.find(isRecord)
      const developer = firstDev ? str(firstDev.name) : null
      const languages = Array.isArray(row.languages)
        ? row.languages.filter((l): l is string => typeof l === 'string').slice(0, 8)
        : []

      const bannerUrl = this.pickBestBannerScreenshot(row.screenshots, allowAdult)

      parsed.push({
        id,
        title,
        originalTitle: str(row.alttitle),
        developer,
        releaseDate: str(row.released),
        coverUrl,
        coverSafe,
        bannerUrl,
        description: cleanVndbDescription(str(row.description)),
        rating: num(row.rating) !== null ? Math.round(num(row.rating)!) : null,
        votecount: num(row.votecount) ?? 0,
        contentRating,
        languages,
        tags: displayTags
      })
    }

    return parsed
  }

  private async queryVndbCatalog(
    mode: StoreBrowseQuery['mode'],
    searchText: string,
    results: number,
    page = 1
  ): Promise<{
    results: Array<{
      id: string
      title: string
      originalTitle: string | null
      developer: string | null
      releaseDate: string | null
      coverUrl: string | null
      coverSafe: boolean
      description: string | null
      rating: number | null
      contentRating: ContentRating
      languages: string[]
      tags: string[]
    }>
    more: boolean
  }> {
    const today = new Date().toISOString().slice(0, 10)
    let filters: unknown[]
    let sort = 'votecount'
    let reverse = true

    if (mode === 'search' && searchText) {
      filters = ['search', '=', searchText]
      sort = 'searchrank'
      reverse = false
    } else if (mode === 'top-rated') {
      filters = ['votecount', '>=', 150]
      sort = 'rating'
      reverse = true
    } else if (mode === 'new-releases') {
      filters = ['and', ['released', '<=', today], ['released', '>=', '2023-01-01'], ['votecount', '>=', 5]]
      sort = 'released'
      reverse = true
    } else {
      // trending / popular
      filters = ['votecount', '>=', 50]
      sort = 'votecount'
      reverse = true
    }

    const payload = await this.vndbPost('/vn', {
      filters,
      fields:
        'id, title, alttitle, released, languages, rating, description, ' +
        'developers{name}, image{url,thumbnail,sexual,violence}, tags{name,category,rating,spoiler}',
      sort,
      reverse,
      page,
      results
    })

    if (!isRecord(payload) || !Array.isArray(payload.results)) return { results: [], more: false }
    const more = Boolean(payload.more)

    const parsed: Array<{
      id: string
      title: string
      originalTitle: string | null
      developer: string | null
      releaseDate: string | null
      coverUrl: string | null
      coverSafe: boolean
      description: string | null
      rating: number | null
      contentRating: ContentRating
      languages: string[]
      tags: string[]
    }> = []

    for (const row of payload.results) {
      if (!isRecord(row)) continue
      const id = str(row.id)
      const title = str(row.title)
      if (!id || !title || !VNDB_ID.test(id)) continue

      const img = isRecord(row.image) ? row.image : null
      const imgUrl = img ? (str(img.thumbnail) ?? str(img.url)) : null
      const coverUrl = imgUrl && isVndbImageUrl(imgUrl) ? imgUrl : null
      const imageFlags = img
        ? { sexual: num(img.sexual) ?? 0, violence: num(img.violence) ?? 0 }
        : null
      const coverSafe = imageFlags ? isImageSafe(imageFlags) : true

      const rawTags = Array.isArray(row.tags) ? row.tags : []
      const parsedTags = rawTags
        .filter(isRecord)
        .map((t) => ({
          name: str(t.name) ?? '',
          category: str(t.category) ?? 'cont',
          rating: num(t.rating) ?? 0,
          spoiler: num(t.spoiler) ?? 0
        }))
        .filter((t) => t.name !== '')

      const contentRating = ratingFromSignals(imageFlags, parsedTags)
      const displayTags = parsedTags
        .filter((t) => t.spoiler === 0 && t.category !== 'ero' && t.rating >= 1.5)
        .sort((a, b) => b.rating - a.rating)
        .slice(0, 6)
        .map((t) => t.name)

      const devs = Array.isArray(row.developers) ? row.developers : []
      const firstDev = devs.find(isRecord)
      const developer = firstDev ? str(firstDev.name) : null
      const languages = Array.isArray(row.languages)
        ? row.languages.filter((l): l is string => typeof l === 'string').slice(0, 8)
        : []

      parsed.push({
        id,
        title,
        originalTitle: str(row.alttitle),
        developer,
        releaseDate: str(row.released),
        coverUrl,
        coverSafe,
        description: cleanVndbDescription(str(row.description)),
        rating: num(row.rating) !== null ? Math.round(num(row.rating)!) : null,
        contentRating,
        languages,
        tags: displayTags
      })
    }

    return { results: parsed, more }
  }

  private async fetchOffersForVnIds(
    vnIds: readonly string[],
    allowAdult: boolean
  ): Promise<Map<string, StoreOffer[]>> {
    const out = new Map<string, StoreOffer[]>()
    if (vnIds.length === 0) return out

    const vnFilter =
      vnIds.length === 1
        ? ['vn', '=', ['id', '=', vnIds[0]]]
        : ['or', ...vnIds.map((id) => ['vn', '=', ['id', '=', id]])]

    const payload = await this.vndbPost('/release', {
      filters: ['and', vnFilter, ['official', '=', 1]],
      fields: 'id, title, minage, languages{lang}, extlinks{url,label,name,id}, vns{id,rtype}',
      results: 100
    }).catch(() => null)

    if (!isRecord(payload) || !Array.isArray(payload.results)) return out

    // Deduplicate per (vnId, storeId, externalId/url)
    const seen = new Set<string>()

    for (const rel of payload.results) {
      if (!isRecord(rel)) continue
      const minAge = num(rel.minage)
      if (!allowAdult && minAge !== null && minAge >= 18) continue

      const relTitle = str(rel.title) ?? ''
      const relLangs = Array.isArray(rel.languages)
        ? rel.languages
            .filter(isRecord)
            .map((l) => str(l.lang))
            .filter((l): l is string => Boolean(l))
        : []
      const relVns = Array.isArray(rel.vns) ? rel.vns.filter(isRecord) : []
      const extlinks = Array.isArray(rel.extlinks) ? rel.extlinks.filter(isRecord) : []
      if (extlinks.length === 0 || relVns.length === 0) continue

      for (const link of extlinks) {
        const rawUrl = str(link.url)
        if (!rawUrl) continue

        let safeUrl: string
        try {
          safeUrl = validateAllowedStoreUrl(rawUrl)
        } catch {
          continue
        }

        const siteKey = (str(link.name) ?? '').toLowerCase()
        const storeId = VNDB_SITE_TO_STORE[siteKey] ?? mapHostToStoreId(safeUrl)
        if (!storeId) continue

        const storeDef = STORE_BY_ID[storeId]
        if (!storeDef) continue
        if (storeDef.adultOnly && !allowAdult) continue

        const rawExtId = str(link.id) ?? (num(link.id) !== null ? String(link.id) : null)
        let externalId = rawExtId ?? safeUrl
        let siteCategory: string | null = null

        if (storeId === 'dlsite') {
          const workId = normalizeDlsiteWorkId(rawExtId ?? safeUrl)
          if (!workId) continue
          externalId = workId
          const siteMatch = /dlsite\.com\/([a-z]+)\//i.exec(safeUrl)
          siteCategory = siteMatch?.[1]?.toLowerCase() ?? (allowAdult ? 'maniax' : 'home')
          if (
            !allowAdult &&
            (siteCategory === 'maniax' ||
              siteCategory === 'pro' ||
              siteCategory === 'books' ||
              siteCategory === 'girls' ||
              siteCategory === 'bl')
          ) {
            continue
          }
          safeUrl = dlsiteProductUrl(workId, siteCategory)
        } else if (storeId === 'steam') {
          const steamAppId = extractSteamAppId(safeUrl, rawExtId)
          if (steamAppId) externalId = steamAppId
        }

        for (const vnRef of relVns) {
          const vnId = str(vnRef.id)
          if (!vnId || !vnIds.includes(vnId)) continue
          const dedupeKey = `${vnId}:${storeId}:${externalId}`
          if (seen.has(dedupeKey)) continue
          seen.add(dedupeKey)

          const offer: StoreOffer = {
            storeId,
            storeName: storeDef.name,
            url: safeUrl,
            externalId,
            title: relTitle || storeDef.name,
            languages: relLangs,
            minAge,
            price: null,
            siteCategory
          }
          const list = out.get(vnId) ?? []
          list.push(offer)
          out.set(vnId, list)
        }
      }
    }

    // Sort offers per VN so stores with live pricing (Steam & DLsite) appear first
    for (const [vnId, list] of out.entries()) {
      list.sort((a, b) => {
        const order = (id: StoreId) =>
          id === 'steam' ? 0 : id === 'dlsite' ? 1 : id === 'jastusa' ? 2 : id === 'mangagamer' ? 3 : 4
        return order(a.storeId) - order(b.storeId)
      })
      out.set(vnId, list.slice(0, 8))
    }

    return out
  }

  private async fetchSteamLivePrices(appIds: readonly string[]): Promise<Map<string, StorePrice>> {
    const out = new Map<string, StorePrice>()
    const uncached: string[] = []

    for (const id of appIds) {
      if (!/^\d{1,10}$/.test(id) || out.has(id)) continue
      const cached = this.deps.cache.get<{ found: boolean; price: StorePrice | null }>(
        `steam:price:v1:${id}`,
        STEAM_PRICE_TTL_MS
      )
      if (cached !== null) {
        if (cached.price) out.set(id, cached.price)
      } else if (!uncached.includes(id)) {
        uncached.push(id)
      }
    }

    if (uncached.length === 0) return out

    const batch = uncached.slice(0, 20)
    const url = `${STEAM_APPDETAILS_URL}?appids=${encodeURIComponent(batch.join(','))}&filters=price_overview&cc=us`
    const isTest = Boolean(process.env['VITEST']) || process.env['NODE_ENV'] === 'test'

    try {
      const controller = new AbortController()
      let timer: ReturnType<typeof setTimeout> | undefined
      const fetchPromise = this.deps.fetcher(url, {
        method: 'GET',
        headers: { Accept: 'application/json', 'User-Agent': this.deps.userAgent },
        ...(isTest ? {} : { signal: controller.signal })
      })
      const res = isTest
        ? await fetchPromise
        : await Promise.race([
            fetchPromise,
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => {
                controller.abort()
                reject(new Error('Steam store price timeout'))
              }, 5_000)
            })
          ])
      if (timer) clearTimeout(timer)
      if (!res.ok) return out

      const data = await res.json().catch(() => null)
      if (!isRecord(data)) return out

      for (const appId of batch) {
        const entry = data[appId]
        if (!isRecord(entry) || entry.success !== true || !isRecord(entry.data)) {
          this.deps.cache.set(`steam:price:v1:${appId}`, { found: false, price: null })
          continue
        }
        const po = entry.data.price_overview
        if (!isRecord(po)) {
          this.deps.cache.set(`steam:price:v1:${appId}`, { found: false, price: null })
          continue
        }
        const finalCents = num(po.final)
        const initialCents = num(po.initial)
        const discount = num(po.discount_percent) ?? 0
        const formatted = str(po.final_formatted)
        if (finalCents === null || !formatted) continue

        const price: StorePrice = {
          currency: str(po.currency) ?? 'USD',
          current: finalCents / 100,
          original: discount > 0 && initialCents !== null ? initialCents / 100 : null,
          discountPercent: discount,
          formatted,
          originalFormatted: discount > 0 ? str(po.initial_formatted) : null,
          onSale: discount > 0
        }
        this.deps.cache.set(`steam:price:v1:${appId}`, { found: true, price })
        out.set(appId, price)
      }
    } catch {
      // Price enrichment is best-effort
    }

    return out
  }

  private async enrichOffersWithLivePrices(
    offers: readonly StoreOffer[],
    options: { allowAdult: boolean }
  ): Promise<StoreOffer[]> {
    const steamIds: string[] = []
    const dlsiteIds: string[] = []
    for (const offer of offers) {
      if (offer.storeId === 'steam' && /^\d{1,10}$/.test(offer.externalId)) {
        steamIds.push(offer.externalId)
      } else if (offer.storeId === 'dlsite') {
        dlsiteIds.push(offer.externalId)
      }
    }

    const [steamPrices, dlsitePrices] = await Promise.all([
      steamIds.length > 0 ? this.fetchSteamLivePrices(steamIds) : Promise.resolve(new Map<string, StorePrice>()),
      dlsiteIds.length > 0 ? this.dlsite.getLivePrices(dlsiteIds, options) : Promise.resolve(new Map())
    ])

    return offers.map((offer) => {
      if (offer.storeId === 'steam') {
        const price = steamPrices.get(offer.externalId) ?? offer.price
        return price ? { ...offer, price } : offer
      }
      if (offer.storeId === 'dlsite') {
        const dl = dlsitePrices.get(offer.externalId)
        const price = dl?.price ?? offer.price
        return price ? { ...offer, price } : offer
      }
      return offer
    })
  }

  private async enrichCatalogPrices(
    items: readonly StoreCatalogItem[],
    options: { allowAdult: boolean }
  ): Promise<StoreCatalogItem[]> {
    const allOffers = items.flatMap((i) => i.offers)
    if (allOffers.length === 0) return [...items]

    const steamIds: string[] = []
    const dlsiteIds: string[] = []
    for (const offer of allOffers) {
      // Skip offers that already have live prices from Steam search or DLsite info/ajax
      if (offer.price !== null) continue
      if (offer.storeId === 'steam' && /^\d{1,10}$/.test(offer.externalId) && !steamIds.includes(offer.externalId)) {
        steamIds.push(offer.externalId)
      } else if (offer.storeId === 'dlsite' && !dlsiteIds.includes(offer.externalId)) {
        dlsiteIds.push(offer.externalId)
      }
    }

    if (steamIds.length === 0 && dlsiteIds.length === 0) {
      return [...items]
    }

    const [steamPrices, dlsitePrices] = await Promise.all([
      steamIds.length > 0 ? this.fetchSteamLivePrices(steamIds) : Promise.resolve(new Map<string, StorePrice>()),
      dlsiteIds.length > 0 ? this.dlsite.getLivePrices(dlsiteIds, options) : Promise.resolve(new Map())
    ])

    return items.map((item) => ({
      ...item,
      offers: item.offers.map((offer) => {
        if (offer.storeId === 'steam') {
          const price = steamPrices.get(offer.externalId) ?? offer.price
          return price ? { ...offer, price } : offer
        }
        if (offer.storeId === 'dlsite') {
          const dl = dlsitePrices.get(offer.externalId)
          const price = dl?.price ?? offer.price
          return price ? { ...offer, price } : offer
        }
        return offer
      })
    }))
  }
}
