import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream, existsSync } from 'node:fs'
import { mkdir, readdir, rename, unlink } from 'node:fs/promises'
import { basename, isAbsolute, join, relative, resolve } from 'node:path'
import type { CheckUpdateOptions, UpdateReleaseInfo, UpdateState, UpdaterApi } from '@shared/updater'
import { UserFacingError } from '../errors'
import type { HttpResponse } from '../metadata/http'

const GITHUB_OWNER = 'BiniNyaSpecter'
const GITHUB_REPO = 'vnstation'
const RELEASES_API_URL = `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/releases?per_page=15`
export const RELEASES_PAGE_URL = `https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}/releases`
const RELEASES_PATH_PREFIX = `/${GITHUB_OWNER}/${GITHUB_REPO}/releases`

const ALLOWED_DOWNLOAD_HOSTS = new Set([
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com'
])

const MAX_REDIRECT_HOPS = 5
const MAX_INSTALLER_BYTES = 512 * 1024 * 1024 // 512 MB cap
const MAX_MANIFEST_BYTES = 256 * 1024 // 256 KB cap

export interface UpdaterHttpResponse extends HttpResponse {
  body?: ReadableStream<Uint8Array> | null
}

export type UpdaterFetcher = (
  url: string,
  init?: {
    method?: string
    headers?: Record<string, string>
    signal?: AbortSignal
    redirect?: 'follow' | 'error' | 'manual'
  }
) => Promise<UpdaterHttpResponse>

export interface UpdaterServiceDeps {
  currentVersion: string
  userAgent: string
  downloadDir: string
  fetcher: UpdaterFetcher
  openExternal: (url: string) => Promise<void>
  launchInstaller: (installerPath: string) => Promise<void>
}

interface ParsedSemver {
  major: number
  minor: number
  patch: number
  prerelease: Array<number | string>
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

const str = (v: unknown): string | null =>
  typeof v === 'string' && v.trim() !== '' ? v.trim() : null

const num = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) ? v : null

export function parseSemver(raw: string): ParsedSemver | null {
  const cleaned = raw.trim().replace(/^v/i, '').split('+')[0] ?? ''
  const match = /^(\d+)\.(\d+)(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?$/.exec(cleaned)
  if (!match) return null
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = match[3] !== undefined ? Number(match[3]) : 0
  const prerelease = match[4]
    ? match[4].split('.').map((part) => (/^\d+$/.test(part) ? Number(part) : part.toLowerCase()))
    : []
  return { major, minor, patch, prerelease }
}

/**
 * Compares two SemVer strings (`a` vs `b`).
 * Returns >0 when `a` is newer than `b`, <0 when older, 0 when equal.
 */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  if (!pa || !pb) return 0
  if (pa.major !== pb.major) return pa.major - pb.major
  if (pa.minor !== pb.minor) return pa.minor - pb.minor
  if (pa.patch !== pb.patch) return pa.patch - pb.patch

  const aPre = pa.prerelease
  const bPre = pb.prerelease
  if (aPre.length === 0 && bPre.length === 0) return 0
  if (aPre.length === 0) return 1
  if (bPre.length === 0) return -1

  const len = Math.max(aPre.length, bPre.length)
  for (let i = 0; i < len; i++) {
    const ai = aPre[i]
    const bi = bPre[i]
    if (ai === undefined) return -1
    if (bi === undefined) return 1
    if (ai === bi) continue
    if (typeof ai === 'number' && typeof bi === 'number') return ai - bi
    if (typeof ai === 'number') return -1
    if (typeof bi === 'number') return 1
    return ai < bi ? -1 : 1
  }
  return 0
}

/**
 * Extracts the expected base64 SHA-512 hash for `installerName` from an electron-builder `latest.yml`.
 * Parses each YAML list item cleanly regardless of field ordering (`url` before/after `sha512`).
 */
