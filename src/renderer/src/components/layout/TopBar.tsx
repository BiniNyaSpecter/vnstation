import { memo, useEffect, useRef, useState } from 'react'
import { APP_CONFIG } from '@shared/app-config'
import appLogo from '@renderer/assets/logo.png'
import { formatClock } from '@renderer/lib/format'
import { cx } from '@renderer/lib/cx'
import { Button, IconButton } from '@renderer/components/ui/Button'
import { Icon } from '@renderer/components/ui/Icon'
import { useAppStore } from '@renderer/state/appStore'
import { TopNav } from './TopNav'

const TopBarClock = memo(function TopBarClock() {
  const [now, setNow] = useState(() => new Date())
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') setNow(new Date())
    }, 30_000)
    return () => window.clearInterval(timer)
  }, [])
  return (
    <time className="clock" dateTime={now.toISOString()}>
      {formatClock(now)}
    </time>
  )
})

export function TopBar() {
  const navLayout = useAppStore((state) => state.prefs.navLayout)
  const route = useAppStore((state) => state.route)
  const onSettings = useAppStore((state) => state.history[0].name === 'settings')
  const navigate = useAppStore((state) => state.navigate)
  const search = useAppStore((state) => state.search)
  const setSearch = useAppStore((state) => state.setSearch)
  const openDialog = useAppStore((state) => state.openDialog)
  const showingSamples = useAppStore((state) => state.games.some((game) => game.isSample))
  const updateAvailable = useAppStore((state) =>
    state.updateState && (state.updateState.status === 'available' || state.updateState.status === 'downloaded')
      ? state.updateState.available
      : null
  )
  const [online, setOnline] = useState(() => (typeof navigator !== 'undefined' ? navigator.onLine : true))
  const [scrolledDown, setScrolledDown] = useState(false)
  const scrolledRef = useRef(false)

  useEffect(() => {
    const onOnline = (): void => setOnline(true)
    const onOffline = (): void => setOnline(false)
    window.addEventListener('online', onOnline)
    window.addEventListener('offline', onOffline)
    return () => {
      window.removeEventListener('online', onOnline)
      window.removeEventListener('offline', onOffline)
    }
  }, [])

  useEffect(() => {
    if (route.name === 'messages') {
      if (scrolledRef.current) {
        scrolledRef.current = false
        setScrolledDown(false)
      }
      return
    }
    const scroller = document.querySelector<HTMLElement>('[data-scroll-y]')
    const next = (scroller?.scrollTop ?? 0) > 12
    if (scrolledRef.current !== next) {
      scrolledRef.current = next
      setScrolledDown(next)
    }
  }, [route])

  useEffect(() => {
    const onScroll = (event: Event): void => {
      const target = event.target
      if (!(target instanceof HTMLElement) || !target.hasAttribute('data-scroll-y')) return
      if (target.closest('.messenger')) return
      const next = target.scrollTop > 12
      if (scrolledRef.current !== next) {
        scrolledRef.current = next
        setScrolledDown(next)
      }
    }
    window.addEventListener('scroll', onScroll, { capture: true, passive: true })
    return () => window.removeEventListener('scroll', onScroll, { capture: true })
  }, [])

  return (
    <header className={cx('topbar', scrolledDown && 'topbar--hidden')}>
      {navLayout === 'top' && (
        <>
          <img
            src={appLogo}
            alt={APP_CONFIG.name}
            className="topbar__mark"
            width={30}
            height={30}
            draggable={false}
          />
          <TopNav />
        </>
      )}
      <div className="topbar__cluster">
        {updateAvailable && (
          <button
            type="button"
            className="preview-pill preview-pill--update"
            title={`VNStation v${updateAvailable.version} is ready — open Settings to update`}
            onClick={() => navigate({ name: 'settings' })}
          >
            Update v{updateAvailable.version}
          </button>
        )}
        {!online && (
          <span className="preview-pill" title="You are offline. Your library and games work normally; online VNDB lookups will resume when you reconnect.">
            Offline
          </span>
        )}
        {showingSamples && (
          <span className="preview-pill" title="Sample games are invented, for previewing the interface. Remove them in Settings.">
            Sample games shown
          </span>
        )}
        <label className={cx('search', Boolean(search) && 'is-active')}>
          <Icon name="search" size={18} />
          <input
            id="global-search"
            type="search"
            placeholder="Search your library"
            aria-label="Search your library"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </label>
        <Button icon="plus" aria-label="Add game" onClick={() => openDialog({ type: 'add-game' })}>
          Add game
        </Button>
        {navLayout === 'top' && (
          <IconButton
            icon="settings"
            label="Settings"
            className={cx('icon-btn--plain', onSettings && 'is-active')}
            aria-current={onSettings ? 'page' : undefined}
            onClick={() => navigate({ name: 'settings' })}
          />
        )}
        <TopBarClock />
      </div>
    </header>
  )
}
