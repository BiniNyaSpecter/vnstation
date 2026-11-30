import { useState, type FormEvent } from 'react'
import { type AvatarPresetId } from '@shared/social'
import { Badge } from '@renderer/components/ui/Badge'
import { Button } from '@renderer/components/ui/Button'
import { Icon } from '@renderer/components/ui/Icon'
import { cx } from '@renderer/lib/cx'
import { services } from '@renderer/services'
import { useAppStore } from '@renderer/state/appStore'

type AuthTab = 'login' | 'register' | 'reset'

export function AuthPanel({ subtitle }: { subtitle?: string }) {
  const social = useAppStore((state) => state.social)
  const refreshSocial = useAppStore((state) => state.refreshSocial)
  const showToast = useAppStore((state) => state.showToast)
  const navigate = useAppStore((state) => state.navigate)

  const [tab, setTab] = useState<AuthTab>('register')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [verification, setVerification] = useState('')
  const [username, setUsername] = useState('')
  const [displayName, setDisplayName] = useState('')
  const [avatarPreset] = useState<AvatarPresetId>('aoko')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const handleSendResetEmail = async () => {
    if (!email.trim()) {
      setError('Please enter your account email address first.')
      return
    }
    setError(null)
    setBusy(true)
    try {
      const res = await services.social.requestPasswordReset(email)
      showToast(res.message, 'info')
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Could not send reset email.'
      setError(message)
      showToast(message, 'error')
    } finally {
      setBusy(false)
    }
  }

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault()
    setError(null)
    setBusy(true)
    try {
      if (tab === 'register') {
        const next = await services.social.register({
          email,
          password,
          username,
          displayName: displayName || username,
          avatarPreset
        })
        await refreshSocial()
        showToast(
          `Welcome, ${next.profile?.displayName ?? username}! Your Friend Code is ${next.profile?.friendCode ?? ''}.`,
          'success'
        )
      } else if (tab === 'login') {
        const next = await services.social.login({ email, password })
        await refreshSocial()
        showToast(`Signed in as ${next.profile?.displayName ?? email}.`, 'success')
      } else {
        if (password !== confirmPassword) {
          throw new Error('New password and confirmation do not match.')
        }
        const next = await services.social.resetPassword({
          email,
          newPassword: password,
          verification: verification.trim() || undefined
        })
        await refreshSocial()
        showToast(
          `Password updated! Signed in as ${next.profile?.displayName ?? email}.`,
          'success'
        )
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Authentication failed.'
      setError(message)
      showToast(message, 'error')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="social-auth">
      <div className="social-auth__card">
        <div className="social-auth__header">
          <div className="social-auth__brand">
            <Icon name="users" size={24} />
            <div>
              <h1 className="social-auth__title">VNStation Social Network</h1>
              <p className="social-auth__subtitle">
                {subtitle ??
                  'Create a personal visual novel profile, share your Friend Code, and message friends directly.'}
              </p>
            </div>
          </div>
          <Badge tone={social.mode === 'supabase' ? 'accent' : 'neutral'}>
            {social.mode === 'supabase' ? 'Supabase Cloud' : 'Local Sandbox Mode'}
          </Badge>
        </div>

        <div className="social-auth__tabs" role="tablist" aria-label="Account actions">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'register'}
            className={cx('social-auth__tab', tab === 'register' && 'is-active')}
            data-nav=""
            data-entry-point={tab === 'register' ? '' : undefined}
            data-nav-default={tab === 'register' ? '' : undefined}
            onClick={() => {
              setTab('register')
              setError(null)
            }}
          >
            Create Account
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'login'}
            className={cx('social-auth__tab', tab === 'login' && 'is-active')}
            data-nav=""
            data-entry-point={tab === 'login' ? '' : undefined}
            data-nav-default={tab === 'login' ? '' : undefined}
            onClick={() => {
              setTab('login')
              setError(null)
            }}
          >
            Sign In
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'reset'}
            className={cx('social-auth__tab', tab === 'reset' && 'is-active')}
            data-nav=""
            onClick={() => {
              setTab('reset')
              setError(null)
            }}
          >
            Reset Password
          </button>
        </div>

        <form className="social-auth__form" onSubmit={(e) => void handleSubmit(e)}>
          <label className="field">
            <span className="field__label">Email address</span>
            <input
              type="email"
              className="input"
              required
              placeholder="reader@example.com"
              value={email}
              data-nav=""
              onChange={(e) => setEmail(e.target.value)}
            />
          </label>

          <label className="field">
            <span className="field__label">
              {tab === 'reset'
                ? 'New password (at least 8 characters)'
                : 'Password (at least 8 characters)'}
            </span>
            <input
              type="password"
              className="input"
              required
              minLength={8}
              placeholder="••••••••"
              value={password}
              data-nav=""
              onChange={(e) => setPassword(e.target.value)}
            />
          </label>

          {tab === 'reset' && (
            <div className="social-auth__row">
              <label className="field">
                <span className="field__label">Confirm new password</span>
                <input
                  type="password"
                  className="input"
                  required
                  minLength={8}
                  placeholder="••••••••"
                  value={confirmPassword}
                  data-nav=""
                  onChange={(e) => setConfirmPassword(e.target.value)}
                />
              </label>

              <label className="field">
                <span className="field__label">
                  {social.mode === 'supabase'
                    ? 'Email recovery code or recovery link'
                    : 'Username or Friend Code'}
                </span>
                <input
                  type="text"
                  className="input"
                  required
                  placeholder={
                    social.mode === 'supabase'
                      ? '6-digit code from email (or recovery link)'
                      : 'kotori_reader or VNS-XXXX-XXXX'
                  }
                  value={verification}
                  data-nav=""
                  onChange={(e) => setVerification(e.target.value)}
                />
                <span className="field__hint">
                  {social.mode === 'supabase'
                    ? 'Click "Send Recovery Email" first, then paste the recovery code or link from your inbox.'
                    : 'Verifies your local sandbox profile before updating the password.'}
                </span>
              </label>
            </div>
          )}

          {tab === 'register' && (
            <>
              <div className="social-auth__row">
                <label className="field">
                  <span className="field__label">Unique username</span>
                  <input
                    type="text"
                    className="input"
                    required
                    pattern="[a-zA-Z0-9_]{3,24}"
                    placeholder="kotori_reader"
                    value={username}
                    data-nav=""
                    onChange={(e) => setUsername(e.target.value)}
                  />
                  <span className="field__hint">3–24 letters, numbers, or underscores</span>
                </label>

                <label className="field">
                  <span className="field__label">Display name</span>
                  <input
                    type="text"
                    className="input"
                    required
                    maxLength={40}
                    placeholder="Kotori"
                    value={displayName}
                    data-nav=""
                    onChange={(e) => setDisplayName(e.target.value)}
                  />
                  <span className="field__hint">Shown on your profile & messages</span>
                </label>
              </div>
            </>
          )}

          {error && (
            <div className="social-auth__error" role="alert">
              {error}
            </div>
          )}

          <div className="social-auth__actions">
            <Button variant="primary" type="submit" disabled={busy}>
              {busy
                ? 'Working…'
                : tab === 'register'
                  ? 'Create Account & Generate Friend Code'
                  : tab === 'login'
                    ? 'Sign In'
                    : 'Reset Password & Sign In'}
            </Button>
            {tab === 'reset' && (
              <Button
                variant="ghost"
                type="button"
                disabled={busy}
                onClick={() => void handleSendResetEmail()}
              >
                Send Recovery Email
              </Button>
            )}
            <Button variant="ghost" type="button" onClick={() => navigate({ name: 'settings' })}>
              Backend Settings
            </Button>
          </div>
        </form>

        <div className="social-auth__footer">
          <p>
            <strong>Local-first guarantee:</strong> Your visual novel library, playtime, collections, and Steam imports
            always stay on your PC and work offline whether you sign in or not.
          </p>
          {social.mode === 'local-sandbox' && (
            <p className="social-auth__sandbox-note">
              <strong>Local Sandbox Mode active:</strong> Accounts, Friend Codes, and messages are stored locally with
              OS encryption so you can test multi-account switching and companion readers (<code>VNS-AOKO-2026</code> &{' '}
              <code>VNS-LABM-2048</code>) immediately. Connect a Supabase project anytime in Settings for live
              cross-PC messaging.
            </p>
          )}
        </div>
      </div>
    </div>
  )
}
