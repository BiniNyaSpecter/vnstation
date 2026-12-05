/**
 * Resizes and compresses user-uploaded image files using client-side canvas.
 * This ensures uploaded profile avatars and custom banners stay feather-light
 * (~15KB - 75KB) and avoids database bloat, CORS errors, or broken external links.
 */
const ALLOWED_UPLOAD_MIME = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/webp'])
const MAX_UPLOAD_INPUT_BYTES = 15 * 1024 * 1024 // 15 MB

export async function processImageUpload(
  file: File,
  maxWidth: number,
  maxHeight: number,
  quality = 0.85
): Promise<string> {
  if (!ALLOWED_UPLOAD_MIME.has(file.type.toLowerCase())) {
    throw new Error('Please select a PNG, JPG, or WebP image file.')
  }
  if (file.size > MAX_UPLOAD_INPUT_BYTES) {
    throw new Error('Image file is too large (maximum 15 MB).')
  }

  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(new Error('Failed to read image file.'))
    reader.onload = () => {
      const img = new Image()
      img.onerror = () => reject(new Error('Failed to decode image.'))
      img.onload = () => {
        let width = img.naturalWidth || img.width
        let height = img.naturalHeight || img.height

        const scale = Math.min(1, maxWidth / width, maxHeight / height)
        width = Math.max(1, Math.round(width * scale))
        height = Math.max(1, Math.round(height * scale))

        const canvas = document.createElement('canvas')
        canvas.width = width
        canvas.height = height
        const ctx = canvas.getContext('2d')
        if (!ctx) {
          reject(new Error('Could not initialize image canvas.'))
          return
        }

        ctx.imageSmoothingEnabled = true
        ctx.imageSmoothingQuality = 'high'
        ctx.drawImage(img, 0, 0, width, height)

        // Prefer modern WebP (supports alpha channel + quality compression, ~15-70KB)
        // Fall back to JPEG for opaque photos, or canvas default if needed
        try {
          const webpData = canvas.toDataURL('image/webp', quality)
          if (webpData.startsWith('data:image/webp')) {
            resolve(webpData)
            return
          }
        } catch {
          // ignore
        }

        try {
          const jpegData = canvas.toDataURL('image/jpeg', quality)
          if (jpegData.startsWith('data:image/jpeg')) {
            resolve(jpegData)
            return
          }
        } catch {
          // ignore
        }

        resolve(canvas.toDataURL())
      }
      img.src = reader.result as string
    }
    reader.readAsDataURL(file)
  })
}
