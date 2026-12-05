import type { UpdaterApi } from '@shared/contracts'
import type { UpdateState } from '@shared/updater'

const IDLE_STATE: UpdateState = {
  status: 'idle',
  currentVersion: '0.0.0-preview',
  available: null,
  progress: null,
  downloadedPath: null,
  verifiedSha512: false,
  checkedAt: null,
  error: null
}

export const unavailableUpdater: UpdaterApi = {
  getState: async () => ({ ...IDLE_STATE }),
  checkForUpdates: async () => ({
    ...IDLE_STATE,
    status: 'error',
    error: 'Automatic updates are available in the desktop app.'
  }),
  downloadUpdate: async () => ({
    ...IDLE_STATE,
    status: 'error',
    error: 'Automatic updates are available in the desktop app.'
  }),
  cancelDownload: async () => ({ ...IDLE_STATE }),
  installUpdate: async () => false,
  openReleasePage: async () => false,
  subscribe: () => () => undefined
}
