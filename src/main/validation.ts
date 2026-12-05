import type { CollectionInput, GameEntryPatch, NewGameDraft } from '@shared/contracts'
import type { LaunchOptions } from '@shared/launcher'
import { ART_URL_PREFIX, type ArtworkKind } from '@shared/metadata'
import type {
  LoginAccountInput,
  ProfilePatchInput,
  RegisterAccountInput,
  ReportAbuseInput,
  ResetPasswordInput,
  SendMessageInput,
  SupabaseConfigInput
} from '@shared/social'
import { STORE_BY_ID, type StoreBrowseMode, type StoreBrowseQuery, type StoreId } from '@shared/store'
import type { ClassificationOverride, SteamConnectInput, SteamSyncOptions } from '@shared/steam'
import type { Preferences, UserFields } from '@shared/types'
import { UserFacingError } from './errors'

export const isSteamLaunchUri = (value: string): boolean => /^steam:\/\/rungameid\/[1-9]\d{0,9}$/.test(value)

/**
 * Everything that crosses the IPC boundary is untrusted. These parsers accept only
 * the exact shapes the app sends, trim and bound every string, reject NUL bytes,
 * and ignore unknown keys. Existence checks for paths live in the library service.
 */
const LIMITS = {
  id: 200,
  title: 300,
  path: 32_767,
  arguments: 8_192,
  synopsis: 20_000,
  short: 300,
  url: 4_096,
  notes: 20_000,
  collectionName: 120,
  collectionDescription: 500,
  idList: 500
} as const

const invalid = (what = 'request'): never => {
  throw new UserFacingError(`That ${what} was not valid.`)
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function text(value: unknown, max: number, label: string): string {
  if (typeof value !== 'string' || value.includes('\0')) return invalid(label)
  if (value.length > max) throw new UserFacingError(`The ${label} is too long.`)
  return value
}

export function parseId(value: unknown, label = 'item'): string {
  const id = text(value, LIMITS.id, label)
  if (!/^[\w.-]+$/.test(id)) return invalid(label)
  return id
}

export function parseIdList(value: unknown, label = 'collection', max: number = LIMITS.idList): string[] {
  if (!Array.isArray(value) || value.length > max) return invalid('list')
  return [...new Set(value.map((id) => parseId(id, label)))]
}

export function parseNewGameDraft(value: unknown): NewGameDraft {
  if (!isRecord(value) || !isRecord(value.launch)) return invalid('game')
  const title = text(value.title, LIMITS.title, 'title').trim()
  if (!title) throw new UserFacingError('Give the game a title.')
  return {
    title,
    launch: {
      executablePath: text(value.launch.executablePath, LIMITS.path, 'file path'),
      workingDirectory: text(value.launch.workingDirectory, LIMITS.path, 'folder path'),
      arguments: text(value.launch.arguments ?? '', LIMITS.arguments, 'launch arguments').trim()
    }
  }
}

/** Optional text: trimmed, and blank becomes null ("use the provider value"). */
const optional = (value: unknown, max: number, label: string): string | null => {
  if (value === null) return null
  const trimmed = text(value, max, label).trim()
  return trimmed === '' ? null : trimmed
}

/** Artwork overrides may only point into the local artwork cache (or be cleared); never at a web address. */
function localArtUrl(value: unknown, label: string): string | null {
  const url = optional(value, LIMITS.url, label)
  if (url !== null && !url.startsWith(ART_URL_PREFIX)) return invalid(label)
  return url
}

export function parseGamePatch(value: unknown): GameEntryPatch {
  if (!isRecord(value)) return invalid('change')
  const patch: GameEntryPatch = {}

  if ('favorite' in value) {
    if (typeof value.favorite !== 'boolean') return invalid('change')
    patch.favorite = value.favorite
  }
  if ('lastPlayedAt' in value) {
    const at = value.lastPlayedAt
    if (at !== null && (typeof at !== 'string' || at.length > 64 || at.includes('\0') || Number.isNaN(Date.parse(at)))) {
      return invalid('date')
    }
    patch.lastPlayedAt = at as string | null
  }
  if ('playtimeMinutes' in value) {
    const minutes = value.playtimeMinutes
    if (typeof minutes !== 'number' || !Number.isInteger(minutes) || minutes < 0 || minutes > 10_000_000) return invalid('playtime')
    patch.playtimeMinutes = minutes
  }
  if (isRecord(value.launch)) {
    patch.launch = {}
    if ('executablePath' in value.launch) patch.launch.executablePath = text(value.launch.executablePath, LIMITS.path, 'file path')
    if ('workingDirectory' in value.launch) patch.launch.workingDirectory = text(value.launch.workingDirectory, LIMITS.path, 'folder path')
    if ('arguments' in value.launch) patch.launch.arguments = text(value.launch.arguments, LIMITS.arguments, 'launch arguments').trim()
  }
  if (isRecord(value.user)) {
    const user: Partial<UserFields> = {}
    const u = value.user
    if ('title' in u) user.title = optional(u.title, LIMITS.title, 'title')
    if ('synopsis' in u) user.synopsis = optional(u.synopsis, LIMITS.synopsis, 'description')
    if ('developer' in u) user.developer = optional(u.developer, LIMITS.short, 'developer')
    if ('releaseDate' in u) {
      const date = optional(u.releaseDate, 10, 'release date')
      if (date !== null && !/^\d{4}(-\d{2}(-\d{2})?)?$/.test(date)) return invalid('release date')
      user.releaseDate = date
    }
    if ('coverUrl' in u) user.coverUrl = localArtUrl(u.coverUrl, 'cover')
    if ('backgroundUrl' in u) user.backgroundUrl = localArtUrl(u.backgroundUrl, 'background')
    if ('notes' in u && u.notes !== undefined) user.notes = text(u.notes, LIMITS.notes, 'notes')
    patch.user = user
  }
  return patch
}

export function parseCollectionInput(value: unknown): CollectionInput {
  if (!isRecord(value)) return invalid('collection')
  const name = text(value.name, LIMITS.collectionName, 'name').trim()
  if (!name) throw new UserFacingError('Give the collection a name.')
  return { name, description: optional(value.description ?? null, LIMITS.collectionDescription, 'description') }
}

export function parseExternalId(value: unknown): string {
  if (typeof value !== 'string' || !/^v\d{1,9}$/.test(value)) return invalid('VNDB ID')
  return value
}

export function parseSearchOptions(value: unknown): { includeRestricted: boolean } {
  if (!isRecord(value) || typeof value.includeRestricted !== 'boolean') return invalid('search')
  return { includeRestricted: value.includeRestricted }
}

export function parseApplyOptions(value: unknown): { replaceTitle: boolean; allowAdult: boolean } {
  if (!isRecord(value) || typeof value.replaceTitle !== 'boolean' || typeof value.allowAdult !== 'boolean') return invalid('request')
  return { replaceTitle: value.replaceTitle, allowAdult: value.allowAdult }
}

export function parseRefreshOptions(value: unknown): { allowAdult: boolean } {
  if (!isRecord(value) || typeof value.allowAdult !== 'boolean') return invalid('request')
  return { allowAdult: value.allowAdult }
}

export function parseArtworkKind(value: unknown): ArtworkKind {
  if (value !== 'cover' && value !== 'background') return invalid('artwork type')
  return value
}

export function parseLaunchOptions(value: unknown): LaunchOptions {
  if (!isRecord(value) || typeof value.minimizeOnLaunch !== 'boolean' || typeof value.restoreOnExit !== 'boolean') {
    return invalid('launch request')
  }
  return { minimizeOnLaunch: value.minimizeOnLaunch, restoreOnExit: value.restoreOnExit }
}

export function parseHistoryLimit(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 100) return invalid('request')
  return value
}

