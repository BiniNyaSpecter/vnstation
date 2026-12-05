import { createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  AVATAR_PRESETS,
  DEFAULT_PRIVACY_SETTINGS,
  DEFAULT_PROFILE_CUSTOMIZATION,
  DEFAULT_SUPABASE_ANON_KEY,
  DEFAULT_SUPABASE_URL,
  FRIEND_CODE_REGEX,
  normalizeFriendCode,
  PROFILE_THEMES,
  sanitizeSafeImageUrl,
  sanitizeUserText,
  USERNAME_REGEX,
  type AvatarPresetId,
  type BlockedUserRecord,
  type ConversationSummary,
  type DirectMessage,
  type FeaturedCharacterEntry,
  type FeaturedVnEntry,
  type FriendCodeLookupResult,
  type FriendshipRecord,
  type LoginAccountInput,
  type PresenceState,
  type ProfileCustomization,
  type ProfileLayoutId,
  type ProfilePatchInput,
  type ProfilePrivacySettings,
  type ProfileThemeId,
  type ProfileVisibility,
  type PublicFriendSnippet,
  type PublicProfileView,
  type RegisterAccountInput,
  type ReportAbuseInput,
  type ResetPasswordInput,
  type SendMessageInput,
  type SocialApi,
  type SocialBackendInfo,
  type SocialEvent,
  type SocialSessionState,
  type SupabaseConfigInput,
  type UserProfile
} from '@shared/social'
import type { Database } from '../db/sqlite'
import type { Fetcher } from '../metadata/http'
import type { SecretCipher } from '../steam/steamWebApi'
import { generateFriendCode, RateLimiter } from './friendCode'
import { assertNotServiceRoleKey, isJwtExpired, SupabaseRestClient } from './supabaseClient'

const KEY_SESSION = 'social.session_enc'
const KEY_LOCAL_AUTH = 'social.local_auth_enc'
const KEY_BACKEND_CFG = 'social.backend_cfg_enc'

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function isUuid(value: string): boolean {
  return UUID_REGEX.test(value)
}

/**
 * Generates alternate Friend Code candidates by swapping commonly confused visual
 * characters (`0` <-> `O`, `1` <-> `I`) when an exact match is not found.
 */
function buildAmbiguousFriendCodeVariants(code: string): string[] {
  if (!FRIEND_CODE_REGEX.test(code)) return [code]
  const body = code.slice(4) // XXXX-XXXX
  const swapped0ToO = `VNS-${body.replace(/0/g, 'O').replace(/1/g, 'I')}`
  const swappedOTo0 = `VNS-${body.replace(/O/g, '0').replace(/I/g, '1')}`
  const variants = new Set<string>([code, swapped0ToO, swappedOTo0])
  return Array.from(variants)
}

interface StoredSession {
  userId: string
  email: string
  emailVerified: boolean
  accessToken?: string
  refreshToken?: string
}

interface LocalAuthEntry {
  userId: string
  email: string
  saltHex: string
  verifierHex: string
  emailVerified: boolean
}

interface StoredBackendConfig {
  url: string
  anonKey: string
  enabled: boolean
}

type ProfileRow = {
  user_id: string
  username: string
  display_name: string
  friend_code: string
  bio: string
  avatar_preset: AvatarPresetId
  avatar_url: string | null
  presence: PresenceState
  currently_playing: string | null
  customization_json: string
  privacy_json: string
  created_at: string
  updated_at: string
}

const VALID_AVATARS = new Set<string>(Object.keys(AVATAR_PRESETS))
const VALID_THEMES = new Set<string>(Object.keys(PROFILE_THEMES))
const VALID_LAYOUTS = new Set<ProfileLayoutId>(['myspace-classic', 'editorial-showcase', 'compact-console'])
const VALID_VISIBILITY = new Set<ProfileVisibility>(['public', 'friends', 'private'])
const VALID_PRESENCE = new Set<PresenceState>(['online', 'away', 'offline'])

function canonicalPair(userA: string, userB: string): [string, string] {
  return userA < userB ? [userA, userB] : [userB, userA]
}

function hashPasswordVerifier(password: string, saltHex?: string): { saltHex: string; verifierHex: string } {
  const salt = saltHex ? Buffer.from(saltHex, 'hex') : randomBytes(16)
  const derived = scryptSync(password, salt, 64)
  return { saltHex: salt.toString('hex'), verifierHex: derived.toString('hex') }
}

function verifyPasswordVerifier(password: string, saltHex: string, verifierHex: string): boolean {
  const { verifierHex: candidateHex } = hashPasswordVerifier(password, saltHex)
  const a = Buffer.from(candidateHex, 'hex')
  const b = Buffer.from(verifierHex, 'hex')
  return a.length === b.length && timingSafeEqual(a, b)
}

function sanitizeFeaturedVn(raw: unknown): FeaturedVnEntry | null {
  if (!raw || typeof raw !== 'object') return null
  const obj = raw as Record<string, unknown>
  const title = sanitizeUserText(obj.title, 120)
  if (!title) return null
  return {
    vndbId: typeof obj.vndbId === 'string' && /^v\d+$/.test(obj.vndbId.trim()) ? obj.vndbId.trim() : null,
    title,
    developer: sanitizeUserText(obj.developer, 100) || null,
    coverUrl: sanitizeSafeImageUrl(obj.coverUrl),
    blurb: sanitizeUserText(obj.blurb, 240)
  }
}

function sanitizeFeaturedCharacter(raw: unknown): FeaturedCharacterEntry | null {
  if (!raw || typeof raw !== 'object') return null
  const obj = raw as Record<string, unknown>
  const name = sanitizeUserText(obj.name, 100)
  const characterId = sanitizeUserText(obj.characterId, 32)
  const vndbId = sanitizeUserText(obj.vndbId, 32)
  if (!name || !characterId) return null
  return {
    characterId,
    vndbId,
    name,
    vnTitle: sanitizeUserText(obj.vnTitle, 120),
    portraitUrl: sanitizeSafeImageUrl(obj.portraitUrl),
    note: sanitizeUserText(obj.note, 200)
  }
}

function sanitizeCustomization(
  current: ProfileCustomization,
  patch?: Partial<ProfileCustomization>
): ProfileCustomization {
  if (!patch) return current
  const theme = typeof patch.theme === 'string' && VALID_THEMES.has(patch.theme) ? (patch.theme as ProfileThemeId) : current.theme
  const layout =
    typeof patch.layout === 'string' && VALID_LAYOUTS.has(patch.layout as ProfileLayoutId)
      ? (patch.layout as ProfileLayoutId)
      : current.layout
  const accentColor =
    typeof patch.accentColor === 'string' && /^#[0-9a-fA-F]{6}$/.test(patch.accentColor.trim())
      ? patch.accentColor.trim().toLowerCase()
      : current.accentColor
  const backgroundUrl = patch.backgroundUrl !== undefined ? sanitizeSafeImageUrl(patch.backgroundUrl) : current.backgroundUrl
  const statusLine = patch.statusLine !== undefined ? sanitizeUserText(patch.statusLine, 120) : current.statusLine
  const nowListening = patch.nowListening !== undefined ? sanitizeUserText(patch.nowListening, 120) : current.nowListening
  const featuredVn = patch.featuredVn !== undefined ? sanitizeFeaturedVn(patch.featuredVn) : current.featuredVn
  const favoriteVns =
    patch.favoriteVns !== undefined && Array.isArray(patch.favoriteVns)
      ? patch.favoriteVns
          .map(sanitizeFeaturedVn)
          .filter((item): item is FeaturedVnEntry => item !== null)
          .slice(0, 6)
      : current.favoriteVns
  const featuredCharacter =
    patch.featuredCharacter !== undefined ? sanitizeFeaturedCharacter(patch.featuredCharacter) : current.featuredCharacter

  return {
    theme,
    layout,
    accentColor,
    backgroundUrl,
    statusLine,
    nowListening,
    featuredVn,
    favoriteVns,
    featuredCharacter
  }
}

function sanitizePrivacy(
  current: ProfilePrivacySettings,
  patch?: Partial<ProfilePrivacySettings>
): ProfilePrivacySettings {
  if (!patch) return current
  return {
    profileVisibility:
      typeof patch.profileVisibility === 'string' && VALID_VISIBILITY.has(patch.profileVisibility as ProfileVisibility)
        ? (patch.profileVisibility as ProfileVisibility)
        : current.profileVisibility,
    showOnlineStatus: typeof patch.showOnlineStatus === 'boolean' ? patch.showOnlineStatus : current.showOnlineStatus,
    showCurrentlyPlaying:
      typeof patch.showCurrentlyPlaying === 'boolean' ? patch.showCurrentlyPlaying : current.showCurrentlyPlaying,
    showFriendsList: typeof patch.showFriendsList === 'boolean' ? patch.showFriendsList : current.showFriendsList,
    featuredVnsVisibility:
      typeof patch.featuredVnsVisibility === 'string' &&
      VALID_VISIBILITY.has(patch.featuredVnsVisibility as ProfileVisibility)
        ? (patch.featuredVnsVisibility as ProfileVisibility)
        : current.featuredVnsVisibility,
    allowFriendRequestsByCode:
      typeof patch.allowFriendRequestsByCode === 'boolean'
        ? patch.allowFriendRequestsByCode
        : current.allowFriendRequestsByCode
  }
}

function parseProfileRow(row: ProfileRow): UserProfile {
  let rawCustom: Partial<ProfileCustomization> = {}
  let rawPrivacy: Partial<ProfilePrivacySettings> = {}
  try {
    rawCustom = JSON.parse(row.customization_json || '{}') as Partial<ProfileCustomization>
  } catch {
    rawCustom = {}
  }
  try {
    rawPrivacy = JSON.parse(row.privacy_json || '{}') as Partial<ProfilePrivacySettings>
  } catch {
    rawPrivacy = {}
  }
  return {
    userId: row.user_id,
    username: row.username,
    displayName: row.display_name,
    friendCode: row.friend_code,
    bio: row.bio,
    avatarPreset: VALID_AVATARS.has(row.avatar_preset) ? row.avatar_preset : 'aoko',
    avatarUrl: sanitizeSafeImageUrl(row.avatar_url),
    presence: VALID_PRESENCE.has(row.presence) ? row.presence : 'online',
    currentlyPlaying: row.currently_playing ? sanitizeUserText(row.currently_playing, 120) : null,
    customization: sanitizeCustomization(DEFAULT_PROFILE_CUSTOMIZATION, rawCustom),
    privacy: sanitizePrivacy(DEFAULT_PRIVACY_SETTINGS, rawPrivacy),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }
}

/**
 * Redacts a UserProfile according to the viewer's relationship ('self' | 'friend' | 'stranger')
 * and the profile owner's privacy settings. Never leaks private settings or unauthorized fields.
 */
export function redactProfileForViewer(
  profile: UserProfile,
  relationship: 'self' | 'friend' | 'stranger',
  friendsPreview: PublicFriendSnippet[]
): PublicProfileView {
  const { privacy, customization } = profile

  const canViewProfile =
    relationship === 'self' ||
    privacy.profileVisibility === 'public' ||
    (privacy.profileVisibility === 'friends' && relationship === 'friend')

  const canViewVns =
    canViewProfile &&
    (relationship === 'self' ||
      privacy.featuredVnsVisibility === 'public' ||
      (privacy.featuredVnsVisibility === 'friends' && relationship === 'friend'))

  const canViewOnline =
    relationship === 'self' || (relationship === 'friend' && privacy.showOnlineStatus)

  const canViewPlaying =
    relationship === 'self' || (relationship === 'friend' && privacy.showCurrentlyPlaying && canViewOnline)

  const canViewFriends =
    canViewProfile && (relationship === 'self' || (relationship === 'friend' && privacy.showFriendsList))

  const canSeeFriendCode =
    relationship === 'self' || relationship === 'friend' || privacy.allowFriendRequestsByCode

  return {
    userId: profile.userId,
    username: profile.username,
    displayName: profile.displayName,
    friendCode: canSeeFriendCode ? profile.friendCode : null,
    bio: canViewProfile ? profile.bio : '',
    avatarPreset: profile.avatarPreset,
    avatarUrl: profile.avatarUrl,
    presence: canViewOnline ? profile.presence : 'offline',
    currentlyPlaying: canViewPlaying ? profile.currentlyPlaying : null,
    customization: {
      theme: customization.theme,
      layout: customization.layout,
      accentColor: customization.accentColor,
      backgroundUrl: canViewProfile ? customization.backgroundUrl : null,
      statusLine: canViewProfile ? customization.statusLine : '',
      nowListening: canViewProfile ? customization.nowListening : '',
      featuredVn: canViewVns ? customization.featuredVn : null,
      favoriteVns: canViewVns ? customization.favoriteVns : [],
      featuredCharacter: canViewVns ? customization.featuredCharacter : null
    },
    createdAt: profile.createdAt,
    viewerRelationship: relationship,
    isRestricted: !canViewProfile,
    friendsPreview: canViewFriends ? friendsPreview : []
  }
}

export interface SocialServiceOptions {
  db: Database
  cipher: SecretCipher
  fetcher?: Fetcher
  seedDemoCompanions?: boolean
  now?: () => number
  /** Allow reading `.env` from `process.cwd()`. Should be `false` in packaged builds. */
  allowCwdEnv?: boolean
  /** Optional hook invoked lazily when a user requests a password recovery email. */
  onRecoveryRequested?: () => void
}

let cachedLocalEnv: Record<string, string> | null = null

function loadLocalEnvFile(): Record<string, string> {
  if (cachedLocalEnv) return cachedLocalEnv
  try {
    const envPath = join(process.cwd(), '.env')
    if (existsSync(envPath)) {
      const content = readFileSync(envPath, 'utf8')
      const env: Record<string, string> = {}
      for (const line of content.split(/\r?\n/)) {
        const trimmed = line.trim()
        if (!trimmed || trimmed.startsWith('#')) continue
        const eqIdx = trimmed.indexOf('=')
        if (eqIdx > 0) {
          const key = trimmed.slice(0, eqIdx).trim()
          let val = trimmed.slice(eqIdx + 1).trim()
          if (
            (val.startsWith('"') && val.endsWith('"')) ||
            (val.startsWith("'") && val.endsWith("'"))
          ) {
            val = val.slice(1, -1)
          }
          env[key] = val
        }
      }
      cachedLocalEnv = env
      return env
    }
  } catch {
    // ignore missing or unreadable .env file
  }
  cachedLocalEnv = {}
  return cachedLocalEnv
}

export class SocialService implements SocialApi {
  private readonly db: Database
  private readonly cipher: SecretCipher
  private readonly fetcher: Fetcher
  private readonly now: () => number
  private readonly allowCwdEnv: boolean
  private readonly onRecoveryRequested?: () => void
  private readonly listeners = new Set<(event: SocialEvent) => void>()
  private readonly lookupLimiter: RateLimiter
  private readonly requestLimiter: RateLimiter
  private readonly messageLimiter: RateLimiter
  private activeSession: StoredSession | null = null
  private cloudSyncInFlight: Promise<void> | null = null
  private refreshInFlight: Promise<string | null> | null = null
  private lastSyncedOwnProfileSignature: string | null = null
  private lastProfilesSyncedAt: string | null = null
  private lastCloudConnectionOk = true
  private readonly syncedCloudConversations = new Set<string>()
  private readonly lastConvSyncAt = new Map<string, number>()
  private readonly convSyncInFlight = new Map<string, Promise<void>>()
  private localOnlyStateChangeUntil = 0
  private lastCloudGraphSyncAt = 0

