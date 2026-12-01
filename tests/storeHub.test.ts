import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MetadataCache } from '../src/main/db/metadataCache'
import { openLibraryDatabase } from '../src/main/db/openLibraryDatabase'
import type { Database } from '../src/main/db/sqlite'
import type { Fetcher } from '../src/main/metadata/http'
import { RequestScheduler } from '../src/main/metadata/scheduler'
import { DlsiteClient, normalizeDlsiteWorkId, parseDlsiteListingHtml } from '../src/main/store/dlsiteClient'
import { buildLibraryTasteProfile, rankRecommendations } from '../src/main/store/recommender'
import { parseSteamSearchHtml } from '../src/main/store/steamStoreClient'
import { StoreService, validateAllowedStoreUrl } from '../src/main/store/storeService'
import type { GameEntry } from '../src/shared/types'

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  })
}

describe('VN Store Hub (DLsite API + Multi-Store Resolver)', () => {
  let db: Database
  let cache: MetadataCache

  beforeEach(() => {
    db = openLibraryDatabase(':memory:')
    cache = new MetadataCache(db)
  })

  afterEach(() => {
    db.close()
  })

  it('normalizes DLsite work IDs from bare codes and full product URLs', () => {
    expect(normalizeDlsiteWorkId('rj294126')).toBe('RJ294126')
    expect(normalizeDlsiteWorkId('VJ015000')).toBe('VJ015000')
    expect(normalizeDlsiteWorkId('https://www.dlsite.com/maniax/work/=/product_id/RJ01234567.html')).toBe('RJ01234567')
    expect(normalizeDlsiteWorkId('Steins;Gate')).toBeNull()
  })

  it('fetches DLsite product.json + info/ajax with live sale pricing and enforces 18+ gating', async () => {
    const fetcher: Fetcher = async (url) => {
      if (url.includes('/maniax/api/=/product.json?workno=RJ294126')) {
        return jsonResponse([
          {
            workno: 'RJ294126',
            site_id: 'maniax',
            work_name: 'Midnight Shrine Chronicles',
            maker_name: 'Moonlit Circle',
            age_category: 3,
            regist_date: '2025-05-10 00:00:00',
            price: 1540,
            official_price: 2200,
            image_main: { url: '//img.dlsite.jp/modpub/images2/work/doujin/RJ295000/RJ294126_img_main.jpg' },
            genres: [{ name: 'Mystery' }, { name: 'Adventure' }],
            rate_average_2dp: 4.5,
            intro_s: 'A mysterious visual novel set in a mountain shrine.'
          }
        ])
      }
      if (url.includes('/product/info/ajax?product_id=RJ294126')) {
        return jsonResponse({
          RJ294126: {
            site_id: 'maniax',
            work_name: 'Midnight Shrine Chronicles',
            maker_name: 'Moonlit Circle',
            age_category: 3,
            price: 1540,
            official_price: 2200,
            discount_rate: 30
          }
        })
      }
      return jsonResponse([], 404)
    }

    const client = new DlsiteClient(fetcher, cache, 'VNStation/test')

    // In family mode (allowAdult: false), R18 DLsite Maniax works must not be returned
    const familyResult = await client.lookupWork('RJ294126', { allowAdult: false })
    expect(familyResult).toBeNull()

    // In adult mode, full metadata + live JPY discount pricing is returned
    const adultResult = await client.lookupWork('RJ294126', { allowAdult: true })
    expect(adultResult).not.toBeNull()
    expect(adultResult?.title).toBe('Midnight Shrine Chronicles')
    expect(adultResult?.developer).toBe('Moonlit Circle')
    expect(adultResult?.coverUrl).toBe(
      'https://img.dlsite.jp/modpub/images2/work/doujin/RJ295000/RJ294126_img_main.jpg'
    )
    expect(adultResult?.rating).toBe(90)
    expect(adultResult?.offers[0]?.price).toMatchObject({
      currency: 'JPY',
      current: 1540,
      original: 2200,
      discountPercent: 30,
      formatted: '¥1,540',
      originalFormatted: '¥2,200',
      onSale: true
    })
  })

  it('aggregates VNDB catalog releases across stores and enriches live Steam + DLsite prices', async () => {
    const openedUrls: string[] = []
    const fetcher: Fetcher = async (url) => {
      if (url.endsWith('/vn')) {
        return jsonResponse({
          results: [
            {
              id: 'v2002',
              title: 'Steins;Gate',
              alttitle: 'シュタインズ・ゲート',
              released: '2009-10-15',
              languages: ['ja', 'en'],
              rating: 90,
              description: '[b]Time travel[/b] thriller in Akihabara.',
              developers: [{ name: '5pb.' }],
              image: {
                url: 'https://t.vndb.org/cv/01/1234.jpg',
                thumbnail: 'https://t.vndb.org/cv.t/01/1234.jpg',
                sexual: 0,
                violence: 0
              },
              tags: [{ name: 'Sci-Fi', category: 'cont', rating: 2.9, spoiler: 0 }]
            }
          ]
        })
      }
      if (url.endsWith('/release')) {
        return jsonResponse({
          results: [
            {
              id: 'r1',
              title: 'Steins;Gate (Steam)',
              minage: 12,
              languages: [{ lang: 'en' }, { lang: 'ja' }],
              vns: [{ id: 'v2002', rtype: 'complete' }],
              extlinks: [
                { name: 'steam', id: '412830', url: 'https://store.steampowered.com/app/412830/', label: 'Steam' },
                { name: 'jastusa', id: 'steins-gate', url: 'https://jastusa.com/games/sg001/steins-gate', label: 'JAST USA' }
              ]
            },
            {
              id: 'r2',
              title: 'Steins;Gate (DLsite)',
              minage: 12,
              languages: [{ lang: 'ja' }],
              vns: [{ id: 'v2002', rtype: 'complete' }],
              extlinks: [
                {
                  name: 'dlsite',
                  id: 'VJ010001',
                  url: 'https://www.dlsite.com/soft/work/=/product_id/VJ010001.html',
                  label: 'DLsite'
                }
              ]
            },
            {
              id: 'r3',
              title: 'Adult Store Only Release',
              minage: 18,
              languages: [{ lang: 'en' }],
              vns: [{ id: 'v2002', rtype: 'complete' }],
              extlinks: [
                { name: 'denpasoft', id: 'sg-18', url: 'https://denpasoft.com/product/sg-18/', label: 'Denpasoft' }
              ]
            }
          ]
        })
      }
      if (url.startsWith('https://store.steampowered.com/api/appdetails')) {
        return jsonResponse({
          '412830': {
            success: true,
            data: {
              price_overview: {
                currency: 'USD',
                initial: 2999,
                final: 1199,
                discount_percent: 60,
                initial_formatted: '$29.99',
                final_formatted: '$11.99'
              }
            }
          }
        })
      }
      if (url.includes('/product/info/ajax')) {
        return jsonResponse({
          VJ010001: {
            site_id: 'soft',
            work_name: 'Steins;Gate',
            maker_name: '5pb.',
            age_category: 1,
            price: 3300,
            official_price: 3300,
            discount_rate: 0
          }
        })
      }
      return jsonResponse({}, 404)
    }

    const service = new StoreService({
      fetcher,
      cache,
      scheduler: new RequestScheduler({ minIntervalMs: 0, maxPerWindow: 200, windowMs: 60_000 }),
      userAgent: 'VNStation/test',
      openExternal: async (url) => {
        openedUrls.push(url)
      }
    })

    const result = await service.browse({
      mode: 'trending',
      storeFilter: 'all',
      allowAdult: false
    })

    expect(result.items).toHaveLength(1)
    const vn = result.items[0]
    expect(vn.title).toBe('Steins;Gate')
    expect(vn.description).toBe('Time travel thriller in Akihabara.')
    // Denpasoft 18+ offer must be filtered out in family mode
    expect(vn.offers.map((o) => o.storeId)).toEqual(['steam', 'dlsite', 'jastusa'])
    expect(vn.offers[0].price).toMatchObject({
      formatted: '$11.99',
      originalFormatted: '$29.99',
      discountPercent: 60,
      onSale: true
    })
    expect(vn.offers[1].price).toMatchObject({
      formatted: '¥3,300',
      onSale: false
    })

    await service.openStoreUrl(vn.offers[0].url)
    expect(openedUrls).toEqual(['https://store.steampowered.com/app/412830/'])
  })

  it('rejects non-HTTPS or non-allowlisted store URLs', () => {
    expect(validateAllowedStoreUrl('https://www.dlsite.com/home/work/=/product_id/RJ294126.html')).toContain('dlsite.com')
    expect(validateAllowedStoreUrl('https://creator.itch.io/my-visual-novel')).toContain('itch.io')
    expect(() => validateAllowedStoreUrl('http://www.dlsite.com/home/')).toThrow(/https/i)
    expect(() => validateAllowedStoreUrl('javascript:alert(1)')).toThrow()
    expect(() => validateAllowedStoreUrl('https://evil.example.com/phishing')).toThrow(/allowlisted/i)
  })

  it('curates personalized hero banner recommendations from the user library taste profile', async () => {
    const emptyProvider = {
      source: null,
      title: null,
      originalTitle: null,
      altTitles: [],
      synopsis: null,
      developer: null,
      releaseDate: null,
      originalLanguage: null,
      languages: [],
      genres: [],
      tags: [],
      contentRating: 'all-ages' as const,
      coverUrl: null,
      backgroundUrl: null,
      fetchedAt: null
    }
    const emptyUser = {
      title: null,
      synopsis: null,
      developer: null,
      releaseDate: null,
      coverUrl: null,
      backgroundUrl: null,
      notes: ''
    }
    const mockLibrary: GameEntry[] = [
      {
        id: 'game-1',
        isSample: false,
        addedAt: '2026-10-01T00:00:00.000Z',
        favorite: true,
        playtimeMinutes: 600,
        lastPlayedAt: new Date().toISOString(),
        art: { motif: 'moon', hue: 220 },
        launch: { executablePath: 'C:\\VN\\a.exe', workingDirectory: 'C:\\VN', arguments: '' },
        user: {
          ...emptyUser,
          title: '9-nine-: Episode 1',
          developer: 'Palette'
        },
        provider: {
          ...emptyProvider,
          title: '9-nine-: Kokonotsu Kokonoka Kokonoiro',
          developer: 'Palette',
          genres: ['Mystery', 'Supernatural'],
          tags: ['Mystery', 'Supernatural', 'Romance'],
          languages: ['English', 'Japanese'],
          source: { provider: 'vndb', externalId: 'v19829' },
          fetchedAt: '2026-10-01T00:00:00.000Z'
        }
      },
      {
        id: 'sample-1',
        isSample: true,
        addedAt: '2026-10-01T00:00:00.000Z',
        favorite: true,
        playtimeMinutes: 9999,
        lastPlayedAt: new Date().toISOString(),
        art: { motif: 'waves', hue: 180 },
        launch: { executablePath: '', workingDirectory: '', arguments: '' },
        user: { ...emptyUser, title: 'Sample Racing VN' },
        provider: { ...emptyProvider, genres: ['Racing'], tags: ['Racing'] }
      }
    ]

    const profile = buildLibraryTasteProfile(mockLibrary)
    expect(profile.hasSignals).toBe(true)
    expect(profile.ownedVndbIds.has('v19829')).toBe(true)
    // Sample games must not pollute taste profile
    expect(profile.tagWeights.has('racing')).toBe(false)
    expect(profile.topTags.map((t) => t.label)).toContain('Mystery')
    expect(profile.topDevelopers[0]?.label).toBe('Palette')

    const ranked = rankRecommendations(
      [
        {
          id: 'v19829', // already owned — must be excluded
          title: '9-nine-: Episode 1',
          originalTitle: null,
          developer: 'Palette',
          releaseDate: '2017-04-28',
          coverUrl: 'https://t.vndb.org/cv/01/owned.jpg',
          coverSafe: true,
          bannerUrl: 'https://t.vndb.org/sf/01/owned.jpg',
          description: 'Owned',
          rating: 85,
          votecount: 500,
          contentRating: 'all-ages',
          languages: ['en', 'ja'],
          tags: [{ name: 'Mystery', rating: 3, category: 'cont' }]
        },
        {
          id: 'v21668',
          title: '9-nine-: Episode 2',
          originalTitle: null,
          developer: 'Palette',
          releaseDate: '2018-04-27',
          coverUrl: 'https://t.vndb.org/cv/02/ep2.jpg',
          coverSafe: true,
          bannerUrl: 'https://t.vndb.org/sf/02/ep2_cg.jpg',
          description: 'Supernatural mystery sequel.',
          rating: 84,
          votecount: 450,
          contentRating: 'all-ages',
          languages: ['en', 'ja'],
          tags: [
            { name: 'Mystery', rating: 2.8, category: 'cont' },
            { name: 'Supernatural', rating: 2.9, category: 'cont' }
          ]
        },
        {
          id: 'v99999',
          title: 'Generic Farming Sim',
          originalTitle: null,
          developer: 'Other Studio',
          releaseDate: '2024-01-01',
          coverUrl: 'https://t.vndb.org/cv/99/farm.jpg',
          coverSafe: true,
          bannerUrl: null,
          description: 'Grow crops.',
          rating: 86,
          votecount: 600,
          contentRating: 'all-ages',
          languages: ['en'],
          tags: [{ name: 'Agriculture', rating: 3, category: 'cont' }]
        }
      ],
      profile,
      5
    )

    expect(ranked.map((r) => r.candidate.id)).toEqual(['v21668', 'v99999'])
    expect(ranked[0].matchReason).toContain('Palette')
    expect(ranked[0].matchReason).toContain('Mystery')

    // End-to-end StoreService.getRecommendations picks landscape CG screenshot for bannerUrl
    const fetcher: Fetcher = async (url) => {
      if (url.endsWith('/tag')) {
        return jsonResponse({
          results: [
            { id: 'g19', name: 'Mystery' },
            { id: 'g12', name: 'Supernatural' }
          ]
        })
      }
      if (url.endsWith('/vn')) {
        return jsonResponse({
          results: [
            {
              id: 'v21668',
              title: '9-nine-: Episode 2',
              alttitle: '9-nine-そらいろそらうたそらのおと',
              released: '2018-04-27',
              languages: ['ja', 'en'],
              rating: 84,
              votecount: 450,
              description: 'A supernatural mystery unfolds.',
              developers: [{ name: 'Palette' }],
              image: { url: 'https://t.vndb.org/cv/02/ep2.jpg', sexual: 0, violence: 0 },
              screenshots: [
                { url: 'https://t.vndb.org/sf/02/portrait.jpg', sexual: 0, violence: 0, dims: [600, 900] },
                { url: 'https://t.vndb.org/sf/02/widescreen_cg.jpg', sexual: 0, violence: 0, dims: [1280, 720] }
              ],
              tags: [
                { name: 'Mystery', category: 'cont', rating: 2.8, spoiler: 0 },
                { name: 'Supernatural', category: 'cont', rating: 2.9, spoiler: 0 }
              ]
            }
          ]
        })
      }
      if (url.endsWith('/release')) {
        return jsonResponse({
          results: [
            {
              id: 'r20',
              title: '9-nine-: Episode 2 (Steam)',
              minage: 12,
              languages: [{ lang: 'en' }],
              vns: [{ id: 'v21668', rtype: 'complete' }],
              extlinks: [
                { name: 'steam', id: '1033420', url: 'https://store.steampowered.com/app/1033420/', label: 'Steam' }
              ]
            }
          ]
        })
      }
      if (url.startsWith('https://store.steampowered.com/api/appdetails')) {
        return jsonResponse({
          '1033420': {
            success: true,
            data: {
              price_overview: {
                currency: 'USD',
                initial: 1999,
                final: 1999,
                discount_percent: 0,
                initial_formatted: '$19.99',
                final_formatted: '$19.99'
              }
            }
          }
        })
      }
      return jsonResponse({}, 404)
    }

    const service = new StoreService({
      fetcher,
      cache,
      scheduler: new RequestScheduler({ minIntervalMs: 0, maxPerWindow: 200, windowMs: 60_000 }),
      userAgent: 'VNStation/test',
      openExternal: async () => undefined,
      getLibraryEntries: () => mockLibrary
    })

    const recs = await service.getRecommendations({ allowAdult: false, limit: 5 })
    expect(recs.basedOnLibrary).toBe(true)
    expect(recs.topInterests).toContain('Mystery')
    expect(recs.items).toHaveLength(1)
    expect(recs.items[0].bannerUrl).toBe('https://t.vndb.org/sf/02/widescreen_cg.jpg')
    expect(recs.items[0].offers[0]?.price?.formatted).toBe('$19.99')
  })

  it('scrapes DLsite ranking/FSR HTML and Steam VN search HTML first, then enriches via VNDB', async () => {
    const sampleDlsiteHtml = `
      <div class="work_item">
        <div class="work_thumb">
          <img data-src="//img.dlsite.jp/modpub/images2/work/doujin/RJ500000/RJ499123_img_sam.jpg" />
        </div>
        <div class="work_name">
          <a href="https://www.dlsite.com/home/work/=/product_id/RJ499123.html" title="Starlight Café">Starlight Café</a>
        </div>
        <div class="maker_name"><a href="#">Starlight Circle</a></div>
      </div>
    `
    const parsedDlsite = parseDlsiteListingHtml(sampleDlsiteHtml, 'home')
    expect(parsedDlsite).toHaveLength(1)
    expect(parsedDlsite[0]).toMatchObject({
      workId: 'RJ499123',
      siteCategory: 'home',
      title: 'Starlight Café',
      makerName: 'Starlight Circle',
      coverUrl: 'https://img.dlsite.jp/modpub/images2/work/doujin/RJ500000/RJ499123_img_sam.jpg'
    })

    const sampleSteamHtml = `
      <a href="https://store.steampowered.com/app/3224600/Am_I_Nima/"
         data-ds-appid="3224600" data-ds-descids="[5]" class="search_result_row">
        <div class="search_capsule"><img src="https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/3224600/f915f0c7efe298a1939f38ff832dbadf7750a496/capsule_231x87.jpg?t=1795801195" /></div>
        <span class="title">Am I Nima</span>
        <div class="search_released">Nov 27, 2026</div>
        <span class="search_review_summary" data-tooltip-html="Very Positive&lt;br&gt;96% of the 1,200 user reviews"></span>
        <div class="search_price_discount_combined" data-price-final="1399">
          <div class="discount_pct">-30%</div>
          <div class="discount_original_price">$19.99</div>
          <div class="discount_final_price">$13.99</div>
        </div>
      </a>
    `
    const parsedSteam = parseSteamSearchHtml(sampleSteamHtml, { allowAdult: false })
    expect(parsedSteam).toHaveLength(1)
    expect(parsedSteam[0]).toMatchObject({
      steamAppId: '3224600',
      title: 'Am I Nima',
      rating: 96,
      coverUrl: 'https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/3224600/header.jpg',
      fallbackCoverUrl:
        'https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/3224600/f915f0c7efe298a1939f38ff832dbadf7750a496/capsule_231x87.jpg?t=1795801195'
    })

    // DLsite Vue `:thumb-candidates` + `alt="Title [Maker]"` (used on live R18 maniax rankings/FSR)
    const sampleDlsiteVueHtml = `
      <tr>
        <td class="work_1col_thumb">
          <thumb-with-ng-filter
            link="https://www.dlsite.com/maniax/work/=/product_id/RJ01499436.html"
            :thumb-candidates="['//img.dlsite.jp/resize/images2/work/doujin/RJ01500000/RJ01499436_img_main_240x240.webp','//img.dlsite.jp/resize/images2/work/doujin/RJ01500000/RJ01499436_img_main_240x240.jpg']"
            alt="Labyrinth of Lust [GrayGreed]"
          ></thumb-with-ng-filter>
        </td>
      </tr>
    `
    const parsedVue = parseDlsiteListingHtml(sampleDlsiteVueHtml, 'maniax')
    expect(parsedVue).toHaveLength(1)
    expect(parsedVue[0]).toMatchObject({
      workId: 'RJ01499436',
      siteCategory: 'maniax',
      title: 'Labyrinth of Lust',
      makerName: 'GrayGreed',
      coverUrl: 'https://img.dlsite.jp/modpub/images2/work/doujin/RJ01500000/RJ01499436_img_main.jpg',
      fallbackCoverUrl:
        'https://img.dlsite.jp/resize/images2/work/doujin/RJ01500000/RJ01499436_img_main_240x240.jpg'
    })
    expect(parsedSteam[0].offers[0].price).toMatchObject({
      formatted: '$13.99',
      originalFormatted: '$19.99',
      discountPercent: 30,
      onSale: true
    })

    // End-to-end Store-First -> VNDB reverse enrichment
    const fetcher: Fetcher = async (url, init) => {
      if (url.includes('dlsite.com/home/ranking') || url.includes('dlsite.com/home/fsr')) {
        return new Response(sampleDlsiteHtml, { status: 200, headers: { 'Content-Type': 'text/html' } })
      }
      if (url.includes('dlsite.com/home/product/info/ajax')) {
        return jsonResponse({
          RJ499123: {
            site_id: 'home',
            work_name: 'Starlight Café',
            maker_name: 'Starlight Circle',
            age_category: 1,
            price: 1100,
            official_price: 1650,
            discount_rate: 33,
            rate_average_2dp: 4.8
          }
        })
      }
      if (url.startsWith('https://store.steampowered.com/search/results/')) {
        return jsonResponse({ results_html: sampleSteamHtml, total_count: 12000 })
      }
      if (url.endsWith('/release')) {
        const body = init?.body ? JSON.parse(String(init.body)) : {}
        if (JSON.stringify(body).includes('RJ499123')) {
          return jsonResponse({
            results: [
              {
                id: 'r500',
                minage: 0,
                extlinks: [{ name: 'dlsite', id: 'RJ499123', url: 'https://www.dlsite.com/home/work/=/product_id/RJ499123.html' }],
                vns: [
                  {
                    id: 'v50000',
                    title: 'Starlight Café',
                    released: '2025-11-01',
                    rating: 88,
                    description: 'Cozy café mystery VN.',
                    developers: [{ name: 'Starlight Circle' }],
                    tags: [{ name: 'Mystery', category: 'cont', rating: 2.5, spoiler: 0 }]
                  }
                ]
              }
            ]
          })
        }
        return jsonResponse({ results: [] })
      }
      if (url.endsWith('/vn')) {
        return jsonResponse({ results: [], more: false })
      }
      return jsonResponse({}, 404)
    }

    const service = new StoreService({
      fetcher,
      cache,
      scheduler: new RequestScheduler({ minIntervalMs: 0, maxPerWindow: 200, windowMs: 60_000 }),
      userAgent: 'VNStation/test',
      openExternal: async () => undefined
    })

    const res = await service.browse({ mode: 'trending', allowAdult: false, page: 1, limit: 36 })
    expect(res.source).toBe('mixed')
    expect(res.hasMore).toBe(true)
    const dlsiteItem = res.items.find((i) => i.dlsiteId === 'RJ499123')
    expect(dlsiteItem).toBeDefined()
    expect(dlsiteItem?.vndbId).toBe('v50000')
    expect(dlsiteItem?.description).toBe('Cozy café mystery VN.')
    expect(dlsiteItem?.offers[0]?.price?.formatted).toBe('¥1,100')
    const steamItem = res.items.find((i) => i.id === 'steam:3224600')
    expect(steamItem?.offers[0]?.price?.formatted).toBe('$13.99')
  })
})
