import { app, BrowserWindow, dialog, Menu, net, protocol, safeStorage, shell } from 'electron'
import { existsSync } from 'node:fs'
import type { Server } from 'node:http'
import { join } from 'node:path'
import { APP_CONFIG } from '@shared/app-config'
import { IPC } from '@shared/ipc'
import { LibraryStore } from './db/libraryStore'
import { MetadataCache } from './db/metadataCache'
import { openLibraryDatabase } from './db/openLibraryDatabase'
import { SettingsStore } from './db/settingsStore'
import type { Database } from './db/sqlite'
import { registerIpcHandlers } from './ipc'
import { probeWindowsFolderActivity } from './launcher/folderWatcher'
import { ProcessGameLauncher } from './launcher/gameLauncher'
import { LibraryService } from './libraryService'
import { handleArtRequest } from './metadata/artProtocol'
import { ArtworkCache } from './metadata/artworkCache'
import type { Fetcher } from './metadata/http'
import { MetadataService } from './metadata/metadataService'
import { RequestScheduler } from './metadata/scheduler'
import { VndbProvider } from './metadata/vndb'
import { createTrustedUrlGuard, hardenWebContents } from './security'
import { startLocalRecoveryServer } from './social/recoveryServer'
import { SocialService } from './social/socialService'
import { SteamService } from './steam/steamService'
import { fallbackCipher, type SecretCipher, SteamWebApiClient } from './steam/steamWebApi'
import { StoreService } from './store/storeService'

const isDev = !app.isPackaged
const devServerUrl = isDev ? process.env['ELECTRON_RENDERER_URL'] : undefined
const isTrustedUrl = createTrustedUrlGuard(join(__dirname, '../renderer'), devServerUrl)

app.setName(APP_CONFIG.name)

// Locally cached artwork is served from our own scheme. This must run before the app is ready.
protocol.registerSchemesAsPrivileged([{ scheme: 'vnstation-art', privileges: { standard: true, secure: true, supportFetchAPI: true } }])

let database: Database | null = null
let launcher: ProcessGameLauncher | null = null
let recoveryServer: Server | null = null

function resolveAppIconPath(): string | undefined {
  const candidates = [
    join(app.getAppPath(), 'build', process.platform === 'win32' ? 'icon.ico' : 'icon.png'),
    join(app.getAppPath(), 'build', 'icon.png'),
    join(__dirname, '../../build/icon.png')
  ]
  return candidates.find((p) => existsSync(p))
}

function createMainWindow(): BrowserWindow {
  const window = new BrowserWindow({
    width: 1440,
    height: 860,
    minWidth: 960,
    minHeight: 600,
    show: false,
    title: APP_CONFIG.name,
    icon: resolveAppIconPath(),
    backgroundColor: '#0c0e1c',
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      // Renderer isolation: no Node.js, no direct IPC, sandboxed.
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      spellcheck: false,
      // Interface sounds are played in response to keys and clicks, but the first key press
      // should never be silent because of the browser autoplay rule.
      autoplayPolicy: 'no-user-gesture-required',
      // Throttle background renderer timers/animations when minimized behind a game.
      backgroundThrottling: true
    }
  })

  hardenWebContents(window.webContents, isTrustedUrl)
  window.once('ready-to-show', () => window.show())

  // Console-style full-screen toggle.
  window.webContents.on('before-input-event', (event, input) => {
    if (input.type === 'keyDown' && input.key === 'F11') {
      window.setFullScreen(!window.isFullScreen())
      event.preventDefault()
    }
  })

  if (devServerUrl) {
    void window.loadURL(devServerUrl)
  } else {
    void window.loadFile(join(__dirname, '../renderer/index.html'))
  }
  return window
}

