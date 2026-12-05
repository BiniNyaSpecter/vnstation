import { useState } from 'react'
import { Badge } from '@renderer/components/ui/Badge'
import { Button } from '@renderer/components/ui/Button'
import { Switch } from '@renderer/components/ui/Switch'
import { formatBytes } from '@renderer/lib/format'
import { useAppStore } from '@renderer/state/appStore'

export function UpdatesSection() {
  const prefs = useAppStore((state) => state.prefs)
  const setPref = useAppStore((state) => state.setPref)
  const appInfo = useAppStore((state) => state.appInfo)
  const updateState = useAppStore((state) => state.updateState)
  const checkForUpdates = useAppStore((state) => state.checkForUpdates)
  const downloadUpdate = useAppStore((state) => state.downloadUpdate)
  const cancelUpdateDownload = useAppStore((state) => state.cancelUpdateDownload)
  const installUpdate = useAppStore((state) => state.installUpdate)
  const openUpdateReleasePage = useAppStore((state) => state.openUpdateReleasePage)

  const [showNotes, setShowNotes] = useState(false)
  const [actionBusy, setActionBusy] = useState(false)

  const runAction = async (fn: () => Promise<void>): Promise<void> => {
    if (actionBusy) return
    setActionBusy(true)
    try {
      await fn()
    } finally {
      setActionBusy(false)
    }
  }

  const status = updateState?.status ?? 'idle'
  const available = updateState?.available ?? null
  const progress = updateState?.progress ?? null
  const currentVersion = appInfo?.version ?? updateState?.currentVersion ?? '—'
  const isBusy = status === 'checking' || status === 'downloading'

  const statusSummary = (() => {
    if (!appInfo) return 'Available in the desktop app'
    if (status === 'checking') return 'Checking GitHub Releases…'
    if (status === 'downloading') {
      const pct = progress ? `${progress.percent}%` : ''
      const bytes =
        progress && progress.totalBytes
          ? ` (${formatBytes(progress.downloadedBytes)} / ${formatBytes(progress.totalBytes)})`
          : progress
            ? ` (${formatBytes(progress.downloadedBytes)})`
            : ''
      return `Downloading v${available?.version ?? ''}… ${pct}${bytes}`
    }
    if (status === 'downloaded' && available) {
      return `VNStation v${available.version} downloaded${updateState?.verifiedSha512 ? ' · SHA-512 verified' : ''} — ready to install.`
    }
    if (status === 'available' && available) {
      return `New version available: ${available.title} (v${available.version})${available.installerSize ? ` · ${formatBytes(available.installerSize)}` : ''}`
    }
    if (status === 'up-to-date') {
      return `You are up to date (v${currentVersion}).`
    }
    if (status === 'error') {
      return updateState?.error ?? 'Could not check for updates.'
    }
    return `Current version: v${currentVersion}`
  })()

  return (
    <section className="settings__section">
      <h2 className="section-title">Updates</h2>
      <div className="settings__panel">
        <div className="setting">
          <div className="setting__text">
            <div className="setting__label updater__label">
              <span>VNStation updates</span>
              {available && (status === 'available' || status === 'downloaded') && (
                <Badge tone="accent">v{available.version}</Badge>
              )}
              {available?.prerelease && (status === 'available' || status === 'downloaded') && (
                <Badge>Beta</Badge>
              )}
            </div>
            <div
              className={status === 'error' ? 'setting__description updater__error' : 'setting__description'}
              aria-live="polite"
            >
              {statusSummary}
            </div>

            {status === 'downloading' && (
              <div
                className="updater__progress"
                role="progressbar"
                aria-label="Update download progress"
                aria-valuenow={progress?.percent ?? 0}
                aria-valuemin={0}
                aria-valuemax={100}
              >
                <div className="updater__progress-fill" style={{ width: `${Math.max(4, progress?.percent ?? 0)}%` }} />
              </div>
            )}
          </div>

          <div className="setting__control updater__controls">
            {status === 'downloading' ? (
              <>
                <Button variant="ghost" disabled={actionBusy} onClick={() => void runAction(cancelUpdateDownload)}>
                  Cancel
                </Button>
                {available?.notes && (
                  <Button variant="ghost" onClick={() => setShowNotes((v) => !v)}>
                    {showNotes ? 'Hide notes' : 'Release notes'}
                  </Button>
                )}
              </>
            ) : status === 'downloaded' ? (
              <>
                <Button variant="primary" disabled={actionBusy} onClick={() => void runAction(installUpdate)}>
                  Install &amp; restart
                </Button>
                {available?.notes && (
                  <Button variant="ghost" onClick={() => setShowNotes((v) => !v)}>
                    {showNotes ? 'Hide notes' : 'Release notes'}
                  </Button>
                )}
                <Button variant="ghost" onClick={() => void openUpdateReleasePage()}>
                  Release page
                </Button>
              </>
            ) : status === 'available' && available ? (
              <>
                {available.installerUrl ? (
                  <Button variant="primary" disabled={actionBusy} onClick={() => void runAction(downloadUpdate)}>
                    Download update
                  </Button>
                ) : (
                  <Button variant="primary" onClick={() => void openUpdateReleasePage()}>
                    Open release page
                  </Button>
                )}
                {available.notes && (
                  <Button variant="ghost" onClick={() => setShowNotes((v) => !v)}>
                    {showNotes ? 'Hide notes' : 'Release notes'}
                  </Button>
                )}
              </>
            ) : (
              <>
                <Button
                  variant="primary"
                  disabled={!appInfo || isBusy || actionBusy}
                  onClick={() => void runAction(() => checkForUpdates({ silent: false }))}
                >
                  {status === 'checking' ? 'Checking…' : 'Check for updates'}
                </Button>
                {appInfo && (
                  <Button variant="ghost" icon="external" onClick={() => void openUpdateReleasePage()}>
                    Releases
                  </Button>
                )}
              </>
            )}
          </div>
        </div>

        {showNotes && available?.notes && (
          <div className="updater__notes">
            <div className="updater__notes-head">
              <strong>{available.title}</strong>
              {available.publishedAt && (
                <span>{available.publishedAt.slice(0, 10)}</span>
              )}
            </div>
            <pre className="updater__notes-body">{available.notes}</pre>
          </div>
        )}

        <div className="setting">
          <div className="setting__text">
            <div className="setting__label">Check for updates automatically on startup</div>
            <div className="setting__description">
              Quietly checks GitHub Releases shortly after VNStation opens and lets you know when a newer build is ready.
            </div>
          </div>
          <div className="setting__control">
            <Switch
              label="Check for updates automatically on startup"
              checked={prefs.autoCheckUpdates}
              onChange={(value) => setPref('autoCheckUpdates', value)}
            />
          </div>
        </div>

        <div className="setting">
          <div className="setting__text">
            <div className="setting__label">Include beta / pre-release versions</div>
            <div className="setting__description">
              Receive Public Beta builds in addition to stable releases.
            </div>
          </div>
          <div className="setting__control">
            <Switch
              label="Include beta / pre-release versions"
              checked={prefs.includeBetaUpdates}
              onChange={(value) => {
                setPref('includeBetaUpdates', value)
                if (!value && available?.prerelease && status !== 'downloading') {
                  void checkForUpdates({ silent: true })
                }
              }}
            />
          </div>
        </div>
      </div>
    </section>
  )
}
