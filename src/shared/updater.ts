/**
 * Shared types for VNStation's GitHub Releases in-app updater.
 * All network requests, SHA-512 verification, and installer launching happen
 * exclusively in the Electron main process.
 */

export interface UpdateReleaseInfo {
  version: string
  tagName: string
  title: string
  notes: string
  publishedAt: string | null
  prerelease: boolean
  releaseUrl: string
  installerName: string | null
  installerUrl: string | null
  installerSize: number | null
  manifestUrl: string | null
}

export type UpdateStatusKind =
  | 'idle'
  | 'checking'
  | 'available'
  | 'up-to-date'
  | 'downloading'
  | 'downloaded'
  | 'error'

export interface UpdateDownloadProgress {
  downloadedBytes: number
  totalBytes: number | null
  percent: number
}

export interface UpdateState {
  status: UpdateStatusKind
  currentVersion: string
  available: UpdateReleaseInfo | null
  progress: UpdateDownloadProgress | null
  downloadedPath: string | null
  verifiedSha512: boolean
  checkedAt: string | null
  error: string | null
}

export interface CheckUpdateOptions {
  includePrereleases: boolean
}

export interface UpdaterApi {
  getState(): Promise<UpdateState>
  checkForUpdates(options: CheckUpdateOptions): Promise<UpdateState>
  downloadUpdate(): Promise<UpdateState>
  cancelDownload(): Promise<UpdateState>
  installUpdate(): Promise<boolean>
  openReleasePage(url?: string): Promise<boolean>
  subscribe(listener: (state: UpdateState) => void): () => void
}
