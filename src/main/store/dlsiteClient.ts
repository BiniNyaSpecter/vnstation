import { DLSITE_WORK_ID_REGEX, type StoreBrowseMode, type StoreCatalogItem, type StoreOffer, type StorePrice } from '@shared/store'
import type { ContentRating } from '@shared/types'
import type { MetadataCache } from '../db/metadataCache'
import type { Fetcher } from '../metadata/http'

const DLSITE_BASE = 'https://www.dlsite.com'
const PRODUCT_TTL_MS = 12 * 60 * 60_000
const LISTING_TTL_MS = 15 * 60_000
const PRICE_TTL_MS = 30 * 60_000

const HTML_ENTITIES: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&apos;': "'",
  '&nbsp;': ' '
}

function decodeHtml(raw: string): string {
  return raw
    .replace(/&(?:amp|lt|gt|quot|#39|apos|nbsp);/g, (m) => HTML_ENTITIES[m] ?? m)
    .replace(/&#(\d+);/g, (_m, dec) => {
      const cp = Number(dec)
      return Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : ''
    })
    .replace(/\s+/g, ' ')
    .trim()
}

const RESTRICTED_DLSITE_SITES = new Set(['maniax', 'pro', 'books', 'girls', 'bl'])
const MAX_HTML_BYTES = 2 * 1024 * 1024

export interface ScrapedDlsiteEntry {
  workId: string
  siteCategory: string
  title: string | null
  makerName: string | null
  coverUrl: string | null
  fallbackCoverUrl: string | null
  rank: number | null
}

function upgradeDlsiteThumbToFull(url: string): string {
  // DLsite ranking thumbnails look like:
  // https://img.dlsite.jp/resize/images2/work/doujin/RJ01500000/RJ01499436_img_main_240x240.jpg
  // Upgrade to the full-resolution modpub main cover (560x420) when recognized.
  return url.replace(
    /\/resize\/(images2\/[^"']+?)_\d+x\d+\.(jpg|jpeg|png|webp)$/i,
    '/modpub/$1.$2'
  )
}

/**
 * Parses DLsite ranking (`/{site}/ranking/...`) and FSR search (`/{site}/fsr/...`) HTML pages
 * to extract work IDs (`RJ`/`VJ`/`BJ`), titles, circles/makers, cover thumbnails, and rank order.
 */
export function parseDlsiteListingHtml(
  html: string,
  defaultSite: string,
  maxItems = 100
): ScrapedDlsiteEntry[] {
  if (!html) return []
  const results: ScrapedDlsiteEntry[] = []
  const seen = new Set<string>()

  // Match each DLsite product card/row block around product_id/XX000000.html
  const idRegex = /https?:\/\/www\.dlsite\.com\/([a-z]+)\/work\/=\/product_id\/([RVB]J\d{6,8})\.html|\/([a-z]+)\/work\/=\/product_id\/([RVB]J\d{6,8})\.html/gi
  let match: RegExpExecArray | null

  while ((match = idRegex.exec(html)) !== null) {
    if (results.length >= maxItems) break
    const siteCategory = (match[1] ?? match[3] ?? defaultSite).toLowerCase()
    const workId = (match[2] ?? match[4] ?? '').toUpperCase()
    if (!workId || seen.has(workId)) continue
    seen.add(workId)

    // Inspect a local window around the matched product URL for title, maker, and cover image
    const start = Math.max(0, match.index - 450)
    const end = Math.min(html.length, match.index + 2000)
    const snippet = html.slice(start, end)

    // Vue thumb components embed `alt="Title [MakerName]"` right next to the link
    const altMatch = /\balt="([^"]{2,220})"/i.exec(snippet)
    const decodedAlt = altMatch?.[1] ? decodeHtml(altMatch[1]) : null
    let altTitle: string | null = null
    let altMaker: string | null = null
    if (decodedAlt) {
      const bracketMatch = /^(.+?)\s+\[([^\]]{1,100})\]$/.exec(decodedAlt)
      if (bracketMatch) {
        altTitle = bracketMatch[1].trim()
        altMaker = bracketMatch[2].trim()
      } else {
        altTitle = decodedAlt
      }
    }

    const titleMatch =
      /class="[^"]*work_name[^"]*"[\s\S]{0,220}?title="([^"]+)"/i.exec(snippet) ??
      /title="([^"]{2,160})"[^>]*href="[^"]*product_id\/[RVB]J\d{6,8}/i.exec(snippet) ??
      /href="[^"]*product_id\/[RVB]J\d{6,8}\.html"[^>]*title="([^"]{2,160})"/i.exec(snippet) ??
      /class="[^"]*work_name[^"]*"[\s\S]{0,220}?<a[^>]*>([^<]{2,160})<\/a>/i.exec(snippet)

    const makerMatch =
      /class="[^"]*maker_name[^"]*"[\s\S]{0,220}?<a[^>]*>([^<]{1,100})<\/a>/i.exec(snippet)

    // DLsite uses Vue `:thumb-candidates="['//img.dlsite.jp/...', ...]"` on both ranking and FSR pages,
    // as well as `:src="... '//img.dlsite.jp/...'"` and classic `data-src`/`src` attributes.
    const thumbCandidatesMatch = /:thumb-candidates="\[([^\]]+)\]"/i.exec(snippet)
    let rawThumbUrl: string | null = null
    if (thumbCandidatesMatch?.[1]) {
      const candidateUrls = Array.from(
        thumbCandidatesMatch[1].matchAll(/['"]((?:https?:)?\/\/img\.dlsite\.jp\/[^'"]+)['"]/gi)
      ).map((m) => m[1])
      rawThumbUrl =
        candidateUrls.find((u) => /\.jpe?g$/i.test(u)) ??
        candidateUrls[0] ??
        null
    }
    if (!rawThumbUrl) {
      const imgMatch =
        /(?:data-src|src)="((?:https?:)?\/\/img\.dlsite\.jp\/[^"]+)"/i.exec(snippet) ??
        /['"]((?:https?:)?\/\/img\.dlsite\.jp\/(?:modpub|resize)\/images2\/[^'"\\]+)['"]/i.exec(snippet)
      rawThumbUrl = imgMatch?.[1] ?? null
    }

    const normalizedThumb = rawThumbUrl ? normalizeDlsiteImageUrl(rawThumbUrl) : null
    const upgradedCover = normalizedThumb ? upgradeDlsiteThumbToFull(normalizedThumb) : null

    results.push({
      workId,
      siteCategory,
      title: titleMatch?.[1] ? decodeHtml(titleMatch[1]) : altTitle,
      makerName: makerMatch?.[1] ? decodeHtml(makerMatch[1]) : altMaker,
      coverUrl: upgradedCover,
      fallbackCoverUrl:
        normalizedThumb && normalizedThumb !== upgradedCover ? normalizedThumb : null,
      rank: results.length + 1
    })
  }

  return results
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const str = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() !== '' ? value.trim() : null

