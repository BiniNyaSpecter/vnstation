import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { SocialApi } from '@shared/social'

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB)
}

function buildRecoveryHtml(csrfToken: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>VNStation — Reset Password</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #0c0e1c;
      --card: #14182d;
      --border: rgba(157, 180, 255, 0.18);
      --accent: #7da2ff;
      --accent-strong: #5b85ff;
      --text: #f1f4ff;
      --muted: #9aa4c7;
      --danger: #ff7a8a;
      --ok: #5eead4;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: grid;
      place-items: center;
      padding: 24px;
      background: radial-gradient(circle at 50% 0%, #1b2242 0%, var(--bg) 70%);
      color: var(--text);
      font-family: "Segoe UI", system-ui, -apple-system, sans-serif;
    }
    .card {
      width: 100%;
      max-width: 440px;
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 16px;
      padding: 28px;
      box-shadow: 0 24px 60px rgba(0, 0, 0, 0.48);
    }
    h1 { margin: 0 0 6px; font-size: 20px; font-weight: 700; }
    p.sub { margin: 0 0 20px; color: var(--muted); font-size: 13.5px; line-height: 1.5; }
    label { display: block; margin-bottom: 14px; }
    label span { display: block; font-size: 12.5px; font-weight: 600; color: var(--muted); margin-bottom: 6px; }
    input {
      width: 100%;
      padding: 10px 12px;
      border-radius: 10px;
      border: 1px solid var(--border);
      background: rgba(8, 10, 22, 0.75);
      color: var(--text);
      font-size: 14px;
      outline: none;
    }
    input:focus { border-color: var(--accent); }
    button {
      width: 100%;
      margin-top: 6px;
      padding: 11px 16px;
      border-radius: 10px;
      border: none;
      background: linear-gradient(135deg, var(--accent), var(--accent-strong));
      color: #080b18;
      font-weight: 700;
      font-size: 14px;
      cursor: pointer;
    }
    button:disabled { opacity: 0.6; cursor: default; }
    .msg { margin-top: 14px; padding: 10px 12px; border-radius: 10px; font-size: 13px; line-height: 1.45; display: none; }
    .msg.error { display: block; background: rgba(255, 122, 138, 0.12); border: 1px solid rgba(255, 122, 138, 0.35); color: var(--danger); }
    .msg.ok { display: block; background: rgba(94, 234, 212, 0.12); border: 1px solid rgba(94, 234, 212, 0.35); color: var(--ok); }
  </style>
</head>
<body>
  <main class="card">
    <h1>VNStation Password Reset</h1>
    <p class="sub">Choose a new password for your VNStation social account. It will sign you into the VNStation desktop app automatically.</p>
    <form id="resetForm">
      <label>
        <span>Email address</span>
        <input id="email" type="email" required placeholder="reader@example.com" />
      </label>
      <label>
        <span>New password (at least 8 characters)</span>
        <input id="password" type="password" required minlength="8" placeholder="••••••••" />
      </label>
      <label>
        <span>Confirm new password</span>
        <input id="confirm" type="password" required minlength="8" placeholder="••••••••" />
      </label>
      <button id="submitBtn" type="submit">Update Password & Sign In</button>
      <div id="status" class="msg" role="alert"></div>
    </form>
  </main>
  <script>
    (function () {
      const csrfToken = ${JSON.stringify(csrfToken)};
      const hash = window.location.hash.replace(/^#/, '');
      const params = new URLSearchParams(hash || window.location.search);
      const accessToken = params.get('access_token') || '';
      if (window.location.hash || window.location.search) {
        try { window.history.replaceState(null, '', '/'); } catch (_e) {}
      }
      const emailInput = document.getElementById('email');
      const passInput = document.getElementById('password');
      const confirmInput = document.getElementById('confirm');
      const statusBox = document.getElementById('status');
      const submitBtn = document.getElementById('submitBtn');

      if (accessToken) {
        try {
          const parts = accessToken.split('.');
          if (parts.length >= 2) {
            let b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
            while (b64.length % 4 !== 0) b64 += '=';
            const payload = JSON.parse(atob(b64));
            if (payload && payload.email) {
              emailInput.value = payload.email;
            }
          }
        } catch (_e) {}
      }

      document.getElementById('resetForm').addEventListener('submit', async function (e) {
        e.preventDefault();
        statusBox.className = 'msg';
        statusBox.textContent = '';

        if (!accessToken) {
          statusBox.className = 'msg error';
          statusBox.textContent = 'Missing recovery token. Please open the password reset link directly from your email.';
          return;
        }

        const email = emailInput.value.trim();
        const newPassword = passInput.value;
        const confirmPassword = confirmInput.value;

        if (newPassword.length < 8) {
          statusBox.className = 'msg error';
          statusBox.textContent = 'New password must be at least 8 characters.';
          return;
        }
        if (newPassword !== confirmPassword) {
          statusBox.className = 'msg error';
          statusBox.textContent = 'Passwords do not match.';
          return;
        }

        submitBtn.disabled = true;
        submitBtn.textContent = 'Updating password…';
        try {
          const res = await fetch('/api/reset', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-VNStation-CSRF': csrfToken
            },
            body: JSON.stringify({
              email: email,
              newPassword: newPassword,
              recoveryAccessToken: accessToken
            })
          });
          const data = await res.json();
          if (!res.ok || !data.ok) {
            throw new Error(data.message || 'Could not reset password.');
          }
          statusBox.className = 'msg ok';
          statusBox.textContent = 'Password updated! You are now signed in to the VNStation desktop app. You may close this browser tab.';
          submitBtn.textContent = 'Password Updated';
        } catch (err) {
          statusBox.className = 'msg error';
          statusBox.textContent = err && err.message ? err.message : 'Password reset failed.';
          submitBtn.disabled = false;
          submitBtn.textContent = 'Update Password & Sign In';
        }
      });
    })();
  </script>
