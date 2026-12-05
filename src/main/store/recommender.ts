import { createHash } from 'node:crypto'
import type { ContentRating, GameEntry } from '@shared/types'

const NOISE_TAGS = new Set([
  'visual novel',
  'adv',
  'nvl',
  'windows',
  'all ages',
  'english',
  'japanese',
  'kinetic novel',
  'multiple endings',
  'voiced',
  'full voice',
  '18+',
  'nsfw',
  'male protagonist',
  'female protagonist',
  'high school student protagonist',
  'high school student heroine',
  'student protagonist',
  'student heroine',
  'protagonist with a face',
  'voiced protagonist',
  'unvoiced protagonist',
  'strong female protagonist',
  'only one ending',
  'linear plot',
  'branching plot',
  'true route'
])

const LANGUAGE_TO_CODE: Record<string, string> = {
  english: 'en',
  en: 'en',
  japanese: 'ja',
  ja: 'ja',
  chinese: 'zh',
  'simplified chinese': 'zh-hans',
  'traditional chinese': 'zh-hant',
  korean: 'ko',
  ko: 'ko',
  russian: 'ru',
  ru: 'ru',
  spanish: 'es',
  es: 'es',
  french: 'fr',
  fr: 'fr',
  german: 'de',
  de: 'de'
}

export interface WeightedSignal {
  key: string
  label: string
  weight: number
}

export interface LibraryTasteProfile {
  hasSignals: boolean
  gameCount: number
  tagWeights: Map<string, WeightedSignal>
  topTags: WeightedSignal[]
  developerWeights: Map<string, WeightedSignal>
  topDevelopers: WeightedSignal[]
  languageWeights: Map<string, number>
  ownedVndbIds: Set<string>
  ownedTitles: Set<string>
  signature: string
}

export interface RecommendationCandidate {
  id: string
  title: string
  originalTitle: string | null
  developer: string | null
  releaseDate: string | null
  coverUrl: string | null
  coverSafe: boolean
  bannerUrl: string | null
  description: string | null
  rating: number | null
  votecount: number
  contentRating: ContentRating
  languages: string[]
  tags: Array<{ name: string; rating: number; category: string }>
}

export interface RankedRecommendation {
  candidate: RecommendationCandidate
  score: number
  matchPercent: number
  matchReason: string
  matchTags: string[]
}

