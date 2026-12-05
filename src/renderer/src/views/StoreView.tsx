import { memo, useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import {
  DLSITE_WORK_ID_REGEX,
  STORE_BY_ID,
  STORE_CATALOG,
  type StoreBrowseMode,
  type StoreCatalogItem,
  type StoreDefinition,
  type StoreOffer
} from '@shared/store'
import { Badge } from '@renderer/components/ui/Badge'
import { Button } from '@renderer/components/ui/Button'
import { Dialog, DialogActions, DialogBody } from '@renderer/components/ui/Dialog'
import { EmptyState } from '@renderer/components/ui/EmptyState'
import { Icon } from '@renderer/components/ui/Icon'
import { cx } from '@renderer/lib/cx'
import { formatReleaseDate } from '@renderer/lib/format'
import { reducedMotion } from '@renderer/lib/motion'
import { services } from '@renderer/services'
import { useAppStore } from '@renderer/state/appStore'

const MODES: Array<{ id: Exclude<StoreBrowseMode, 'search'>; label: string }> = [
  { id: 'trending', label: 'Rankings & Trending' },
  { id: 'top-rated', label: 'Top Rated' },
  { id: 'new-releases', label: 'New Releases' }
]

const PAGE_LIMIT = 36
const CAROUSEL_INTERVAL_MS = 7_000
const SESSION_CACHE_TTL_MS = 5 * 60_000

interface CachedBanner {
  items: StoreCatalogItem[]
  fetchedAt: number
}

interface CachedCatalog {
  items: StoreCatalogItem[]
  source: 'dlsite' | 'steam' | 'vndb' | 'mixed'
  page: number
  hasMore: boolean
  fetchedAt: number
}

// Keep recent Store results warm in memory so tab switches render in 0ms without skeleton flashes.
const BANNER_CACHE_MAX = 6
const CATALOG_CACHE_MAX = 20
const bannerSessionCache = new Map<string, CachedBanner>()
const catalogSessionCache = new Map<string, CachedCatalog>()

function setBoundedCache<T>(cache: Map<string, T>, key: string, value: T, maxSize: number): void {
  if (cache.has(key)) cache.delete(key)
  cache.set(key, value)
  while (cache.size > maxSize) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    cache.delete(oldest)
  }
}

function buildStoreSearchUrl(store: StoreDefinition, query: string, allowAdult: boolean): string {
  const trimmed = query.trim()
  if (!trimmed) {
    return allowAdult && store.adultHomeUrl ? store.adultHomeUrl : store.homeUrl
  }
  const encoded = encodeURIComponent(trimmed)
  if (store.id === 'dlsite' && allowAdult) {
    return `https://www.dlsite.com/maniax/fsr/=/keyword/${encoded}`
  }
  return store.searchUrlTemplate.replace('{query}', encoded)
}