</body>
</html>`
}

const SECURITY_HEADERS: Record<string, string> = {
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store'
}

export function startLocalRecoveryServer(
  social: SocialApi,
  onSuccessFocusWindow?: () => void,
  port = 3000,
  autoCloseMs = 15 * 60_000
): Server {
  const csrfToken = randomBytes(24).toString('hex')
  const allowedHosts = new Set([`localhost:${port}`, `127.0.0.1:${port}`])
  const allowedOrigins = new Set([`http://localhost:${port}`, `http://127.0.0.1:${port}`])
  const html = buildRecoveryHtml(csrfToken)

  let idleTimer: ReturnType<typeof setTimeout> | null = null
  const scheduleAutoClose = (server: Server) => {
    if (idleTimer) clearTimeout(idleTimer)
    if (autoCloseMs > 0) {
      idleTimer = setTimeout(() => {
        try {
          server.close()
          server.closeAllConnections?.()
        } catch {
          // ignore
        }
      }, autoCloseMs)
      idleTimer.unref?.()
    }
  }

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const host = (req.headers.host ?? '').toLowerCase()
    if (!allowedHosts.has(host)) {
      res.writeHead(403, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Forbidden host.')
      return
    }

    const method = (req.method ?? 'GET').toUpperCase()
    const url = req.url ?? '/'

    if (method === 'POST' && url.startsWith('/api/reset')) {
      const origin = (req.headers.origin ?? '').toLowerCase()
      const contentType = (req.headers['content-type'] ?? '').toLowerCase()
      const headerCsrf = String(req.headers['x-vnstation-csrf'] ?? '')

      if (
        !allowedOrigins.has(origin) ||
        !contentType.includes('application/json') ||
        !safeEqual(headerCsrf, csrfToken)
      ) {
        res.writeHead(403, { ...SECURITY_HEADERS, 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, message: 'Invalid request origin or security token.' }))
        return
      }

      let raw = ''
      let tooLarge = false
      req.setEncoding('utf8')
      req.on('data', (chunk: string) => {
        if (tooLarge) return
        raw += chunk
        if (raw.length > 16_384) {
          tooLarge = true
          res.writeHead(413, { ...SECURITY_HEADERS, 'Content-Type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ ok: false, message: 'Request payload too large.' }))
          req.destroy()
        }
      })
      req.on('end', () => {
        if (tooLarge) return
        void (async () => {
          try {
            const parsed = JSON.parse(raw || '{}') as {
              email?: string
              newPassword?: string
              recoveryAccessToken?: string
            }
            const recoveryAccessToken = String(parsed.recoveryAccessToken ?? '').trim()
            if (!recoveryAccessToken) {
              throw new Error('A valid recovery token is required.')
            }
            const state = await social.resetPassword({
              email: String(parsed.email ?? ''),
              newPassword: String(parsed.newPassword ?? ''),
              recoveryAccessToken
            })
            onSuccessFocusWindow?.()
            res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': 'application/json; charset=utf-8' })
            res.end(
              JSON.stringify({
                ok: true,
                displayName: state.profile?.displayName ?? state.user?.email ?? ''
              })
            )
            setTimeout(() => {
              try {
                server.close()
                server.closeAllConnections?.()
              } catch {
                // ignore
              }
            }, 3_000).unref?.()
          } catch (err) {
            res.writeHead(400, { ...SECURITY_HEADERS, 'Content-Type': 'application/json; charset=utf-8' })
            res.end(
              JSON.stringify({
                ok: false,
                message: err instanceof Error ? err.message : 'Could not reset password.'
              })
            )
          }
        })()
      })
      return
    }

    const pathname = url.split('?')[0] || '/'
    if (method !== 'GET' || (pathname !== '/' && pathname !== '/reset')) {
      res.writeHead(method === 'GET' ? 404 : 405, {
        ...SECURITY_HEADERS,
        'Content-Type': 'text/plain; charset=utf-8'
      })
      res.end(method === 'GET' ? 'Not found.' : 'Method not allowed.')
      return
    }

    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy':
        "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'"
    })
    res.end(html)
  })

  server.on('close', () => {
    if (idleTimer) {
      clearTimeout(idleTimer)
      idleTimer = null
    }
  })

  server.on('error', () => {
    // Ignore EADDRINUSE if another local process is already listening on port 3000
  })

  server.listen(port, '127.0.0.1')
  scheduleAutoClose(server)
  return server
}