export function parseLatestYmlSha512(yamlText: string, installerName: string): string | null {
  const lines = yamlText.split(/\r?\n/)
  const target = installerName.trim().toLowerCase()

  let inFilesSection = false
  let currentItem: { url: string | null; sha512: string | null } | null = null
  const items: Array<{ url: string | null; sha512: string | null }> = []
  let topLevelPath: string | null = null
  let topLevelSha: string | null = null

  const unquote = (raw: string): string => raw.trim().replace(/^['"]|['"]$/g, '')

  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (!trimmed || trimmed.startsWith('#')) continue

    const isTopLevel = !rawLine.startsWith(' ') && !rawLine.startsWith('\t')
    if (isTopLevel) {
      if (currentItem) {
        items.push(currentItem)
        currentItem = null
      }
      if (/^files:\s*$/i.test(trimmed)) {
        inFilesSection = true
        continue
      }
      inFilesSection = false
      const pMatch = /^path:\s*(.+)$/i.exec(trimmed)
      if (pMatch) topLevelPath = unquote(pMatch[1]).toLowerCase()
      const sMatch = /^sha512:\s*([A-Za-z0-9+/=]+)$/i.exec(trimmed)
      if (sMatch) topLevelSha = sMatch[1]
      continue
    }

    if (inFilesSection) {
      if (trimmed.startsWith('-')) {
        if (currentItem) items.push(currentItem)
        currentItem = { url: null, sha512: null }
        const rest = trimmed.slice(1).trim()
        const uMatch = /^url:\s*(.+)$/i.exec(rest)
        if (uMatch) currentItem.url = unquote(uMatch[1]).toLowerCase()
        const sMatch = /^sha512:\s*([A-Za-z0-9+/=]+)$/i.exec(rest)
        if (sMatch) currentItem.sha512 = sMatch[1]
      } else if (currentItem) {
        const uMatch = /^url:\s*(.+)$/i.exec(trimmed)
        if (uMatch) currentItem.url = unquote(uMatch[1]).toLowerCase()
        const sMatch = /^sha512:\s*([A-Za-z0-9+/=]+)$/i.exec(trimmed)
        if (sMatch) currentItem.sha512 = sMatch[1]
      }
    }
  }
  if (currentItem) items.push(currentItem)

  const matchedItem = items.find((item) => item.url === target && item.sha512)
  if (matchedItem?.sha512) return matchedItem.sha512

  if (topLevelSha && topLevelPath === target) {
    return topLevelSha
  }
  return null
}

export function validateReleasePageUrl(rawUrl?: string): string {
  if (!rawUrl || !rawUrl.trim()) return RELEASES_PAGE_URL
  let parsed: URL
  try {
    parsed = new URL(rawUrl.trim())
  } catch {
    throw new UserFacingError('Invalid release URL.')
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.hostname.toLowerCase() !== 'github.com' ||
    parsed.port !== '' ||
    parsed.username !== '' ||
    parsed.password !== ''
  ) {
    throw new UserFacingError('Release link must point to VNStation on GitHub.')
  }
  const pathLower = parsed.pathname.toLowerCase()
  const prefixLower = RELEASES_PATH_PREFIX.toLowerCase()
  if (pathLower !== prefixLower && !pathLower.startsWith(`${prefixLower}/`)) {
    throw new UserFacingError('Release link must point to VNStation on GitHub.')
  }
  return parsed.toString()
}

export function validateDownloadUrl(rawUrl: string): string {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new UserFacingError('Invalid update download URL.')
  }
  if (
    parsed.protocol !== 'https:' ||
    !ALLOWED_DOWNLOAD_HOSTS.has(parsed.hostname.toLowerCase()) ||
    parsed.port !== '' ||
    parsed.username !== '' ||
    parsed.password !== ''
  ) {
    throw new UserFacingError('Update download host is not trusted.')
  }
  return parsed.toString()
}