const num = (value: unknown): number | null => {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}

/**
 * Extracts and normalizes a DLsite work ID (`RJ...`, `VJ...`, `BJ...`) from either
 * a bare ID or a full DLsite product URL.
 */
export function normalizeDlsiteWorkId(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (DLSITE_WORK_ID_REGEX.test(trimmed)) {
    return trimmed.toUpperCase()
  }
  const urlMatch = /(?:product_id\/|workno=)([RVB]J\d{6,8})/i.exec(trimmed)
  if (urlMatch?.[1]) {
    return urlMatch[1].toUpperCase()
  }
  return null
}

export function normalizeDlsiteImageUrl(raw: unknown): string | null {
  const value = str(raw)
  if (!value) return null
  const normalized = value.startsWith('//') ? `https:${value}` : value
  try {
    const parsed = new URL(normalized)
    if (
      parsed.protocol === 'https:' &&
      (parsed.hostname === 'img.dlsite.jp' || parsed.hostname.endsWith('.dlsite.jp'))
    ) {
      return parsed.toString()
    }
  } catch {
    // ignore invalid URLs
  }
  return null
}

export function formatJpy(amount: number): string {
  return `¥${Math.round(amount).toLocaleString('en-US')}`
}

export function parseDlsitePrice(info: Record<string, unknown>): StorePrice | null {
  const current = num(info.price) ?? num(info.official_price)
  if (current === null || current < 0) return null
  const official = num(info.official_price) ?? num(info.price_without_tax) ?? current
  const rawDiscount = num(info.discount_rate) ?? 0
  const derivedDiscount =
    rawDiscount > 0
      ? Math.round(rawDiscount)
      : official > current && official > 0
        ? Math.round(((official - current) / official) * 100)
        : 0
  const onSale = derivedDiscount > 0 && official > current
  return {
    currency: 'JPY',
    current,
    original: onSale ? official : null,
    discountPercent: onSale ? derivedDiscount : 0,
    formatted: current === 0 ? 'Free' : formatJpy(current),
    originalFormatted: onSale ? formatJpy(official) : null,
    onSale
  }
}