async function start(): Promise<void> {
  await app.whenReady()
  app.setAppUserModelId(APP_CONFIG.appId)
  if (!isDev) Menu.setApplicationMenu(null)

  const databasePath = join(app.getPath('userData'), 'library.db')
  try {
    database = openLibraryDatabase(databasePath)
  } catch (error) {
    // Never continue with a library we could not open: that would risk overwriting it.
    dialog.showErrorBox(
      `${APP_CONFIG.name} could not open its library`,
      `${error instanceof Error ? error.message : String(error)}\n\nYour library file was not changed:\n${databasePath}`
    )
    app.quit()
    return
  }

  // Metadata: requests go out from this process only, spaced and cached.
  const store = new LibraryStore(database)
  store.closeOrphanSessions()
  const fetcher: Fetcher = (url, init) => net.fetch(url, init)
  const artwork = new ArtworkCache(join(app.getPath('userData'), 'artwork'), fetcher)
  const responseCache = new MetadataCache(database)
  responseCache.prune(30 * 24 * 60 * 60_000)
  const metadata = new MetadataService({
    provider: new VndbProvider(fetcher, new RequestScheduler(), `${APP_CONFIG.name}/${app.getVersion()}`),
    store,
    cache: responseCache,
    art: artwork
  })
  protocol.handle('vnstation-art', (request) => handleArtRequest(artwork, request.url))

  const cipher: SecretCipher = {
    encrypt: (plainText) => {
      if (safeStorage.isEncryptionAvailable()) {
        return `dpapi:${safeStorage.encryptString(plainText).toString('base64')}`
      }
      return fallbackCipher.encrypt(plainText)
    },
    decrypt: (cipherText) => {
      if (cipherText.startsWith('dpapi:') && safeStorage.isEncryptionAvailable()) {
        return safeStorage.decryptString(Buffer.from(cipherText.slice(6), 'base64'))
      }
      return fallbackCipher.decrypt(cipherText)
    }
  }

  const steam = new SteamService({
    db: database,
    store,
    metadata,
    webApi: new SteamWebApiClient(fetcher),
    cipher
  })

  const storeHub = new StoreService({
    fetcher,
    cache: responseCache,
    scheduler: new RequestScheduler({ minIntervalMs: 180, maxPerWindow: 120, windowMs: 5 * 60_000 }),
    userAgent: `${APP_CONFIG.name}/${app.getVersion()}`,
    openExternal: (url) => shell.openExternal(url),
    getLibraryEntries: () => store.snapshot().entries
  })

  const social = new SocialService({
    db: database,
    cipher,
    fetcher,
    allowCwdEnv: !app.isPackaged,
    onRecoveryRequested: () => {
      if (recoveryServer && recoveryServer.listening) return
      recoveryServer = startLocalRecoveryServer(social, () => {
        const [win] = BrowserWindow.getAllWindows()
        if (win && !win.isDestroyed()) {
          if (win.isMinimized()) win.restore()
          win.show()
          win.focus()
        }
      })
    }
  })

  social.subscribe((event) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
        win.webContents.send(IPC.social.events, event)
      }
    }
  })

  launcher = new ProcessGameLauncher({
    store,
    probeFolder: probeWindowsFolderActivity,
    launchSteamUri: async (steamUri) => {
      try {
        await shell.openExternal(steamUri)
        return true
      } catch {
        return false
      }
    },
    revealInFolder: async (executablePath, workingDirectory) => {
      if (executablePath) {
        shell.showItemInFolder(executablePath)
        return true
      }
      if (workingDirectory) {
        const err = await shell.openPath(workingDirectory)
        return err === ''
      }
      return false
    },
    window: {
      minimize: () => {
        const [win] = BrowserWindow.getAllWindows()
        if (win && !win.isDestroyed()) win.minimize()
      },
      restoreAndFocus: () => {
        const [win] = BrowserWindow.getAllWindows()
        if (win && !win.isDestroyed()) {
          if (win.isMinimized()) win.restore()
          win.show()
          win.focus()
        }
      }
    }
  })
  launcher.subscribe((event) => {
    if (event.type === 'started') {
      const entry = store.findEntry(event.game.gameId)
      const title = entry?.user.title ?? entry?.provider.title ?? null
      social.setCurrentlyPlayingTitle(title)
    } else if (event.type === 'stopped') {
      void (launcher ? launcher.running() : Promise.resolve([])).then((stillRunning) => {
        if (stillRunning.length === 0) {
          social.setCurrentlyPlayingTitle(null)
        }
      })
    }
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
        win.webContents.send(IPC.launcher.events, event)
      }
    }
  })

  registerIpcHandlers({
    isTrustedUrl,
    library: new LibraryService(store),
    settings: new SettingsStore(database),
    metadata,
    steam,
    store: storeHub,
    social,
    launcher,
    databasePath
  })
  createMainWindow()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createMainWindow()
  })
}

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => {
    const [existing] = BrowserWindow.getAllWindows()
    if (existing) {
      if (existing.isMinimized()) existing.restore()
      existing.focus()
    }
  })
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })
  app.on('will-quit', () => {
    recoveryServer?.close()
    recoveryServer = null
    launcher?.closeAllRunning()
    launcher = null
    try {
      database?.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    } catch {
      // Best-effort WAL checkpoint before closing
    }
    database?.close()
    database = null
  })
  void start()
}
