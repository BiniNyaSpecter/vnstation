import { Menu, Tray, nativeImage, type BrowserWindow, type MenuItemConstructorOptions } from 'electron'
import { APP_CONFIG } from '@shared/app-config'

export interface TrayPrefs {
  minimizeToTray: boolean
  closeToTray: boolean
}

export interface TrayRecentGame {
  id: string
  title: string
}

export interface TrayManagerDeps {
  iconPath: string | undefined
  getWindow: () => BrowserWindow | null
  getRecentGames: () => TrayRecentGame[]
  onLaunchGame: (gameId: string) => void
  onCheckForUpdates: () => void
  onQuit: () => void
}

/**
 * Manages the native OS system tray icon, hide/restore lifecycle, and context menu.
 * The tray icon stays active whenever either `minimizeToTray` or `closeToTray` is enabled
 * (or while the window is hidden in the tray).
 */
export class TrayManager {
  private tray: Tray | null = null
  private prefs: TrayPrefs = { minimizeToTray: false, closeToTray: false }
  private hiddenToTray = false

  constructor(private readonly deps: TrayManagerDeps) {}

  getPrefs(): TrayPrefs {
    return { ...this.prefs }
  }

  isHiddenToTray(): boolean {
    return this.hiddenToTray
  }

  syncPrefs(next: TrayPrefs): void {
    this.prefs = {
      minimizeToTray: Boolean(next.minimizeToTray),
      closeToTray: Boolean(next.closeToTray)
    }
    if (this.prefs.minimizeToTray || this.prefs.closeToTray || this.hiddenToTray) {
      this.ensureTray()
      this.rebuildMenu()
    } else {
      this.destroyTray()
    }
  }

  hideToTray(): void {
    const win = this.deps.getWindow()
    if (!win || win.isDestroyed()) return
    this.ensureTray()
    this.hiddenToTray = true
    win.hide()
  }

  restoreFromTray(): void {
    const win = this.deps.getWindow()
    this.hiddenToTray = false
    if (win && !win.isDestroyed()) {
      if (win.isMinimized()) win.restore()
      win.show()
      win.focus()
    }
    if (!this.prefs.minimizeToTray && !this.prefs.closeToTray) {
      this.destroyTray()
    } else {
      this.rebuildMenu()
    }
  }

  markWindowClosed(): void {
    this.hiddenToTray = false
    if (!this.prefs.minimizeToTray && !this.prefs.closeToTray) {
      this.destroyTray()
    } else {
      this.rebuildMenu()
    }
  }

  rebuildMenu(): void {
    if (!this.tray || this.tray.isDestroyed()) return
    const win = this.deps.getWindow()
    const isVisible = Boolean(win && !win.isDestroyed() && win.isVisible() && !win.isMinimized())
    const recent = this.deps.getRecentGames().slice(0, 5)

    const template: MenuItemConstructorOptions[] = [
      {
        label: isVisible ? `Hide ${APP_CONFIG.name} to Tray` : `Open ${APP_CONFIG.name}`,
        click: () => {
          if (isVisible) this.hideToTray()
          else this.restoreFromTray()
        }
      },
      { type: 'separator' }
    ]

    if (recent.length > 0) {
      template.push({
        label: 'Recently Played',
        submenu: recent.map((game) => ({
          label: game.title.length > 44 ? `${game.title.slice(0, 43)}…` : game.title,
          click: () => this.deps.onLaunchGame(game.id)
        }))
      })
    }

    template.push(
      {
        label: 'Check for Updates…',
        click: () => {
          this.restoreFromTray()
          this.deps.onCheckForUpdates()
        }
      },
      { type: 'separator' },
      {
        label: `Quit ${APP_CONFIG.name}`,
        click: () => this.deps.onQuit()
      }
    )

    this.tray.setContextMenu(Menu.buildFromTemplate(template))
  }

  dispose(): void {
    this.hiddenToTray = false
    this.destroyTray()
  }

  private ensureTray(): void {
    if (this.tray && !this.tray.isDestroyed()) return
    const img = this.deps.iconPath
      ? nativeImage.createFromPath(this.deps.iconPath)
      : nativeImage.createEmpty()
    // Keep multi-resolution .ico intact on Windows for crisp HiDPI rendering
    const trayIcon =
      process.platform === 'win32' && this.deps.iconPath?.toLowerCase().endsWith('.ico')
        ? img
        : !img.isEmpty()
          ? img.resize({ width: 16, height: 16 })
          : img
    this.tray = new Tray(trayIcon)
    this.tray.setToolTip(APP_CONFIG.name)
    this.tray.on('click', () => this.restoreFromTray())
    this.rebuildMenu()
  }

  private destroyTray(): void {
    if (this.tray && !this.tray.isDestroyed()) {
      this.tray.destroy()
    }
    this.tray = null
  }
}