export function normalizeComparableTitle(title: string): string {
  return title
    .toLowerCase()
    .replace(/[\s\-_:;,.!?'"()[\]~]/g, '')
    .trim()
}

function normalizeLanguageCode(raw: string): string | null {
  const key = raw.trim().toLowerCase()
  if (!key) return null
  return LANGUAGE_TO_CODE[key] ?? (key.length <= 5 ? key : null)
}

/**
 * Analyzes the user's non-sample local library to build a weighted preference profile
 * across genres, story tags, developers, and reading languages.
 * Favorites, longer playtime, and recently played titles carry stronger weight.
 */
export function buildLibraryTasteProfile(
  entries: readonly GameEntry[],
  nowMs = Date.now()
): LibraryTasteProfile {
  const tagWeights = new Map<string, WeightedSignal>()
  const developerWeights = new Map<string, WeightedSignal>()
  const languageWeights = new Map<string, number>()
  const ownedVndbIds = new Set<string>()
  const ownedTitles = new Set<string>()

  let gameCount = 0

  for (const entry of entries) {
    if (entry.isSample) continue
    gameCount += 1

    if (entry.provider.source?.provider === 'vndb' && entry.provider.source.externalId) {
      ownedVndbIds.add(entry.provider.source.externalId.toLowerCase())
    }
    const userTitle = entry.user.title?.trim()
    const providerTitle = entry.provider.title?.trim()
    if (userTitle) ownedTitles.add(normalizeComparableTitle(userTitle))
    if (providerTitle) ownedTitles.add(normalizeComparableTitle(providerTitle))

    // Engagement weight: favorites + log playtime + recency boost
    let weight = 1.0
    if (entry.favorite) weight += 3.2
    if (entry.playtimeMinutes > 0) {
      weight += Math.min(4.0, Math.log1p(entry.playtimeMinutes / 30))
    }
    if (entry.lastPlayedAt) {
      const playedMs = Date.parse(entry.lastPlayedAt)
      if (!Number.isNaN(playedMs)) {
        const daysAgo = Math.max(0, (nowMs - playedMs) / (24 * 60 * 60_000))
        if (daysAgo <= 14) weight += 1.4
        else if (daysAgo <= 60) weight += 0.7
      }
    }

    // Collect genres & story tags (deduplicated per game so a single game doesn't double-count)
    const seenTags = new Set<string>()
    const rawTags = [
      ...(entry.provider.genres ?? []),
      ...(entry.provider.tags ?? [])
    ]
    for (const raw of rawTags) {
      const label = raw.trim()
      const key = label.toLowerCase()
      if (!key || key.length < 2 || NOISE_TAGS.has(key) || seenTags.has(key)) continue
      seenTags.add(key)
      const prev = tagWeights.get(key)
      if (prev) {
        prev.weight += weight
      } else {
        tagWeights.set(key, { key, label, weight })
      }
    }

    // Developer / studio affinity
    const devLabel = (entry.user.developer ?? entry.provider.developer ?? '').trim()
    if (devLabel) {
      const devKey = devLabel.toLowerCase()
      const prev = developerWeights.get(devKey)
      if (prev) {
        prev.weight += weight
      } else {
        developerWeights.set(devKey, { key: devKey, label: devLabel, weight })
      }
    }

    // Preferred languages
    const langs = entry.provider.languages ?? []
    for (const lang of langs) {
      const code = normalizeLanguageCode(lang)
      if (!code) continue
      languageWeights.set(code, (languageWeights.get(code) ?? 0) + weight)
    }
  }

  const topTags = Array.from(tagWeights.values())
    .sort((a, b) => b.weight - a.weight)
    .slice(0, 12)

  const topDevelopers = Array.from(developerWeights.values())
    .sort((a, b) => b.weight - a.weight)
    .slice(0, 6)

  const hasSignals = topTags.length > 0 || topDevelopers.length > 0

  const signature = createHash('sha256')
    .update(
      JSON.stringify({
        gameCount,
        ownedCount: ownedVndbIds.size,
        tags: topTags.slice(0, 8).map((t) => `${t.key}:${Math.round(t.weight)}`),
        devs: topDevelopers.slice(0, 4).map((d) => `${d.key}:${Math.round(d.weight)}`)
      })
    )
    .digest('hex')
    .slice(0, 16)

  return {
    hasSignals,
    gameCount,
    tagWeights,
    topTags,
    developerWeights,
    topDevelopers,
    languageWeights,
    ownedVndbIds,
    ownedTitles,
    signature
  }
}

/**
 * Scores and ranks unowned visual novel candidates against the user's library taste profile,
 * enforcing studio diversity and favoring titles with widescreen CG banner artwork.
 */
export function rankRecommendations(
  candidates: readonly RecommendationCandidate[],
  profile: LibraryTasteProfile,
  limit = 5
): RankedRecommendation[] {
  const maxTagWeight = profile.topTags[0]?.weight ?? 1
  const maxDevWeight = profile.topDevelopers[0]?.weight ?? 1
  const topLangTotal = Array.from(profile.languageWeights.values()).reduce((a, b) => a + b, 0)

  const scored: RankedRecommendation[] = []

  for (const candidate of candidates) {
    if (profile.ownedVndbIds.has(candidate.id.toLowerCase())) continue
    if (profile.ownedTitles.has(normalizeComparableTitle(candidate.title))) continue

    // 1. Tag & story similarity (0–56 pts)
    const matchedTagEntries: Array<{ label: string; strength: number }> = []
    let rawTagScore = 0
    for (const tag of candidate.tags) {
      const key = tag.name.trim().toLowerCase()
      const userSignal = profile.tagWeights.get(key)
      if (!userSignal) continue
      const normalizedUser = userSignal.weight / maxTagWeight
      const tagRelevance = Math.min(1, Math.max(0.4, tag.rating / 3))
      const strength = normalizedUser * tagRelevance
      rawTagScore += strength
      matchedTagEntries.push({ label: userSignal.label, strength })
    }
    matchedTagEntries.sort((a, b) => b.strength - a.strength)
    const tagScore = profile.hasSignals ? Math.min(56, (1 - Math.exp(-rawTagScore * 0.7)) * 60) : 0

    // 2. Developer affinity (0–20 pts)
    const devKey = candidate.developer?.trim().toLowerCase() ?? ''
    const devSignal = devKey ? profile.developerWeights.get(devKey) : undefined
    const devScore = devSignal ? Math.min(20, 10 + (devSignal.weight / maxDevWeight) * 10) : 0

    // 3. Language preference (0–8 pts)
    let langScore = 0
    if (topLangTotal > 0 && candidate.languages.length > 0) {
      let bestLangRatio = 0
      for (const lang of candidate.languages) {
        const w = profile.languageWeights.get(lang.toLowerCase()) ?? 0
        bestLangRatio = Math.max(bestLangRatio, w / topLangTotal)
      }
      langScore = Math.min(8, bestLangRatio * 10)
    }

    // 4. Quality + widescreen banner suitability (0–16 pts)
    const qualityScore = candidate.rating !== null ? Math.min(11, (candidate.rating / 100) * 11) : 6
    const bannerBonus = candidate.bannerUrl ? 5 : 0

    const totalScore = tagScore + devScore + langScore + qualityScore + bannerBonus
    const matchTags = matchedTagEntries.slice(0, 3).map((m) => m.label)

    let matchReason: string
    if (devSignal && matchTags.length >= 2) {
      matchReason = `From ${devSignal.label} · Matches your love for ${matchTags[0]} & ${matchTags[1]}`
    } else if (devSignal && matchTags.length === 1) {
      matchReason = `From ${devSignal.label} · Matches your taste in ${matchTags[0]}`
    } else if (devSignal) {
      matchReason = `From ${devSignal.label}, a studio in your library`
    } else if (matchTags.length >= 2) {
      matchReason = `Because you enjoy ${matchTags[0]} & ${matchTags[1]}`
    } else if (matchTags.length === 1) {
      matchReason = `Matches your library's interest in ${matchTags[0]}`
    } else {
      matchReason = 'Top Rated Visual Novel Spotlight'
    }

    const matchPercent = profile.hasSignals
      ? Math.min(99, Math.max(68, Math.round(52 + totalScore * 0.48)))
      : candidate.rating ?? 85

    scored.push({
      candidate,
      score: totalScore,
      matchPercent,
      matchReason,
      matchTags
    })
  }

  scored.sort((a, b) => b.score - a.score)

  // Enforce studio diversity so the hero carousel showcases varied developers
  const picked: RankedRecommendation[] = []
  const usedDevs = new Set<string>()
  const overflow: RankedRecommendation[] = []

  for (const item of scored) {
    const devKey = item.candidate.developer?.trim().toLowerCase() ?? ''
    if (devKey && usedDevs.has(devKey)) {
      overflow.push(item)
      continue
    }
    if (devKey) usedDevs.add(devKey)
    picked.push(item)
    if (picked.length >= limit) break
  }

  for (const item of overflow) {
    if (picked.length >= limit) break
    picked.push(item)
  }

  return picked
}