export function parseCharactersOptions(value: unknown): { allowAdult: boolean; force?: boolean } {
  if (!isRecord(value) || typeof value.allowAdult !== 'boolean') return invalid('request')
  if ('force' in value && value.force !== undefined && typeof value.force !== 'boolean') return invalid('request')
  return { allowAdult: value.allowAdult, force: value.force === true }
}

export function parseVndbUrl(value: unknown): string {
  const raw = text(value, LIMITS.url, 'VNDB URL').trim()
  try {
    const url = new URL(raw)
    if (url.protocol !== 'https:' || url.hostname !== 'vndb.org') return invalid('VNDB URL')
    if (!/^\/[cv]\d{1,9}$/.test(url.pathname)) return invalid('VNDB URL')
    return url.toString()
  } catch {
    return invalid('VNDB URL')
  }
}

export function parseSteamConnectInput(value: unknown): SteamConnectInput {
  if (!isRecord(value)) return invalid('Steam configuration')
  if (value.mode !== 'api' && value.mode !== 'local') return invalid('Steam connection mode')
  return {
    mode: value.mode,
    steamIdOrVanity: 'steamIdOrVanity' in value && value.steamIdOrVanity !== undefined
      ? text(value.steamIdOrVanity, LIMITS.short, 'Steam ID')
      : undefined,
    apiKey: 'apiKey' in value && value.apiKey !== undefined
      ? text(value.apiKey, LIMITS.short, 'Steam Web API key')
      : undefined,
    localSteamPath: 'localSteamPath' in value && value.localSteamPath !== undefined
      ? text(value.localSteamPath, LIMITS.path, 'Steam folder path')
      : undefined
  }
}