  constructor(options: SocialServiceOptions) {
    this.db = options.db
    this.cipher = options.cipher
    this.fetcher = options.fetcher ?? ((url, init) => fetch(url, init))
    this.now = options.now ?? (() => Date.now())
    this.allowCwdEnv = options.allowCwdEnv ?? false
    this.onRecoveryRequested = options.onRecoveryRequested
    this.lookupLimiter = new RateLimiter(15, 60_000, this.now)
    this.requestLimiter = new RateLimiter(10, 60_000, this.now)
    this.messageLimiter = new RateLimiter(30, 60_000, this.now)

    this.restorePersistedSession()
    if (options.seedDemoCompanions !== false) {
      this.ensureDemoCompanions()
    }
  }

  subscribe(listener: (event: SocialEvent) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private emit(event: SocialEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event)
      } catch {
        // Ignore listener errors
      }
    }
  }

  private readEncryptedSetting<T>(key: string): T | null {
    const row = this.db.get<{ value: string }>('SELECT value FROM settings WHERE key = ?', key)
    if (!row?.value) return null
    try {
      const json = this.cipher.decrypt(row.value)
      return JSON.parse(json) as T
    } catch {
      return null
    }
  }

  private writeEncryptedSetting(key: string, value: unknown | null): void {
    if (value === null) {
      this.db.run('DELETE FROM settings WHERE key = ?', key)
      return
    }
    const encrypted = this.cipher.encrypt(JSON.stringify(value))
    this.db.run(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      key,
      encrypted
    )
  }

  private getBackendConfig(): StoredBackendConfig {
    const isTest = Boolean(process.env['VITEST']) || process.env['NODE_ENV'] === 'test'
    const stored = this.readEncryptedSetting<StoredBackendConfig>(KEY_BACKEND_CFG)
    if (isTest) {
      if (stored) return stored
      return { url: '', anonKey: '', enabled: false }
    }
    const fileEnv = this.allowCwdEnv ? loadLocalEnvFile() : {}
    const envUrl =
      process.env['VNSTATION_SUPABASE_URL'] ??
      process.env['VITE_SUPABASE_URL'] ??
      fileEnv['VNSTATION_SUPABASE_URL'] ??
      fileEnv['VITE_SUPABASE_URL'] ??
      DEFAULT_SUPABASE_URL
    const envKey =
      process.env['VNSTATION_SUPABASE_ANON_KEY'] ??
      process.env['VITE_SUPABASE_ANON_KEY'] ??
      fileEnv['VNSTATION_SUPABASE_ANON_KEY'] ??
      fileEnv['VITE_SUPABASE_ANON_KEY'] ??
      DEFAULT_SUPABASE_ANON_KEY

    if (stored && stored.url && stored.anonKey) return stored
    if (stored && stored.enabled === false) {
      return {
        url: stored.url || envUrl,
        anonKey: stored.anonKey || envKey,
        enabled: false
      }
    }
    if (envUrl && envKey) return { url: envUrl, anonKey: envKey, enabled: true }
    return {
      url: stored?.url || envUrl,
      anonKey: stored?.anonKey ?? envKey,
      enabled: Boolean(stored?.enabled || (envUrl && envKey))
    }
  }

  private getBackendInfo(): SocialBackendInfo {
    const cfg = this.getBackendConfig()
    const isSupabase = Boolean(cfg.enabled && cfg.url && cfg.anonKey)
    return {
      mode: isSupabase ? 'supabase' : 'local-sandbox',
      supabaseUrl: cfg.url || DEFAULT_SUPABASE_URL,
      hasAnonKey: Boolean(cfg.anonKey),
      enabled: cfg.enabled
    }
  }

  private restorePersistedSession(): void {
    const saved = this.readEncryptedSetting<StoredSession>(KEY_SESSION)
    if (!saved || !saved.userId) {
      this.activeSession = null
      return
    }
    const profileExists = this.db.get<{ user_id: string }>(
      'SELECT user_id FROM social_profiles WHERE user_id = ?',
      saved.userId
    )
    if (!profileExists) {
      this.writeEncryptedSetting(KEY_SESSION, null)
      this.activeSession = null
      return
    }
    this.activeSession = saved
  }

  private saveActiveSession(session: StoredSession | null): void {
    const prevUserId = this.activeSession?.userId ?? null
    const nextUserId = session?.userId ?? null
    if (prevUserId !== nextUserId) {
      this.cloudSyncInFlight = null
      this.refreshInFlight = null
      this.lastSyncedOwnProfileSignature = null
      this.lastProfilesSyncedAt = null
      this.syncedCloudConversations.clear()
      this.lastConvSyncAt.clear()
      this.convSyncInFlight.clear()
      this.localOnlyStateChangeUntil = 0
      this.lastCloudGraphSyncAt = 0
    }
    this.activeSession = session
    this.writeEncryptedSetting(KEY_SESSION, session)
  }

  private requireAuthUserId(): string {
    if (!this.activeSession?.userId) {
      throw new Error('You must be signed in to perform this action.')
    }
    return this.activeSession.userId
  }

  /**
   * Seeds two friendly companion profiles in Local Sandbox mode so users can test
   * Friend Code lookup (`VNS-AOKO-2026` and `VNS-LABM-2048`), friend requests,
   * MySpace profile themes, and live 1-to-1 messaging out of the box.
   */
  private ensureDemoCompanions(): void {
    const nowIso = new Date(this.now()).toISOString()
    const companions: Array<{
      userId: string
      username: string
      displayName: string
      friendCode: string
      bio: string
      avatarPreset: AvatarPresetId
      presence: PresenceState
      currentlyPlaying: string | null
      customization: ProfileCustomization
      privacy: ProfilePrivacySettings
    }> = [
      {
        userId: 'companion-aoko-2026',
        username: 'aoko_reader',
        displayName: 'Aoko Aozaki',
        friendCode: 'VNS-AOKO-2026',
        bio: 'Night-owl visual novel reader & collector. Always happy to talk about TYPE-MOON classics, mystery routes, and soundtrack favorites!',
        avatarPreset: 'aoko',
        presence: 'online',
        currentlyPlaying: 'Witch on the Holy Night',
        customization: {
          theme: 'myspace-cyber-2006',
          layout: 'myspace-classic',
          accentColor: '#5eead4',
          backgroundUrl: null,
          statusLine: 'Reading Chapter 8 — Five Star',
          nowListening: 'Five (Mahoutsukai no Yoru OST)',
          featuredVn: {
            vndbId: 'v777',
            title: 'Witch on the Holy Night',
            developer: 'TYPE-MOON',
            coverUrl: null,
            blurb: 'Unmatched cinematography, atmosphere, and winter-night magic in Misaki Town.'
          },
          favoriteVns: [
            { vndbId: 'v777', title: 'Witch on the Holy Night', developer: 'TYPE-MOON', coverUrl: null, blurb: '' },
            { vndbId: 'v17', title: 'Ever17 -The Out of Infinity-', developer: 'KID', coverUrl: null, blurb: '' },
            { vndbId: 'v24', title: 'Umineko When They Cry', developer: '07th Expansion', coverUrl: null, blurb: '' }
          ],
          featuredCharacter: {
            characterId: 'c1',
            vndbId: 'v777',
            name: 'Aoko Aozaki',
            vnTitle: 'Witch on the Holy Night',
            portraitUrl: null,
            note: 'Apprentice magician of Misaki Hill.'
          }
        },
        privacy: {
          profileVisibility: 'public',
          showOnlineStatus: true,
          showCurrentlyPlaying: true,
          showFriendsList: true,
          featuredVnsVisibility: 'public',
          allowFriendRequestsByCode: true
        }
      },
      {
        userId: 'companion-kurisu-2048',
        username: 'kurisu_lab004',
        displayName: 'Kurisu Makise',
        friendCode: 'VNS-LABM-2048',
        bio: 'Future Gadget Lab Member 004. Reading sci-fi & time-loop visual novels between experiments. El Psy Kongroo.',
        avatarPreset: 'kurisu',
        presence: 'away',
        currentlyPlaying: 'Steins;Gate',
        customization: {
          theme: 'crimson-velvet',
          layout: 'editorial-showcase',
          accentColor: '#ff8c96',
          backgroundUrl: null,
          statusLine: 'At the lab — D-Mail testing in progress',
          nowListening: 'Gate of Steiner (Piano ver.)',
          featuredVn: {
            vndbId: 'v2002',
            title: 'Steins;Gate',
            developer: '5pb. / Nitroplus',
            coverUrl: null,
            blurb: 'The 1% divergence barrier is only the beginning.'
          },
          favoriteVns: [
            { vndbId: 'v2002', title: 'Steins;Gate', developer: '5pb. / Nitroplus', coverUrl: null, blurb: '' }
          ],
          featuredCharacter: null
        },
        privacy: {
          profileVisibility: 'friends',
          showOnlineStatus: true,
          showCurrentlyPlaying: true,
          showFriendsList: true,
          featuredVnsVisibility: 'friends',
          allowFriendRequestsByCode: true
        }
      }
    ]

    for (const c of companions) {
      this.db.run(
        `INSERT OR IGNORE INTO social_profiles (
          user_id, username, display_name, friend_code, bio, avatar_preset, avatar_url,
          presence, currently_playing, customization_json, privacy_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)`,
        c.userId,
        c.username,
        c.displayName,
        c.friendCode,
        c.bio,
        c.avatarPreset,
        c.presence,
        c.currentlyPlaying,
        JSON.stringify(c.customization),
        JSON.stringify(c.privacy),
        nowIso,
        nowIso
      )
    }
  }

  private allocateUniqueFriendCode(): string {
    for (let attempt = 0; attempt < 25; attempt++) {
      const candidate = generateFriendCode()
      const existing = this.db.get<{ user_id: string }>(
        'SELECT user_id FROM social_profiles WHERE friend_code = ?',
        candidate
      )
      if (!existing) return candidate
    }
    throw new Error('Could not generate a unique Friend Code. Please try again.')
  }

  private loadProfileById(userId: string): UserProfile | null {
    const row = this.db.get<ProfileRow>('SELECT * FROM social_profiles WHERE user_id = ?', userId)
    return row ? parseProfileRow(row) : null
  }

  private isBlockedBetween(userA: string, userB: string): boolean {
    const row = this.db.get<{ blocker_id: string }>(
      `SELECT blocker_id FROM social_blocks
       WHERE (blocker_id = ? AND blocked_id = ?) OR (blocker_id = ? AND blocked_id = ?)
       LIMIT 1`,
      userA,
      userB,
      userB,
      userA
    )
    return Boolean(row)
  }

  private getViewerRelationship(viewerId: string | null, targetUserId: string): 'self' | 'friend' | 'stranger' {
    if (!viewerId) return 'stranger'
    if (viewerId === targetUserId) return 'self'
    if (this.isBlockedBetween(viewerId, targetUserId)) return 'stranger'
    const [low, high] = canonicalPair(viewerId, targetUserId)
    const row = this.db.get<{ status: string }>(
      'SELECT status FROM social_friendships WHERE pair_low = ? AND pair_high = ?',
      low,
      high
    )
    return row?.status === 'accepted' ? 'friend' : 'stranger'
  }

  private getAcceptedFriendSnippets(userId: string, limit = 8): PublicFriendSnippet[] {
    const rows = this.db.all<{ requester_id: string; recipient_id: string }>(
      `SELECT requester_id, recipient_id FROM social_friendships
       WHERE (requester_id = ? OR recipient_id = ?) AND status = 'accepted'
       ORDER BY accepted_at DESC, updated_at DESC
       LIMIT ?`,
      userId,
      userId,
      limit
    )
    const snippets: PublicFriendSnippet[] = []
    for (const r of rows) {
      const friendId = r.requester_id === userId ? r.recipient_id : r.requester_id
      if (this.isBlockedBetween(userId, friendId)) continue
      const profile = this.loadProfileById(friendId)
      if (!profile) continue
      snippets.push({
        userId: profile.userId,
        username: profile.username,
        displayName: profile.displayName,
        avatarPreset: profile.avatarPreset,
        avatarUrl: profile.avatarUrl,
        presence: profile.privacy.showOnlineStatus ? profile.presence : 'offline'
      })
    }
    return snippets
  }

  private buildPublicProfileView(
    targetProfile: UserProfile,
    viewerId: string | null,
    overrideRelationship?: 'self' | 'friend' | 'stranger'
  ): PublicProfileView {
    const relationship = overrideRelationship ?? this.getViewerRelationship(viewerId, targetProfile.userId)
    const friendsPreview = this.getAcceptedFriendSnippets(targetProfile.userId)
    return redactProfileForViewer(targetProfile, relationship, friendsPreview)
  }

  /**
   * Returns a configured SupabaseRestClient and a valid authenticated user JWT.
   * Deduplicates concurrent token refreshes via `refreshInFlight` so single-use
   * refresh token rotation never revokes an active session. Never falls back to `anonKey`.
   */
  private async getCloudClientAndToken(): Promise<{ client: SupabaseRestClient; token: string } | null> {
    const backendCfg = this.getBackendConfig()
    if (!backendCfg.enabled || !backendCfg.url || !backendCfg.anonKey) {
      return null
    }
    const session = this.activeSession
    if (!session?.accessToken) {
      return null
    }
    const client = new SupabaseRestClient(backendCfg.url, backendCfg.anonKey, this.fetcher)
    let token: string | null = session.accessToken

    if (isJwtExpired(token)) {
      if (!session.refreshToken) {
        this.lastCloudConnectionOk = false
        return null
      }
      if (!this.refreshInFlight) {
        const refreshToken = session.refreshToken
        this.refreshInFlight = (async () => {
          try {
            const refreshed = await client.refreshSession(refreshToken)
            const latest = this.activeSession
            if (latest && latest.userId === session.userId) {
              this.saveActiveSession({
                ...latest,
                accessToken: refreshed.accessToken,
                refreshToken: refreshed.refreshToken,
                emailVerified: Boolean(refreshed.user.emailConfirmedAt) || latest.emailVerified
              })
            }
            this.lastCloudConnectionOk = true
            return refreshed.accessToken
          } catch (err) {
            this.lastCloudConnectionOk = false
            const msg = err instanceof Error ? err.message.toLowerCase() : ''
            if (msg.includes('expired') || msg.includes('invalid') || msg.includes('sign in')) {
              const latest = this.activeSession
              if (latest && latest.userId === session.userId) {
                this.saveActiveSession(null)
                this.emit({ type: 'state-changed' })
              }
            }
            return null
          } finally {
            this.refreshInFlight = null
          }
        })()
      }
      token = await this.refreshInFlight
      if (!token) return null
    }

    return {
      client,
      token
    }
  }

  /**
   * Upserts a remote Supabase `public.profiles` row into local SQLite `social_profiles`
   * while resolving any local `username` or `friend_code` uniqueness collisions so caching
   * a remote user's profile never throws a SQLite UNIQUE constraint error.
   */
  private upsertRemoteProfileRowToLocal(p: Record<string, unknown>): void {
    const remoteUserId = String(p.user_id || '').trim()
    if (!remoteUserId) return

    let remoteUsername = String(p.username || '').trim()
    if (!USERNAME_REGEX.test(remoteUsername)) {
      remoteUsername = `reader_${remoteUserId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 6)}`
    }

    const remoteDisplayName = sanitizeUserText(p.display_name, 48) || remoteUsername
    const remoteFriendCode = normalizeFriendCode(String(p.friend_code || ''))
    const validFriendCode = FRIEND_CODE_REGEX.test(remoteFriendCode)
      ? remoteFriendCode
      : this.allocateUniqueFriendCode()
    const nowIso = new Date(this.now()).toISOString()

    this.db.transaction(() => {
      // Resolve any stale local row holding the same username for a different user_id
      const usernameCollision = this.db.get<{ user_id: string; username: string }>(
        'SELECT user_id, username FROM social_profiles WHERE lower(username) = lower(?) AND user_id <> ?',
        remoteUsername,
        remoteUserId
      )
      if (usernameCollision) {
        const suffix = usernameCollision.user_id.replace(/[^a-zA-Z0-9]/g, '').slice(0, 4) || 'alt'
        const rotatedUsername = `${usernameCollision.username.slice(0, 18)}_${suffix}`
        this.db.run(
          'UPDATE social_profiles SET username = ? WHERE user_id = ?',
          rotatedUsername,
          usernameCollision.user_id
        )
      }

      // Resolve any stale local row holding the same friend_code for a different user_id
      const codeCollision = this.db.get<{ user_id: string }>(
        'SELECT user_id FROM social_profiles WHERE friend_code = ? AND user_id <> ?',
        validFriendCode,
        remoteUserId
      )
      if (codeCollision) {
        this.db.run(
          'UPDATE social_profiles SET friend_code = ? WHERE user_id = ?',
          this.allocateUniqueFriendCode(),
          codeCollision.user_id
        )
      }

      this.db.run(
        `INSERT INTO social_profiles (
          user_id, username, display_name, friend_code, bio, avatar_preset, avatar_url,
          presence, currently_playing, customization_json, privacy_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(user_id) DO UPDATE SET
          username = excluded.username,
          display_name = excluded.display_name,
          friend_code = excluded.friend_code,
          bio = excluded.bio,
          avatar_preset = excluded.avatar_preset,
          avatar_url = excluded.avatar_url,
          presence = excluded.presence,
          currently_playing = excluded.currently_playing,
          customization_json = excluded.customization_json,
          privacy_json = excluded.privacy_json,
          updated_at = excluded.updated_at`,
        remoteUserId,
        remoteUsername,
        remoteDisplayName,
        validFriendCode,
        String(p.bio || ''),
        VALID_AVATARS.has(String(p.avatar_preset || '')) ? String(p.avatar_preset) : 'aoko',
        p.avatar_url ? String(p.avatar_url) : null,
        VALID_PRESENCE.has(String(p.presence || '') as PresenceState) ? String(p.presence) : 'online',
        p.currently_playing ? String(p.currently_playing) : null,
        JSON.stringify(p.customization || DEFAULT_PROFILE_CUSTOMIZATION),
        JSON.stringify(p.privacy || DEFAULT_PRIVACY_SETTINGS),
        String(p.created_at || nowIso),
        String(p.updated_at || nowIso)
      )
    })
  }

  private computeProfileSyncDigest(local: UserProfile): string {
    return createHash('sha256')
      .update(
        JSON.stringify({
          userId: local.userId,
          username: local.username,
          displayName: local.displayName,
          friendCode: local.friendCode,
          bio: local.bio,
          avatarPreset: local.avatarPreset,
          avatarUrl: local.avatarUrl,
          presence: local.presence,
          currentlyPlaying: local.currentlyPlaying,
          customization: local.customization,
          privacy: local.privacy
        })
      )
      .digest('hex')
  }

  /**
   * Ensures the signed-in user's local profile and Friend Code (`VNS-XXXX-XXXX`) are
   * durably synced to Supabase `public.profiles`. Automatically offloads base64 avatar
   * and banner uploads to Supabase Storage (`profile-media`) and skips redundant RPCs
   * via a SHA-256 content digest.
   */
  private async syncOwnProfileToCloud(userId: string, force = false): Promise<void> {
    if (!isUuid(userId)) return
    let local = this.loadProfileById(userId)
    if (!local) return
    const initialDigest = this.computeProfileSyncDigest(local)
    if (!force && this.lastSyncedOwnProfileSignature === initialDigest) return

    const cloud = await this.getCloudClientAndToken()
    if (!cloud) return

    const { client, token } = cloud

    // Offload raw base64 data URLs to Supabase Storage so Postgres never bloats with MB blobs
    let nextAvatarUrl = local.avatarUrl
    let nextCustomization = local.customization
    let mediaUpdated = false

    if (nextAvatarUrl && nextAvatarUrl.startsWith('data:image/')) {
      try {
        nextAvatarUrl = await client.uploadProfileMedia(userId, 'avatar', nextAvatarUrl, token)
        mediaUpdated = true
      } catch {
        // Keep existing URL if Storage is unavailable in tests/offline
      }
    }

    if (nextCustomization.backgroundUrl && nextCustomization.backgroundUrl.startsWith('data:image/')) {
      try {
        const uploadedBanner = await client.uploadProfileMedia(
          userId,
          'banner',
          nextCustomization.backgroundUrl,
          token
        )
        nextCustomization = { ...nextCustomization, backgroundUrl: uploadedBanner }
        mediaUpdated = true
      } catch {
        // Keep existing URL if Storage is unavailable in tests/offline
      }
    }

    if (mediaUpdated) {
      this.db.run(
        'UPDATE social_profiles SET avatar_url = ?, customization_json = ? WHERE user_id = ?',
        nextAvatarUrl,
        JSON.stringify(nextCustomization),
        userId
      )
      local = this.loadProfileById(userId) ?? {
        ...local,
        avatarUrl: nextAvatarUrl,
        customization: nextCustomization
      }
    }

    const digest = this.computeProfileSyncDigest(local)
    if (!force && this.lastSyncedOwnProfileSignature === digest) return

    try {
      const synced = await client.rpc<Record<string, unknown>>(
        'sync_client_profile',
        {
          p_user_id: local.userId,
          p_username: local.username,
          p_display_name: local.displayName,
          p_friend_code: local.friendCode,
          p_bio: local.bio,
          p_avatar_preset: local.avatarPreset,
          p_avatar_url: local.avatarUrl,
          p_presence: local.presence,
          p_currently_playing: local.currentlyPlaying,
          p_customization: local.customization,
          p_privacy: local.privacy
        },
        token
      )
      if (synced && typeof synced === 'object' && synced.user_id) {
        this.upsertRemoteProfileRowToLocal(synced)
        const updatedLocal = this.loadProfileById(userId)
        this.lastSyncedOwnProfileSignature = updatedLocal
          ? this.computeProfileSyncDigest(updatedLocal)
          : digest
        this.lastCloudConnectionOk = true
        return
      }
    } catch {
      // Fall back to standard PostgREST upsert if RPC is unavailable in test mocks
    }

    try {
      await client.rest('profiles?on_conflict=user_id', token, {
        method: 'POST',
        prefer: 'resolution=merge-duplicates',
        body: {
          user_id: local.userId,
          username: local.username,
          display_name: local.displayName,
          friend_code: local.friendCode,
          bio: local.bio,
          avatar_preset: local.avatarPreset,
          avatar_url: local.avatarUrl,
          presence: local.presence,
          currently_playing: local.currentlyPlaying,
          customization: local.customization,
          privacy: local.privacy,
          updated_at: local.updatedAt
        }
      })
      this.lastSyncedOwnProfileSignature = digest
      this.lastCloudConnectionOk = true
    } catch {
      this.lastCloudConnectionOk = false
    }
  }

  /**
   * Pulls the user's friendships, blocks, conversations, messages, and peer profiles from
   * Supabase Cloud into local SQLite so cross-device friend requests and DMs stay in sync.
   * Deduplicates concurrent in-flight syncs and uses the single-roundtrip `pull_social_snapshot`
   * RPC when available (falling back to parallel REST requests in test mocks).
   */
  private async pullCloudSocialGraph(userId: string): Promise<void> {
    if (!isUuid(userId)) return
    if (this.cloudSyncInFlight) {
      return this.cloudSyncInFlight
    }

    const task = this.executePullCloudSocialGraph(userId)
    this.cloudSyncInFlight = task
    try {
      await task
    } finally {
      if (this.cloudSyncInFlight === task) {
        this.cloudSyncInFlight = null
      }
    }
  }

  private async executePullCloudSocialGraph(userId: string): Promise<void> {
    const cloud = await this.getCloudClientAndToken()
    if (!cloud) return
    const { client, token } = cloud

    await this.syncOwnProfileToCloud(userId)

    try {
      let remoteBlocks: Array<Record<string, unknown>> | null = null
      let remoteFriendships: Array<Record<string, unknown>> | null = null
      let remoteConversations: Array<Record<string, unknown>> | null = null
      let remoteProfiles: Array<Record<string, unknown>> | null = null
      let remoteMessages: Array<Record<string, unknown>> | null = null

      // Compute incremental message watermark (2s safety overlap to avoid boundary misses)
      const latestMsgRow = this.db.get<{ max_created: string | null }>(
        `SELECT MAX(m.created_at) AS max_created
         FROM social_messages m
         JOIN social_conversations c ON c.id = m.conversation_id
         WHERE (c.pair_low = ? OR c.pair_high = ?)
           AND length(c.pair_low) = 36 AND length(c.pair_high) = 36`,
        userId,
        userId
      )
      let messagesSince: string | null = null
      if (latestMsgRow?.max_created && this.lastProfilesSyncedAt) {
        const parsedTs = Date.parse(latestMsgRow.max_created)
        if (!Number.isNaN(parsedTs)) {
          messagesSince = new Date(Math.max(0, parsedTs - 2_000)).toISOString()
        }
      }

      // Single-roundtrip incremental PostgreSQL snapshot RPC with profiles watermark
      const snapshot = await client
        .rpc<Record<string, unknown>>(
          'pull_social_snapshot',
          {
            p_user_id: userId,
            p_messages_since: messagesSince,
            p_per_conversation_limit: 60,
            p_profiles_since: this.lastProfilesSyncedAt
          },
          token
        )
        .catch(() => null)

      const validSnapshot =
        snapshot !== null &&
        typeof snapshot === 'object' &&
        !Array.isArray(snapshot) &&
        snapshot.ok === true
          ? snapshot
          : null

      const snapshotServerTime =
        validSnapshot && typeof validSnapshot.server_time === 'string'
          ? validSnapshot.server_time
          : null

      if (validSnapshot) {
        remoteBlocks = Array.isArray(validSnapshot.blocks)
          ? (validSnapshot.blocks as Array<Record<string, unknown>>)
          : []
        remoteFriendships = Array.isArray(validSnapshot.friendships)
          ? (validSnapshot.friendships as Array<Record<string, unknown>>)
          : []
        remoteConversations = Array.isArray(validSnapshot.conversations)
          ? (validSnapshot.conversations as Array<Record<string, unknown>>)
          : []
        remoteProfiles = Array.isArray(validSnapshot.profiles)
          ? (validSnapshot.profiles as Array<Record<string, unknown>>)
          : []
        remoteMessages = Array.isArray(validSnapshot.messages)
          ? (validSnapshot.messages as Array<Record<string, unknown>>)
          : []

        // If any newly added peer is not yet cached locally (e.g. due to incremental p_profiles_since),
        // fetch only the missing peer profiles once.
        const missingPeerIds = new Set<string>()
        const collectMissing = (id: string) => {
          if (isUuid(id) && id !== userId && !this.loadProfileById(id)) {
            missingPeerIds.add(id)
          }
        }
        for (const p of remoteProfiles) {
          const uid = String(p.user_id || '')
          if (uid) missingPeerIds.delete(uid)
        }
        const inPayload = new Set(remoteProfiles.map((p) => String(p.user_id || '')))
        for (const b of remoteBlocks) {
          const a = String(b.blocker_id || '')
          const c = String(b.blocked_id || '')
          if (!inPayload.has(a)) collectMissing(a)
          if (!inPayload.has(c)) collectMissing(c)
        }
        for (const f of remoteFriendships) {
          const a = String(f.requester_id || '')
          const c = String(f.recipient_id || '')
          if (!inPayload.has(a)) collectMissing(a)
          if (!inPayload.has(c)) collectMissing(c)
        }
        for (const conv of remoteConversations) {
          const a = String(conv.pair_low || '')
          const c = String(conv.pair_high || '')
          if (!inPayload.has(a)) collectMissing(a)
          if (!inPayload.has(c)) collectMissing(c)
        }
        if (missingPeerIds.size > 0) {
          const fetchedMissing = await client
            .rest<Array<Record<string, unknown>>>(
              `profiles?user_id=in.(${Array.from(missingPeerIds).join(',')})&select=*`,
              token
            )
            .catch(() => null)
          if (Array.isArray(fetchedMissing) && fetchedMissing.length > 0) {
            remoteProfiles = [...remoteProfiles, ...fetchedMissing]
          }
        }
      } else {
        // Fallback path: fetch blocks, friendships, and conversations in parallel
        const [blocksRes, friendshipsRes, conversationsRes] = await Promise.all([
          client
            .rest<Array<Record<string, unknown>>>(
              `user_blocks?or=(blocker_id.eq.${encodeURIComponent(userId)},blocked_id.eq.${encodeURIComponent(userId)})&select=*`,
              token
            )
            .catch(() => null),
          client
            .rest<Array<Record<string, unknown>>>(
              `friendships?or=(requester_id.eq.${encodeURIComponent(userId)},recipient_id.eq.${encodeURIComponent(userId)})&select=*`,
              token
            )
            .catch(() => null),
          client
            .rest<Array<Record<string, unknown>>>(
              `conversations?or=(pair_low.eq.${encodeURIComponent(userId)},pair_high.eq.${encodeURIComponent(userId)})&select=*`,
              token
            )
            .catch(() => null)
        ])

        remoteBlocks = blocksRes
        remoteFriendships = friendshipsRes
        remoteConversations = conversationsRes

        const peerIds = new Set<string>()
        if (Array.isArray(remoteBlocks)) {
          for (const b of remoteBlocks) {
            const blockerId = String(b.blocker_id || '')
            const blockedId = String(b.blocked_id || '')
            if (isUuid(blockerId) && blockerId !== userId) peerIds.add(blockerId)
            if (isUuid(blockedId) && blockedId !== userId) peerIds.add(blockedId)
          }
        }

        const localFriendships = this.db.all<{
          requester_id: string
          recipient_id: string
        }>(
          'SELECT requester_id, recipient_id FROM social_friendships WHERE requester_id = ? OR recipient_id = ?',
          userId,
          userId
        )
        for (const lf of localFriendships) {
          const otherId = lf.requester_id === userId ? lf.recipient_id : lf.requester_id
          if (isUuid(otherId)) peerIds.add(otherId)
        }

        if (Array.isArray(remoteFriendships)) {
          for (const rf of remoteFriendships) {
            const reqId = String(rf.requester_id || '')
            const recId = String(rf.recipient_id || '')
            if (isUuid(reqId) && reqId !== userId) peerIds.add(reqId)
            if (isUuid(recId) && recId !== userId) peerIds.add(recId)
          }
        }

        const convIdsForFallback: string[] = []
        if (Array.isArray(remoteConversations)) {
          for (const rc of remoteConversations) {
            const remoteId = String(rc.id || '')
            const low = String(rc.pair_low || '')
            const high = String(rc.pair_high || '')
            if (isUuid(remoteId)) convIdsForFallback.push(remoteId)
            if (isUuid(low) && low !== userId) peerIds.add(low)
            if (isUuid(high) && high !== userId) peerIds.add(high)
          }
        }

        const [profilesRes, messagesRes] = await Promise.all([
          peerIds.size > 0
            ? client
                .rest<Array<Record<string, unknown>>>(
                  `profiles?user_id=in.(${Array.from(peerIds).join(',')})&select=*`,
                  token
                )
                .catch(() => null)
            : Promise.resolve(null),
          convIdsForFallback.length > 0
            ? client
                .rest<Array<Record<string, unknown>>>(
                  `messages?conversation_id=in.(${convIdsForFallback.join(',')})&order=created_at.desc&limit=120`,
                  token
                )
                .catch(() => null)
            : Promise.resolve(null)
        ])

        remoteProfiles = profilesRes
        remoteMessages = messagesRes
      }

      const newlyReceivedMessages: Array<{ conversationId: string; message: DirectMessage }> = []
      const syncTimestamp = this.now()

      this.db.transaction(() => {
        // 1. Cache peer profiles first so foreign keys succeed
        if (Array.isArray(remoteProfiles)) {
          for (const p of remoteProfiles) {
            this.upsertRemoteProfileRowToLocal(p)
          }
        }

        // 2. Reconcile blocks locally (including pruning cloud unblocks)
        if (Array.isArray(remoteBlocks)) {
          const remoteBlockKeys = new Set<string>()
          for (const b of remoteBlocks) {
            const blockerId = String(b.blocker_id || '')
            const blockedId = String(b.blocked_id || '')
            const createdAt = String(b.created_at || new Date(syncTimestamp).toISOString())
            if (this.loadProfileById(blockerId) && this.loadProfileById(blockedId)) {
              remoteBlockKeys.add(`${blockerId}:${blockedId}`)
              this.db.run(
                'INSERT OR IGNORE INTO social_blocks (blocker_id, blocked_id, created_at) VALUES (?, ?, ?)',
                blockerId,
                blockedId,
                createdAt
              )
            }
          }
          const localBlocks = this.db.all<{ blocker_id: string; blocked_id: string }>(
            'SELECT blocker_id, blocked_id FROM social_blocks WHERE blocker_id = ? OR blocked_id = ?',
            userId,
            userId
          )
          for (const lb of localBlocks) {
            if (
              isUuid(lb.blocker_id) &&
              isUuid(lb.blocked_id) &&
              !remoteBlockKeys.has(`${lb.blocker_id}:${lb.blocked_id}`)
            ) {
              this.db.run(
                'DELETE FROM social_blocks WHERE blocker_id = ? AND blocked_id = ?',
                lb.blocker_id,
                lb.blocked_id
              )
            }
          }
        }

        // 3. Reconcile friendships locally (including pruning unfriends / declines / cancels)
        if (Array.isArray(remoteFriendships)) {
          const remotePairKeys = new Set<string>()
          for (const rf of remoteFriendships) {
            const id = String(rf.id || randomUUID())
            const reqId = String(rf.requester_id || '')
            const recId = String(rf.recipient_id || '')
            if (!this.loadProfileById(reqId) || !this.loadProfileById(recId)) continue
            const [low, high] = canonicalPair(reqId, recId)
            remotePairKeys.add(`${low}:${high}`)
            const status = rf.status === 'accepted' ? 'accepted' : 'pending'
            const createdAt = String(rf.created_at || new Date(syncTimestamp).toISOString())
            const updatedAt = String(rf.updated_at || createdAt)
            const acceptedAt = rf.accepted_at
              ? String(rf.accepted_at)
              : status === 'accepted'
                ? updatedAt
                : null

            this.db.run(
              `INSERT INTO social_friendships (
                id, requester_id, recipient_id, pair_low, pair_high, status, created_at, updated_at, accepted_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(pair_low, pair_high) DO UPDATE SET
                id = excluded.id,
                requester_id = excluded.requester_id,
                recipient_id = excluded.recipient_id,
                status = excluded.status,
                updated_at = excluded.updated_at,
                accepted_at = COALESCE(excluded.accepted_at, social_friendships.accepted_at)`,
              id,
              reqId,
              recId,
              low,
              high,
              status,
              createdAt,
              updatedAt,
              acceptedAt
            )
          }
          const localFriendRows = this.db.all<{ pair_low: string; pair_high: string }>(
            'SELECT pair_low, pair_high FROM social_friendships WHERE requester_id = ? OR recipient_id = ?',
            userId,
            userId
          )
          for (const lf of localFriendRows) {
            if (
              isUuid(lf.pair_low) &&
              isUuid(lf.pair_high) &&
              !remotePairKeys.has(`${lf.pair_low}:${lf.pair_high}`)
            ) {
              this.db.run(
                'DELETE FROM social_friendships WHERE pair_low = ? AND pair_high = ?',
                lf.pair_low,
                lf.pair_high
              )
            }
          }
        }

        // 4. Reconcile conversations & recent messages
        if (Array.isArray(remoteConversations) && remoteConversations.length > 0) {
          for (const rc of remoteConversations) {
            const remoteId = String(rc.id || '')
            const low = String(rc.pair_low || '')
            const high = String(rc.pair_high || '')
            if (!remoteId || !this.loadProfileById(low) || !this.loadProfileById(high)) continue
            const createdAt = String(rc.created_at || new Date(syncTimestamp).toISOString())
            const updatedAt = String(rc.updated_at || createdAt)

            const existingConv = this.db.get<{ id: string }>(
              'SELECT id FROM social_conversations WHERE pair_low = ? AND pair_high = ?',
              low,
              high
            )
            if (!existingConv) {
              this.db.run(
                `INSERT INTO social_conversations (id, type, pair_low, pair_high, created_at, updated_at)
                 VALUES (?, 'direct', ?, ?, ?, ?)`,
                remoteId,
                low,
                high,
                createdAt,
                updatedAt
              )
              this.db.run(
                `INSERT OR IGNORE INTO social_participants (conversation_id, user_id, last_read_at, muted, hidden, cleared_before)
                 VALUES (?, ?, NULL, 0, 0, NULL), (?, ?, NULL, 0, 0, NULL)`,
                remoteId,
                low,
                remoteId,
                high
              )
            } else if (existingConv.id !== remoteId) {
              this.db.run(
                `INSERT OR IGNORE INTO social_conversations (id, type, pair_low, pair_high, created_at, updated_at)
                 VALUES (?, 'direct', ?, ?, ?, ?)`,
                remoteId,
                low,
                high,
                createdAt,
                updatedAt
              )
              this.db.run(
                'UPDATE social_participants SET conversation_id = ? WHERE conversation_id = ?',
                remoteId,
                existingConv.id
              )
              this.db.run(
                'UPDATE social_messages SET conversation_id = ? WHERE conversation_id = ?',
                remoteId,
                existingConv.id
              )
              this.db.run('DELETE FROM social_conversations WHERE id = ?', existingConv.id)
            }
            this.syncedCloudConversations.add(remoteId)
            this.lastConvSyncAt.set(remoteId, syncTimestamp)
          }

          if (Array.isArray(remoteMessages)) {
            for (const rm of remoteMessages) {
              const msgId = String(rm.id || '')
              const convId = String(rm.conversation_id || '')
              const senderId = String(rm.sender_id || '')
              const clientMsgId = String(rm.client_message_id || msgId)
              const body = String(rm.body || '')
              const createdAt = String(rm.created_at || new Date(syncTimestamp).toISOString())
              if (!msgId || !convId || !senderId || !body) continue
              if (!this.loadProfileById(senderId)) continue

              const result = this.db.run(
                `INSERT OR IGNORE INTO social_messages (id, conversation_id, sender_id, client_message_id, body, created_at)
                 VALUES (?, ?, ?, ?, ?, ?)`,
                msgId,
                convId,
                senderId,
                clientMsgId,
                body,
                createdAt
              )
              this.db.run(
                'UPDATE social_conversations SET updated_at = CASE WHEN updated_at < ? THEN ? ELSE updated_at END WHERE id = ?',
                createdAt,
                createdAt,
                convId
              )
              if (result.changes > 0 && senderId !== userId) {
                newlyReceivedMessages.push({
                  conversationId: convId,
                  message: {
                    id: msgId,
                    conversationId: convId,
                    senderId,
                    clientMessageId: clientMsgId,
                    body,
                    createdAt,
                    deliveryStatus: 'delivered'
                  }
                })
              }
            }
          }
        }
      })

      this.lastCloudGraphSyncAt = this.now()
      this.lastCloudConnectionOk = true
      if (snapshotServerTime) {
        this.lastProfilesSyncedAt = snapshotServerTime
      }

      for (const item of newlyReceivedMessages.reverse()) {
        this.emit({
          type: 'message-received',
          conversationId: item.conversationId,
          message: item.message
        })
      }
    } catch {
      this.lastCloudConnectionOk = false
      // Ignore network errors and rely on local SQLite state
    }
  }

  /**
   * Ensures a direct conversation and its two participant rows exist in Supabase Cloud,
   * returning the canonical conversation ID.
   */
  private async ensureCloudConversation(
    localConvId: string,
    userA: string,
    userB: string
  ): Promise<string> {
    if (!isUuid(userA) || !isUuid(userB)) return localConvId
    if (this.syncedCloudConversations.has(localConvId)) return localConvId
    const cloud = await this.getCloudClientAndToken()
    if (!cloud) return localConvId
    const { client, token } = cloud
    const [pairLow, pairHigh] = canonicalPair(userA, userB)
    const nowIso = new Date(this.now()).toISOString()

    try {
      await this.syncOwnProfileToCloud(userA)
      const existingRemote = await client
        .rest<Array<Record<string, unknown>>>(
          `conversations?pair_low=eq.${encodeURIComponent(pairLow)}&pair_high=eq.${encodeURIComponent(pairHigh)}&select=*`,
          token
        )
        .catch(() => null)

      let canonicalId = localConvId
      if (Array.isArray(existingRemote) && existingRemote.length > 0 && existingRemote[0].id) {
        canonicalId = String(existingRemote[0].id)
      } else {
        const created = await client
          .rest<Array<Record<string, unknown>>>('conversations?on_conflict=pair_low,pair_high', token, {
            method: 'POST',
            prefer: 'resolution=merge-duplicates,return=representation',
            body: {
              id: localConvId,
              type: 'direct',
              pair_low: pairLow,
              pair_high: pairHigh,
              created_at: nowIso,
              updated_at: nowIso
            }
          })
          .catch(() => null)
        if (Array.isArray(created) && created.length > 0 && created[0].id) {
          canonicalId = String(created[0].id)
        }
      }

      if (canonicalId !== localConvId) {
        this.db.transaction(() => {
          const existingLocal = this.db.get<{ created_at: string; updated_at: string }>(
            'SELECT created_at, updated_at FROM social_conversations WHERE id = ?',
            localConvId
          )
          const createdAt = existingLocal?.created_at ?? nowIso
          const updatedAt = existingLocal?.updated_at ?? nowIso
          this.db.run(
            `INSERT OR IGNORE INTO social_conversations (id, type, pair_low, pair_high, created_at, updated_at)
             VALUES (?, 'direct', ?, ?, ?, ?)`,
            canonicalId,
            pairLow,
            pairHigh,
            createdAt,
            updatedAt
          )
          this.db.run(
            'UPDATE OR IGNORE social_participants SET conversation_id = ? WHERE conversation_id = ?',
            canonicalId,
            localConvId
          )
          this.db.run(
            'UPDATE OR IGNORE social_messages SET conversation_id = ? WHERE conversation_id = ?',
            canonicalId,
            localConvId
          )
          this.db.run('DELETE FROM social_conversations WHERE id = ?', localConvId)
        })
      }

      await client
        .rest('conversation_participants?on_conflict=conversation_id,user_id', token, {
          method: 'POST',
          prefer: 'resolution=ignore-duplicates',
          body: [
            { conversation_id: canonicalId, user_id: pairLow },
            { conversation_id: canonicalId, user_id: pairHigh }
          ]
        })
        .catch(() => undefined)

      this.syncedCloudConversations.add(canonicalId)
      return canonicalId
    } catch {
      return localConvId
    }
  }

  async getState(): Promise<SocialSessionState> {
    const backendInfo = this.getBackendInfo()
    if (!this.activeSession) {
      return {
        mode: backendInfo.mode,
        backendInfo,
        connectionState: 'connected',
        user: null,
        profile: null,
        friends: [],
        blockedUsers: [],
        conversations: [],
        totalUnreadCount: 0
      }
    }

    const userId = this.activeSession.userId
    if (this.now() >= this.localOnlyStateChangeUntil) {
      const isTest = Boolean(process.env['VITEST']) || process.env['NODE_ENV'] === 'test'
      const recentlySynced =
        !isTest &&
        this.lastCloudGraphSyncAt > 0 &&
        this.now() - this.lastCloudGraphSyncAt < 6_000
      if (!recentlySynced) {
        if (isTest) {
          await this.pullCloudSocialGraph(userId)
        } else {
          let timedOut = false
          const syncPromise = this.pullCloudSocialGraph(userId)
          await Promise.race([
            syncPromise,
            new Promise<void>((resolve) =>
              setTimeout(() => {
                timedOut = true
                resolve()
              }, 1_500)
            )
          ])
          if (timedOut) {
            void syncPromise.then(() => {
              this.localOnlyStateChangeUntil = this.now() + 2_000
              this.emit({ type: 'state-changed' })
            })
          }
        }
      }
    }

    const profile = this.loadProfileById(userId)
    if (!profile) {
      this.saveActiveSession(null)
      return {
        mode: backendInfo.mode,
        backendInfo,
        connectionState: 'connected',
        user: null,
        profile: null,
        friends: [],
        blockedUsers: [],
        conversations: [],
        totalUnreadCount: 0
      }
    }

    const friends = this.listFriendshipsForUser(userId)
    const blockedUsers = this.listBlockedForUser(userId)
    const conversations = this.listConversationsForUser(userId)
    const totalUnreadCount = conversations.reduce((sum, conv) => sum + (conv.hidden ? 0 : conv.unreadCount), 0)

    return {
      mode: backendInfo.mode,
      backendInfo,
      connectionState:
        backendInfo.mode === 'supabase' && !this.lastCloudConnectionOk ? 'offline' : 'connected',
      user: {
        id: this.activeSession.userId,
        email: this.activeSession.email,
        emailVerified: this.activeSession.emailVerified
      },
      profile,
      friends,
      blockedUsers,
      conversations,
      totalUnreadCount
    }
  }

  async register(input: RegisterAccountInput): Promise<SocialSessionState> {
    const email = sanitizeUserText(input.email, 160).toLowerCase()
    const password = typeof input.password === 'string' ? input.password : ''
    const username = sanitizeUserText(input.username, 24)
    const displayName = sanitizeUserText(input.displayName || username, 48)
    const avatarPreset: AvatarPresetId =
      input.avatarPreset && VALID_AVATARS.has(input.avatarPreset) ? input.avatarPreset : 'aoko'

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw new Error('Please enter a valid email address.')
    }
    if (password.length < 8) {
      throw new Error('Password must be at least 8 characters long.')
    }
    if (!USERNAME_REGEX.test(username)) {
      throw new Error('Username must be 3–24 characters using only letters, numbers, or underscores.')
    }
    if (!displayName) {
      throw new Error('Display name is required.')
    }

    const existingUsername = this.db.get<{ user_id: string }>(
      'SELECT user_id FROM social_profiles WHERE lower(username) = lower(?)',
      username
    )
    if (existingUsername) {
      throw new Error(`The username “@${username}” is already taken.`)
    }

    const backendCfg = this.getBackendConfig()
    const nowIso = new Date(this.now()).toISOString()
    const friendCode = this.allocateUniqueFriendCode()

    let userId: string = randomUUID()
    let emailVerified = true
    let accessToken: string | undefined
    let refreshToken: string | undefined

    if (backendCfg.enabled && backendCfg.url && backendCfg.anonKey) {
      const client = new SupabaseRestClient(backendCfg.url, backendCfg.anonKey, this.fetcher)
      // Check remote username availability via dedicated SECURITY DEFINER RPC (safe under locked RLS)
      const available = await client
        .rpc<boolean>('is_username_available', { p_username: username }, backendCfg.anonKey)
        .catch(() => null)
      if (available === false) {
        throw new Error(`The username “@${username}” is already taken.`)
      }

      const result = await client.signUp(email, password, {
        username,
        display_name: displayName,
        friend_code: friendCode,
        avatar_preset: avatarPreset
      })
      if (result.userId) userId = result.userId
      emailVerified = result.emailVerified
      accessToken = result.session?.accessToken
      refreshToken = result.session?.refreshToken
    } else {
      const registry = this.readEncryptedSetting<Record<string, LocalAuthEntry>>(KEY_LOCAL_AUTH) ?? {}
      if (registry[email]) {
        throw new Error('An account with that email address already exists. Please sign in instead.')
      }
      const { saltHex, verifierHex } = hashPasswordVerifier(password)
      registry[email] = { userId, email, saltHex, verifierHex, emailVerified: true }
      this.writeEncryptedSetting(KEY_LOCAL_AUTH, registry)
    }

    this.db.run(
      `INSERT INTO social_profiles (
        user_id, username, display_name, friend_code, bio, avatar_preset, avatar_url,
        presence, currently_playing, customization_json, privacy_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, '', ?, NULL, 'online', NULL, ?, ?, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET
        username = excluded.username,
        display_name = excluded.display_name,
        friend_code = excluded.friend_code,
        avatar_preset = excluded.avatar_preset,
        updated_at = excluded.updated_at`,
      userId,
      username,
      displayName,
      friendCode,
      avatarPreset,
      JSON.stringify(DEFAULT_PROFILE_CUSTOMIZATION),
      JSON.stringify(DEFAULT_PRIVACY_SETTINGS),
      nowIso,
      nowIso
    )

    this.saveActiveSession({ userId, email, emailVerified, accessToken, refreshToken })
    await this.syncOwnProfileToCloud(userId)

    this.emit({ type: 'state-changed' })
    return this.getState()
  }

  async login(input: LoginAccountInput): Promise<SocialSessionState> {
    const email = sanitizeUserText(input.email, 160).toLowerCase()
    const password = typeof input.password === 'string' ? input.password : ''
    if (!email || !password) {
      throw new Error('Please enter both your email address and password.')
    }

    const backendCfg = this.getBackendConfig()
    let userId: string
    let emailVerified = true
    let accessToken: string | undefined
    let refreshToken: string | undefined

    if (backendCfg.enabled && backendCfg.url && backendCfg.anonKey) {
      const client = new SupabaseRestClient(backendCfg.url, backendCfg.anonKey, this.fetcher)
      const session = await client.signInWithPassword(email, password)
      userId = session.user.id
      emailVerified = Boolean(session.user.emailConfirmedAt)
      accessToken = session.accessToken
      refreshToken = session.refreshToken

      const existingLocal = this.loadProfileById(userId)
      const token = accessToken || backendCfg.anonKey

      try {
        const remoteProfiles = await client.rest<Array<Record<string, unknown>>>(
          `profiles?user_id=eq.${encodeURIComponent(userId)}&select=*`,
          token
        )
        if (remoteProfiles && remoteProfiles.length > 0) {
          const p = remoteProfiles[0]
          const remoteUpdatedMs = Date.parse(String(p.updated_at || ''))
          const localUpdatedMs = existingLocal ? Date.parse(existingLocal.updatedAt) : Number.NaN
          const remoteIsNewer =
            !existingLocal ||
            (!Number.isNaN(remoteUpdatedMs) &&
              (Number.isNaN(localUpdatedMs) || remoteUpdatedMs >= localUpdatedMs))
          if (remoteIsNewer) {
            this.upsertRemoteProfileRowToLocal(p)
          }
        }
      } catch {
        // Fall back to existing local profile if network fails
      }

      // Ensure local profile mirror exists for this Supabase user
      if (!this.loadProfileById(userId)) {
        const baseUsername = email.split('@')[0].replace(/[^a-zA-Z0-9_]/g, '_').slice(0, 18) || 'reader'
        const candidateUsername = `${baseUsername}_${userId.slice(0, 4)}`
        const nowIso = new Date(this.now()).toISOString()
        this.db.run(
          `INSERT INTO social_profiles (
            user_id, username, display_name, friend_code, bio, avatar_preset, avatar_url,
            presence, currently_playing, customization_json, privacy_json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, '', 'aoko', NULL, 'online', NULL, ?, ?, ?, ?)`,
          userId,
          candidateUsername,
          baseUsername,
          this.allocateUniqueFriendCode(),
          JSON.stringify(DEFAULT_PROFILE_CUSTOMIZATION),
          JSON.stringify(DEFAULT_PRIVACY_SETTINGS),
          nowIso,
          nowIso
        )
      }
    } else {
      const registry = this.readEncryptedSetting<Record<string, LocalAuthEntry>>(KEY_LOCAL_AUTH) ?? {}
      const entry = registry[email]
      if (!entry || !verifyPasswordVerifier(password, entry.saltHex, entry.verifierHex)) {
        throw new Error('Invalid email address or password.')
      }
      userId = entry.userId
      emailVerified = entry.emailVerified
    }

    this.saveActiveSession({ userId, email, emailVerified, accessToken, refreshToken })
    await this.syncOwnProfileToCloud(userId)

    this.emit({ type: 'state-changed' })
    return this.getState()
  }

  async logout(): Promise<SocialSessionState> {
    const current = this.activeSession
    const backendCfg = this.getBackendConfig()
    if (current?.accessToken && backendCfg.enabled && backendCfg.url && backendCfg.anonKey) {
      const client = new SupabaseRestClient(backendCfg.url, backendCfg.anonKey, this.fetcher)
      await client.signOut(current.accessToken)
    }
    this.saveActiveSession(null)
    this.lastSyncedOwnProfileSignature = null
    this.lastProfilesSyncedAt = null
    this.lastCloudGraphSyncAt = 0
    this.syncedCloudConversations.clear()
    this.lastConvSyncAt.clear()
    this.emit({ type: 'state-changed' })
    return this.getState()
  }

  async requestPasswordReset(email: string): Promise<{ message: string }> {
    const cleanEmail = sanitizeUserText(email, 160).toLowerCase()
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      throw new Error('Please enter a valid email address.')
    }
    const backendCfg = this.getBackendConfig()
    if (backendCfg.enabled && backendCfg.url && backendCfg.anonKey) {
      this.onRecoveryRequested?.()
      const client = new SupabaseRestClient(backendCfg.url, backendCfg.anonKey, this.fetcher)
      await client.recoverPassword(cleanEmail, 'http://localhost:3000/')
    }
    return {
      message: `If an account exists for ${cleanEmail}, a recovery email with a reset link and code has been sent.`
    }
  }

  async resetPassword(input: ResetPasswordInput): Promise<SocialSessionState> {
    const cleanEmail = sanitizeUserText(input.email, 160).toLowerCase()
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      throw new Error('Please enter a valid email address.')
    }
    const newPassword = input.newPassword ?? ''
    if (newPassword.length < 8 || newPassword.length > 128) {
      throw new Error('Password must be between 8 and 128 characters.')
    }

    let extractedToken = (input.recoveryAccessToken ?? '').trim()
    const rawVerify = (input.verification ?? '').trim()
    let cleanVerification = sanitizeUserText(rawVerify, 120)
    if (rawVerify.includes('access_token=')) {
      const match = /access_token=([^&\s#]+)/.exec(rawVerify)
      if (match?.[1]) {
        extractedToken = decodeURIComponent(match[1])
        cleanVerification = ''
      }
    }

    const backendCfg = this.getBackendConfig()
    const registry = this.readEncryptedSetting<Record<string, LocalAuthEntry>>(KEY_LOCAL_AUTH) ?? {}

    if (backendCfg.enabled && backendCfg.url && backendCfg.anonKey) {
      const client = new SupabaseRestClient(backendCfg.url, backendCfg.anonKey, this.fetcher)

      let verifiedAccessToken = extractedToken
      if (!verifiedAccessToken) {
        if (!cleanVerification) {
          throw new Error(
            'Please click "Send Recovery Email" and enter the recovery code or link from your email.'
          )
        }
        const verifiedSession = await client.verifyRecoveryOtp(cleanEmail, cleanVerification)
        verifiedAccessToken = verifiedSession.accessToken
      }

      // Ensure the verified recovery JWT belongs to the email being reset
      try {
        const parts = verifiedAccessToken.split('.')
        if (parts.length === 3) {
          const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as {
            email?: unknown
          }
          if (typeof claims.email === 'string' && claims.email.trim().toLowerCase() !== cleanEmail) {
            throw new Error('The recovery token does not match that email address.')
          }
        }
      } catch (claimErr) {
        if (claimErr instanceof Error && claimErr.message.includes('does not match')) {
          throw claimErr
        }
      }

      await client.updateUserPassword(verifiedAccessToken, newPassword)

      if (registry[cleanEmail]) {
        const { saltHex, verifierHex } = hashPasswordVerifier(newPassword)
        registry[cleanEmail] = {
          ...registry[cleanEmail],
          saltHex,
          verifierHex
        }
        this.writeEncryptedSetting(KEY_LOCAL_AUTH, registry)
      }

      return this.login({ email: cleanEmail, password: newPassword })
    }

    const entry = registry[cleanEmail]
    if (!entry) {
      throw new Error(`No account found for ${cleanEmail}.`)
    }
    if (!cleanVerification) {
      throw new Error('Please enter your username or Friend Code to verify your local account.')
    }
    const localProfile = this.loadProfileById(entry.userId)
    if (
      !localProfile ||
      (localProfile.username.toLowerCase() !== cleanVerification.toLowerCase() &&
        localProfile.friendCode.toUpperCase() !== normalizeFriendCode(cleanVerification) &&
        localProfile.displayName.toLowerCase() !== cleanVerification.toLowerCase())
    ) {
      throw new Error('The username or Friend Code did not match that email account.')
    }

    const { saltHex, verifierHex } = hashPasswordVerifier(newPassword)
    registry[cleanEmail] = {
      ...entry,
      saltHex,
      verifierHex
    }
    this.writeEncryptedSetting(KEY_LOCAL_AUTH, registry)
    return this.login({ email: cleanEmail, password: newPassword })
  }

  async deleteAccount(): Promise<SocialSessionState> {
    const userId = this.requireAuthUserId()
    const email = this.activeSession?.email

    // Delete cloud profile (ON DELETE CASCADE removes cloud friendships, blocks, conversations & DMs)
    // and revoke active Supabase Auth session before wiping local state.
    if (isUuid(userId)) {
      const cloud = await this.getCloudClientAndToken()
      if (cloud) {
        await cloud.client
          .rest(`profiles?user_id=eq.${encodeURIComponent(userId)}`, cloud.token, {
            method: 'DELETE'
          })
          .catch(() => undefined)
        await cloud.client.signOut(cloud.token)
      }
    }

    this.db.transaction(() => {
      this.db.run('DELETE FROM social_profiles WHERE user_id = ?', userId)
      if (email) {
        const registry = this.readEncryptedSetting<Record<string, LocalAuthEntry>>(KEY_LOCAL_AUTH) ?? {}
        delete registry[email]
        this.writeEncryptedSetting(KEY_LOCAL_AUTH, registry)
      }
      this.saveActiveSession(null)
    })

    this.lastSyncedOwnProfileSignature = null
    this.lastProfilesSyncedAt = null
    this.lastCloudGraphSyncAt = 0
    this.syncedCloudConversations.clear()
    this.lastConvSyncAt.clear()

    this.emit({ type: 'state-changed' })
    return this.getState()
  }

  async updateProfile(patch: ProfilePatchInput): Promise<UserProfile> {
    const userId = this.requireAuthUserId()
    const current = this.loadProfileById(userId)
    if (!current) throw new Error('Profile not found.')

    const displayName =
      patch.displayName !== undefined ? sanitizeUserText(patch.displayName, 48) : current.displayName
    if (!displayName) throw new Error('Display name cannot be empty.')

    const bio = patch.bio !== undefined ? sanitizeUserText(patch.bio, 600, true) : current.bio
    const avatarPreset =
      patch.avatarPreset !== undefined && VALID_AVATARS.has(patch.avatarPreset)
        ? patch.avatarPreset
        : current.avatarPreset
    const avatarUrl =
      patch.avatarUrl !== undefined ? sanitizeSafeImageUrl(patch.avatarUrl) : current.avatarUrl
    const presence =
      patch.presence !== undefined && VALID_PRESENCE.has(patch.presence)
        ? patch.presence
        : current.presence
    const currentlyPlaying =
      patch.currentlyPlaying !== undefined
        ? patch.currentlyPlaying
          ? sanitizeUserText(patch.currentlyPlaying, 120)
          : null
        : current.currentlyPlaying

    const customization = sanitizeCustomization(current.customization, patch.customization)
    const privacy = sanitizePrivacy(current.privacy, patch.privacy)
    const nowIso = new Date(this.now()).toISOString()

    this.db.run(
      `UPDATE social_profiles
       SET display_name = ?, bio = ?, avatar_preset = ?, avatar_url = ?,
           presence = ?, currently_playing = ?, customization_json = ?, privacy_json = ?, updated_at = ?
       WHERE user_id = ?`,
      displayName,
      bio,
      avatarPreset,
      avatarUrl,
      presence,
      currentlyPlaying,
      JSON.stringify(customization),
      JSON.stringify(privacy),
      nowIso,
      userId
    )

    await this.syncOwnProfileToCloud(userId)

    const updated = this.loadProfileById(userId)!
    this.emit({ type: 'state-changed' })
    return updated
  }

  /**
   * Synchronizes the currently running visual novel title to the user's social profile
   * only if the user is signed in and has `showCurrentlyPlaying` enabled.
   */
  setCurrentlyPlayingTitle(title: string | null): void {
    if (!this.activeSession?.userId) return
    const current = this.loadProfileById(this.activeSession.userId)
    if (!current) return
    const nextTitle = current.privacy.showCurrentlyPlaying && title ? sanitizeUserText(title, 120) : null
    if (current.currentlyPlaying === nextTitle) return
    this.db.run(
      'UPDATE social_profiles SET currently_playing = ?, updated_at = ? WHERE user_id = ?',
      nextTitle,
      new Date(this.now()).toISOString(),
      current.userId
    )
    void this.syncOwnProfileToCloud(current.userId)
    this.emit({ type: 'state-changed' })
  }

  async getProfileView(
    targetUserId: string,
    viewAs?: 'self' | 'friend' | 'stranger'
  ): Promise<PublicProfileView> {
    const viewerId = this.activeSession?.userId ?? null
    if (viewerId && viewerId !== targetUserId && this.isBlockedBetween(viewerId, targetUserId)) {
      throw new Error('This profile is unavailable.')
    }

    if (isUuid(targetUserId) && viewerId !== targetUserId) {
      const cloud = await this.getCloudClientAndToken()
      if (cloud) {
        const remote = await cloud.client
          .rest<Array<Record<string, unknown>>>(
            `profiles?user_id=eq.${encodeURIComponent(targetUserId)}&select=*`,
            cloud.token
          )
          .catch(() => null)
        if (Array.isArray(remote) && remote.length > 0) {
          this.upsertRemoteProfileRowToLocal(remote[0])
        }
      }
    }

    const target = this.loadProfileById(targetUserId)
    if (!target) throw new Error('Profile not found.')

    // Only the profile owner can preview their own profile as 'friend' or 'stranger'.
    const effectiveOverride = viewerId === targetUserId && viewAs ? viewAs : undefined
    return this.buildPublicProfileView(target, viewerId, effectiveOverride)
  }

  async lookupFriendCode(rawCode: string): Promise<FriendCodeLookupResult> {
    const viewerId = this.requireAuthUserId()
    this.lookupLimiter.check(viewerId, 'Friend Code lookup')

    const code = normalizeFriendCode(rawCode)
    if (!FRIEND_CODE_REGEX.test(code)) {
      return {
        found: false,
        profile: null,
        relationship: 'not-found',
        message: 'Enter a valid Friend Code in the format VNS-XXXX-XXXX.'
      }
    }

    // Ensure the active user's own profile is synced to cloud before looking up peers
    await this.syncOwnProfileToCloud(viewerId)

    let matchedCode = code
    const cloud = await this.getCloudClientAndToken()
    const isCompanionCode = code === 'VNS-AOKO-2026' || code === 'VNS-LABM-2048'

    if (cloud && !isCompanionCode) {
      const { client, token } = cloud
      const variants = buildAmbiguousFriendCodeVariants(code)
      for (const candidate of variants) {
        try {
          // Primary path: scoped SECURITY DEFINER RPC (works with locked-down profiles_select RLS)
          let p: Record<string, unknown> | null = await client
            .rpc<Record<string, unknown> | null>(
              'lookup_profile_by_friend_code',
              { p_code: candidate.toUpperCase() },
              token
            )
            .catch(() => null)
          if (!p || typeof p !== 'object' || !p.user_id) {
            const remote = await client
              .rest<Array<Record<string, unknown>>>(
                `profiles?friend_code=eq.${encodeURIComponent(candidate.toUpperCase())}&select=*`,
                token
              )
              .catch(() => null)
            p = Array.isArray(remote) && remote.length > 0 ? remote[0] : null
          }
          if (p && typeof p === 'object' && p.user_id) {
            this.upsertRemoteProfileRowToLocal(p)
            matchedCode = normalizeFriendCode(String(p.friend_code || candidate))

            // Also sync any existing cloud friendship or block between viewerId and target
            const targetId = String(p.user_id || '')
            if (isUuid(viewerId) && isUuid(targetId) && viewerId !== targetId) {
              const [low, high] = canonicalPair(viewerId, targetId)
              const [remoteFriendships, remoteBlocks] = await Promise.all([
                client
                  .rest<Array<Record<string, unknown>>>(
                    `friendships?pair_low=eq.${encodeURIComponent(low)}&pair_high=eq.${encodeURIComponent(high)}&select=*`,
                    token
                  )
                  .catch(() => null),
                client
                  .rest<Array<Record<string, unknown>>>(
                    `user_blocks?or=(and(blocker_id.eq.${encodeURIComponent(viewerId)},blocked_id.eq.${encodeURIComponent(targetId)}),and(blocker_id.eq.${encodeURIComponent(targetId)},blocked_id.eq.${encodeURIComponent(viewerId)}))&select=*`,
                    token
                  )
                  .catch(() => null)
              ])
              if (Array.isArray(remoteBlocks)) {
                for (const b of remoteBlocks) {
                  const blockerId = String(b.blocker_id || '')
                  const blockedId = String(b.blocked_id || '')
                  if (blockerId && blockedId) {
                    this.db.run(
                      'INSERT OR IGNORE INTO social_blocks (blocker_id, blocked_id, created_at) VALUES (?, ?, ?)',
                      blockerId,
                      blockedId,
                      String(b.created_at || new Date(this.now()).toISOString())
                    )
                  }
                }
              }
              if (Array.isArray(remoteFriendships) && remoteFriendships.length > 0) {
                const rf = remoteFriendships[0]
                const rfStatus = rf.status === 'accepted' ? 'accepted' : 'pending'
                const createdAt = String(rf.created_at || new Date(this.now()).toISOString())
                const updatedAt = String(rf.updated_at || createdAt)
                const acceptedAt = rf.accepted_at ? String(rf.accepted_at) : null
                this.db.run(
                  `INSERT INTO social_friendships (
                    id, requester_id, recipient_id, pair_low, pair_high, status, created_at, updated_at, accepted_at
                  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                  ON CONFLICT(pair_low, pair_high) DO UPDATE SET
                    id = excluded.id,
                    requester_id = excluded.requester_id,
                    recipient_id = excluded.recipient_id,
                    status = excluded.status,
                    updated_at = excluded.updated_at,
                    accepted_at = COALESCE(excluded.accepted_at, social_friendships.accepted_at)`,
                  String(rf.id || randomUUID()),
                  String(rf.requester_id),
                  String(rf.recipient_id),
                  low,
                  high,
                  rfStatus,
                  createdAt,
                  updatedAt,
                  acceptedAt
                )
              }
            }
            break
          }
        } catch {
          // Continue to next variant or local SQLite fallback
        }
      }
    }

    let row = this.db.get<ProfileRow>('SELECT * FROM social_profiles WHERE upper(friend_code) = upper(?)', matchedCode)
    if (!row) {
      for (const candidate of buildAmbiguousFriendCodeVariants(code)) {
        row = this.db.get<ProfileRow>('SELECT * FROM social_profiles WHERE upper(friend_code) = upper(?)', candidate)
        if (row) break
      }
    }
    if (!row) {
      return {
        found: false,
        profile: null,
        relationship: 'not-found',
        message: 'No account matched that Friend Code.'
      }
    }

    const target = parseProfileRow(row)
    if (target.userId === viewerId) {
      return {
        found: true,
        profile: this.buildPublicProfileView(target, viewerId),
        relationship: 'self',
        message: 'This is your own Friend Code.'
      }
    }

    // Do not reveal profile details if blocked in either direction
    if (this.isBlockedBetween(viewerId, target.userId)) {
      return {
        found: false,
        profile: null,
        relationship: 'not-found',
        message: 'No account matched that Friend Code.'
      }
    }

    const [low, high] = canonicalPair(viewerId, target.userId)
    const existing = this.db.get<{ requester_id: string; recipient_id: string; status: string }>(
      'SELECT requester_id, recipient_id, status FROM social_friendships WHERE pair_low = ? AND pair_high = ?',
      low,
      high
    )

    if (existing?.status === 'accepted') {
      return {
        found: true,
        profile: this.buildPublicProfileView(target, viewerId),
        relationship: 'already-friends',
        message: `You and ${target.displayName} are already friends.`
      }
    }
    if (existing?.status === 'pending') {
      const outgoing = existing.requester_id === viewerId
      return {
        found: true,
        profile: this.buildPublicProfileView(target, viewerId),
        relationship: outgoing ? 'pending-outgoing' : 'pending-incoming',
        message: outgoing
          ? `You already have a pending request to ${target.displayName}.`
          : `${target.displayName} has already sent you a friend request.`
      }
    }

    if (!target.privacy.allowFriendRequestsByCode) {
      return {
        found: true,
        profile: this.buildPublicProfileView(target, viewerId),
        relationship: 'requests-disabled',
        message: `${target.displayName} is not accepting new friend requests via Friend Code right now.`
      }
    }

    return {
      found: true,
      profile: this.buildPublicProfileView(target, viewerId),
      relationship: 'can-request',
      message: `Found ${target.displayName} (@${target.username}).`
    }
  }

  async sendFriendRequest(rawCode: string): Promise<FriendshipRecord> {
    const requesterId = this.requireAuthUserId()
    this.requestLimiter.check(requesterId, 'friend request')

    const code = normalizeFriendCode(rawCode)
    if (!FRIEND_CODE_REGEX.test(code)) {
      throw new Error('Invalid Friend Code format. Expected VNS-XXXX-XXXX.')
    }

    // Refresh lookup against cloud so target profile and any existing friendship are synced
    await this.lookupFriendCode(code)

    let targetRow = this.db.get<ProfileRow>('SELECT * FROM social_profiles WHERE upper(friend_code) = upper(?)', code)
    if (!targetRow) {
      for (const candidate of buildAmbiguousFriendCodeVariants(code)) {
        targetRow = this.db.get<ProfileRow>('SELECT * FROM social_profiles WHERE upper(friend_code) = upper(?)', candidate)
        if (targetRow) break
      }
    }
    if (!targetRow) {
      throw new Error('Could not find an account with that Friend Code.')
    }
    const target = parseProfileRow(targetRow)

    if (target.userId === requesterId) {
      throw new Error('You cannot send a friend request to yourself.')
    }
    if (this.isBlockedBetween(requesterId, target.userId)) {
      throw new Error('Could not send a friend request to that user.')
    }
    if (!target.privacy.allowFriendRequestsByCode) {
      throw new Error('This user has disabled incoming friend requests by Friend Code.')
    }

    const [low, high] = canonicalPair(requesterId, target.userId)
    const existing = this.db.get<{ id: string; requester_id: string; recipient_id: string; status: string }>(
      'SELECT id, requester_id, recipient_id, status FROM social_friendships WHERE pair_low = ? AND pair_high = ?',
      low,
      high
    )
    if (existing) {
      if (existing.status === 'accepted') throw new Error('You are already friends with this user.')
      // If the other user already sent us a pending request, auto-accept it!
      if (existing.status === 'pending' && existing.recipient_id === requesterId) {
        await this.respondFriendRequest(existing.id, 'accept')
        const acceptedRow = this.db.get<{
          id: string
          created_at: string
          updated_at: string
          accepted_at: string | null
        }>('SELECT id, created_at, updated_at, accepted_at FROM social_friendships WHERE id = ?', existing.id)!
        return {
          id: acceptedRow.id,
          requesterId: existing.requester_id,
          recipientId: existing.recipient_id,
          status: 'accepted',
          direction: 'accepted',
          friend: this.buildPublicProfileView(target, requesterId),
          createdAt: acceptedRow.created_at,
          updatedAt: acceptedRow.updated_at,
          acceptedAt: acceptedRow.accepted_at
        }
      }
      throw new Error('A friend request is already pending between you and this user.')
    }

    const id = randomUUID()
    const nowIso = new Date(this.now()).toISOString()
    // Companion Aoko auto-accepts so single-machine users can immediately test friendship & messaging!
    const autoAccept = target.userId === 'companion-aoko-2026'
    const status: 'pending' | 'accepted' = autoAccept ? 'accepted' : 'pending'
    const acceptedAt = autoAccept ? nowIso : null

    this.db.run(
      `INSERT INTO social_friendships (
        id, requester_id, recipient_id, pair_low, pair_high, status, created_at, updated_at, accepted_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      requesterId,
      target.userId,
      low,
      high,
      status,
      nowIso,
      nowIso,
      acceptedAt
    )

    if (isUuid(requesterId) && isUuid(target.userId)) {
      const cloud = await this.getCloudClientAndToken()
      if (cloud) {
        try {
          await this.syncOwnProfileToCloud(requesterId)
          await cloud.client.rest('friendships?on_conflict=pair_low,pair_high', cloud.token, {
            method: 'POST',
            prefer: 'resolution=ignore-duplicates',
            body: {
              id,
              requester_id: requesterId,
              recipient_id: target.userId,
              status,
              created_at: nowIso,
              updated_at: nowIso,
              accepted_at: acceptedAt
            }
          })
        } catch {
          // Proceed with local record if offline
        }
      }
    }

    if (autoAccept) {
      // Seed a welcome conversation & message from Aoko
      const conv = this.ensureConversationRow(requesterId, target.userId)
      const welcomeBody = `Hey! Thanks for adding my Friend Code on VNStation. What visual novel are you reading right now?`
      this.db.run(
        `INSERT OR IGNORE INTO social_messages (id, conversation_id, sender_id, client_message_id, body, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        randomUUID(),
        conv.id,
        target.userId,
        `welcome-${requesterId}`,
        welcomeBody,
        nowIso
      )
      this.db.run('UPDATE social_conversations SET updated_at = ? WHERE id = ?', nowIso, conv.id)
    }

    this.emit({ type: 'state-changed' })
    return {
      id,
      requesterId,
      recipientId: target.userId,
      status,
      direction: status === 'accepted' ? 'accepted' : 'outgoing',
      friend: this.buildPublicProfileView(target, requesterId),
      createdAt: nowIso,
      updatedAt: nowIso,
      acceptedAt
    }
  }

  async respondFriendRequest(
    friendshipId: string,
    action: 'accept' | 'decline' | 'cancel'
  ): Promise<void> {
    const userId = this.requireAuthUserId()
    const row = this.db.get<{
      id: string
      requester_id: string
      recipient_id: string
      status: string
    }>('SELECT id, requester_id, recipient_id, status FROM social_friendships WHERE id = ?', friendshipId)

    if (!row) throw new Error('Friend request not found.')
    if (row.status !== 'pending') throw new Error('This friend request is no longer pending.')
    const [low, high] = canonicalPair(row.requester_id, row.recipient_id)

    if (action === 'accept') {
      if (row.recipient_id !== userId) {
        throw new Error('Only the recipient of a friend request can accept it.')
      }
      if (this.isBlockedBetween(row.requester_id, row.recipient_id)) {
        throw new Error('Cannot accept a friend request while a block is active.')
      }
      const nowIso = new Date(this.now()).toISOString()
      this.db.run(
        "UPDATE social_friendships SET status = 'accepted', accepted_at = ?, updated_at = ? WHERE id = ?",
        nowIso,
        nowIso,
        friendshipId
      )

      if (isUuid(low) && isUuid(high)) {
        const cloud = await this.getCloudClientAndToken()
        if (cloud) {
          await cloud.client
            .rest(
              `friendships?pair_low=eq.${encodeURIComponent(low)}&pair_high=eq.${encodeURIComponent(high)}`,
              cloud.token,
              {
                method: 'PATCH',
                body: { status: 'accepted', accepted_at: nowIso, updated_at: nowIso }
              }
            )
            .catch(() => undefined)
        }
      }
    } else if (action === 'decline') {
      if (row.recipient_id !== userId) {
        throw new Error('Only the recipient of a friend request can decline it.')
      }
      this.db.run('DELETE FROM social_friendships WHERE id = ?', friendshipId)
      if (isUuid(low) && isUuid(high)) {
        const cloud = await this.getCloudClientAndToken()
        if (cloud) {
          await cloud.client
            .rest(
              `friendships?pair_low=eq.${encodeURIComponent(low)}&pair_high=eq.${encodeURIComponent(high)}`,
              cloud.token,
              { method: 'DELETE' }
            )
            .catch(() => undefined)
        }
      }
    } else if (action === 'cancel') {
      if (row.requester_id !== userId) {
        throw new Error('Only the sender of a friend request can cancel it.')
      }
      this.db.run('DELETE FROM social_friendships WHERE id = ?', friendshipId)
      if (isUuid(low) && isUuid(high)) {
        const cloud = await this.getCloudClientAndToken()
        if (cloud) {
          await cloud.client
            .rest(
              `friendships?pair_low=eq.${encodeURIComponent(low)}&pair_high=eq.${encodeURIComponent(high)}`,
              cloud.token,
              { method: 'DELETE' }
            )
            .catch(() => undefined)
        }
      }
    }

    this.emit({ type: 'state-changed' })
  }

  async removeFriend(friendUserId: string): Promise<void> {
    const userId = this.requireAuthUserId()
    const [low, high] = canonicalPair(userId, friendUserId)
    this.db.run('DELETE FROM social_friendships WHERE pair_low = ? AND pair_high = ?', low, high)

    if (isUuid(low) && isUuid(high)) {
      const cloud = await this.getCloudClientAndToken()
      if (cloud) {
        await cloud.client
          .rest(
            `friendships?pair_low=eq.${encodeURIComponent(low)}&pair_high=eq.${encodeURIComponent(high)}`,
            cloud.token,
            { method: 'DELETE' }
          )
          .catch(() => undefined)
      }
    }

    this.emit({ type: 'state-changed' })
  }

  async blockUser(targetUserId: string): Promise<void> {
    const userId = this.requireAuthUserId()
    if (userId === targetUserId) throw new Error('You cannot block yourself.')
    const target = this.loadProfileById(targetUserId)
    if (!target) throw new Error('User not found.')

    const nowIso = new Date(this.now()).toISOString()
    const [low, high] = canonicalPair(userId, targetUserId)

    this.db.transaction(() => {
      // Remove any friendship or pending request immediately
      this.db.run('DELETE FROM social_friendships WHERE pair_low = ? AND pair_high = ?', low, high)
      this.db.run(
        'INSERT OR IGNORE INTO social_blocks (blocker_id, blocked_id, created_at) VALUES (?, ?, ?)',
        userId,
        targetUserId,
        nowIso
      )
    })

    if (isUuid(userId) && isUuid(targetUserId)) {
      const cloud = await this.getCloudClientAndToken()
      if (cloud) {
        await cloud.client
          .rest(
            `friendships?pair_low=eq.${encodeURIComponent(low)}&pair_high=eq.${encodeURIComponent(high)}`,
            cloud.token,
            { method: 'DELETE' }
          )
          .catch(() => undefined)
        await cloud.client
          .rest('user_blocks?on_conflict=blocker_id,blocked_id', cloud.token, {
            method: 'POST',
            prefer: 'resolution=merge-duplicates',
            body: { blocker_id: userId, blocked_id: targetUserId, created_at: nowIso }
          })
          .catch(() => undefined)
      }
    }

    this.emit({ type: 'state-changed' })
  }

  async unblockUser(targetUserId: string): Promise<void> {
    const userId = this.requireAuthUserId()
    this.db.run('DELETE FROM social_blocks WHERE blocker_id = ? AND blocked_id = ?', userId, targetUserId)

    if (isUuid(userId) && isUuid(targetUserId)) {
      const cloud = await this.getCloudClientAndToken()
      if (cloud) {
        await cloud.client
          .rest(
            `user_blocks?blocker_id=eq.${encodeURIComponent(userId)}&blocked_id=eq.${encodeURIComponent(targetUserId)}`,
            cloud.token,
            { method: 'DELETE' }
          )
          .catch(() => undefined)
      }
    }

    this.emit({ type: 'state-changed' })
  }

  private ensureConversationRow(userA: string, userB: string): { id: string; pairLow: string; pairHigh: string } {
    const [pairLow, pairHigh] = canonicalPair(userA, userB)
    const existing = this.db.get<{ id: string }>(
      'SELECT id FROM social_conversations WHERE pair_low = ? AND pair_high = ?',
      pairLow,
      pairHigh
    )
    if (existing) {
      // Ensure participant rows exist and unhide for the caller
      this.db.run(
        'INSERT OR IGNORE INTO social_participants (conversation_id, user_id) VALUES (?, ?), (?, ?)',
        existing.id,
        pairLow,
        existing.id,
        pairHigh
      )
      return { id: existing.id, pairLow, pairHigh }
    }

    const id = randomUUID()
    const nowIso = new Date(this.now()).toISOString()
    this.db.transaction(() => {
      this.db.run(
        `INSERT INTO social_conversations (id, type, pair_low, pair_high, created_at, updated_at)
         VALUES (?, 'direct', ?, ?, ?, ?)`,
        id,
        pairLow,
        pairHigh,
        nowIso,
        nowIso
      )
      this.db.run(
        `INSERT INTO social_participants (conversation_id, user_id, last_read_at, muted, hidden, cleared_before)
         VALUES (?, ?, ?, 0, 0, NULL), (?, ?, NULL, 0, 0, NULL)`,
        id,
        userA,
        nowIso,
        id,
        userB
      )
    })
    return { id, pairLow, pairHigh }
  }

  private assertCanMessageBetween(userA: string, userB: string): void {
    if (userA === userB) {
      throw new Error('Cannot open a conversation with yourself.')
    }
    if (this.isBlockedBetween(userA, userB)) {
      throw new Error('Messaging is unavailable because a block is active between these accounts.')
    }
    const [low, high] = canonicalPair(userA, userB)
    const friendship = this.db.get<{ status: string }>(
      'SELECT status FROM social_friendships WHERE pair_low = ? AND pair_high = ?',
      low,
      high
    )
    if (friendship?.status !== 'accepted') {
      throw new Error('Only mutually accepted friends can exchange private messages.')
    }
  }

  private assertConversationParticipant(conversationId: string, userId: string): {
    pairLow: string
    pairHigh: string
    otherUserId: string
    clearedBefore: string | null
  } {
    const conv = this.db.get<{ id: string; pair_low: string; pair_high: string }>(
      'SELECT id, pair_low, pair_high FROM social_conversations WHERE id = ?',
      conversationId
    )
    if (!conv || (conv.pair_low !== userId && conv.pair_high !== userId)) {
      throw new Error('Access denied: you are not a participant in this conversation.')
    }
    const part = this.db.get<{ cleared_before: string | null }>(
      'SELECT cleared_before FROM social_participants WHERE conversation_id = ? AND user_id = ?',
      conversationId,
      userId
    )
    const otherUserId = conv.pair_low === userId ? conv.pair_high : conv.pair_low
    return {
      pairLow: conv.pair_low,
      pairHigh: conv.pair_high,
      otherUserId,
      clearedBefore: part?.cleared_before ?? null
    }
  }

  async openDirectConversation(friendUserId: string): Promise<ConversationSummary> {
    const userId = this.requireAuthUserId()
    this.assertCanMessageBetween(userId, friendUserId)

    const { id: localId } = this.ensureConversationRow(userId, friendUserId)
    const id = await this.ensureCloudConversation(localId, userId, friendUserId)

    this.db.run(
      'UPDATE social_participants SET hidden = 0 WHERE conversation_id = ? AND user_id = ?',
      id,
      userId
    )

    this.localOnlyStateChangeUntil = this.now() + 500
    this.emit({ type: 'state-changed' })
    const summary = this.listConversationsForUser(userId).find((c) => c.id === id)
    if (!summary) throw new Error('Could not open conversation.')
    return summary
  }

  private async syncConversationMessagesFromCloud(
    conversationId: string,
    userId: string,
    limit: number,
    before?: string
  ): Promise<void> {
    const existingTask = this.convSyncInFlight.get(conversationId)
    if (existingTask && !before) {
      return existingTask
    }

    const run = async (): Promise<void> => {
      const cloud = await this.getCloudClientAndToken()
      if (!cloud) return

      const latestLocal = !before
        ? this.db.get<{ created_at: string }>(
            'SELECT created_at FROM social_messages WHERE conversation_id = ? ORDER BY created_at DESC LIMIT 1',
            conversationId
          )
        : undefined

      const queryParts = [
        `conversation_id=eq.${encodeURIComponent(conversationId)}`,
        'order=created_at.desc',
        `limit=${limit}`
      ]
      if (before) {
        queryParts.push(`created_at=lt.${encodeURIComponent(before)}`)
      } else if (latestLocal?.created_at) {
        queryParts.push(`created_at=gt.${encodeURIComponent(latestLocal.created_at)}`)
      }

      const remoteMessages = await cloud.client
        .rest<Array<Record<string, unknown>>>(`messages?${queryParts.join('&')}`, cloud.token)
        .catch(() => null)

      this.lastConvSyncAt.set(conversationId, this.now())
      if (!Array.isArray(remoteMessages) || remoteMessages.length === 0) return

      const newlyReceived: DirectMessage[] = []
      const nowIso = new Date(this.now()).toISOString()

      this.db.transaction(() => {
        for (const rm of remoteMessages) {
          const msgId = String(rm.id || '')
          const senderId = String(rm.sender_id || '')
          const clientMsgId = String(rm.client_message_id || msgId)
          const body = String(rm.body || '')
          const createdAt = String(rm.created_at || nowIso)
          if (!msgId || !senderId || !body) continue
          if (!this.loadProfileById(senderId)) continue
          const res = this.db.run(
            `INSERT OR IGNORE INTO social_messages (id, conversation_id, sender_id, client_message_id, body, created_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
            msgId,
            conversationId,
            senderId,
            clientMsgId,
            body,
            createdAt
          )
          this.db.run(
            'UPDATE social_conversations SET updated_at = CASE WHEN updated_at < ? THEN ? ELSE updated_at END WHERE id = ?',
            createdAt,
            createdAt,
            conversationId
          )
          if (res.changes > 0 && senderId !== userId) {
            newlyReceived.push({
              id: msgId,
              conversationId,
              senderId,
              clientMessageId: clientMsgId,
              body,
              createdAt,
              deliveryStatus: 'delivered'
            })
          }
        }
      })

      if (newlyReceived.length > 0) {
        for (const msg of newlyReceived.reverse()) {
          this.emit({
            type: 'message-received',
            conversationId,
            message: msg
          })
        }
        this.localOnlyStateChangeUntil = this.now() + 500
        this.emit({ type: 'state-changed' })
      }
    }

    const promise = run().finally(() => {
      if (this.convSyncInFlight.get(conversationId) === promise) {
        this.convSyncInFlight.delete(conversationId)
      }
    })
    if (!before) {
      this.convSyncInFlight.set(conversationId, promise)
    }
    return promise
  }

  async listMessages(
    conversationId: string,
    options?: { limit?: number; before?: string }
  ): Promise<DirectMessage[]> {
    const userId = this.requireAuthUserId()
    const { clearedBefore, otherUserId } = this.assertConversationParticipant(conversationId, userId)
    const limit = Math.max(1, Math.min(200, options?.limit ?? 80))

    const readLocalRows = (): DirectMessage[] => {
      const rows = this.db.all<{
        id: string
        conversation_id: string
        sender_id: string
        client_message_id: string
        body: string
        created_at: string
      }>(
        `SELECT id, conversation_id, sender_id, client_message_id, body, created_at
         FROM social_messages
         WHERE conversation_id = ?
           AND (? IS NULL OR created_at > ?)
           AND (? IS NULL OR created_at < ?)
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?`,
        conversationId,
        clearedBefore,
        clearedBefore,
        options?.before ?? null,
        options?.before ?? null,
        limit
      )

      return rows.reverse().map((row) => ({
        id: row.id,
        conversationId: row.conversation_id,
        senderId: row.sender_id,
        clientMessageId: row.client_message_id,
        body: row.body,
        createdAt: row.created_at,
        deliveryStatus: 'delivered'
      }))
    }

    const initialLocal = readLocalRows()

    if (isUuid(conversationId) && isUuid(userId) && isUuid(otherUserId)) {
      const lastSync = this.lastConvSyncAt.get(conversationId) ?? 0
      const recentlySynced = !options?.before && this.now() - lastSync < 1_500
      if (!recentlySynced) {
        const syncTask = this.syncConversationMessagesFromCloud(
          conversationId,
          userId,
          limit,
          options?.before
        )
        if (initialLocal.length > 0 && !options?.before) {
          // Return cached SQLite messages nearly instantaneously while allowing fast/mocked delta syncs to settle
          await Promise.race([
            syncTask,
            new Promise<void>((resolve) => {
              setTimeout(resolve, 60)
            })
          ])
        } else {
          await Promise.race([
            syncTask,
            new Promise<void>((resolve) => {
              setTimeout(resolve, 2_000)
            })
          ])
        }
        return readLocalRows()
      }
    }

    return initialLocal
  }

  async sendMessage(input: SendMessageInput): Promise<DirectMessage> {
    const senderId = this.requireAuthUserId()
    this.messageLimiter.check(senderId, 'message')

    const { otherUserId } = this.assertConversationParticipant(input.conversationId, senderId)
    this.assertCanMessageBetween(senderId, otherUserId)

    const body = sanitizeUserText(input.body, 2000, true)
    if (!body) throw new Error('Message cannot be empty.')

    const clientMessageId = sanitizeUserText(input.clientMessageId || randomUUID(), 64) || randomUUID()

    // Deduplicate if the same clientMessageId was already stored
    const existing = this.db.get<{
      id: string
      conversation_id: string
      sender_id: string
      client_message_id: string
      body: string
      created_at: string
    }>(
      `SELECT id, conversation_id, sender_id, client_message_id, body, created_at
       FROM social_messages
       WHERE conversation_id = ? AND sender_id = ? AND client_message_id = ?`,
      input.conversationId,
      senderId,
      clientMessageId
    )
    if (existing) {
      return {
        id: existing.id,
        conversationId: existing.conversation_id,
        senderId: existing.sender_id,
        clientMessageId: existing.client_message_id,
        body: existing.body,
        createdAt: existing.created_at,
        deliveryStatus: 'delivered'
      }
    }

    let activeConversationId = input.conversationId
    if (!this.syncedCloudConversations.has(activeConversationId)) {
      activeConversationId = await this.ensureCloudConversation(
        input.conversationId,
        senderId,
        otherUserId
      )
    }
    const id = randomUUID()
    const nowIso = new Date(this.now()).toISOString()

    this.db.transaction(() => {
      this.db.run(
        `INSERT INTO social_messages (id, conversation_id, sender_id, client_message_id, body, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        id,
        activeConversationId,
        senderId,
        clientMessageId,
        body,
        nowIso
      )
      this.db.run('UPDATE social_conversations SET updated_at = ? WHERE id = ?', nowIso, activeConversationId)
      this.db.run(
        'UPDATE social_participants SET hidden = 0 WHERE conversation_id = ?',
        activeConversationId
      )
      this.db.run(
        'UPDATE social_participants SET last_read_at = ? WHERE conversation_id = ? AND user_id = ?',
        nowIso,
        activeConversationId,
        senderId
      )
    })

    if (isUuid(activeConversationId) && isUuid(senderId) && isUuid(otherUserId)) {
      const cloud = await this.getCloudClientAndToken()
      if (cloud) {
        try {
          const rpcResult = await cloud.client
            .rpc<Record<string, unknown>>(
              'send_direct_message',
              {
                p_conversation_id: activeConversationId,
                p_sender_id: senderId,
                p_recipient_id: otherUserId,
                p_message_id: id,
                p_client_message_id: clientMessageId,
                p_body: body,
                p_created_at: nowIso
              },
              cloud.token
            )
            .catch(() => null)

          const usedRpc =
            rpcResult !== null &&
            typeof rpcResult === 'object' &&
            !Array.isArray(rpcResult) &&
            rpcResult.ok === true

          if (usedRpc) {
            // Reconcile server-assigned timestamp so local clock skew never skips peer delta syncs
            const serverMsg = rpcResult.message as Record<string, unknown> | undefined
            const serverCreatedAt =
              serverMsg && typeof serverMsg.created_at === 'string' ? serverMsg.created_at : null
            if (serverCreatedAt && serverCreatedAt !== nowIso) {
              this.db.run(
                'UPDATE social_messages SET created_at = ? WHERE id = ?',
                serverCreatedAt,
                id
              )
              this.db.run(
                'UPDATE social_conversations SET updated_at = CASE WHEN updated_at < ? THEN ? ELSE updated_at END WHERE id = ?',
                serverCreatedAt,
                serverCreatedAt,
                activeConversationId
              )
            }
          } else {
            await Promise.all([
              cloud.client.rest(
                'messages?on_conflict=conversation_id,sender_id,client_message_id',
                cloud.token,
                {
                  method: 'POST',
                  prefer: 'resolution=merge-duplicates',
                  body: {
                    id,
                    conversation_id: activeConversationId,
                    sender_id: senderId,
                    client_message_id: clientMessageId,
                    body,
                    created_at: nowIso
                  }
                }
              ),
              cloud.client
                .rest(`conversations?id=eq.${encodeURIComponent(activeConversationId)}`, cloud.token, {
                  method: 'PATCH',
                  body: { updated_at: nowIso }
                })
                .catch(() => undefined)
            ])
          }
          this.syncedCloudConversations.add(activeConversationId)
          this.lastConvSyncAt.set(activeConversationId, this.now())
        } catch {
          // Proceed with local message if offline
        }
      }
    }

    const sent: DirectMessage = {
      id,
      conversationId: activeConversationId,
      senderId,
      clientMessageId,
      body,
      createdAt: nowIso,
      deliveryStatus: 'delivered'
    }

    // In Local Sandbox mode, if the recipient is a companion, generate a contextual reply!
    if (otherUserId === 'companion-aoko-2026' || otherUserId === 'companion-kurisu-2048') {
      const replyIso = new Date(this.now() + 1).toISOString()
      const replyBody =
        otherUserId === 'companion-aoko-2026'
          ? `Nice! I just bookmarked that in my VNStation library too. Have you checked out the character compendium tab yet?`
          : `Interesting hypothesis. I'll log that route note in the lab archives — let me know when you reach the true ending.`
      const replyId = randomUUID()
      this.db.run(
        `INSERT INTO social_messages (id, conversation_id, sender_id, client_message_id, body, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        replyId,
        activeConversationId,
        otherUserId,
        `auto-reply-${id}`,
        replyBody,
        replyIso
      )
      this.db.run('UPDATE social_conversations SET updated_at = ? WHERE id = ?', replyIso, activeConversationId)
      this.emit({
        type: 'message-received',
        conversationId: activeConversationId,
        message: {
          id: replyId,
          conversationId: activeConversationId,
          senderId: otherUserId,
          clientMessageId: `auto-reply-${id}`,
          body: replyBody,
          createdAt: replyIso,
          deliveryStatus: 'delivered'
        }
      })
    }

    this.localOnlyStateChangeUntil = this.now() + 500
    this.emit({ type: 'state-changed' })
    return sent
  }

  async markConversationRead(conversationId: string): Promise<void> {
    const userId = this.requireAuthUserId()
    this.assertConversationParticipant(conversationId, userId)
    const nowIso = new Date(this.now() + 2).toISOString()
    this.db.run(
      'UPDATE social_participants SET last_read_at = ? WHERE conversation_id = ? AND user_id = ?',
      nowIso,
      conversationId,
      userId
    )
    this.localOnlyStateChangeUntil = this.now() + 500
    this.emit({ type: 'state-changed' })
  }

  async setConversationMuted(conversationId: string, muted: boolean): Promise<void> {
    const userId = this.requireAuthUserId()
    this.assertConversationParticipant(conversationId, userId)
    this.db.run(
      'UPDATE social_participants SET muted = ? WHERE conversation_id = ? AND user_id = ?',
      muted ? 1 : 0,
      conversationId,
      userId
    )
    this.localOnlyStateChangeUntil = this.now() + 500
    this.emit({ type: 'state-changed' })
  }

  async setConversationHidden(conversationId: string, hidden: boolean): Promise<void> {
    const userId = this.requireAuthUserId()
    this.assertConversationParticipant(conversationId, userId)
    this.db.run(
      'UPDATE social_participants SET hidden = ? WHERE conversation_id = ? AND user_id = ?',
      hidden ? 1 : 0,
      conversationId,
      userId
    )
    this.localOnlyStateChangeUntil = this.now() + 500
    this.emit({ type: 'state-changed' })
  }

  async clearConversationHistory(conversationId: string): Promise<void> {
    const userId = this.requireAuthUserId()
    this.assertConversationParticipant(conversationId, userId)
    const nowIso = new Date(this.now() + 2).toISOString()
    this.db.run(
      'UPDATE social_participants SET cleared_before = ?, last_read_at = ? WHERE conversation_id = ? AND user_id = ?',
      nowIso,
      nowIso,
      conversationId,
      userId
    )
    this.localOnlyStateChangeUntil = this.now() + 500
    this.emit({ type: 'state-changed' })
  }

  async reportAbuse(input: ReportAbuseInput): Promise<{ reportId: string }> {
    const reporterId = this.requireAuthUserId()
    if (reporterId === input.targetUserId) {
      throw new Error('You cannot submit a report against yourself.')
    }
    const target = this.loadProfileById(input.targetUserId)
    if (!target) throw new Error('Reported user not found.')

    const validCategories = new Set(['spam', 'harassment', 'inappropriate', 'impersonation', 'other'])
    const category = validCategories.has(input.category) ? input.category : 'other'
    const details = sanitizeUserText(input.details, 1000, true)
    const reportId = randomUUID()
    const nowIso = new Date(this.now()).toISOString()

    this.db.run(
      `INSERT INTO social_reports (id, reporter_id, target_user_id, message_id, category, details, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      reportId,
      reporterId,
      input.targetUserId,
      input.messageId ?? null,
      category,
      details,
      nowIso
    )

    if (isUuid(reporterId) && isUuid(input.targetUserId)) {
      const cloud = await this.getCloudClientAndToken()
      if (cloud) {
        await cloud.client
          .rest('abuse_reports', cloud.token, {
            method: 'POST',
            body: {
              id: reportId,
              reporter_id: reporterId,
              target_user_id: input.targetUserId,
              message_id: input.messageId && isUuid(input.messageId) ? input.messageId : null,
              category,
              details,
              created_at: nowIso
            }
          })
          .catch(() => undefined)
      }
    }

    return { reportId }
  }

  async configureBackend(input: SupabaseConfigInput): Promise<SocialSessionState> {
    const url = input.url.trim() || DEFAULT_SUPABASE_URL
    const anonKey = input.anonKey.trim()
    if (url) {
      const parsed = new URL(url)
      if (parsed.protocol !== 'https:' && parsed.hostname !== 'localhost' && parsed.hostname !== '127.0.0.1') {
        throw new Error('Supabase project URL must use https://.')
      }
    }
    if (anonKey) {
      assertNotServiceRoleKey(anonKey)
    }
    const previousCfg = this.getBackendConfig()
    const nextCfg: StoredBackendConfig = {
      url: url || DEFAULT_SUPABASE_URL,
      anonKey: anonKey || previousCfg.anonKey,
      enabled: Boolean(input.enabled && (url || DEFAULT_SUPABASE_URL) && (anonKey || previousCfg.anonKey))
    }
    const endpointChanged =
      previousCfg.url !== nextCfg.url ||
      previousCfg.enabled !== nextCfg.enabled ||
      previousCfg.anonKey !== nextCfg.anonKey

    if (endpointChanged && this.activeSession) {
      // Never leak an active JWT session to a newly configured backend endpoint
      this.saveActiveSession(null)
    }
    this.lastSyncedOwnProfileSignature = null
    this.lastProfilesSyncedAt = null
    this.lastCloudGraphSyncAt = 0
    this.syncedCloudConversations.clear()
    this.lastConvSyncAt.clear()

    this.writeEncryptedSetting(KEY_BACKEND_CFG, nextCfg)
    this.emit({ type: 'state-changed' })
    return this.getState()
  }

  private listFriendshipsForUser(userId: string): FriendshipRecord[] {
    const rows = this.db.all<{
      id: string
      requester_id: string
      recipient_id: string
      status: 'pending' | 'accepted'
      created_at: string
      updated_at: string
      accepted_at: string | null
    }>(
      `SELECT id, requester_id, recipient_id, status, created_at, updated_at, accepted_at
       FROM social_friendships
       WHERE requester_id = ? OR recipient_id = ?
       ORDER BY CASE status WHEN 'pending' THEN 0 ELSE 1 END, updated_at DESC`,
      userId,
      userId
    )

    const result: FriendshipRecord[] = []
    for (const row of rows) {
      const otherId = row.requester_id === userId ? row.recipient_id : row.requester_id
      if (this.isBlockedBetween(userId, otherId)) continue
      const otherProfile = this.loadProfileById(otherId)
      if (!otherProfile) continue
      const direction: 'incoming' | 'outgoing' | 'accepted' =
        row.status === 'accepted'
          ? 'accepted'
          : row.recipient_id === userId
            ? 'incoming'
            : 'outgoing'
      result.push({
        id: row.id,
        requesterId: row.requester_id,
        recipientId: row.recipient_id,
        status: row.status,
        direction,
        friend: this.buildPublicProfileView(otherProfile, userId),
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        acceptedAt: row.accepted_at
      })
    }
    return result
  }

  private listBlockedForUser(userId: string): BlockedUserRecord[] {
    const rows = this.db.all<{ blocked_id: string; created_at: string }>(
      'SELECT blocked_id, created_at FROM social_blocks WHERE blocker_id = ? ORDER BY created_at DESC',
      userId
    )
    const list: BlockedUserRecord[] = []
    for (const r of rows) {
      const profile = this.loadProfileById(r.blocked_id)
      if (!profile) continue
      list.push({
        userId: profile.userId,
        username: profile.username,
        displayName: profile.displayName,
        avatarPreset: profile.avatarPreset,
        createdAt: r.created_at
      })
    }
    return list
  }

  private listConversationsForUser(userId: string): ConversationSummary[] {
    const rows = this.db.all<{
      id: string
      pair_low: string
      pair_high: string
      updated_at: string
      last_read_at: string | null
      muted: number
      hidden: number
      cleared_before: string | null
    }>(
      `SELECT c.id, c.pair_low, c.pair_high, c.updated_at,
              p.last_read_at, p.muted, p.hidden, p.cleared_before
       FROM social_conversations c
       JOIN social_participants p ON p.conversation_id = c.id AND p.user_id = ?
       ORDER BY c.updated_at DESC`,
      userId
    )

    const summaries: ConversationSummary[] = []
    for (const row of rows) {
      const otherId = row.pair_low === userId ? row.pair_high : row.pair_low
      const otherProfile = this.loadProfileById(otherId)
      if (!otherProfile) continue

      const blocked = this.isBlockedBetween(userId, otherId)
      const [low, high] = canonicalPair(userId, otherId)
      const friendship = this.db.get<{ status: string }>(
        'SELECT status FROM social_friendships WHERE pair_low = ? AND pair_high = ?',
        low,
        high
      )
      const isFriend = friendship?.status === 'accepted'
      const canMessage = !blocked && isFriend
      const blockReason = blocked
        ? 'Messaging is disabled because one of the participants is blocked.'
        : !isFriend
          ? 'Messaging requires an active accepted friendship.'
          : null

      const lastMsgRow = this.db.get<{
        id: string
        conversation_id: string
        sender_id: string
        client_message_id: string
        body: string
        created_at: string
      }>(
        `SELECT id, conversation_id, sender_id, client_message_id, body, created_at
         FROM social_messages
         WHERE conversation_id = ?
           AND (? IS NULL OR created_at > ?)
         ORDER BY created_at DESC, rowid DESC
         LIMIT 1`,
        row.id,
        row.cleared_before,
        row.cleared_before
      )

      const unreadRow = this.db.get<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt
         FROM social_messages
         WHERE conversation_id = ?
           AND sender_id <> ?
           AND (? IS NULL OR created_at > ?)
           AND (? IS NULL OR created_at > ?)`,
        row.id,
        userId,
        row.cleared_before,
        row.cleared_before,
        row.last_read_at,
        row.last_read_at
      )

      summaries.push({
        id: row.id,
        participant: this.buildPublicProfileView(otherProfile, userId),
        lastMessage: lastMsgRow
          ? {
              id: lastMsgRow.id,
              conversationId: lastMsgRow.conversation_id,
              senderId: lastMsgRow.sender_id,
              clientMessageId: lastMsgRow.client_message_id,
              body: lastMsgRow.body,
              createdAt: lastMsgRow.created_at,
              deliveryStatus: 'delivered'
            }
          : null,
        unreadCount: Number(unreadRow?.cnt ?? 0),
        muted: Boolean(row.muted),
        hidden: Boolean(row.hidden),
        canMessage,
        blockReason,
        updatedAt: row.updated_at
      })
    }
    return summaries
  }
}
