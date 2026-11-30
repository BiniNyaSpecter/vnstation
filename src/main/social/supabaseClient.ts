import type { Fetcher } from '../metadata/http'

export interface SupabaseAuthSession {
  accessToken: string
  refreshToken: string
  expiresAt: number
  user: {
    id: string
    email: string
    emailConfirmedAt: string | null
  }
}

/**
 * Inspects a Supabase JWT key to ensure a privileged `service_role` key is never
 * accepted or used by the desktop client.
 */
export function assertNotServiceRoleKey(key: string): void {
  const parts = key.trim().split('.')
  if (parts.length === 3) {
    try {
      const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as { role?: string }
      if (payload.role === 'service_role') {
        throw new Error(
          'Refusing to use a Supabase service_role key in the desktop client. Use the public anon key with Row-Level Security enabled.'
        )
      }
    } catch (error) {
      if (error instanceof Error && error.message.includes('service_role')) throw error
    }
  }
}

/**
 * Checks whether a JWT access token is expired or within `bufferSeconds` of expiring.
 */
export function isJwtExpired(token: string, bufferSeconds = 180): boolean {
  const parts = token.trim().split('.')
  if (parts.length !== 3) return true
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as { exp?: number }
    if (typeof payload.exp !== 'number') return false
    return payload.exp * 1000 <= Date.now() + bufferSeconds * 1000
  } catch {
    return true
  }
}

/**
 * Lightweight Supabase Auth (GoTrue) + PostgREST client running in the Electron main process.
 * Passes the authenticated user's JWT (with automatic refresh / anon fallback) so PostgreSQL
 * Row-Level Security (RLS) policies enforce access control on every query.
 */
export class SupabaseRestClient {
  private readonly baseUrl: string
  private readonly anonKey: string

  constructor(
    url: string,
    anonKey: string,
    private readonly fetcher: Fetcher
  ) {
    const parsed = new URL(url.trim())
    if (parsed.protocol !== 'https:' && parsed.hostname !== 'localhost' && parsed.hostname !== '127.0.0.1') {
      throw new Error('Supabase URL must use https:// (or localhost for local development).')
    }
    assertNotServiceRoleKey(anonKey)
    this.baseUrl = parsed.origin
    this.anonKey = anonKey.trim()
  }

  private headers(accessToken?: string, extra?: Record<string, string>): Record<string, string> {
    const bearer = accessToken && accessToken.trim() ? accessToken.trim() : this.anonKey
    return {
      apikey: this.anonKey,
      Authorization: `Bearer ${bearer}`,
      'Content-Type': 'application/json',
      ...extra
    }
  }

