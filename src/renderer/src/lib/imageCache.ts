/**
 * Keeps a bounded LRU set of decoded HTMLImageElement instances pinned in memory so Blink
 * never evicts their decoded bitmap textures when switching tabs or restoring the window,
 * while preventing unbounded GPU/RAM growth over long sessions.
 */
const decodedImages = new Map<string, HTMLImageElement>()
const inFlightPreloads = new Map<string, Promise<boolean>>()
const DECODED_LIMIT = 16

export function clearDecodedImages(): void {
  decodedImages.clear()
  inFlightPreloads.clear()
}

export function preloadImage(src: string): Promise<boolean> {
  if (!src || typeof Image === 'undefined') return Promise.resolve(false)
  const hit = decodedImages.get(src)
  if (hit) {
    decodedImages.delete(src)
    decodedImages.set(src, hit)
    return Promise.resolve(true)
  }
  const pending = inFlightPreloads.get(src)
  if (pending) return pending

  const image = new Image()
  image.decoding = 'async'
  image.src = src
  const promise = image
    .decode()
    .then(
      () => {
        if (decodedImages.size >= DECODED_LIMIT) {
          const oldest = decodedImages.keys().next().value
          if (oldest !== undefined) decodedImages.delete(oldest)
        }
        decodedImages.set(src, image)
        return true
      },
      () => false
    )
    .finally(() => {
      inFlightPreloads.delete(src)
    })

  inFlightPreloads.set(src, promise)
  return promise
}
