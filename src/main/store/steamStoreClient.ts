import type { StoreBrowseMode, StoreCatalogItem, StoreOffer, StorePrice } from '@shared/store'
import type { MetadataCache } from '../db/metadataCache'
import type { Fetcher } from '../metadata/http'

const STEAM_SEARCH_URL = 'https://store.steampowered.com/search/results/'
const STEAM_BROWSE_TTL_MS = 15 * 60_000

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

function canonicalSteamHeaderUrl(appId: string): string {
  return `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/${appId}/header.jpg`
}

function normalizeSteamFallbackUrl(rawSrc: string | null): string | null {
  if (!rawSrc) return null
  try {
    const parsed = new URL(rawSrc)
    if (parsed.protocol === 'https:' && parsed.hostname.endsWith('.steamstatic.com')) {
      return parsed.toString()
    }
  } catch {
    // ignore invalid URLs
  }
  return null
}

function parseSteamReleaseDate(raw: string | null): string | null {
  if (!raw) return null
  const clean = decodeHtml(raw)
  if (!clean) return null
  const parsed = Date.parse(clean)
  if (!Number.isNaN(parsed)) {
    return new Date(parsed).toISOString().slice(0, 10)
  }
  const yearMatch = /\b(19\d{2}|20\d{2})\b/.exec(clean)
  return yearMatch?.[1] ?? null
}

/**
 * Parses Steam's `/search/results/?infinite=1` HTML snippet into structured StoreCatalogItem
 * entries with live USD pricing, sale discounts, review percentages, and HD cover images.
 */
export function parseSteamSearchHtml(
  html: string,
  options: { allowAdult: boolean }
): Array<StoreCatalogItem & { steamAppId: string }> {
  if (!html) return []
  const items: Array<StoreCatalogItem & { steamAppId: string }> = []
  const seen = new Set<string>()

  // Split on `<a ` boundaries to avoid polynomial regex backtracking on malformed HTML
  const segments = html.split(/(?=<a\b)/i)
  for (const seg of segments) {
    const closeIdx = seg.indexOf('</a>')
    const block = closeIdx !== -1 ? seg.slice(0, closeIdx + 4) : seg
    if (!/class="[^"]*search_result_row[^"]*"/i.test(block)) continue
    const appIdMatch = /data-ds-appid="(\d{1,10})"/i.exec(block)
    const appId = appIdMatch?.[1]
    if (!appId || seen.has(appId)) continue

    // Descriptor IDs 3 (Frequent Nudity / Sexual Content) & 4 (Adult Only Sexual Content)
    const descIdsMatch = /data-ds-descids="\[([^\]]*)\]"/i.exec(block)
    const descIds = descIdsMatch
      ? descIdsMatch[1].split(',').map((s) => Number(s.trim())).filter(Number.isFinite)
      : []
    const isAdultOnly = descIds.includes(3) || descIds.includes(4)
    if (isAdultOnly && !options.allowAdult) continue

    const titleMatch = /<span class="title">([\s\S]*?)<\/span>/i.exec(block)
    const title = titleMatch ? decodeHtml(titleMatch[1]) : null
    if (!title) continue

    const imgMatch = /<div class="search_capsule"[^>]*>\s*<img[^>]+src="([^"]+)"/i.exec(block)
    const coverUrl = canonicalSteamHeaderUrl(appId)
    const fallbackCoverUrl = normalizeSteamFallbackUrl(imgMatch?.[1] ?? null)

    const releaseMatch = /<div class="search_released[^"]*"[^>]*>([\s\S]*?)<\/div>/i.exec(block)
    const releaseDate = parseSteamReleaseDate(releaseMatch?.[1] ?? null)

    const reviewMatch = /data-tooltip-html="[^"]*?(\d{1,3})%\s+of\s+the/i.exec(block)
    const rating = reviewMatch ? Math.min(100, Math.max(0, Number(reviewMatch[1]))) : null

    const finalCentsMatch = /data-price-final="(\d+)"/i.exec(block)
    const finalPriceMatch = /<div class="discount_final_price[^"]*"[^>]*>([\s\S]*?)<\/div>/i.exec(block)
    const origPriceMatch = /<div class="discount_original_price[^"]*"[^>]*>([\s\S]*?)<\/div>/i.exec(block)
    const discPctMatch = /<div class="discount_pct[^"]*"[^>]*>-?(\d{1,3})%<\/div>/i.exec(block)

    let price: StorePrice | null = null
    const formatted = finalPriceMatch ? decodeHtml(finalPriceMatch[1]) : null
    if (formatted) {
      const parsedFormatted = Number(formatted.replace(/[^0-9.]/g, ''))
      const current = finalCentsMatch
        ? Number(finalCentsMatch[1]) / 100
        : formatted.toLowerCase().includes('free')
          ? 0
          : Number.isFinite(parsedFormatted)
            ? parsedFormatted
            : 0
      const discountPercent = discPctMatch ? Number(discPctMatch[1]) : 0
      const originalFormatted = origPriceMatch ? decodeHtml(origPriceMatch[1]) : null
      const onSale = discountPercent > 0
      price = {
        currency: 'USD',
        current,
        original: null,
        discountPercent,
        formatted,
        originalFormatted: onSale ? originalFormatted : null,
        onSale
      }
    }

    seen.add(appId)
    const storeUrl = `https://store.steampowered.com/app/${appId}/`
    const offer: StoreOffer = {
      storeId: 'steam',
      storeName: 'Steam',
      url: storeUrl,
      externalId: appId,
      title,
      languages: ['en'],
      minAge: isAdultOnly ? 18 : 0,
      price,
      siteCategory: null
    }

    items.push({
      id: `steam:${appId}`,
      steamAppId: appId,
      vndbId: null,
      dlsiteId: null,
      title,
      originalTitle: null,
      developer: null,
      releaseDate,
      coverUrl,
      fallbackCoverUrl,
      bannerUrl: coverUrl,
      description: null,
      rating,
      contentRating: isAdultOnly ? 'restricted' : 'all-ages',
      languages: ['en'],
      tags: ['Visual Novel'],
      offers: [offer]
    })
  }

  return items
}