  private async fetchWithTimeout(
    url: string,
    init: Parameters<Fetcher>[1],
    timeoutMs = 5_000
  ): ReturnType<Fetcher> {
    const isTest = Boolean(process.env['VITEST']) || process.env['NODE_ENV'] === 'test'
    if (isTest) {
      return this.fetcher(url, init)
    }
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort()
        reject(new Error('Network request to Supabase timed out.'))
      }, timeoutMs)
    })

    try {
      return await Promise.race([
        this.fetcher(url, { ...init, signal: controller.signal }),
        timeoutPromise
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  async signUp(
    email: string,
    password: string,
    metadata?: Record<string, unknown>
  ): Promise<{ session: SupabaseAuthSession | null; userId: string; emailVerified: boolean }> {
    const res = await this.fetchWithTimeout(`${this.baseUrl}/auth/v1/signup`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({
        email,
        password,
        data: metadata ?? {}
      })
    })
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>
    if (!res.ok) {
      const msg =
        (data.msg as string) ||
        (data.error_description as string) ||
        (data.message as string) ||
        'Registration failed.'
      throw new Error(msg)
    }
    let session = this.parseSession(data)
    const userObj = (data.user as Record<string, unknown>) ?? data
    let userId = String(userObj.id ?? session?.user.id ?? '')
    let confirmed = Boolean(userObj.email_confirmed_at ?? session?.user.emailConfirmedAt)

    // If GoTrue signup did not return an active session immediately (because mailer confirmation
    // was configured, while our Postgres BEFORE INSERT trigger auto-confirmed the row),
    // immediately sign in with password so the desktop client receives a live JWT session.
    if (!session) {
      try {
        const fallbackSession = await this.signInWithPassword(email, password)
        session = fallbackSession
        if (!userId) userId = fallbackSession.user.id
        confirmed = Boolean(fallbackSession.user.emailConfirmedAt) || confirmed
      } catch {
        // Proceed with userId even if immediate password sign-in is unavailable
      }
    }

    return { session, userId, emailVerified: confirmed }
  }

  async signInWithPassword(email: string, password: string): Promise<SupabaseAuthSession> {
    const res = await this.fetchWithTimeout(`${this.baseUrl}/auth/v1/token?grant_type=password`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({ email, password })
    })
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>
    if (!res.ok) {
      const msg =
        (data.error_description as string) ||
        (data.msg as string) ||
        (data.message as string) ||
        'Invalid email or password.'
      throw new Error(msg)
    }
    const session = this.parseSession(data)
    if (!session) throw new Error('Supabase did not return an active session.')
    return session
  }

  async refreshSession(refreshToken: string): Promise<SupabaseAuthSession> {
    const res = await this.fetchWithTimeout(`${this.baseUrl}/auth/v1/token?grant_type=refresh_token`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({ refresh_token: refreshToken })
    })
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>
    if (!res.ok) throw new Error('Session expired. Please sign in again.')
    const session = this.parseSession(data)
    if (!session) throw new Error('Could not renew session.')
    return session
  }

  async recoverPassword(email: string, redirectTo = 'http://localhost:3000/'): Promise<void> {
    const res = await this.fetchWithTimeout(
      `${this.baseUrl}/auth/v1/recover?redirect_to=${encodeURIComponent(redirectTo)}`,
      {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify({ email, redirect_to: redirectTo })
      }
    )
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as Record<string, unknown>
      throw new Error(
        (data.msg as string) || (data.message as string) || 'Could not send password reset email.'
      )
    }
  }

  async verifyRecoveryOtp(email: string, token: string): Promise<SupabaseAuthSession> {
    const res = await this.fetchWithTimeout(`${this.baseUrl}/auth/v1/verify`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({
        type: 'recovery',
        email,
        token: token.trim()
      })
    })
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>
    if (!res.ok) {
      const msg =
        (data.msg as string) ||
        (data.error_description as string) ||
        (data.message as string) ||
        'Recovery code is invalid or expired.'
      throw new Error(msg)
    }
    const session = this.parseSession(data)
    if (!session) throw new Error('Recovery verification did not return a valid session.')
    return session
  }

  async uploadProfileMedia(
    userId: string,
    kind: 'avatar' | 'banner',
    dataUrl: string,
    accessToken: string
  ): Promise<string> {
    const match = /^data:(image\/(?:webp|png|jpeg|jpg));base64,([A-Za-z0-9+/=]+)$/i.exec(
      dataUrl.trim()
    )
    if (!match) {
      throw new Error('Only PNG, JPEG, and WebP images can be uploaded.')
    }
    const rawMime = match[1].toLowerCase()
    const mime = rawMime === 'image/jpg' ? 'image/jpeg' : rawMime
    const ext = mime === 'image/png' ? 'png' : mime === 'image/webp' ? 'webp' : 'jpg'
    const bytes = Buffer.from(match[2], 'base64')
    if (bytes.byteLength === 0 || bytes.byteLength > 1_048_576) {
      throw new Error('Image exceeds the 1 MB upload limit.')
    }

    const objectPath = `${encodeURIComponent(userId)}/${kind}.${ext}`
    const res = await this.fetchWithTimeout(
      `${this.baseUrl}/storage/v1/object/profile-media/${objectPath}`,
      {
        method: 'POST',
        headers: {
          apikey: this.anonKey,
          Authorization: `Bearer ${accessToken.trim()}`,
          'Content-Type': mime,
          'x-upsert': 'true',
          'cache-control': '31536000'
        },
        body: new Blob([bytes], { type: mime }) as unknown as string
      },
      10_000
    )
    if (!res.ok) {
      const errData = (await res.json().catch(() => ({}))) as Record<string, unknown>
      throw new Error(
        (errData.message as string) ||
          (errData.error as string) ||
          `Could not upload ${kind} image (${res.status}).`
      )
    }
    return `${this.baseUrl}/storage/v1/object/public/profile-media/${objectPath}?v=${Date.now()}`
  }

  async updateUserPassword(accessToken: string, newPassword: string): Promise<void> {
    const res = await this.fetchWithTimeout(`${this.baseUrl}/auth/v1/user`, {
      method: 'PUT',
      headers: this.headers(accessToken),
      body: JSON.stringify({ password: newPassword })
    })
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as Record<string, unknown>
      throw new Error(
        (data.msg as string) ||
          (data.error_description as string) ||
          (data.message as string) ||
          'Could not update password.'
      )
    }
  }

  async signOut(accessToken: string): Promise<void> {
    await this.fetchWithTimeout(`${this.baseUrl}/auth/v1/logout`, {
      method: 'POST',
      headers: this.headers(accessToken)
    }).catch(() => undefined)
  }

  async rest<T>(
    tableAndQuery: string,
    accessToken?: string,
    init?: { method?: string; body?: unknown; prefer?: string }
  ): Promise<T> {
    const token = accessToken && accessToken.trim() ? accessToken.trim() : this.anonKey
    const res = await this.fetchWithTimeout(`${this.baseUrl}/rest/v1/${tableAndQuery}`, {
      method: 'GET',
      ...(init?.method ? { method: init.method } : {}),
      headers: this.headers(token, init?.prefer ? { Prefer: init.prefer } : undefined),
      body: init?.body !== undefined ? JSON.stringify(init.body) : undefined
    })

    if (res.status === 204) return undefined as T
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>
    if (!res.ok) {
      const msg =
        (data.message as string) ||
        (data.details as string) ||
        `Database request failed (${res.status}).`
      const err = new Error(msg) as Error & { status?: number }
      err.status = res.status
      throw err
    }
    return data as T
  }

  async rpc<T>(
    fnName: string,
    args: Record<string, unknown>,
    accessToken?: string
  ): Promise<T> {
    return this.rest<T>(`rpc/${encodeURIComponent(fnName)}`, accessToken, {
      method: 'POST',
      body: args
    })
  }

  private parseSession(data: Record<string, unknown>): SupabaseAuthSession | null {
    const accessToken = typeof data.access_token === 'string' ? data.access_token : null
    const refreshToken = typeof data.refresh_token === 'string' ? data.refresh_token : null
    const user = data.user as Record<string, unknown> | undefined
    if (!accessToken || !refreshToken || !user || typeof user.id !== 'string') return null
    const expiresIn = typeof data.expires_in === 'number' ? data.expires_in : 3600
    return {
      accessToken,
      refreshToken,
      expiresAt: Date.now() + expiresIn * 1000,
      user: {
        id: user.id,
        email: typeof user.email === 'string' ? user.email : '',
        emailConfirmedAt:
          typeof user.email_confirmed_at === 'string' ? user.email_confirmed_at : null
      }
    }
  }
}