export function StoreView() {
  const allowAdult = useAppStore((state) => state.prefs.showRestricted)
  const libraryCount = useAppStore((state) => state.entries.filter((e) => !e.isSample).length)
  const showToast = useAppStore((state) => state.showToast)

  // Main catalog state (with multi-page infinite scroll)
  const [mode, setMode] = useState<StoreBrowseMode>('trending')
  const [submittedQuery, setSubmittedQuery] = useState('')
  const initialCacheKey = `${allowAdult ? 'adult' : 'family'}:trending:`
  const initialCached = catalogSessionCache.get(initialCacheKey)
  const initialFresh =
    initialCached && Date.now() - initialCached.fetchedAt < SESSION_CACHE_TTL_MS
      ? initialCached
      : null

  const [items, setItems] = useState<StoreCatalogItem[]>(() => initialFresh?.items ?? [])
  const [source, setSource] = useState<'dlsite' | 'steam' | 'vndb' | 'mixed'>(
    () => initialFresh?.source ?? 'mixed'
  )
  const [page, setPage] = useState(() => initialFresh?.page ?? 1)
  const [hasMore, setHasMore] = useState(() => initialFresh?.hasMore ?? true)
  const [loading, setLoading] = useState(() => !initialFresh)
  const [loadingMore, setLoadingMore] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null)
  const [selectedItem, setSelectedItem] = useState<StoreCatalogItem | null>(null)
  const [modalOffers, setModalOffers] = useState<{ itemId: string; offers: StoreOffer[] } | null>(null)
  const [modalOffersLoading, setModalOffersLoading] = useState(false)

  const reqSeqRef = useRef(0)
  const loadMoreRef = useRef<HTMLDivElement>(null)
  const scrollContainerRef = useRef<HTMLDivElement>(null)

  const visibleStores = useMemo(
    () => STORE_CATALOG.filter((store) => allowAdult || !store.adultOnly),
    [allowAdult]
  )

  const loadCatalogPage = useCallback(
    async (nextMode: StoreBrowseMode, nextQuery: string, nextPage: number, append: boolean) => {
      const cacheKey = `${allowAdult ? 'adult' : 'family'}:${nextMode}:${nextQuery.toLowerCase()}`
      if (!append && nextPage === 1) {
        const cached = catalogSessionCache.get(cacheKey)
        if (cached && Date.now() - cached.fetchedAt < SESSION_CACHE_TTL_MS) {
          setItems(cached.items)
          setSource(cached.source)
          setPage(cached.page)
          setHasMore(cached.hasMore)
          setError(null)
          setLoadMoreError(null)
          setLoading(false)
          setLoadingMore(false)
          return
        }
      }

      const seq = ++reqSeqRef.current
      if (append) {
        setLoadingMore(true)
        setLoadMoreError(null)
      } else {
        setLoading(true)
        setError(null)
        setLoadMoreError(null)
      }
      try {
        const res = await services.store.browse({
          mode: nextMode,
          storeFilter: 'all',
          query: nextQuery || undefined,
          allowAdult,
          page: nextPage,
          limit: PAGE_LIMIT
        })
        if (reqSeqRef.current !== seq) return
        setSource(res.source)
        setPage(nextPage)
        setHasMore(Boolean(res.hasMore))
        if (append) {
          setItems((prev) => {
            const seenIds = new Set(prev.map((p) => p.id))
            const seenVndb = new Set(prev.map((p) => p.vndbId).filter(Boolean))
            const seenDlsite = new Set(prev.map((p) => p.dlsiteId).filter(Boolean))
            const additions = res.items.filter((item) => {
              if (seenIds.has(item.id)) return false
              if (item.vndbId && seenVndb.has(item.vndbId)) return false
              if (item.dlsiteId && seenDlsite.has(item.dlsiteId)) return false
              return true
            })
            const nextList = additions.length > 0 ? [...prev, ...additions] : prev
            setBoundedCache(
              catalogSessionCache,
              cacheKey,
              {
                items: nextList,
                source: res.source,
                page: nextPage,
                hasMore: Boolean(res.hasMore),
                fetchedAt: Date.now()
              },
              CATALOG_CACHE_MAX
            )
            return nextList
          })
        } else {
          setItems(res.items)
          setBoundedCache(
            catalogSessionCache,
            cacheKey,
            {
              items: res.items,
              source: res.source,
              page: nextPage,
              hasMore: Boolean(res.hasMore),
              fetchedAt: Date.now()
            },
            CATALOG_CACHE_MAX
          )
        }
      } catch (err) {
        if (reqSeqRef.current !== seq) return
        const msg = err instanceof Error ? err.message : 'Could not load store catalog.'
        if (append) {
          setLoadMoreError(msg)
        } else {
          setError(msg)
          setItems([])
          setHasMore(false)
        }
      } finally {
        if (reqSeqRef.current === seq) {
          setLoading(false)
          setLoadingMore(false)
        }
      }
    },
    [allowAdult]
  )

  useEffect(() => {
    void loadCatalogPage(mode, submittedQuery, 1, false)
  }, [mode, submittedQuery, loadCatalogPage])

  // Lazy-load full sibling storefront links (JAST, MangaGamer, GOG, itch.io, etc.) only when modal opens
  useEffect(() => {
    setModalOffers(null)
    const itemId = selectedItem?.id ?? null
    const vndbId = selectedItem?.vndbId
    if (!itemId || !vndbId) {
      setModalOffersLoading(false)
      return
    }
    let cancelled = false
    setModalOffersLoading(true)
    services.store
      .getOffersForVn(vndbId, { allowAdult })
      .then((extra) => {
        if (cancelled || extra.length === 0) return
        const merged = new Map<string, StoreOffer>()
        for (const o of selectedItem.offers) merged.set(`${o.storeId}:${o.externalId}`, o)
        for (const o of extra) {
          const key = `${o.storeId}:${o.externalId}`
          const prev = merged.get(key)
          if (!prev) {
            merged.set(key, o)
          } else if (!prev.price && o.price) {
            merged.set(key, { ...prev, price: o.price })
          }
        }
        setModalOffers({ itemId, offers: Array.from(merged.values()) })
      })
      .catch(() => {
        // Keep existing offers if sibling fetch fails
      })
      .finally(() => {
        if (!cancelled) setModalOffersLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [selectedItem, allowAdult])

  // Infinite scroll: automatically fetch next page when the user scrolls near the bottom
  useEffect(() => {
    const sentinel = loadMoreRef.current
    if (!sentinel || !hasMore || loading || loadingMore || loadMoreError) return
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting) {
          void loadCatalogPage(mode, submittedQuery, page + 1, true)
        }
      },
      {
        root: scrollContainerRef.current,
        rootMargin: '420px'
      }
    )
    observer.observe(sentinel)
    return () => observer.disconnect()
  }, [hasMore, loading, loadingMore, loadMoreError, mode, submittedQuery, page, loadCatalogPage])

  const handleOpenExternal = useCallback(
    async (url: string, storeName: string) => {
      try {
        await services.store.openStoreUrl(url)
      } catch (err) {
        showToast(
          err instanceof Error ? err.message : `Could not open ${storeName}.`,
          'error'
        )
      }
    },
    [showToast]
  )

  const handleOpenOffer = useCallback(
    (offer: StoreOffer) => {
      void handleOpenExternal(offer.url, offer.storeName)
    },
    [handleOpenExternal]
  )

  const handleSelectItem = useCallback((item: StoreCatalogItem) => {
    setSelectedItem(item)
  }, [])

  const handleSearchSubmit = useCallback((query: string) => {
    const clean = query.trim()
    if (!clean) {
      setSubmittedQuery('')
      setMode('trending')
      return
    }
    setSubmittedQuery(clean)
    setMode('search')
  }, [])

  const handleClearSearch = useCallback(() => {
    setSubmittedQuery('')
    setMode((prev) => (prev === 'search' ? 'trending' : prev))
  }, [])

  const isDlsiteQuery =
    DLSITE_WORK_ID_REGEX.test(submittedQuery.trim()) || /dlsite\.com/i.test(submittedQuery)
  const displayedModalOffers =
    selectedItem && modalOffers?.itemId === selectedItem.id
      ? modalOffers.offers
      : selectedItem?.offers ?? []
  const validSelectedVndbId =
    selectedItem?.vndbId && /^v\d+$/i.test(selectedItem.vndbId) ? selectedItem.vndbId : null

  return (
    <div className="lib store-view">
      <div ref={scrollContainerRef} className="lib__scroll store-view__scroll" data-scroll-y="">
        {/* Isolated Hero Carousel so 7s slide changes never re-render the catalog grid */}
        <StoreHeroCarousel
          allowAdult={allowAdult}
          libraryCount={libraryCount}
          onSelectItem={handleSelectItem}
          onOpenExternal={handleOpenExternal}
        />

        {/* Store Search + Browse Mode Tabs */}
        <div className="store-toolbar">
          <div className="store-modes">
            <div className="store-modes" role="tablist" aria-label="Browse category">
              {MODES.map((m) => (
                <button
                  key={m.id}
                  type="button"
                  role="tab"
                  aria-selected={mode === m.id}
                  className={cx('store-modes__btn', mode === m.id && 'is-active')}
                  data-nav=""
                  data-entry-point={m.id === 'trending' ? '' : undefined}
                  onClick={() => {
                    setSubmittedQuery('')
                    setMode(m.id)
                  }}
                >
                  {m.label}
                </button>
              ))}
            </div>
            {submittedQuery && (
              <span className="store-modes__active-query" role="status">
                Results for “{submittedQuery}”
                {source === 'dlsite' && ' (DLsite Direct API)'}
              </span>
            )}
          </div>

          <StoreSearchForm
            submittedQuery={submittedQuery}
            onSubmit={handleSearchSubmit}
            onClear={handleClearSearch}
          />
        </div>

        {/* Error banner */}
        {error && (
          <div className="notice" role="alert">
            <Icon name="alert" size={18} />
            <span>{error}</span>
            <Button size="sm" onClick={() => void loadCatalogPage(mode, submittedQuery, 1, false)}>
              Retry
            </Button>
          </div>
        )}

        {/* Loading skeleton */}
        {loading ? (
          <div className="store-grid" aria-busy="true" aria-label="Loading store catalog">
            {Array.from({ length: 8 }).map((_, i) => (
              <div key={i} className="store-card store-card--skeleton">
                <div className="store-card__cover skeleton" />
                <div className="store-card__body">
                  <div className="skeleton" style={{ height: 18, width: '78%' }} />
                  <div className="skeleton" style={{ height: 13, width: '48%' }} />
                  <div className="skeleton" style={{ height: 28, width: '100%', marginTop: 8 }} />
                </div>
              </div>
            ))}
          </div>
        ) : items.length === 0 ? (
          <EmptyState
            icon="store"
            title={
              isDlsiteQuery
                ? `Could not load DLsite work "${submittedQuery}"`
                : submittedQuery
                  ? `No catalog matches for "${submittedQuery}"`
                  : 'No titles matched this store filter'
            }
            description={
              isDlsiteQuery && !allowAdult
                ? 'If this is an 18+ DLsite Maniax/Pro work, enable 18+ content in Settings or open DLsite directly.'
                : 'Try another search term, clear the store filter, or search directly on one of the storefronts below.'
            }
            actions={
              <div className="store-empty-actions">
                {submittedQuery && (
                  <Button variant="primary" onClick={handleClearSearch}>Clear Search</Button>
                )}
                {visibleStores.slice(0, 4).map((store) => (
                  <Button
                    key={store.id}
                    variant="ghost"
                    icon="external"
                    onClick={() =>
                      void handleOpenExternal(
                        buildStoreSearchUrl(store, submittedQuery, allowAdult),
                        store.name
                      )
                    }
                  >
                    Search {store.shortName}
                  </Button>
                ))}
              </div>
            }
          />
        ) : (
          <>
            <div className="store-grid">
              {items.map((item) => (
                <StoreCard
                  key={item.id}
                  item={item}
                  onSelect={handleSelectItem}
                  onOpenOffer={handleOpenOffer}
                />
              ))}
            </div>

            <div ref={loadMoreRef} className="store-load-more">
              {loadingMore ? (
                <span className="store-load-more__status">Loading more visual novels…</span>
              ) : loadMoreError ? (
                <div className="notice" role="alert">
                  <Icon name="alert" size={18} />
                  <span>{loadMoreError}</span>
                  <Button
                    size="sm"
                    onClick={() => void loadCatalogPage(mode, submittedQuery, page + 1, true)}
                  >
                    Retry
                  </Button>
                </div>
              ) : hasMore ? (
                <Button
                  variant="ghost"
                  onClick={() => void loadCatalogPage(mode, submittedQuery, page + 1, true)}
                >
                  Load More Visual Novels ({items.length} shown)
                </Button>
              ) : (
                <span className="store-load-more__status">
                  Showing all {items.length} visual novels
                </span>
              )}
            </div>
          </>
        )}
      </div>

      {/* Store Detail & All Offers Modal */}
      <Dialog
        open={selectedItem !== null}
        onClose={() => setSelectedItem(null)}
        title={selectedItem?.title ?? ''}
        description={
          selectedItem
            ? [selectedItem.developer, selectedItem.releaseDate ? formatReleaseDate(selectedItem.releaseDate) : null]
                .filter(Boolean)
                .join(' · ')
            : undefined
        }
        wide
      >
        {selectedItem && (
          <>
            <DialogBody>
              <div className="store-modal">
                {(selectedItem.coverUrl || selectedItem.fallbackCoverUrl || selectedItem.bannerUrl) && (
                  <StoreCoverImage
                    primarySrc={selectedItem.coverUrl ?? selectedItem.bannerUrl ?? null}
                    fallbackSrc={selectedItem.fallbackCoverUrl ?? null}
                    alt={selectedItem.title}
                    className="store-modal__cover"
                  />
                )}
                <div className="store-modal__info">
                  {selectedItem.originalTitle && (
                    <p className="store-modal__orig">{selectedItem.originalTitle}</p>
                  )}
                  <div className="store-modal__badges">
                    {selectedItem.rating !== null && (
                      <Badge tone="accent">{selectedItem.rating}% Score</Badge>
                    )}
                    {selectedItem.contentRating === 'restricted' && (
                      <Badge>18+ Adults Only</Badge>
                    )}
                    {selectedItem.dlsiteId && (
                      <Badge>DLsite {selectedItem.dlsiteId}</Badge>
                    )}
                    {selectedItem.vndbId && (
                      <Badge>VNDB {selectedItem.vndbId}</Badge>
                    )}
                  </div>
                  {selectedItem.description && (
                    <p className="store-modal__desc">{selectedItem.description}</p>
                  )}
                  {selectedItem.tags.length > 0 && (
                    <div className="store-modal__tags">
                      {selectedItem.tags.map((tag) => (
                        <Badge key={tag}>{tag}</Badge>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              <div className="store-modal__offers-block">
                <h3 className="section-title">Where to Buy</h3>
                {modalOffersLoading && (
                  <p className="store-modal__empty" role="status">
                    Checking additional storefronts…
                  </p>
                )}
                {displayedModalOffers.length > 0 ? (
                  <ul className="store-offers-list">
                    {displayedModalOffers.map((offer) => {
                      const def = STORE_BY_ID[offer.storeId]
                      return (
                        <li key={`${offer.storeId}-${offer.externalId}`} className="store-offer-row">
                          <div className="store-offer-row__left">
                            <span
                              className="store-pill__dot"
                              style={{ background: def?.accent ?? 'var(--accent)' }}
                            />
                            <div>
                              <div className="store-offer-row__store">
                                <strong>{offer.storeName}</strong>
                                {offer.languages.length > 0 && (
                                  <span className="store-offer-row__langs">
                                    {offer.languages.slice(0, 4).map((l) => l.toUpperCase()).join(' · ')}
                                  </span>
                                )}
                                {offer.minAge !== null && offer.minAge >= 18 && (
                                  <span className="store-pill__r18">18+</span>
                                )}
                              </div>
                              <span className="store-offer-row__release">{offer.title}</span>
                            </div>
                          </div>

                          <div className="store-offer-row__right">
                            {offer.price && (
                              <span className={cx('store-price', offer.price.onSale && 'is-sale')}>
                                {offer.price.onSale && (
                                  <span className="store-price__disc">-{offer.price.discountPercent}%</span>
                                )}
                                {offer.price.originalFormatted && (
                                  <span className="store-price__orig">{offer.price.originalFormatted}</span>
                                )}
                                <span className="store-price__curr">{offer.price.formatted}</span>
                              </span>
                            )}
                            <Button
                              size="sm"
                              variant="primary"
                              icon="external"
                              onClick={() => void handleOpenExternal(offer.url, offer.storeName)}
                            >
                              Open Store
                            </Button>
                          </div>
                        </li>
                      )
                    })}
                  </ul>
                ) : (
                  <p className="store-modal__empty">
                    No direct store release links listed on VNDB yet. You can search for this title directly on any storefront below.
                  </p>
                )}

                <div className="store-modal__search-more">
                  <span className="store-modal__search-label">Search directly on:</span>
                  <div className="store-modal__search-chips">
                    {visibleStores.slice(0, 6).map((store) => (
                      <Button
                        key={store.id}
                        size="sm"
                        variant="ghost"
                        icon="external"
                        onClick={() =>
                          void handleOpenExternal(
                            buildStoreSearchUrl(store, selectedItem.title, allowAdult),
                            store.name
                          )
                        }
                      >
                        {store.shortName}
                      </Button>
                    ))}
                  </div>
                </div>
              </div>
            </DialogBody>
            <DialogActions>
              {validSelectedVndbId && (
                <Button
                  variant="ghost"
                  icon="external"
                  onClick={() =>
                    void handleOpenExternal(`https://vndb.org/${validSelectedVndbId}`, 'VNDB')
                  }
                >
                  View on VNDB
                </Button>
              )}
              <Button variant="primary" onClick={() => setSelectedItem(null)}>
                Close
              </Button>
            </DialogActions>
          </>
        )}
      </Dialog>
    </div>
  )
}

const StoreHeroCarousel = memo(function StoreHeroCarousel({
  allowAdult,
  libraryCount,
  onSelectItem,
  onOpenExternal
}: {
  allowAdult: boolean
  libraryCount: number
  onSelectItem: (item: StoreCatalogItem) => void
  onOpenExternal: (url: string, storeName: string) => Promise<void>
}) {
  const cacheKey = `${allowAdult ? 'adult' : 'family'}:${libraryCount}`
  const cachedInit = bannerSessionCache.get(cacheKey)
  const freshInit =
    cachedInit && Date.now() - cachedInit.fetchedAt < SESSION_CACHE_TTL_MS ? cachedInit : null

  const [bannerItems, setBannerItems] = useState<StoreCatalogItem[]>(() => freshInit?.items ?? [])
  const [bannerLoading, setBannerLoading] = useState(() => !freshInit)
  const [slideIndex, setSlideIndex] = useState(0)
  const [carouselPaused, setCarouselPaused] = useState(false)
  const recSeqRef = useRef(0)

  useEffect(() => {
    const cached = bannerSessionCache.get(cacheKey)
    if (cached && Date.now() - cached.fetchedAt < SESSION_CACHE_TTL_MS) {
      setBannerItems(cached.items)
      setSlideIndex(0)
      setBannerLoading(false)
      return
    }
    const seq = ++recSeqRef.current
    setBannerLoading(true)
    services.store
      .getRecommendations({ allowAdult, limit: 5 })
      .then((res) => {
        if (recSeqRef.current !== seq) return
        setBoundedCache(bannerSessionCache, cacheKey, { items: res.items, fetchedAt: Date.now() }, BANNER_CACHE_MAX)
        setBannerItems(res.items)
        setSlideIndex(0)
      })
      .catch(() => {
        if (recSeqRef.current !== seq) return
        setBannerItems([])
      })
      .finally(() => {
        if (recSeqRef.current === seq) setBannerLoading(false)
      })
  }, [allowAdult, cacheKey])

  useEffect(() => {
    if (bannerItems.length <= 1 || carouselPaused || reducedMotion()) return
    const timer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return
      setSlideIndex((prev) => (prev + 1) % bannerItems.length)
    }, CAROUSEL_INTERVAL_MS)
    return () => window.clearInterval(timer)
  }, [bannerItems.length, carouselPaused])

  const stepSlide = (delta: number) => {
    if (bannerItems.length <= 1) return
    setSlideIndex((prev) => (prev + delta + bannerItems.length) % bannerItems.length)
  }

  const activeBanner = bannerItems[slideIndex] ?? null
  const activeBannerPrimaryOffer = activeBanner?.offers[0] ?? null

  return (
    <section
      className="store-carousel"
      aria-roledescription="carousel"
      aria-label="Curated visual novel recommendations"
      onMouseEnter={() => setCarouselPaused(true)}
      onMouseLeave={() => setCarouselPaused(false)}
      onFocusCapture={() => setCarouselPaused(true)}
      onBlurCapture={() => setCarouselPaused(false)}
    >
      {bannerLoading && bannerItems.length === 0 ? (
        <div className="store-carousel__skeleton skeleton" aria-busy="true" />
      ) : activeBanner ? (
        <>
          <div className="store-carousel__track" aria-hidden="true">
            {bannerItems.map((slide, idx) => {
              const imgSrc = slide.bannerUrl ?? slide.coverUrl
              const isCurrent = idx === slideIndex
              return (
                <div
                  key={slide.id}
                  className={cx('store-carousel__slide', isCurrent && 'is-active')}
                >
                  {imgSrc ? (
                    <img
                      src={imgSrc}
                      alt=""
                      className="store-carousel__img"
                      referrerPolicy="no-referrer"
                      decoding="async"
                    />
                  ) : (
                    <div className="store-carousel__fallback-bg" />
                  )}
                </div>
              )
            })}
          </div>

          <div className="store-carousel__scrim" aria-hidden="true" />

          {bannerItems.length > 1 && (
            <>
              <button
                type="button"
                className="store-carousel__arrow store-carousel__arrow--prev"
                aria-label="Previous recommended visual novel"
                data-nav=""
                onClick={() => stepSlide(-1)}
              >
                <Icon name="chevronLeft" size={20} />
              </button>
              <button
                type="button"
                className="store-carousel__arrow store-carousel__arrow--next"
                aria-label="Next recommended visual novel"
                data-nav=""
                onClick={() => stepSlide(1)}
              >
                <Icon name="chevronRight" size={20} />
              </button>
            </>
          )}

          <div className="store-carousel__content">
            {activeBanner.contentRating === 'restricted' && (
              <div className="store-carousel__eyebrow">
                <span className="store-card__r18">18+</span>
              </div>
            )}

            <h1 className="store-carousel__title">{activeBanner.title}</h1>
            <p className="store-carousel__meta">
              {[
                activeBanner.developer,
                activeBanner.releaseDate ? activeBanner.releaseDate.slice(0, 4) : null,
                activeBanner.rating !== null ? `${activeBanner.rating}% on VNDB` : null
              ]
                .filter(Boolean)
                .join(' · ')}
            </p>

            {activeBanner.description && (
              <p className="store-carousel__desc">{activeBanner.description}</p>
            )}

            <div className="store-carousel__actions">
              {activeBannerPrimaryOffer && (
                <Button
                  variant="primary"
                  icon="external"
                  onClick={() =>
                    void onOpenExternal(
                      activeBannerPrimaryOffer.url,
                      activeBannerPrimaryOffer.storeName
                    )
                  }
                >
                  {activeBannerPrimaryOffer.price
                    ? `${activeBannerPrimaryOffer.storeName} · ${activeBannerPrimaryOffer.price.formatted}`
                    : `View on ${activeBannerPrimaryOffer.storeName}`}
                </Button>
              )}
              <Button
                variant={activeBannerPrimaryOffer ? 'ghost' : 'primary'}
                icon="store"
                onClick={() => onSelectItem(activeBanner)}
              >
                {activeBanner.offers.length > 1
                  ? `All ${activeBanner.offers.length} Stores`
                  : 'Store Details'}
              </Button>
              {activeBannerPrimaryOffer?.price?.onSale && (
                <span className="store-carousel__sale-tag">
                  Save {activeBannerPrimaryOffer.price.discountPercent}%
                </span>
              )}
            </div>
          </div>

          {bannerItems.length > 1 && (
            <div className="store-carousel__dots" role="tablist" aria-label="Featured slides">
              {bannerItems.map((slide, idx) => (
                <button
                  key={slide.id}
                  type="button"
                  role="tab"
                  aria-selected={idx === slideIndex}
                  aria-label={`Show slide ${idx + 1}: ${slide.title}`}
                  className={cx('store-carousel__dot', idx === slideIndex && 'is-active')}
                  data-nav=""
                  onClick={() => setSlideIndex(idx)}
                />
              ))}
            </div>
          )}
        </>
      ) : (
        <div className="store-carousel__empty-hero">
          <div className="store-hero__eyebrow">
            <Icon name="store" size={18} />
            <span>Visual Novel Store Hub</span>
          </div>
          <h1 className="store-hero__title">Discover &amp; Buy Visual Novels</h1>
          <p className="store-hero__subtitle">
            Browse verified releases across DLsite, Steam, JAST USA, MangaGamer, GOG, and itch.io.
          </p>
        </div>
      )}
    </section>
  )
})

const StoreSearchForm = memo(function StoreSearchForm({
  submittedQuery,
  onSubmit,
  onClear
}: {
  submittedQuery: string
  onSubmit: (query: string) => void
  onClear: () => void
}) {
  const [searchInput, setSearchInput] = useState(submittedQuery)

  useEffect(() => {
    setSearchInput(submittedQuery)
  }, [submittedQuery])

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault()
    onSubmit(searchInput)
  }

  return (
    <form className="store-search" onSubmit={handleSubmit}>
      <div className="store-search__input-wrap">
        <Icon name="search" size={18} />
        <input
          type="search"
          className="store-search__input"
          aria-label="Search visual novels or enter a DLsite ID"
          placeholder="Search VN title or paste DLsite ID (e.g. RJ294126, VJ015000)…"
          value={searchInput}
          data-nav=""
          onChange={(e) => setSearchInput(e.target.value)}
        />
        {(searchInput || submittedQuery) && (
          <button
            type="button"
            className="store-search__clear"
            aria-label="Clear store search"
            data-nav=""
            onClick={() => {
              setSearchInput('')
              onClear()
            }}
          >
            <Icon name="close" size={16} />
          </button>
        )}
      </div>
      <Button type="submit" variant="primary" icon="search">
        Search
      </Button>
    </form>
  )
})

function StoreCoverImage({
  primarySrc,
  fallbackSrc,
  alt,
  className,
  lazy = false,
  onAllFailed
}: {
  primarySrc: string | null
  fallbackSrc: string | null
  alt: string
  className: string
  lazy?: boolean
  onAllFailed?: () => void
}) {
  const [stage, setStage] = useState<'primary' | 'fallback' | 'failed'>(
    primarySrc ? 'primary' : fallbackSrc ? 'fallback' : 'failed'
  )

  useEffect(() => {
    setStage(primarySrc ? 'primary' : fallbackSrc ? 'fallback' : 'failed')
  }, [primarySrc, fallbackSrc])

  if (stage === 'failed') return null
  const activeSrc = stage === 'primary' ? primarySrc : fallbackSrc
  if (!activeSrc) return null

  return (
    <img
      src={activeSrc}
      alt={alt}
      className={className}
      referrerPolicy="no-referrer"
      decoding="async"
      loading={lazy ? 'lazy' : undefined}
      onError={() => {
        if (stage === 'primary' && fallbackSrc && fallbackSrc !== primarySrc) {
          setStage('fallback')
        } else {
          setStage('failed')
          onAllFailed?.()
        }
      }}
    />
  )
}

const StoreCard = memo(function StoreCard({
  item,
  onSelect,
  onOpenOffer
}: {
  item: StoreCatalogItem
  onSelect: (item: StoreCatalogItem) => void
  onOpenOffer: (offer: StoreOffer) => void
}) {
  const [imgFailed, setImgFailed] = useState(false)
  const bestSale = item.offers.find((o) => o.price?.onSale)

  useEffect(() => {
    setImgFailed(false)
  }, [item.coverUrl, item.fallbackCoverUrl])

  const hasCover = Boolean(item.coverUrl || item.fallbackCoverUrl)
  const handleSelect = useCallback(() => onSelect(item), [onSelect, item])

  return (
    <article className="store-card">
      <button
        type="button"
        className="store-card__media"
        data-nav=""
        onClick={handleSelect}
        aria-label={`View store links for ${item.title}`}
      >
        {hasCover && !imgFailed ? (
          <StoreCoverImage
            primarySrc={item.coverUrl}
            fallbackSrc={item.fallbackCoverUrl ?? null}
            alt=""
            className="store-card__cover"
            lazy
            onAllFailed={() => setImgFailed(true)}
          />
        ) : (
          <div className="store-card__cover store-card__cover--fallback">
            <span>{item.title.slice(0, 2).toUpperCase()}</span>
          </div>
        )}
        <div className="store-card__badges">
          {item.rating !== null && (
            <span className="store-card__score">{item.rating}%</span>
          )}
          {item.contentRating === 'restricted' && (
            <span className="store-card__r18">18+</span>
          )}
          {bestSale?.price && (
            <span className="store-card__sale">-{bestSale.price.discountPercent}%</span>
          )}
        </div>
      </button>

      <div className="store-card__body">
        <button type="button" className="store-card__title-btn" onClick={handleSelect}>
          <h3 className="store-card__title">{item.title}</h3>
        </button>
        <p className="store-card__meta">
          {[item.developer, item.releaseDate ? item.releaseDate.slice(0, 4) : null]
            .filter(Boolean)
            .join(' · ') || 'Visual Novel'}
        </p>

        <div className="store-card__offers">
          {item.offers.length > 0 ? (
            item.offers.slice(0, 3).map((offer) => {
              const def = STORE_BY_ID[offer.storeId]
              return (
                <button
                  key={`${offer.storeId}-${offer.externalId}`}
                  type="button"
                  className="store-offer-chip"
                  style={{ '--store-accent': def?.accent ?? 'var(--accent)' } as React.CSSProperties}
                  onClick={() => onOpenOffer(offer)}
                  title={`Open on ${offer.storeName}`}
                >
                  <span className="store-pill__dot" style={{ background: def?.accent ?? 'var(--accent)' }} />
                  <span className="store-offer-chip__name">{def?.shortName ?? offer.storeName}</span>
                  {offer.price && (
                    <span className={cx('store-offer-chip__price', offer.price.onSale && 'is-sale')}>
                      {offer.price.formatted}
                    </span>
                  )}
                  <Icon name="external" size={12} />
                </button>
              )
            })
          ) : (
            <button type="button" className="store-offer-chip store-offer-chip--muted" onClick={handleSelect}>
              <span>Find stores…</span>
            </button>
          )}
          {item.offers.length > 3 && (
            <button type="button" className="store-offer-chip store-offer-chip--more" onClick={handleSelect}>
              +{item.offers.length - 3} more
            </button>
          )}
        </div>
      </div>
    </article>
  )
})