export function parseSteamSyncOptions(value: unknown): SteamSyncOptions {
  if (!isRecord(value) || typeof value.allowAdult !== 'boolean') return invalid('sync request')
  return { allowAdult: value.allowAdult }
}

export function parseSteamAppId(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0 || value > 2_000_000_000) {
    return invalid('Steam AppID')
  }
  return value
}

export function parseClassificationOverride(value: unknown): ClassificationOverride {
  if (value !== 'include' && value !== 'exclude' && value !== null) {
    return invalid('classification override')
  }
  return value
}

export function parseRegisterInput(value: unknown): RegisterAccountInput {
  if (!isRecord(value)) return invalid('registration')
  return {
    email: text(value.email, LIMITS.short, 'email'),
    password: text(value.password, LIMITS.short, 'password'),
    username: text(value.username, 64, 'username'),
    displayName: text(value.displayName ?? '', 120, 'display name'),
    avatarPreset: typeof value.avatarPreset === 'string' ? (value.avatarPreset as RegisterAccountInput['avatarPreset']) : undefined
  }
}

export function parseLoginInput(value: unknown): LoginAccountInput {
  if (!isRecord(value)) return invalid('sign-in')
  return {
    email: text(value.email, LIMITS.short, 'email'),
    password: text(value.password, LIMITS.short, 'password')
  }
}

export function parseEmailInput(value: unknown): string {
  return text(value, LIMITS.short, 'email')
}

export function parseResetPasswordInput(value: unknown): ResetPasswordInput {
  if (!isRecord(value)) return invalid('password reset')
  return {
    email: text(value.email, LIMITS.short, 'email'),
    newPassword: text(value.newPassword, LIMITS.short, 'password'),
    verification:
      value.verification !== undefined && value.verification !== null
        ? text(value.verification, LIMITS.url, 'verification')
        : undefined,
    recoveryAccessToken:
      value.recoveryAccessToken !== undefined && value.recoveryAccessToken !== null
        ? text(value.recoveryAccessToken, LIMITS.url, 'recovery token')
        : undefined
  }
}

export function parseProfilePatch(value: unknown): ProfilePatchInput {
  if (!isRecord(value)) return invalid('profile update')
  return value as ProfilePatchInput
}

export function parseViewAs(value: unknown): 'self' | 'friend' | 'stranger' | undefined {
  if (value === undefined || value === null) return undefined
  if (value !== 'self' && value !== 'friend' && value !== 'stranger') return invalid('view mode')
  return value
}

export function parseFriendCodeInput(value: unknown): string {
  return text(value, 64, 'Friend Code')
}

export function parseFriendRequestAction(value: unknown): 'accept' | 'decline' | 'cancel' {
  if (value !== 'accept' && value !== 'decline' && value !== 'cancel') return invalid('friend request action')
  return value
}

export function parseMessageQueryOptions(value: unknown): { limit?: number; before?: string } | undefined {
  if (value === undefined || value === null) return undefined
  if (!isRecord(value)) return invalid('message options')
  let limit: number | undefined
  if (value.limit !== undefined) {
    const parsed = Number(value.limit)
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 200) return invalid('message limit')
    limit = parsed
  }
  const before = value.before !== undefined ? text(value.before, 64, 'cursor') : undefined
  return { limit, before }
}

export function parseSendMessageInput(value: unknown): SendMessageInput {
  if (!isRecord(value)) return invalid('message')
  return {
    conversationId: parseId(value.conversationId, 'conversation'),
    body: text(value.body, 4000, 'message'),
    clientMessageId: value.clientMessageId !== undefined ? text(value.clientMessageId, 100, 'message ID') : undefined
  }
}

export function parseBooleanFlag(value: unknown, label = 'flag'): boolean {
  if (typeof value !== 'boolean') return invalid(label)
  return value
}

const VALID_ABUSE_CATEGORIES = new Set<ReportAbuseInput['category']>([
  'harassment',
  'spam',
  'impersonation',
  'inappropriate',
  'other'
])

export function parseReportAbuseInput(value: unknown): ReportAbuseInput {
  if (!isRecord(value)) return invalid('report')
  const rawCat = text(value.category, 40, 'category') as ReportAbuseInput['category']
  if (!VALID_ABUSE_CATEGORIES.has(rawCat)) return invalid('report category')
  return {
    targetUserId: parseId(value.targetUserId, 'user'),
    messageId: value.messageId ? parseId(value.messageId, 'message') : null,
    category: rawCat,
    details: text(value.details ?? '', 1500, 'report details')
  }
}

