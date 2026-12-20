/**
 * Personal Vault — Watch Them Grow Milestone Selector (Stage 7)
 *
 * Pure, deterministic, explainable selector that chooses representative photos
 * across an individual's dated timeline while suppressing exact duplicates,
 * rapid bursts, and near-duplicate shots. Never deletes or modifies library items.
 */

import { computeHammingDistance } from '../similarity/fingerprint'
import type {
  LifeStoryPhotoDto,
  MilestoneSlotDto
} from '../../../shared/validation/people-ipc-schemas'

export interface MilestoneCandidate {
  readonly photo: LifeStoryPhotoDto
  readonly contentSha256: string | null
  readonly perceptualHash: string | null
  readonly captureEpochMs: number | null
}

export interface MilestoneOverrideRecord {
  readonly slotKey: string
  readonly fileLocationId: number
  readonly overrideKind: 'selected' | 'excluded'
}

export interface SelectMilestonesInput {
  readonly candidates: readonly MilestoneCandidate[]
  readonly overrides: readonly MilestoneOverrideRecord[]
  readonly hasBirthday: boolean
  readonly maxAlternatives?: number
}

const BURST_WINDOW_MS = 2 * 60 * 60 * 1000 // 2 hours
const NEAR_DUPLICATE_HAMMING = 10
const MONTH_NAMES = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec'
]

function parseIsoDayMs(iso: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return null
  const ms = Date.parse(`${iso}T00:00:00Z`)
  return Number.isFinite(ms) ? ms : null
}

function getSlotForCandidate(
  c: MilestoneCandidate,
  spanMonths: number,
  hasBirthday: boolean
): { key: string; label: string; sortKey: string } {
  const date = c.photo.captureDate!
  const year = date.slice(0, 4)
  const monthIdx = Math.max(0, Math.min(11, Number(date.slice(5, 7)) - 1))
  const monthNum = date.slice(5, 7)

  const useMonthly =
    spanMonths <= 18 ||
    (hasBirthday && c.photo.ageMonths !== null && c.photo.ageMonths >= 0 && c.photo.ageMonths < 12)
  if (useMonthly) {
    return {
      key: `m-${year}-${monthNum}`,
      label: c.photo.ageLabel
        ? `${MONTH_NAMES[monthIdx]} ${year} (${c.photo.ageLabel})`
        : `${MONTH_NAMES[monthIdx]} ${year}`,
      sortKey: `${year}-${monthNum}`
    }
  }

  if (spanMonths <= 60) {
    const q = Math.floor(monthIdx / 3) + 1
    return {
      key: `q-${year}-Q${q}`,
      label: c.photo.ageLabel ? `Q${q} ${year} (${c.photo.ageLabel})` : `Q${q} ${year}`,
      sortKey: `${year}-${String(q * 3 - 2).padStart(2, '0')}`
    }
  }

  return {
    key: `y-${year}`,
    label: c.photo.ageLabel ? `${year} (${c.photo.ageLabel})` : year,
    sortKey: `${year}-01`
  }
}

export function scoreMilestoneCandidate(c: MilestoneCandidate): {
  score: number
  reasons: string[]
} {
  const p = c.photo
  let score = 0
  const reasons: string[] = []

  if (p.isFavorite) {
    score += 0.3
    reasons.push('Favorite')
  }
  if (p.flag === 'pick') {
    score += 0.15
    reasons.push('Picked')
  } else if (p.flag === 'reject') {
    score -= 0.5
  }
  if (p.rating !== null && p.rating > 0) {
    score += 0.03 * p.rating
    if (p.rating >= 4) reasons.push(`${p.rating}-star rating`)
  }
  if (p.assignmentState === 'confirmed') {
    score += 0.12
    reasons.push('Confirmed match')
  }
  if (p.qualityScore !== null && Number.isFinite(p.qualityScore)) {
    const q = Math.max(0, Math.min(1, p.qualityScore))
    score += 0.2 * q
    if (q >= 0.72) reasons.push('Clear view')
  }
  if (p.detectionConfidence !== null && Number.isFinite(p.detectionConfidence)) {
    score += 0.1 * Math.max(0, Math.min(1, p.detectionConfidence))
  }
  const bboxArea = Math.max(0, p.bbox.w * p.bbox.h)
  if (bboxArea > 0) {
    // Sweet spot: clear prominent subject without filling 100% of frame edge-to-edge
    const sizeScore =
      bboxArea >= 0.04 && bboxArea <= 0.65 ? 1 : bboxArea < 0.04 ? bboxArea / 0.04 : 0.75
    score += 0.1 * sizeScore
  }
  if (p.displayWidthPx && p.displayHeightPx) {
    const mp = (p.displayWidthPx * p.displayHeightPx) / 1_000_000
    const resScore = Math.max(0, Math.min(1, mp / 12))
    score += 0.08 * resScore
    if (mp >= 4) reasons.push('High resolution')
  }
  if (p.dateSource === 'exif' || p.dateSource === 'user_exact') {
    score += 0.05
  }

  return { score, reasons }
}