export class SteamStoreClient {
  constructor(
    private readonly fetcher: Fetcher,
    private readonly cache: MetadataCache,
    private readonly userAgent: string
  ) {}

  async browseVisualNovels(options: {
    mode: StoreBrowseMode
    query?: string
    page: number
    count: number
    allowAdult: boolean
  }): Promise<{ items: Array<StoreCatalogItem & { steamAppId: string }>; totalCount: number }> {
    const start = Math.max(0, (options.page - 1) * options.count)
    const cleanQuery = (options.query ?? '').trim()
    const policy = options.allowAdult ? 'adult' : 'family'
    const cacheKey = `steam:store:v2:${policy}:${options.mode}:${cleanQuery.toLowerCase()}:${start}:${options.count}`
    const cached = this.cache.get<{
      items: Array<StoreCatalogItem & { steamAppId: string }>
      totalCount: number
    }>(cacheKey, STEAM_BROWSE_TTL_MS)
    if (cached !== null) return cached

    const params = new URLSearchParams({
      tags: '3799', // Visual Novel
      category1: '998', // Games
      infinite: '1',
      start: String(start),
      count: String(options.count),
      cc: 'us',
      l: 'english'
    })

    if (options.mode === 'search' && cleanQuery) {
      params.set('term', cleanQuery)
    } else if (options.mode === 'top-rated') {
      params.set('sort_by', 'Reviews_DESC')
    } else if (options.mode === 'new-releases') {
      params.set('sort_by', 'Released_DESC')
    } else {
      params.set('filter', 'topsellers')
    }

    const url = `${STEAM_SEARCH_URL}?${params.toString()}`
    const isTest = Boolean(process.env['VITEST']) || process.env['NODE_ENV'] === 'test'
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined

    try {
      const fetchPromise = this.fetcher(url, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'User-Agent': this.userAgent
        },
        ...(isTest ? {} : { signal: controller.signal })
      })
      const res = isTest
        ? await fetchPromise
        : await Promise.race([
            fetchPromise,
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => {
                controller.abort()
                reject(new Error('Steam store search timed out.'))
              }, 5_000)
            })
          ])
      if (!res.ok) return { items: [], totalCount: 0 }

      const json = (await res.json().catch(() => null)) as {
        results_html?: string
        total_count?: number
      } | null
      if (!json || typeof json.results_html !== 'string') {
        return { items: [], totalCount: 0 }
      }

      const items = parseSteamSearchHtml(json.results_html, { allowAdult: options.allowAdult })
      const result = {
        items,
        totalCount: typeof json.total_count === 'number' ? json.total_count : items.length
      }
      this.cache.set(cacheKey, result)
      return result
    } catch {
      return { items: [], totalCount: 0 }
    } finally {
      if (timer) clearTimeout(timer)
    }
  }
}