export function dlsiteProductUrl(workId: string, siteCategory: string): string {
  const safeSite = /^(home|maniax|soft|pro|books|comipo|girls|bl)$/.test(siteCategory)
    ? siteCategory
    : 'home'
  return `${DLSITE_BASE}/${safeSite}/work/=/product_id/${encodeURIComponent(workId)}.html`
}

export function candidateDlsiteSites(workId: string, allowAdult: boolean): string[] {
  const upper = workId.toUpperCase()
  if (upper.startsWith('VJ')) {
    return allowAdult ? ['pro', 'soft'] : ['soft']
  }
  if (upper.startsWith('BJ')) {
    return allowAdult ? ['books', 'comipo'] : ['comipo']
  }
  return allowAdult ? ['maniax', 'home'] : ['home']
}

function contentRatingFromAgeCategory(ageCategory: number | null, siteCategory: string): ContentRating {
  if (ageCategory === 3 || RESTRICTED_DLSITE_SITES.has(siteCategory.toLowerCase())) {
    return 'restricted'
  }
  if (ageCategory === 2) return 'mature'
  if (ageCategory === 1) return 'all-ages'
  return 'unrated'
}

/**
 * Native TypeScript DLsite client modeled after `bhrevol/dlsite-async`, using DLsite's
 * public JSON endpoints (`api/=/product.json` and `product/info/ajax`) with SQLite TTL
 * caching and strict age-policy enforcement.
 */
export class DlsiteClient {
  constructor(
    private readonly fetcher: Fetcher,
    private readonly cache: MetadataCache,
    private readonly userAgent: string
  ) {}

  private async fetchJson(url: string, timeoutMs = 6_000): Promise<unknown | null> {
    const isTest = Boolean(process.env['VITEST']) || process.env['NODE_ENV'] === 'test'
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'Accept-Language': 'en-US,en;q=0.9,ja;q=0.8',
      Cookie: 'locale=en-us',
      'User-Agent': this.userAgent
    }

