import { useEffect, useState } from 'react'
import type { Game } from '@shared/types'
import { cx } from '@renderer/lib/cx'
import { clearDecodedImages, preloadImage } from '@renderer/lib/imageCache'
import { reducedMotion } from '@renderer/lib/motion'

export { clearDecodedImages, preloadImage }

type BackdropGame = Pick<Game, 'backgroundUrl' | 'backgroundFallbackUrl'>

interface Layer {
  key: number
  src: string
  /** Fixed when the layer is created, so a layer never changes class (and jumps) mid-fade. */
  enter: boolean
}

/**
 * Full-bleed artwork behind the content. Mounted once in `AppShell` so switching
 * tabs never unmounts and reloads the background image. When the selected game
 * changes, the new image is decoded in memory first, then fades in on top of the
 * current one; the layers beneath are dropped once it is fully opaque.
 */
export function Backdrop({
  game,
  drift = false,
  dimmed = false,
  hidden = false
}: {
  game?: BackdropGame | null
  drift?: boolean
  dimmed?: boolean
  hidden?: boolean
}) {
  const backgroundUrl = game?.backgroundUrl ?? ''
  const backgroundFallbackUrl = game?.backgroundFallbackUrl ?? ''
  const [layers, setLayers] = useState<Layer[]>(() => {
    if (backgroundUrl) void preloadImage(backgroundUrl)
    return backgroundUrl ? [{ key: 0, src: backgroundUrl, enter: false }] : []
  })

  useEffect(() => {
    if (hidden || !backgroundUrl) return
    let cancelled = false
    const show = (src: string): void => {
      if (cancelled) return
      setLayers((current) => {
        if (current.length === 0) return [{ key: 0, src, enter: false }]
        const top = current[current.length - 1]
        if (top.src === src) return current
        if (reducedMotion()) return [{ key: top.key + 1, src, enter: false }]
        // At most two older layers stay underneath, however fast the selection moves.
        return [...current.slice(-2), { key: top.key + 1, src, enter: true }]
      })
    }
    void preloadImage(backgroundUrl).then(async (ok) => {
      if (ok) return show(backgroundUrl)
      if (backgroundFallbackUrl) {
        await preloadImage(backgroundFallbackUrl)
        show(backgroundFallbackUrl)
      }
    })
    return () => {
      cancelled = true
    }
  }, [hidden, backgroundUrl, backgroundFallbackUrl])

  const settle = (key: number): void => setLayers((current) => current.filter((layer) => layer.key >= key))

  return (
    <div
      className={cx(
        'backdrop',
        drift && 'backdrop--drift',
        dimmed && 'backdrop--dim',
        hidden && 'is-hidden'
      )}
      aria-hidden="true"
    >
      <div className="backdrop__layers">
        {layers.map((layer) => (
          <BackdropImage
            key={layer.key}
            src={layer.src}
            fallback={backgroundFallbackUrl}
            enter={layer.enter}
            onEntered={() => settle(layer.key)}
          />
        ))}
      </div>
      <div className="backdrop__scrim" />
    </div>
  )
}

function BackdropImage({ src, fallback, enter, onEntered }: { src: string; fallback: string; enter: boolean; onEntered: () => void }) {
  const [failed, setFailed] = useState(false)
  return (
    <img
      className={enter ? 'backdrop__img backdrop__img--in' : 'backdrop__img'}
      src={failed ? fallback : src}
      alt=""
      decoding="async"
      draggable={false}
      onError={() => setFailed(true)}
      onAnimationEnd={(event) => {
        if (event.animationName === 'backdrop-in') onEntered()
      }}
    />
  )
}
