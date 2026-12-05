import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { LibraryStore } from '../src/main/db/libraryStore'
import { openLibraryDatabase } from '../src/main/db/openLibraryDatabase'
import {
  UpdaterService,
  compareSemver,
  parseLatestYmlSha512,
  validateDownloadUrl,
  validateReleasePageUrl,
  type UpdaterFetcher
} from '../src/main/updater/updaterService'
import { sanitizePrefs } from '../src/renderer/src/lib/prefs'
import { InMemoryLibraryRepository } from '../src/renderer/src/services/inMemoryLibraryRepository'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('v1.3 features — bulk collections, in-app updater, and tray prefs', () => {
  it('bulk-updates collection membership atomically in SQLite LibraryStore and InMemoryLibraryRepository', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'vnstation-bulk-col-'))
    tempDirs.push(dir)
    const db = openLibraryDatabase(join(dir, 'library.db'))
    try {
      const store = new LibraryStore(db)
      const g1 = await store.addGame({
        title: 'Steins;Gate',
        launch: { executablePath: 'C:\\VN\\sg.exe', workingDirectory: 'C:\\VN', arguments: '' }
      })
      const g2 = await store.addGame({
        title: 'Clannad',
        launch: { executablePath: 'C:\\VN\\clannad.exe', workingDirectory: 'C:\\VN', arguments: '' }
      })
      const g3 = await store.addGame({
        title: 'Muv-Luv',
        launch: { executablePath: 'C:\\VN\\ml.exe', workingDirectory: 'C:\\VN', arguments: '' }
      })

      const col = await store.createCollection({ name: 'Favorites Shelf', description: 'Top picks' })

      // Bulk add 3 games (including a duplicate ID that should be deduplicated)
      await store.setCollectionGames(col.id, [g1.id, g2.id, g3.id, g1.id])
      let snap = await store.load()
      expect(snap.collections.find((c) => c.id === col.id)?.gameIds).toEqual([g1.id, g2.id, g3.id])

      // Bulk replace & reorder: remove g2, reverse g3 before g1
      await store.setCollectionGames(col.id, [g3.id, g1.id])
      snap = await store.load()
      expect(snap.collections.find((c) => c.id === col.id)?.gameIds).toEqual([g3.id, g1.id])

      // Reject unknown collection or unknown game
      await expect(store.setCollectionGames('collection-missing', [g1.id])).rejects.toThrow(/no longer exists/i)
      await expect(store.setCollectionGames(col.id, [g1.id, 'game-missing'])).rejects.toThrow(/no longer in your library/i)

      // InMemoryLibraryRepository parity
      const mem = new InMemoryLibraryRepository(snap)
      await mem.setCollectionGames(col.id, [g2.id])
      const memSnap = await mem.load()
      expect(memSnap.collections.find((c) => c.id === col.id)?.gameIds).toEqual([g2.id])
    } finally {
      db.close()
    }
  })

  it('orders SemVer versions and parses latest.yml SHA-512 hashes accurately', () => {
    expect(compareSemver('1.2.0-beta.2', '1.2.0-beta.1')).toBeGreaterThan(0)
    expect(compareSemver('1.2.0', '1.2.0-beta.1')).toBeGreaterThan(0)
    expect(compareSemver('1.3.0-beta.1', '1.2.0')).toBeGreaterThan(0)
    expect(compareSemver('v1.2.0-beta.1', '1.2.0-beta.1')).toBe(0)
    expect(compareSemver('1.0.0-beta.1', '1.2.0-beta.1')).toBeLessThan(0)

    const sampleYml = [
      'version: 1.3.0-beta.1',
      'files:',
      '  - url: VNStation-Setup-1.3.0-beta.1.exe',
      '    sha512: ABCDEF123456==',
      '    size: 123456',
      'path: VNStation-Setup-1.3.0-beta.1.exe',
      'sha512: ABCDEF123456=='
    ].join('\n')
    expect(parseLatestYmlSha512(sampleYml, 'VNStation-Setup-1.3.0-beta.1.exe')).toBe('ABCDEF123456==')
    expect(parseLatestYmlSha512(sampleYml, 'other.exe')).toBeNull()

    // Reversed YAML key order inside files list and top-level fields
    const reversedYml = [
      'version: 1.3.0',
      'files:',
      '  - sha512: REVERSEDHASH==',
      '    url: VNStation-Setup-1.3.0.exe',
      'sha512: TOPHASH==',
      'path: VNStation-Setup-1.3.0.exe'
    ].join('\n')
    expect(parseLatestYmlSha512(reversedYml, 'VNStation-Setup-1.3.0.exe')).toBe('REVERSEDHASH==')
  })

  it('checks GitHub releases, downloads installer with SHA-512 verification, and blocks tampered files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'vnstation-updater-'))
    tempDirs.push(dir)

    const installerBytes = new Uint8Array(Buffer.from('fake-nsis-installer-payload-v1.3'))
    const goodHash = createHash('sha512').update(installerBytes).digest('base64')
    let serveTampered = false

    const fetcher: UpdaterFetcher = async (url) => {
      if (url.includes('/releases?')) {
        return new Response(
          JSON.stringify([
            {
              tag_name: 'v1.3.0-beta.1',
              name: 'VNStation v1.3 Public Beta',
              body: '- Bulk collections\n- In-app updater\n- System tray',
              draft: false,
              prerelease: true,
              published_at: '2026-12-05T10:00:00Z',
              html_url: 'https://github.com/BiniNyaSpecter/vnstation/releases/tag/v1.3.0-beta.1',
              assets: [
                {
                  name: 'VNStation-Setup-1.3.0-beta.1.exe',
                  size: installerBytes.byteLength,
                  browser_download_url:
                    'https://github.com/BiniNyaSpecter/vnstation/releases/download/v1.3.0-beta.1/VNStation-Setup-1.3.0-beta.1.exe'
                },
                {
                  name: 'latest.yml',
                  size: 120,
                  browser_download_url:
                    'https://github.com/BiniNyaSpecter/vnstation/releases/download/v1.3.0-beta.1/latest.yml'
                }
              ]
            }
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }
      if (url.endsWith('latest.yml')) {
        return new Response(
          `version: 1.3.0-beta.1\npath: VNStation-Setup-1.3.0-beta.1.exe\nsha512: ${goodHash}\n`,
          { status: 200 }
        )
      }
      if (url.endsWith('.exe')) {
        const body = serveTampered ? Buffer.from('corrupted-bytes') : installerBytes
        return new Response(body, {
          status: 200,
          headers: { 'Content-Length': String(body.byteLength) }
        })
      }
      return new Response('', { status: 404 })
    }

    const launched: string[] = []
    const updater = new UpdaterService({
      currentVersion: '1.2.0-beta.1',
      userAgent: 'VNStation/test',
      downloadDir: dir,
      fetcher,
      openExternal: async () => undefined,
      launchInstaller: async (p) => {
        launched.push(p)
      }
    })

    // Stable-only check skips prerelease
    const stableOnly = await updater.checkForUpdates({ includePrereleases: false })
    expect(stableOnly.status).toBe('up-to-date')

    // Prerelease-enabled check finds v1.3.0-beta.1
    const found = await updater.checkForUpdates({ includePrereleases: true })
    expect(found.status).toBe('available')
    expect(found.available?.version).toBe('1.3.0-beta.1')

    // Tampered download is rejected and discarded
    serveTampered = true
    const badDownload = await updater.downloadUpdate()
    expect(badDownload.status).toBe('error')
    expect(badDownload.error).toMatch(/SHA-512/i)
    expect(existsSync(join(dir, 'VNStation-Setup-1.3.0-beta.1.exe'))).toBe(false)

    // Valid download passes SHA-512 verification and installs cleanly
    serveTampered = false
    const okDownload = await updater.downloadUpdate()
    expect(okDownload.status).toBe('downloaded')
    expect(okDownload.verifiedSha512).toBe(true)
    expect(okDownload.downloadedPath && existsSync(okDownload.downloadedPath)).toBe(true)

    await updater.installUpdate()
    expect(launched).toHaveLength(1)
    expect(launched[0]).toBe(okDownload.downloadedPath)

    // Pre-launch TOCTOU defense: mutating the downloaded file on disk blocks installUpdate()
    await writeFile(okDownload.downloadedPath!, Buffer.from('post-download-tamper'))
    await expect(updater.installUpdate()).rejects.toThrow(/integrity|SHA-512/i)
    expect(launched).toHaveLength(1)

    // URL allowlist & prefix-boundary enforcement
    expect(() => validateDownloadUrl('https://evil.example.com/setup.exe')).toThrow(/not trusted/i)
    expect(() => validateDownloadUrl('https://github.com:8443/BiniNyaSpecter/vnstation/releases/download/v1.3.0/setup.exe')).toThrow(/not trusted|port/i)
    expect(() => validateReleasePageUrl('https://evil.example.com/releases')).toThrow(/GitHub/i)
    expect(() => validateReleasePageUrl('https://github.com/BiniNyaSpecter/vnstation-evil/releases')).toThrow(/VNStation/i)
  })

  it('fails closed when latest.yml is absent or a redirect targets an untrusted host', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'vnstation-updater-sec-'))
    tempDirs.push(dir)

    // 1) Missing latest.yml must refuse to download
    const noManifestFetcher: UpdaterFetcher = async (url) => {
      if (url.includes('/releases?')) {
        return new Response(
          JSON.stringify([
            {
              tag_name: 'v1.4.0',
              name: 'VNStation v1.4.0',
              body: '',
              draft: false,
              prerelease: false,
              published_at: '2026-12-06T00:00:00Z',
              html_url: 'https://github.com/BiniNyaSpecter/vnstation/releases/tag/v1.4.0',
              assets: [
                {
                  name: 'VNStation-Setup-1.4.0.exe',
                  size: 16,
                  browser_download_url:
                    'https://github.com/BiniNyaSpecter/vnstation/releases/download/v1.4.0/VNStation-Setup-1.4.0.exe'
                }
              ]
            }
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }
      return new Response('', { status: 404 })
    }

    const updaterNoManifest = new UpdaterService({
      currentVersion: '1.2.0',
      userAgent: 'VNStation/test',
      downloadDir: dir,
      fetcher: noManifestFetcher,
      openExternal: async () => undefined,
      launchInstaller: async () => undefined
    })
    await updaterNoManifest.checkForUpdates({ includePrereleases: false })
    await expect(updaterNoManifest.downloadUpdate()).rejects.toThrow(/SHA-512|manifest|checksum/i)

    // 2) Redirect from GitHub to an untrusted host must be blocked
    const payload = Buffer.from('good-installer')
    const hash = createHash('sha512').update(payload).digest('base64')
    const evilRedirectFetcher: UpdaterFetcher = async (url) => {
      if (url.includes('/releases?')) {
        return new Response(
          JSON.stringify([
            {
              tag_name: 'v1.4.0',
              name: 'VNStation v1.4.0',
              body: '',
              draft: false,
              prerelease: false,
              published_at: '2026-12-06T00:00:00Z',
              html_url: 'https://github.com/BiniNyaSpecter/vnstation/releases/tag/v1.4.0',
              assets: [
                {
                  name: 'VNStation-Setup-1.4.0.exe',
                  size: payload.byteLength,
                  browser_download_url:
                    'https://github.com/BiniNyaSpecter/vnstation/releases/download/v1.4.0/VNStation-Setup-1.4.0.exe'
                },
                {
                  name: 'latest.yml',
                  size: 120,
                  browser_download_url:
                    'https://github.com/BiniNyaSpecter/vnstation/releases/download/v1.4.0/latest.yml'
                }
              ]
            }
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }
      if (url.endsWith('latest.yml')) {
        return new Response(`version: 1.4.0\npath: VNStation-Setup-1.4.0.exe\nsha512: ${hash}\n`, { status: 200 })
      }
      if (url.endsWith('.exe')) {
        return new Response(null, {
          status: 302,
          headers: { Location: 'https://evil.example.com/VNStation-Setup-1.4.0.exe' }
        })
      }
      return new Response('', { status: 404 })
    }

    const updaterRedirect = new UpdaterService({
      currentVersion: '1.2.0',
      userAgent: 'VNStation/test',
      downloadDir: dir,
      fetcher: evilRedirectFetcher,
      openExternal: async () => undefined,
      launchInstaller: async () => undefined
    })
    await updaterRedirect.checkForUpdates({ includePrereleases: false })
    const failedRedirect = await updaterRedirect.downloadUpdate()
    expect(failedRedirect.status).toBe('error')
    expect(failedRedirect.error).toMatch(/not trusted/i)
  })

  it('sanitizes system tray and updater preferences with safe defaults', () => {
    const defaults = sanitizePrefs({})
    expect(defaults.minimizeToTray).toBe(false)
    expect(defaults.closeToTray).toBe(false)
    expect(defaults.autoCheckUpdates).toBe(true)
    expect(defaults.includeBetaUpdates).toBe(true)

    const custom = sanitizePrefs({
      minimizeToTray: true,
      closeToTray: true,
      autoCheckUpdates: false,
      includeBetaUpdates: false
    })
    expect(custom.minimizeToTray).toBe(true)
    expect(custom.closeToTray).toBe(true)
    expect(custom.autoCheckUpdates).toBe(false)
    expect(custom.includeBetaUpdates).toBe(false)
  })
})