function isNearDuplicate(a: MilestoneCandidate, b: MilestoneCandidate): boolean {
  if (a.contentSha256 && b.contentSha256 && a.contentSha256 === b.contentSha256) {
    return true
  }
  if (a.perceptualHash && b.perceptualHash) {
    const dist = computeHammingDistance(a.perceptualHash, b.perceptualHash)
    if (dist !== null && dist <= NEAR_DUPLICATE_HAMMING) {
      return true
    }
  }
  if (a.captureEpochMs !== null && b.captureEpochMs !== null) {
    if (Math.abs(a.captureEpochMs - b.captureEpochMs) <= BURST_WINDOW_MS) {
      return true
    }
  }
  return false
}

export function selectWatchThemGrowMilestones(input: SelectMilestonesInput): MilestoneSlotDto[] {
  const maxAlternatives = input.maxAlternatives ?? 6
  const excludedFileIds = new Set(
    input.overrides.filter((o) => o.overrideKind === 'excluded').map((o) => o.fileLocationId)
  )
  const selectedBySlot = new Map<string, number>()
  for (const o of input.overrides) {
    if (o.overrideKind === 'selected') {
      selectedBySlot.set(o.slotKey, o.fileLocationId)
    }
  }

  // Only consider reliably dated non-rejected photos that aren't excluded
  const eligible = input.candidates.filter(
    (c) =>
      c.photo.captureDate !== null &&
      c.photo.dateSource !== 'unreliable_exif' &&
      c.photo.dateSource !== 'unknown' &&
      c.photo.flag !== 'reject' &&
      !excludedFileIds.has(c.photo.fileLocationId)
  )
  if (eligible.length === 0) return []

  const timestamps = eligible
    .map((c) => parseIsoDayMs(c.photo.captureDate!))
    .filter((t): t is number => t !== null)
  const minMs = Math.min(...timestamps)
  const maxMs = Math.max(...timestamps)
  const spanMonths = Math.max(1, (maxMs - minMs) / (1000 * 60 * 60 * 24 * 30.4375))

  // Group into adaptive chronological slots
  const buckets = new Map<
    string,
    { key: string; label: string; sortKey: string; items: MilestoneCandidate[] }
  >()
  for (const c of eligible) {
    const slot = getSlotForCandidate(c, spanMonths, input.hasBirthday)
    const bucket = buckets.get(slot.key) ?? { ...slot, items: [] }
    bucket.items.push(c)
    buckets.set(slot.key, bucket)
  }

  const orderedBuckets = Array.from(buckets.values()).sort((a, b) =>
    a.sortKey.localeCompare(b.sortKey)
  )

  const chosenAcrossSlots: MilestoneCandidate[] = []
  const slots: MilestoneSlotDto[] = []

  for (const bucket of orderedBuckets) {
    const scored = bucket.items
      .map((c) => ({ c, ...scoreMilestoneCandidate(c) }))
      .sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score
        const da = a.c.photo.captureDate ?? ''
        const db = b.c.photo.captureDate ?? ''
        if (da !== db) return da.localeCompare(db)
        return a.c.photo.fileLocationId - b.c.photo.fileLocationId
      })

    const manualFileId = selectedBySlot.get(bucket.key)
    const manualPick =
      manualFileId !== undefined
        ? scored.find((s) => s.c.photo.fileLocationId === manualFileId)
        : undefined

    let winner = manualPick
    let isManualOverride = Boolean(manualPick)
    if (!winner) {
      // Prefer candidate that isn't a near-duplicate / burst of an already chosen milestone
      winner =
        scored.find((s) => !chosenAcrossSlots.some((prev) => isNearDuplicate(prev, s.c))) ??
        scored[0]!
      isManualOverride = false
    }

    chosenAcrossSlots.push(winner.c)

    const reason = isManualOverride
      ? 'Chosen by you'
      : winner.reasons.length > 0
        ? winner.reasons.slice(0, 2).join(' · ')
        : 'Best available photo from this period'

    const alternatives = scored
      .filter((s) => s.c.photo.fileLocationId !== winner!.c.photo.fileLocationId)
      .slice(0, maxAlternatives)
      .map((s) => s.c.photo)

    slots.push({
      slotKey: bucket.key,
      slotLabel: bucket.label,
      selected: winner.c.photo,
      selectionReason: reason,
      isManualOverride,
      candidateCount: scored.length,
      alternatives
    })
  }

  return slots
}