    if (isTest) {
      const res = await this.fetcher(url, { method: 'GET', headers }).catch(() => null)
      if (!res || !res.ok) return null
      return res.json().catch(() => null)
    }

    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const res = await Promise.race([
        this.fetcher(url, { method: 'GET', headers, signal: controller.signal }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            controller.abort()
            reject(new Error('DLsite request timed out.'))
          }, timeoutMs)
        })
      ])
      if (!res.ok) return null
      return await res.json().catch(() => null)
    } catch {
      return null
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  private async fetchText(url: string, allowAdult = false, timeoutMs = 4_000): Promise<string | null> {
    const isTest = Boolean(process.env['VITEST']) || process.env['NODE_ENV'] === 'test'
    const headers: Record<string, string> = {
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9,ja;q=0.8',
      Cookie: allowAdult ? 'locale=en-us; adultchecked=1' : 'locale=en-us',
      'User-Agent': this.userAgent
    }

    if (isTest) {
      const res = await this.fetcher(url, { method: 'GET', headers }).catch(() => null)
      if (!res || !res.ok) return null
      const buf = await res.arrayBuffer().catch(() => null)
      if (!buf || buf.byteLength > MAX_HTML_BYTES) return null
      return new TextDecoder('utf-8').decode(buf)
    }

    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const res = await Promise.race([
        this.fetcher(url, { method: 'GET', headers, signal: controller.signal }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            controller.abort()
            reject(new Error('DLsite page request timed out.'))
          }, timeoutMs)
        })
      ])
      if (!res.ok) return null
      const buf = await res.arrayBuffer().catch(() => null)
      if (!buf || buf.byteLength > MAX_HTML_BYTES) return null
      return new TextDecoder('utf-8').decode(buf)
    } catch {
      return null
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  /**
   * Scrapes DLsite rankings (`ranking/month?category=game`), FSR visual novel listings
   * (`work_type=ADV, NVL, DNV`), and keyword search pages, then enriches live JPY prices
   * & sale discounts in batched `product/info/ajax` calls.
   */
  async browseCatalog(options: {
    mode: StoreBrowseMode
    query?: string
    page: number
    allowAdult: boolean
    limit?: number
  }): Promise<StoreCatalogItem[]> {
    const page = Math.max(1, options.page)
    const limit = Math.min(Math.max(options.limit ?? 30, 6), 45)
    const cleanQuery = (options.query ?? '').replace(/[/\\]+/g, ' ').trim()
    const policy = options.allowAdult ? 'adult' : 'family'
    const cacheKey = `dlsite:browse:v2:${policy}:${options.mode}:${cleanQuery.toLowerCase()}:${page}:${limit}`
    const cached = this.cache.get<StoreCatalogItem[]>(cacheKey, LISTING_TTL_MS)
    if (cached !== null) return cached

    const primarySite = options.allowAdult ? 'maniax' : 'home'
    let scraped: ScrapedDlsiteEntry[] = []

    if (options.mode === 'trending' && !cleanQuery) {
      // Cache the full 100-work monthly game ranking once so pages 1..4 slice straight from SQLite
      // instead of re-downloading ~1 MB of HTML on every page.
      const rankingCacheKey = `dlsite:ranking-pool:v1:${policy}`
      let rankingPool = this.cache.get<ScrapedDlsiteEntry[]>(rankingCacheKey, LISTING_TTL_MS)
      if (rankingPool === null) {
        const html = await this.fetchText(
          `${DLSITE_BASE}/${primarySite}/ranking/month?category=game`,
          options.allowAdult
        )
        rankingPool = html
          ? parseDlsiteListingHtml(html, primarySite, 100).filter(
              (row) => options.allowAdult || !RESTRICTED_DLSITE_SITES.has(row.siteCategory)
            )
          : []
        if (rankingPool.length > 0) {
          this.cache.set(rankingCacheKey, rankingPool)
        }
      }

      const startIdx = (page - 1) * limit
      scraped = rankingPool.slice(startIdx, startIdx + limit)

      // Once the user scrolls past the cached ranking list, seamlessly continue into FSR trending pages
      if (scraped.length < limit) {
        const fsrPage = Math.max(1, page - Math.floor(rankingPool.length / limit))
        const fsrHtml = await this.fetchText(
          `${DLSITE_BASE}/${primarySite}/fsr/=/work_type%5B0%5D/ADV/work_type%5B1%5D/NVL/work_type%5B2%5D/DNV/order/trend/per_page/50/page/${fsrPage}`,
          options.allowAdult
        )
        if (fsrHtml) {
          const seenIds = new Set(scraped.map((s) => s.workId))
          for (const row of parseDlsiteListingHtml(fsrHtml, primarySite, limit + 10)) {
            if (!options.allowAdult && RESTRICTED_DLSITE_SITES.has(row.siteCategory)) {
              continue
            }
            if (!seenIds.has(row.workId)) {
              seenIds.add(row.workId)
              scraped.push(row)
              if (scraped.length >= limit) break
            }
          }
        }
      }
    } else {
      const candidateUrls: Array<{ url: string; site: string }> = []

      if (options.mode === 'search' && cleanQuery) {
        const encoded = encodeURIComponent(cleanQuery)
        candidateUrls.push({
          site: primarySite,
          url: `${DLSITE_BASE}/${primarySite}/fsr/=/keyword/${encoded}/work_type%5B0%5D/ADV/work_type%5B1%5D/NVL/work_type%5B2%5D/DNV/order/trend/per_page/50/page/${page}`
        })
        if (options.allowAdult) {
          candidateUrls.push({
            site: 'home',
            url: `${DLSITE_BASE}/home/fsr/=/keyword/${encoded}/work_type%5B0%5D/ADV/work_type%5B1%5D/NVL/work_type%5B2%5D/DNV/order/trend/per_page/30/page/${page}`
          })
        }
      } else if (options.mode === 'top-rated') {
        candidateUrls.push({
          site: primarySite,
          url: `${DLSITE_BASE}/${primarySite}/fsr/=/work_type%5B0%5D/ADV/work_type%5B1%5D/NVL/work_type%5B2%5D/DNV/order/rate_d/per_page/50/page/${page}`
        })
      } else {
        candidateUrls.push({
          site: primarySite,
          url: `${DLSITE_BASE}/${primarySite}/fsr/=/work_type%5B0%5D/ADV/work_type%5B1%5D/NVL/work_type%5B2%5D/DNV/order/release_d/per_page/50/page/${page}`
        })
      }

      const scrapedMap = new Map<string, ScrapedDlsiteEntry>()
      const pagesHtml = await Promise.all(
        candidateUrls.map(async (entry) => ({
          site: entry.site,
          html: await this.fetchText(entry.url, options.allowAdult)
        }))
      )

      for (const { site, html } of pagesHtml) {
        if (!html) continue
        for (const row of parseDlsiteListingHtml(html, site, limit + 10)) {
          if (!options.allowAdult && RESTRICTED_DLSITE_SITES.has(row.siteCategory)) {
            continue
          }
          if (!scrapedMap.has(row.workId)) {
            scrapedMap.set(row.workId, row)
          }
        }
      }

      scraped = Array.from(scrapedMap.values()).slice(0, limit)
    }

    if (scraped.length === 0) return []

    // Enrich live JPY prices, sale discounts, ratings & official titles via batched info/ajax
    const liveMap = await this.getLivePrices(
      scraped.map((s) => s.workId),
      { allowAdult: options.allowAdult }
    )

    const items: StoreCatalogItem[] = []
    for (const entry of scraped) {
      const live = liveMap.get(entry.workId)
      const siteCategory = live?.siteCategory ?? entry.siteCategory
      const ageRating = contentRatingFromAgeCategory(live?.ageCategory ?? null, siteCategory)
      if (ageRating === 'restricted' && !options.allowAdult) continue

      const title = live?.title ?? entry.title ?? entry.workId
      const developer = live?.makerName ?? entry.makerName ?? null
      const coverUrl = live?.coverUrl ?? entry.coverUrl
      const fallbackCoverUrl =
        entry.fallbackCoverUrl ??
        (entry.coverUrl && entry.coverUrl !== coverUrl ? entry.coverUrl : null)
      const url = dlsiteProductUrl(entry.workId, siteCategory)
      const offer: StoreOffer = {
        storeId: 'dlsite',
        storeName: 'DLsite',
        url,
        externalId: entry.workId,
        title,
        languages: ['ja'],
        minAge: ageRating === 'restricted' ? 18 : 0,
        price: live?.price ?? null,
        siteCategory
      }

      items.push({
        id: `dlsite:${entry.workId}`,
        vndbId: null,
        dlsiteId: entry.workId,
        title,
        originalTitle: null,
        developer,
        releaseDate: live?.releaseDate ?? null,
        coverUrl,
        fallbackCoverUrl,
        bannerUrl: coverUrl,
        description: null,
        rating: live?.rating ?? null,
        contentRating: ageRating,
        languages: ['ja'],
        tags: ['DLsite'],
        offers: [offer]
      })
    }

    if (items.length > 0) {
      this.cache.set(cacheKey, items)
    }
    return items
  }

  /**
   * Fetches full DLsite work metadata via `api/=/product.json` + live price via `product/info/ajax`.
   */
  async lookupWork(
    rawWorkId: string,
    options: { allowAdult: boolean }
  ): Promise<StoreCatalogItem | null> {
    const workId = normalizeDlsiteWorkId(rawWorkId)
    if (!workId) return null

    const policy = options.allowAdult ? 'adult' : 'family'
    const cacheKey = `dlsite:work:v2:${policy}:${workId}`
    const cached = this.cache.get<StoreCatalogItem>(cacheKey, PRODUCT_TTL_MS)
    if (cached !== null) return cached

    const sites = candidateDlsiteSites(workId, options.allowAdult)
    let rawProduct: Record<string, unknown> | null = null
    let matchedSite = sites[0] ?? 'home'

    for (const site of sites) {
      const url = `${DLSITE_BASE}/${site}/api/=/product.json?workno=${encodeURIComponent(workId)}`
      const payload = await this.fetchJson(url)
      const first = Array.isArray(payload) ? payload[0] : payload
      if (isRecord(first) && (str(first.work_name) || str(first.workno))) {
        rawProduct = first
        matchedSite = str(first.site_id) || site
        break
      }
    }

    if (!rawProduct) {
      // Fallback to v1 AJAX info endpoint when product.json returns empty
      const prices = await this.getLivePrices([workId], options)
      const ajaxRow = prices.get(workId)
      if (!ajaxRow || !ajaxRow.title) return null
      const ageRating = contentRatingFromAgeCategory(ajaxRow.ageCategory, ajaxRow.siteCategory)
      if (ageRating === 'restricted' && !options.allowAdult) return null

      const offer: StoreOffer = {
        storeId: 'dlsite',
        storeName: 'DLsite',
        url: dlsiteProductUrl(workId, ajaxRow.siteCategory),
        externalId: workId,
        title: ajaxRow.title,
        languages: ['ja'],
        minAge: ageRating === 'restricted' ? 18 : 0,
        price: ajaxRow.price,
        siteCategory: ajaxRow.siteCategory
      }

      const fallbackItem: StoreCatalogItem = {
        id: `dlsite:${workId}`,
        vndbId: null,
        dlsiteId: workId,
        title: ajaxRow.title,
        originalTitle: null,
        developer: ajaxRow.makerName,
        releaseDate: ajaxRow.releaseDate,
        coverUrl: ajaxRow.coverUrl,
        bannerUrl: ajaxRow.coverUrl,
        description: null,
        rating: ajaxRow.rating,
        contentRating: ageRating,
        languages: ['ja'],
        tags: [],
        offers: [offer]
      }
      this.cache.set(cacheKey, fallbackItem)
      return fallbackItem
    }

    const ageCategory = num(rawProduct.age_category)
    const contentRating = contentRatingFromAgeCategory(ageCategory, matchedSite)
    if (contentRating === 'restricted' && !options.allowAdult) {
      return null
    }

    // Fetch live pricing/discount from info/ajax
    const liveMap = await this.getLivePrices([workId], options)
    const liveInfo = liveMap.get(workId)
    const price = liveInfo?.price ?? parseDlsitePrice(rawProduct)

    const title = str(rawProduct.work_name) ?? liveInfo?.title ?? workId
    const maker = str(rawProduct.maker_name) ?? liveInfo?.makerName ?? null
    const registDate = str(rawProduct.regist_date)
    const releaseDate = registDate ? registDate.slice(0, 10) : null
    const imageMain = isRecord(rawProduct.image_main) ? rawProduct.image_main : null
    const coverUrl =
      normalizeDlsiteImageUrl(imageMain?.url) ??
      normalizeDlsiteImageUrl(rawProduct.image_thumb) ??
      null

    const genresRaw = Array.isArray(rawProduct.genres) ? rawProduct.genres : []
    const tags: string[] = []
    for (const g of genresRaw) {
      if (isRecord(g)) {
        const name = str(g.name)
        if (name && !tags.includes(name)) tags.push(name)
      }
      if (tags.length >= 10) break
    }

    const rateAvg = num(rawProduct.rate_average_2dp)
    // Convert DLsite 0-5 rating to 0-100 scale to match VNDB ratings
    const rating = rateAvg !== null && rateAvg > 0 ? Math.round(rateAvg * 20) : null

    const intro = str(rawProduct.intro_s) ?? str(rawProduct.summary) ?? null
    const languages: string[] = ['ja']
    const workOptions = str(rawProduct.options) ?? ''
    if (/ENG/i.test(workOptions) || str(rawProduct.locale)?.toLowerCase().startsWith('en')) {
      languages.unshift('en')
    }

    const offer: StoreOffer = {
      storeId: 'dlsite',
      storeName: 'DLsite',
      url: dlsiteProductUrl(workId, matchedSite),
      externalId: workId,
      title,
      languages,
      minAge: contentRating === 'restricted' ? 18 : contentRating === 'mature' ? 15 : 0,
      price,
      siteCategory: matchedSite
    }

    const item: StoreCatalogItem = {
      id: `dlsite:${workId}`,
      vndbId: null,
      dlsiteId: workId,
      title,
      originalTitle: null,
      developer: maker,
      releaseDate,
      coverUrl,
      description: intro,
      rating,
      contentRating,
      languages,
      tags,
      offers: [offer]
    }

    this.cache.set(cacheKey, item)
    return item
  }

  /**
   * Batch-fetches live JPY prices & sale discounts via DLsite's `product/info/ajax` endpoint
   * (up to 15 works per HTTP request, cached for 30 minutes).
   */
  async getLivePrices(
    rawWorkIds: readonly string[],
    options: { allowAdult: boolean }
  ): Promise<
    Map<
      string,
      {
        price: StorePrice | null
        title: string | null
        makerName: string | null
        ageCategory: number | null
        siteCategory: string
        rating: number | null
        coverUrl: string | null
        releaseDate: string | null
      }
    >
  > {
    const out = new Map<
      string,
      {
        price: StorePrice | null
        title: string | null
        makerName: string | null
        ageCategory: number | null
        siteCategory: string
        rating: number | null
        coverUrl: string | null
        releaseDate: string | null
      }
    >()

    const uncached: string[] = []
    for (const raw of rawWorkIds) {
      const id = normalizeDlsiteWorkId(raw)
      if (!id || out.has(id)) continue
      const cacheKey = `dlsite:price:v3:${id}`
      const cached = this.cache.get<{
        price: StorePrice | null
        title: string | null
        makerName: string | null
        ageCategory: number | null
        siteCategory: string
        rating: number | null
        coverUrl: string | null
        releaseDate: string | null
      }>(cacheKey, PRICE_TTL_MS)
      if (cached !== null) {
        out.set(id, cached)
      } else if (!uncached.includes(id)) {
        uncached.push(id)
      }
    }

    if (uncached.length === 0) return out

    const site = options.allowAdult ? 'maniax' : 'home'
    // Fetch in parallel batches of 15 up to 45 IDs per browse page
    const chunks: string[][] = []
    for (let i = 0; i < Math.min(uncached.length, 45); i += 15) {
      chunks.push(uncached.slice(i, i + 15))
    }

    await Promise.all(
      chunks.map(async (batch) => {
        const url = `${DLSITE_BASE}/${site}/product/info/ajax?product_id=${encodeURIComponent(batch.join(','))}`
        const payload = await this.fetchJson(url, 4_000)
        if (!isRecord(payload)) return

        for (const [key, value] of Object.entries(payload)) {
          const id = normalizeDlsiteWorkId(key)
          if (!id || !isRecord(value)) continue
          const siteCategory = str(value.site_id) || site
          const ageCategory = num(value.age_category)
          const rateAvg = num(value.rate_average_2dp)
          const rating = rateAvg !== null && rateAvg > 0 ? Math.round(rateAvg * 20) : null
          const registDate = str(value.regist_date)
          const entry = {
            price: parseDlsitePrice(value),
            title: str(value.work_name),
            makerName: str(value.maker_name),
            ageCategory,
            siteCategory,
            rating,
            coverUrl: normalizeDlsiteImageUrl(value.work_image),
            releaseDate: registDate ? registDate.slice(0, 10) : null
          }
          this.cache.set(`dlsite:price:v3:${id}`, entry)
          out.set(id, entry)
        }
      })
    )

    return out
  }
}