export function parseSupabaseConfigInput(value: unknown): SupabaseConfigInput {
  if (!isRecord(value) || typeof value.enabled !== 'boolean') return invalid('backend configuration')
  const url = text(value.url ?? '', LIMITS.url, 'Supabase URL').trim()
  if (url !== '') {
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      return invalid('Supabase URL')
    }
    if (parsed.protocol !== 'https:') {
      throw new UserFacingError('Supabase URL must use https://.')
    }
  }
  return {
    url,
    anonKey: text(value.anonKey ?? '', LIMITS.url, 'Supabase anon key'),
    enabled: value.enabled
  }
}

const VALID_STORE_MODES = new Set<StoreBrowseMode>(['trending', 'top-rated', 'new-releases', 'search'])

export function parseStoreBrowseQuery(value: unknown): StoreBrowseQuery {
  if (!isRecord(value) || typeof value.allowAdult !== 'boolean') return invalid('store query')
  const mode = typeof value.mode === 'string' && VALID_STORE_MODES.has(value.mode as StoreBrowseMode)
    ? (value.mode as StoreBrowseMode)
    : invalid('store browse mode')
  const query = value.query !== undefined ? text(value.query, 200, 'store search query') : undefined
  let storeFilter: StoreId | 'all' = 'all'
  if (value.storeFilter !== undefined && value.storeFilter !== 'all') {
    if (typeof value.storeFilter !== 'string' || !Object.hasOwn(STORE_BY_ID, value.storeFilter)) {
      return invalid('store filter')
    }
    storeFilter = value.storeFilter as StoreId
  }
  const page =
    value.page !== undefined
      ? Number.isInteger(Number(value.page)) && Number(value.page) >= 1
        ? Math.min(Number(value.page), 50)
        : invalid('store page')
      : 1
  const limit =
    value.limit !== undefined
      ? Number.isInteger(Number(value.limit))
        ? Math.min(Math.max(Number(value.limit), 1), 60)
        : invalid('store result limit')
      : undefined
  return { mode, query, storeFilter, allowAdult: value.allowAdult, page, limit }
}

export function parseStoreRecommendationOptions(value: unknown): { allowAdult: boolean; limit?: number } {
  if (!isRecord(value) || typeof value.allowAdult !== 'boolean') return invalid('store recommendation options')
  const limit =
    value.limit !== undefined
      ? Number.isInteger(Number(value.limit))
        ? Math.min(Math.max(Number(value.limit), 1), 10)
        : invalid('recommendation limit')
      : undefined
  return { allowAdult: value.allowAdult, limit }
}

export function parseDlsiteWorkId(value: unknown): string {
  const raw = text(value, 200, 'DLsite work ID')
  if (!raw) return invalid('DLsite work ID')
  return raw
}

export function parseStoreUrl(value: unknown): string {
  const raw = text(value, LIMITS.url, 'store link')
  if (!raw) return invalid('store link')
  return raw
}

export function parseCheckUpdateOptions(value: unknown): { includePrereleases: boolean } {
  if (!isRecord(value) || typeof value.includePrereleases !== 'boolean') {
    return invalid('update check options')
  }
  return { includePrereleases: value.includePrereleases }
}

export function parseOptionalReleaseUrl(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined
  return text(value, LIMITS.url, 'release link')
}

const ALLOWED_PREF_KEYS = new Set<keyof Preferences>([
  'theme',
  'accent',
  'navLayout',
  'titleFont',
  'railCollapsed',
  'motion',
  'soundEnabled',
  'soundVolume',
  'adultConfirmed',
  'backdropStrength',
  'defaultSort',
  'libraryLayout',
  'metadataEnabled',
  'showRestricted',
  'minimizeOnLaunch',
  'restoreOnExit',
  'minimizeToTray',
  'closeToTray',
  'autoCheckUpdates',
  'includeBetaUpdates',
  'gamepadEnabled',
  'gamepadConfirm',
  'spoilerPreference'
])

/** Strips unknown/prototype keys and validates primitive types before saving preferences. */
export function parsePreferencesSave(value: unknown): Preferences {
  if (!isRecord(value)) return invalid('settings')
  const clean: Record<string, unknown> = Object.create(null)
  for (const key of ALLOWED_PREF_KEYS) {
    if (!Object.hasOwn(value, key)) continue
    const v = value[key]
    if (typeof v === 'string') {
      clean[key] = text(v, 40, 'setting')
    } else if (typeof v === 'boolean') {
      clean[key] = v
    } else if (typeof v === 'number' && Number.isFinite(v)) {
      clean[key] = v
    }
  }
  // Ensure plain object without prototype pollution for JSON serialization
  return { ...clean } as unknown as Preferences
}