function isContainedInDir(parentDir: string, targetPath: string): boolean {
  const base = resolve(parentDir)
  const target = resolve(targetPath)
  const rel =
    process.platform === 'win32'
      ? relative(base.toLowerCase(), target.toLowerCase())
      : relative(base, target)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

async function computeFileSha512(filePath: string): Promise<string> {
  return new Promise<string>((res, rej) => {
    const hash = createHash('sha512')
    const stream = createReadStream(filePath)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('error', (err) => rej(err))
    stream.on('end', () => res(hash.digest('base64')))
  })
}

export class UpdaterService implements UpdaterApi {
  private state: UpdateState
  private readonly listeners = new Set<(state: UpdateState) => void>()
  private downloadAbort: AbortController | null = null
  private activeDownloadId: string | null = null
  private verifiedHash: string | null = null
  private checkingPromise: Promise<UpdateState> | null = null

  constructor(private readonly deps: UpdaterServiceDeps) {
    this.state = {
      status: 'idle',
      currentVersion: deps.currentVersion,
      available: null,
      progress: null,
      downloadedPath: null,
      verifiedSha512: false,
      checkedAt: null,
      error: null
    }
  }

  private setState(patch: Partial<UpdateState>): UpdateState {
    this.state = { ...this.state, ...patch }
    const snapshot = this.snapshot()
    for (const listener of this.listeners) {
      try {
        listener(snapshot)
      } catch {
        // Isolate listener failures
      }
    }
    return snapshot
  }

  private snapshot(): UpdateState {
    return {
      ...this.state,
      available: this.state.available ? { ...this.state.available } : null,
      progress: this.state.progress ? { ...this.state.progress } : null
    }
  }

  async getState(): Promise<UpdateState> {
    return this.snapshot()
  }

  subscribe(listener: (state: UpdateState) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  async openReleasePage(url?: string): Promise<boolean> {
    const safeUrl = validateReleasePageUrl(url ?? this.state.available?.releaseUrl)
    await this.deps.openExternal(safeUrl)
    return true
  }

  async checkForUpdates(options: CheckUpdateOptions): Promise<UpdateState> {
    if (this.state.status === 'downloading') {
      return this.snapshot()
    }
    if (this.checkingPromise) return this.checkingPromise

    const task = this.runCheck(Boolean(options.includePrereleases))
    this.checkingPromise = task
    try {
      return await task
    } finally {
      this.checkingPromise = null
    }
  }

  private async runCheck(includePrereleases: boolean): Promise<UpdateState> {
    this.setState({ status: 'checking', error: null })
    const checkedAt = new Date().toISOString()

    try {
      const res = await this.deps.fetcher(RELEASES_API_URL, {
        method: 'GET',
        headers: {
          Accept: 'application/vnd.github+json',
          'User-Agent': this.deps.userAgent
        },
        redirect: 'error'
      })
      if (res.status === 403 || res.status === 429) {
        return this.setState({
          status: 'error',
          checkedAt,
          error: 'GitHub rate limit reached. Try checking again in a few minutes or open the Releases page.'
        })
      }
      if (!res.ok) {
        return this.setState({
          status: 'error',
          checkedAt,
          error: `Could not reach GitHub Releases (HTTP ${res.status}).`
        })
      }

      const raw = await res.json().catch(() => null)
      if (!Array.isArray(raw)) {
        return this.setState({
          status: 'error',
          checkedAt,
          error: 'Received an unexpected response from GitHub Releases.'
        })
      }

      let best: UpdateReleaseInfo | null = null
      for (const entry of raw) {
        if (!isRecord(entry) || entry.draft === true) continue
        const prerelease = entry.prerelease === true
        if (prerelease && !includePrereleases) continue

        const tagName = str(entry.tag_name)
        if (!tagName || !parseSemver(tagName)) continue
        const version = tagName.replace(/^v/i, '')

        if (compareSemver(version, this.deps.currentVersion) <= 0) continue
        if (best && compareSemver(version, best.version) <= 0) continue

        const releaseUrl = str(entry.html_url) ?? `${RELEASES_PAGE_URL}/tag/${encodeURIComponent(tagName)}`
        const assets = Array.isArray(entry.assets) ? entry.assets.filter(isRecord) : []

        let installerName: string | null = null
        let installerUrl: string | null = null
        let installerSize: number | null = null
        let manifestUrl: string | null = null

        for (const asset of assets) {
          const name = str(asset.name)
          const dlUrl = str(asset.browser_download_url)
          if (!name || !dlUrl) continue
          try {
            validateDownloadUrl(dlUrl)
          } catch {
            continue
          }
          const lower = name.toLowerCase()
          if (lower.endsWith('.exe') && (!installerUrl || (lower.includes('setup') && !installerName?.toLowerCase().includes('setup')))) {
            installerName = name
            installerUrl = dlUrl
            installerSize = num(asset.size)
          } else if (lower === 'latest.yml' && !manifestUrl) {
            manifestUrl = dlUrl
          }
        }

        best = {
          version,
          tagName,
          title: str(entry.name) ?? `VNStation ${tagName}`,
          notes: (str(entry.body) ?? '').slice(0, 8_000),
          publishedAt: str(entry.published_at),
          prerelease,
          releaseUrl,
          installerName,
          installerUrl,
          installerSize,
          manifestUrl
        }
      }

      if (!best) {
        this.verifiedHash = null
        return this.setState({
          status: 'up-to-date',
          available: null,
          progress: null,
          downloadedPath: null,
          verifiedSha512: false,
          checkedAt,
          error: null
        })
      }

      // Only reuse an already-downloaded installer if its on-disk SHA-512 still matches
      let sameDownloaded = false
      if (
        this.state.downloadedPath &&
        this.verifiedHash &&
        this.state.available?.version === best.version &&
        existsSync(this.state.downloadedPath)
      ) {
        const diskHash = await computeFileSha512(this.state.downloadedPath).catch(() => null)
        sameDownloaded = diskHash === this.verifiedHash
      }

      if (!sameDownloaded) {
        this.verifiedHash = null
      }

      return this.setState({
        status: sameDownloaded ? 'downloaded' : 'available',
        available: best,
        progress: sameDownloaded ? this.state.progress : null,
        downloadedPath: sameDownloaded ? this.state.downloadedPath : null,
        verifiedSha512: sameDownloaded,
        checkedAt,
        error: null
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Network error while checking for updates.'
      return this.setState({
        status: 'error',
        checkedAt,
        error: msg
      })
    }
  }

  /**
   * Fetches an allowlisted download URL using manual redirect handling so every redirect hop
   * is validated against `ALLOWED_DOWNLOAD_HOSTS` (preventing redirects to untrusted hosts or HTTP).
   */
  private async fetchWithSafeRedirects(
    initialUrl: string,
    signal: AbortSignal
  ): Promise<UpdaterHttpResponse> {
    let currentUrl = validateDownloadUrl(initialUrl)

    for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
      const res = await this.deps.fetcher(currentUrl, {
        method: 'GET',
        headers: { 'User-Agent': this.deps.userAgent },
        signal,
        redirect: 'manual'
      })

      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location')
        if (!location) {
          throw new UserFacingError('Update server returned an incomplete redirect.')
        }
        const resolvedNext = new URL(location, currentUrl).toString()
        currentUrl = validateDownloadUrl(resolvedNext)
        continue
      }

      return res
    }

    throw new UserFacingError('Too many redirects while downloading update.')
  }

  async downloadUpdate(): Promise<UpdateState> {
    const release = this.state.available
    if (!release || !release.installerUrl || !release.installerName) {
      throw new UserFacingError('No downloadable Windows installer is available for this release.')
    }
    if (!release.manifestUrl) {
      throw new UserFacingError(
        'This release does not include a latest.yml SHA-512 checksum manifest. Please download it manually from GitHub Releases.'
      )
    }
    if (this.state.status === 'downloading') {
      return this.snapshot()
    }

    const safeUrl = validateDownloadUrl(release.installerUrl)
    const safeManifestUrl = validateDownloadUrl(release.manifestUrl)
    const safeFileName = basename(release.installerName).replace(/[^A-Za-z0-9._-]/g, '_')
    if (!safeFileName.toLowerCase().endsWith('.exe')) {
      throw new UserFacingError('Release asset is not a Windows installer executable.')
    }

    await mkdir(this.deps.downloadDir, { recursive: true })
    const destPath = resolve(join(this.deps.downloadDir, safeFileName))
    if (!isContainedInDir(this.deps.downloadDir, destPath)) {
      throw new UserFacingError('Invalid update destination path.')
    }
    const downloadId = randomUUID()
    const partPath = `${destPath}.${downloadId}.part`

    const controller = new AbortController()
    this.downloadAbort = controller
    this.activeDownloadId = downloadId
    this.verifiedHash = null

    this.setState({
      status: 'downloading',
      progress: { downloadedBytes: 0, totalBytes: release.installerSize, percent: 0 },
      downloadedPath: null,
      verifiedSha512: false,
      error: null
    })

    try {
      // Fail-closed: fetch and parse latest.yml SHA-512 first; refuse unverified downloads
      const expectedSha512 = await this.fetchExpectedSha512(
        safeManifestUrl,
        release.installerName,
        controller.signal
      )
      if (!expectedSha512) {
        throw new UserFacingError(
          'Could not retrieve a valid SHA-512 checksum from latest.yml — refusing unverified download.'
        )
      }

      const res = await this.fetchWithSafeRedirects(safeUrl, controller.signal)
      if (!res.ok) {
        throw new UserFacingError(`Installer download failed (HTTP ${res.status}).`)
      }

      const contentLenHeader = res.headers.get('content-length')
      const totalBytes =
        contentLenHeader && /^\d+$/.test(contentLenHeader)
          ? Number(contentLenHeader)
          : release.installerSize
      if (totalBytes !== null && totalBytes > MAX_INSTALLER_BYTES) {
        throw new UserFacingError('Installer exceeds the maximum permitted download size.')
      }

      const hasher = createHash('sha512')
      const writer = createWriteStream(partPath)
      let streamError: Error | null = null
      writer.on('error', (err) => {
        streamError = err
      })

      let downloadedBytes = 0
      let lastReportAt = 0

      try {
        if (res.body && typeof res.body.getReader === 'function') {
          const reader = res.body.getReader()
          while (true) {
            if (streamError) throw streamError
            const { done, value } = await reader.read()
            if (done) break
            if (!value || value.byteLength === 0) continue
            downloadedBytes += value.byteLength
            if (downloadedBytes > MAX_INSTALLER_BYTES) {
              await reader.cancel().catch(() => undefined)
              throw new UserFacingError('Installer download exceeded maximum allowed size.')
            }
            hasher.update(value)
            await new Promise<void>((resWrite, rejWrite) => {
              if (streamError) {
                rejWrite(streamError)
                return
              }
              writer.write(value, (err) => (err ? rejWrite(err) : resWrite()))
            })
            const now = Date.now()
            if (now - lastReportAt >= 150 && this.activeDownloadId === downloadId) {
              lastReportAt = now
              const percent = totalBytes && totalBytes > 0
                ? Math.min(99, Math.round((downloadedBytes / totalBytes) * 100))
                : 0
              this.setState({
                progress: { downloadedBytes, totalBytes, percent }
              })
            }
          }
        } else {
          const buf = new Uint8Array(await res.arrayBuffer())
          if (buf.byteLength > MAX_INSTALLER_BYTES) {
            throw new UserFacingError('Installer download exceeded maximum allowed size.')
          }
          hasher.update(buf)
          await new Promise<void>((resWrite, rejWrite) => {
            if (streamError) {
              rejWrite(streamError)
              return
            }
            writer.write(buf, (err) => (err ? rejWrite(err) : resWrite()))
          })
          downloadedBytes = buf.byteLength
        }

        await new Promise<void>((resEnd, rejEnd) => {
          if (streamError) {
            rejEnd(streamError)
            return
          }
          writer.end((err?: Error | null) => (err ? rejEnd(err) : resEnd()))
        })
      } catch (writeErr) {
        writer.destroy()
        await unlink(partPath).catch(() => undefined)
        throw writeErr
      }

      if (controller.signal.aborted || this.activeDownloadId !== downloadId) {
        await unlink(partPath).catch(() => undefined)
        return this.snapshot()
      }

      const actualSha512 = hasher.digest('base64')
      if (actualSha512 !== expectedSha512) {
        await unlink(partPath).catch(() => undefined)
        throw new UserFacingError(
          'Downloaded installer failed SHA-512 integrity verification and was discarded.'
        )
      }

      // Clean up older installers before promoting the verified binary
      await this.cleanupOldInstallers(safeFileName)
      await unlink(destPath).catch(() => undefined)
      await rename(partPath, destPath)

      this.verifiedHash = expectedSha512
      return this.setState({
        status: 'downloaded',
        progress: { downloadedBytes, totalBytes: totalBytes ?? downloadedBytes, percent: 100 },
        downloadedPath: destPath,
        verifiedSha512: true,
        error: null
      })
    } catch (err) {
      await unlink(partPath).catch(() => undefined)
      // Do not clobber state if a newer download superseded this cancelled one
      if (this.activeDownloadId !== downloadId) {
        return this.snapshot()
      }
      if (controller.signal.aborted) {
        return this.setState({
          status: 'available',
          progress: null,
          downloadedPath: null,
          verifiedSha512: false,
          error: null
        })
      }
      const msg = err instanceof Error ? err.message : 'Download failed.'
      return this.setState({
        status: 'error',
        progress: null,
        downloadedPath: null,
        verifiedSha512: false,
        error: msg
      })
    } finally {
      if (this.activeDownloadId === downloadId) {
        this.activeDownloadId = null
      }
      if (this.downloadAbort === controller) {
        this.downloadAbort = null
      }
    }
  }

  async cancelDownload(): Promise<UpdateState> {
    if (this.downloadAbort) {
      this.downloadAbort.abort()
      this.downloadAbort = null
    }
    this.activeDownloadId = null
    if (this.state.status === 'downloading') {
      return this.setState({
        status: this.state.available ? 'available' : 'idle',
        progress: null,
        error: null
      })
    }
    return this.snapshot()
  }

  async installUpdate(): Promise<boolean> {
    const filePath = this.state.downloadedPath
    if (!filePath || !existsSync(filePath)) {
      throw new UserFacingError('Download the update installer before installing.')
    }
    if (!this.state.verifiedSha512 || !this.verifiedHash) {
      throw new UserFacingError('Refused to run an installer without SHA-512 verification.')
    }
    if (!isContainedInDir(this.deps.downloadDir, filePath)) {
      throw new UserFacingError('Refused to launch an installer outside the update cache.')
    }

    // Re-hash immediately before execution to eliminate TOCTOU tampering on disk
    const currentHash = await computeFileSha512(filePath)
    if (currentHash !== this.verifiedHash) {
      await unlink(filePath).catch(() => undefined)
      this.verifiedHash = null
      this.setState({
        status: 'error',
        downloadedPath: null,
        verifiedSha512: false,
        error: 'The downloaded installer changed on disk and failed SHA-512 verification.'
      })
      throw new UserFacingError('The downloaded installer failed pre-launch SHA-512 verification.')
    }

    await this.deps.launchInstaller(resolve(filePath))
    return true
  }

  private async cleanupOldInstallers(keepFileName: string): Promise<void> {
    try {
      const files = await readdir(this.deps.downloadDir)
      for (const file of files) {
        if (file === keepFileName || file.endsWith('.part')) continue
        if (file.toLowerCase().endsWith('.exe')) {
          await unlink(join(this.deps.downloadDir, file)).catch(() => undefined)
        }
      }
    } catch {
      // Best-effort cleanup
    }
  }

  private async fetchExpectedSha512(
    manifestUrl: string,
    installerName: string,
    signal: AbortSignal
  ): Promise<string | null> {
    try {
      const res = await this.fetchWithSafeRedirects(manifestUrl, signal)
      if (!res.ok) return null
      const buf = await res.arrayBuffer()
      if (buf.byteLength > MAX_MANIFEST_BYTES) return null
      const yaml = new TextDecoder('utf-8').decode(buf)
      return parseLatestYmlSha512(yaml, installerName)
    } catch {
      return null
    }
  }
}
