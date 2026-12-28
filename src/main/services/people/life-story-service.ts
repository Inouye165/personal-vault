/**
 * Personal Vault — Life Story Timeline Service (Stage 7)
 *
 * Builds chronological Life Story views, Watch Them Grow milestones,
 * Then & Now comparisons, timeline gaps, and persistent preferences/overrides.
 * Strictly separates unknown/unreliable-date photos from dated timelines and
 * never fabricates dates from filesystem timestamps.
 */

import type { DatabaseSync } from 'node:sqlite'
import type {
  BirthdaySpec,
  LifeStoryGapDto,
  LifeStoryGroupDto,
  LifeStoryGrouping,
  LifeStoryPhotoDto,
  LifeStoryPreferencesDto,
  PeopleGetLifeStoryRequest,
  PeopleGetLifeStoryResponse,
  PeopleSetMilestoneOverrideRequest,
  PeopleUpdateLifeStoryPrefsRequest
} from '../../../shared/validation/people-ipc-schemas'
import { computeBirthdayWindow, MS_PER_DAY } from './math'
import { CURRENT_IDENTITY_OBSERVATION_O_SQL } from './identity-observation-policy'
import { getRecognitionCoverageNotice } from './subject-search'
import {
  selectWatchThemGrowMilestones,
  type MilestoneCandidate,
  type MilestoneOverrideRecord
} from './milestone-selector'

const DEFAULT_PREFS: LifeStoryPreferencesDto = {
  viewMode: 'timeline',
  grouping: 'earliest',
  confirmedOnly: false,
  dateFrom: null,
  dateTo: null,
  ageMinMonths: null,
  ageMaxMonths: null,
  slideshowIntervalMs: 4000,
  slideshowRepeat: false,
  slideshowShowCaptions: true
}

const MONTH_LABELS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December'
]

function parseIsoMs(iso: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return null
  const ms = Date.parse(`${iso}T00:00:00Z`)
  return Number.isFinite(ms) ? ms : null
}

function formatAgeLabel(ageDays: number, isApproximate: boolean): string {
  const prefix = isApproximate ? 'About ' : ''
  if (ageDays < 0) {
    return 'Before recorded birthday'
  }
  if (ageDays < 14) {
    return ageDays === 0 ? 'Day 1' : isApproximate ? 'About a newborn' : 'Newborn'
  }
  if (ageDays < 60) {
    const weeks = Math.round(ageDays / 7)
    return `${prefix}${weeks} week${weeks === 1 ? '' : 's'} old`
  }
  const ageMonths = ageDays / 30.4375
  const roundedMonths = Math.max(1, Math.round(ageMonths))
  if (roundedMonths < 24) {
    return `${prefix}${roundedMonths} month${roundedMonths === 1 ? '' : 's'} old`
  }
  const years = Math.max(2, Math.floor((ageDays + 2) / 365.2425))
  return `${prefix}${years} year${years === 1 ? '' : 's'} old`
}

function computeLifeStage(
  kind: 'person' | 'pet',
  species: string,
  ageMonths: number | null
): string | null {
  if (ageMonths === null || !Number.isFinite(ageMonths)) return null
  if (ageMonths < 0) return 'Before recorded birthday'
  const years = ageMonths / 12
  if (kind === 'pet') {
    const sp = species.toLowerCase()
    if (sp === 'dog') {
      if (years < 1) return 'Puppy'
      if (years < 3) return 'Young adult'
      if (years < 8) return 'Adult'
      return 'Senior'
    }
    if (sp === 'cat') {
      if (years < 1) return 'Kitten'
      if (years < 3) return 'Young cat'
      if (years < 10) return 'Adult'
      return 'Senior'
    }
    if (years < 1) return 'Young'
    if (years < 6) return 'Adult'
    return 'Senior'
  }
  if (years < 1) return 'Baby'
  if (years < 3) return 'Toddler'
  if (years < 6) return 'Early childhood'
  if (years < 13) return 'Childhood'
  if (years < 18) return 'Teenager'
  if (years < 30) return 'Young adult'
  if (years < 60) return 'Adult'
  return 'Older adult'
}

function formatSpanLabel(fromIso: string, toIso: string): string | null {
  const fromMs = parseIsoMs(fromIso)
  const toMs = parseIsoMs(toIso)
  if (fromMs === null || toMs === null || toMs < fromMs) return null
  const totalDays = Math.round((toMs - fromMs) / MS_PER_DAY)
  if (totalDays === 0) return 'Same day'
  if (totalDays < 30) return `${totalDays} day${totalDays === 1 ? '' : 's'} apart`
  const years = Math.floor(totalDays / 365.2425)
  const remMonths = Math.round((totalDays - years * 365.2425) / 30.4375)
  if (years === 0) {
    const m = Math.max(1, remMonths)
    return `${m} month${m === 1 ? '' : 's'} apart`
  }
  if (remMonths === 0 || remMonths === 12) {
    const y = remMonths === 12 ? years + 1 : years
    return `${y} year${y === 1 ? '' : 's'} apart`
  }
  return `${years} year${years === 1 ? '' : 's'}, ${remMonths} month${remMonths === 1 ? '' : 's'} apart`
}

function buildGroups(
  datedPhotos: readonly LifeStoryPhotoDto[],
  grouping: LifeStoryGrouping
): LifeStoryGroupDto[] {
  if (datedPhotos.length === 0) return []
  if (grouping === 'earliest' || grouping === 'latest') {
    const sorted = grouping === 'earliest' ? [...datedPhotos] : [...datedPhotos].reverse()
    return [
      {
        key: grouping,
        label: grouping === 'earliest' ? 'Earliest to latest' : 'Latest to earliest',
        photos: sorted
      }
    ]
  }

  const buckets = new Map<string, LifeStoryGroupDto>()
  for (const photo of datedPhotos) {
    let key: string
    let label: string
    if (grouping === 'year') {
      key = photo.captureDate!.slice(0, 4)
      label = key
    } else if (grouping === 'month') {
      const ym = photo.captureDate!.slice(0, 7)
      const year = ym.slice(0, 4)
      const monthIdx = Math.max(0, Math.min(11, Number(ym.slice(5, 7)) - 1))
      key = ym
      label = `${MONTH_LABELS[monthIdx]} ${year}`
    } else if (grouping === 'age') {
      if (photo.ageMonths === null) {
        key = 'age-unknown'
        label = 'Age unknown'
      } else if (photo.ageMonths < 0) {
        key = 'age-pre'
        label = 'Before recorded birthday'
      } else if (photo.ageMonths < 12) {
        key = 'age-0-1y'
        label = 'Under 1 year old'
      } else {
        const y = Math.floor(photo.ageMonths / 12)
        key = `age-${String(y).padStart(3, '0')}y`
        label = `${y} year${y === 1 ? '' : 's'} old`
      }
    } else {
      // life_stage
      label = photo.lifeStage ?? 'Age unknown'
      key = `stage-${label.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`
    }
    const existing = buckets.get(key)
    if (existing) {
      existing.photos.push(photo)
    } else {
      buckets.set(key, { key, label, photos: [photo] })
    }
  }
  return Array.from(buckets.values())
}

function detectTimelineGaps(datedPhotos: readonly LifeStoryPhotoDto[]): LifeStoryGapDto[] {
  if (datedPhotos.length < 2) return []
  const gaps: LifeStoryGapDto[] = []
  for (let i = 1; i < datedPhotos.length; i++) {
    const prev = datedPhotos[i - 1]!.captureDate!
    const curr = datedPhotos[i]!.captureDate!
    const pMs = parseIsoMs(prev)
    const cMs = parseIsoMs(curr)
    if (pMs === null || cMs === null) continue
    const days = Math.round((cMs - pMs) / MS_PER_DAY)
    if (days >= 90) {
      const span = formatSpanLabel(prev, curr) ?? `${days} days apart`
      gaps.push({
        fromDate: prev,
        toDate: curr,
        daysApart: days,
        label: `No dated photos between ${prev} and ${curr} (${span})`
      })
    }
  }
  return gaps
}

export class LifeStoryService {
  constructor(private readonly getDb: () => DatabaseSync) {}

  public getPreferences(identityId: string): LifeStoryPreferencesDto {
    const db = this.getDb()
    const row = db
      .prepare('SELECT * FROM identity_life_story_preferences WHERE identity_id = ?;')
      .get(identityId) as Record<string, unknown> | undefined
    if (!row) return { ...DEFAULT_PREFS }
    return {
      viewMode: (row.view_mode as LifeStoryPreferencesDto['viewMode']) ?? 'timeline',
      grouping: (row.grouping as LifeStoryPreferencesDto['grouping']) ?? 'earliest',
      confirmedOnly: Number(row.confirmed_only ?? 0) === 1,
      dateFrom: (row.date_from as string | null) ?? null,
      dateTo: (row.date_to as string | null) ?? null,
      ageMinMonths:
        row.age_min_months !== null && row.age_min_months !== undefined
          ? Number(row.age_min_months)
          : null,
      ageMaxMonths:
        row.age_max_months !== null && row.age_max_months !== undefined
          ? Number(row.age_max_months)
          : null,
      slideshowIntervalMs: Number(row.slideshow_interval_ms ?? 4000),
      slideshowRepeat: Number(row.slideshow_repeat ?? 0) === 1,
      slideshowShowCaptions: Number(row.slideshow_show_captions ?? 1) === 1
    }
  }

  public updatePreferences(req: PeopleUpdateLifeStoryPrefsRequest): LifeStoryPreferencesDto {
    const db = this.getDb()
    const current = this.getPreferences(req.identityId)
    const next: LifeStoryPreferencesDto = {
      viewMode: req.viewMode ?? current.viewMode,
      grouping: req.grouping ?? current.grouping,
      confirmedOnly: req.confirmedOnly ?? current.confirmedOnly,
      dateFrom: req.dateFrom !== undefined ? req.dateFrom : current.dateFrom,
      dateTo: req.dateTo !== undefined ? req.dateTo : current.dateTo,
      ageMinMonths: req.ageMinMonths !== undefined ? req.ageMinMonths : current.ageMinMonths,
      ageMaxMonths: req.ageMaxMonths !== undefined ? req.ageMaxMonths : current.ageMaxMonths,
      slideshowIntervalMs: req.slideshowIntervalMs ?? current.slideshowIntervalMs,
      slideshowRepeat: req.slideshowRepeat ?? current.slideshowRepeat,
      slideshowShowCaptions: req.slideshowShowCaptions ?? current.slideshowShowCaptions
    }
    db.prepare(
      `INSERT INTO identity_life_story_preferences (
        identity_id, view_mode, grouping, confirmed_only,
        date_from, date_to, age_min_months, age_max_months,
        slideshow_interval_ms, slideshow_repeat, slideshow_show_captions, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(identity_id) DO UPDATE SET
        view_mode = excluded.view_mode,
        grouping = excluded.grouping,
        confirmed_only = excluded.confirmed_only,
        date_from = excluded.date_from,
        date_to = excluded.date_to,
        age_min_months = excluded.age_min_months,
        age_max_months = excluded.age_max_months,
        slideshow_interval_ms = excluded.slideshow_interval_ms,
        slideshow_repeat = excluded.slideshow_repeat,
        slideshow_show_captions = excluded.slideshow_show_captions,
        updated_at_ms = excluded.updated_at_ms;`
    ).run(
      req.identityId,
      next.viewMode,
      next.grouping,
      next.confirmedOnly ? 1 : 0,
      next.dateFrom,
      next.dateTo,
      next.ageMinMonths,
      next.ageMaxMonths,
      next.slideshowIntervalMs,
      next.slideshowRepeat ? 1 : 0,
      next.slideshowShowCaptions ? 1 : 0,
      Date.now()
    )
    return next
  }

  public setMilestoneOverride(req: PeopleSetMilestoneOverrideRequest): void {
    const db = this.getDb()
    const now = Date.now()
    if (req.action === 'restore_all') {
      db.prepare('DELETE FROM identity_milestone_overrides WHERE identity_id = ?;').run(
        req.identityId
      )
      return
    }
    if (req.action === 'restore_slot') {
      if (!req.slotKey) throw new Error('slotKey is required for restore_slot')
      db.prepare(
        'DELETE FROM identity_milestone_overrides WHERE identity_id = ? AND slot_key = ?;'
      ).run(req.identityId, req.slotKey)
      return
    }
    if (!req.slotKey || !req.fileLocationId) {
      throw new Error('slotKey and fileLocationId are required')
    }
    if (req.action === 'select') {
      // Replace any previous manual selection for this slot, and un-exclude the chosen file
      db.prepare(
        "DELETE FROM identity_milestone_overrides WHERE identity_id = ? AND slot_key = ? AND override_kind = 'selected';"
      ).run(req.identityId, req.slotKey)
      db.prepare(
        "DELETE FROM identity_milestone_overrides WHERE identity_id = ? AND file_location_id = ? AND override_kind = 'excluded';"
      ).run(req.identityId, req.fileLocationId)
      db.prepare(
        `INSERT OR REPLACE INTO identity_milestone_overrides (
          identity_id, slot_key, file_location_id, override_kind, created_at_ms, updated_at_ms
        ) VALUES (?, ?, ?, 'selected', ?, ?);`
      ).run(req.identityId, req.slotKey, req.fileLocationId, now, now)
      return
    }
    // exclude
    db.prepare(
      `INSERT OR REPLACE INTO identity_milestone_overrides (
        identity_id, slot_key, file_location_id, override_kind, created_at_ms, updated_at_ms
      ) VALUES (?, ?, ?, 'excluded', ?, ?);`
    ).run(req.identityId, req.slotKey, req.fileLocationId, now, now)
  }

  public getLifeStory(req: PeopleGetLifeStoryRequest): PeopleGetLifeStoryResponse | null {
    const db = this.getDb()
    const idRow = db
      .prepare(
        `SELECT id, display_name, kind, species, birth_precision, birth_date_iso, birth_year, birth_window_days
         FROM identities
         WHERE id = ? AND merged_into_identity_id IS NULL;`
      )
      .get(req.identityId) as
      | {
          id: string
          display_name: string | null
          kind: 'person' | 'pet'
          species: string
          birth_precision: 'exact' | 'approximate' | 'year' | 'unknown'
          birth_date_iso: string | null
          birth_year: number | null
          birth_window_days: number | null
        }
      | undefined
    if (!idRow) return null

    const birthday: BirthdaySpec = {
      precision: idRow.birth_precision,
      isoDate: idRow.birth_date_iso,
      year: idRow.birth_year,
      windowDays: idRow.birth_window_days
    }
    const birthWindow = computeBirthdayWindow(birthday)
    const birthMidMs = birthWindow ? (birthWindow.minMs + birthWindow.maxMs) / 2 : null
    const prefs = this.getPreferences(req.identityId)

    const confirmedOnly = req.confirmedOnly ?? prefs.confirmedOnly
    const grouping = req.grouping ?? prefs.grouping
    const dateFrom = req.dateFrom !== undefined ? req.dateFrom : prefs.dateFrom
    const dateTo = req.dateTo !== undefined ? req.dateTo : prefs.dateTo
    const ageMinMonths = req.ageMinMonths !== undefined ? req.ageMinMonths : prefs.ageMinMonths
    const ageMaxMonths = req.ageMaxMonths !== undefined ? req.ageMaxMonths : prefs.ageMaxMonths

    const stateClause = confirmedOnly
      ? "o.assignment_state = 'confirmed'"
      : "o.assignment_state IN ('confirmed', 'auto_matched')"

    const rows = db
      .prepare(
        `SELECT
           o.id AS observation_id,
           o.file_location_id,
           f.file_name,
           f.original_path,
           f.media_kind,
           d.byte_size,
           d.filesystem_mtime_ms,
           h.sha256 AS content_sha256,
           o.bbox_x, o.bbox_y, o.bbox_w, o.bbox_h,
           o.assignment_state,
           o.quality_score,
           o.detection_confidence,
           COALESCE(pf.is_favorite, 0) AS is_favorite,
           pa.rating AS rating,
           COALESCE(pa.flag, 'none') AS flag,
           uda.date_precision AS user_date_precision,
           uda.date_from AS user_date_from,
           uda.display_label AS user_display_label,
           tm.capture_calendar_date AS exif_date,
           tm.capture_utc_epoch_ms AS exif_epoch_ms,
           tm.display_width_px,
           tm.display_height_px,
           ph.fingerprint AS perceptual_hash
         FROM identity_observations o
         JOIN file_locations f ON f.id = o.file_location_id
         JOIN discovery_observations d ON d.file_location_id = f.id AND d.is_current = 1
         LEFT JOIN hash_observations h ON h.discovery_observation_id = d.id AND h.is_active = 1
         LEFT JOIN photo_user_date_annotations uda ON uda.file_location_id = f.id
         LEFT JOIN photo_technical_metadata tm ON tm.id = (
           SELECT t.id FROM photo_technical_metadata t
           WHERE t.file_location_id = f.id AND t.is_current = 1
           ORDER BY t.parser_recipe_version DESC, t.id DESC LIMIT 1
         )
         LEFT JOIN photo_favorites pf ON pf.file_location_id = f.id AND pf.is_current = 1
         LEFT JOIN photo_annotations pa ON pa.file_location_id = f.id AND pa.is_current = 1
         LEFT JOIN photo_perceptual_hashes ph ON ph.file_location_id = f.id AND ph.is_current = 1
         WHERE o.identity_id = ?
           AND o.is_active = 1
           AND ${CURRENT_IDENTITY_OBSERVATION_O_SQL}
           AND ${stateClause}
         ORDER BY f.id ASC, CASE WHEN o.assignment_state = 'confirmed' THEN 0 ELSE 1 END, COALESCE(o.quality_score, 0) DESC;`
      )
      .all(req.identityId) as Array<Record<string, unknown>>

    // Deduplicate to one best observation per file_location_id
    const seenFileIds = new Set<number>()
    const datedCandidates: MilestoneCandidate[] = []
    const unknownDatePhotos: LifeStoryPhotoDto[] = []

    for (const r of rows) {
      const fileLocationId = Number(r.file_location_id)
      if (seenFileIds.has(fileLocationId)) continue
      seenFileIds.add(fileLocationId)

      const userPrec = r.user_date_precision as string | null
      const userDateFrom = r.user_date_from as string | null
      const userLabel = r.user_display_label as string | null
      const exifDate = r.exif_date as string | null

      let captureDate: string | null = null
      let captureDateDisplay: string | null = null
      let dateSource: LifeStoryPhotoDto['dateSource'] = 'unknown'

      if (userPrec === 'unreliable_exif') {
        captureDate = null
        captureDateDisplay = userLabel ?? null
        dateSource = 'unreliable_exif'
      } else if (userPrec === 'exact' && userDateFrom) {
        captureDate = userDateFrom
        captureDateDisplay = userLabel ?? userDateFrom
        dateSource = 'user_exact'
      } else if (
        (userPrec === 'month' || userPrec === 'year' || userPrec === 'range') &&
        userDateFrom
      ) {
        captureDate = userDateFrom
        captureDateDisplay = userLabel ?? userDateFrom
        dateSource = 'user_approx'
      } else if (exifDate) {
        captureDate = exifDate
        captureDateDisplay = exifDate
        dateSource = 'exif'
      }

      let ageMonths: number | null = null
      let ageLabel: string | null = null
      let lifeStage: string | null = null

      if (captureDate && birthMidMs !== null) {
        const capMs = parseIsoMs(captureDate)
        if (capMs !== null) {
          const ageDays = Math.round((capMs - birthMidMs) / MS_PER_DAY)
          ageMonths = ageDays / 30.4375
          const approx = Boolean(birthWindow?.isApproximate || dateSource === 'user_approx')
          ageLabel = formatAgeLabel(ageDays, approx)
          lifeStage = computeLifeStage(idRow.kind, idRow.species, ageMonths)
        }
      }

      const photo: LifeStoryPhotoDto = {
        observationId: String(r.observation_id),
        fileLocationId,
        fileName: String(r.file_name),
        originalPath: String(r.original_path),
        mediaKind: r.media_kind === 'video' ? 'video' : 'photo',
        byteSize: Number(r.byte_size ?? 0),
        mtimeMs: r.filesystem_mtime_ms !== null ? Number(r.filesystem_mtime_ms) : null,
        bbox: {
          x: Math.max(0, Math.min(1, Number(r.bbox_x ?? 0))),
          y: Math.max(0, Math.min(1, Number(r.bbox_y ?? 0))),
          w: Math.max(0.001, Math.min(1, Number(r.bbox_w ?? 0.1))),
          h: Math.max(0.001, Math.min(1, Number(r.bbox_h ?? 0.1)))
        },
        assignmentState: r.assignment_state === 'confirmed' ? 'confirmed' : 'auto_matched',
        isFavorite: Number(r.is_favorite ?? 0) === 1,
        rating: r.rating !== null && r.rating !== undefined ? Number(r.rating) : null,
        flag: (r.flag === 'pick' || r.flag === 'reject' ? r.flag : 'none') as
          'none' | 'pick' | 'reject',
        captureDate,
        captureDateDisplay,
        dateSource,
        ageMonths,
        ageLabel,
        lifeStage,
        displayWidthPx:
          r.display_width_px !== null && r.display_width_px !== undefined
            ? Number(r.display_width_px)
            : null,
        displayHeightPx:
          r.display_height_px !== null && r.display_height_px !== undefined
            ? Number(r.display_height_px)
            : null,
        qualityScore:
          r.quality_score !== null && r.quality_score !== undefined
            ? Number(r.quality_score)
            : null,
        detectionConfidence:
          r.detection_confidence !== null && r.detection_confidence !== undefined
            ? Number(r.detection_confidence)
            : null
      }

      if (!captureDate) {
        unknownDatePhotos.push(photo)
        continue
      }

      // Apply optional date / age range filters
      if (dateFrom && captureDate < dateFrom) continue
      if (dateTo && captureDate > dateTo) continue
      if (ageMinMonths !== null && (ageMonths === null || ageMonths < ageMinMonths)) continue
      if (ageMaxMonths !== null && (ageMonths === null || ageMonths > ageMaxMonths)) continue

      datedCandidates.push({
        photo,
        contentSha256: (r.content_sha256 as string | null) ?? null,
        perceptualHash: (r.perceptual_hash as string | null) ?? null,
        captureEpochMs:
          r.exif_epoch_ms !== null && r.exif_epoch_ms !== undefined
            ? Number(r.exif_epoch_ms)
            : parseIsoMs(captureDate)
      })
    }

    datedCandidates.sort((a, b) => {
      const da = a.photo.captureDate!
      const dbDate = b.photo.captureDate!
      if (da !== dbDate) return da.localeCompare(dbDate)
      return a.photo.fileLocationId - b.photo.fileLocationId
    })

    const overrideRows = db
      .prepare(
        'SELECT slot_key, file_location_id, override_kind FROM identity_milestone_overrides WHERE identity_id = ?;'
      )
      .all(req.identityId) as Array<{
      slot_key: string
      file_location_id: number
      override_kind: 'selected' | 'excluded'
    }>
    const overrides: MilestoneOverrideRecord[] = overrideRows.map((o) => ({
      slotKey: o.slot_key,
      fileLocationId: Number(o.file_location_id),
      overrideKind: o.override_kind
    }))

    const datedPhotos = datedCandidates.map((c) => c.photo)
    const groups = buildGroups(datedPhotos, grouping)
    const milestones = selectWatchThemGrowMilestones({
      candidates: datedCandidates,
      overrides,
      hasBirthday: birthMidMs !== null
    })
    const excludedMilestoneFileIds = Array.from(
      new Set(overrides.filter((o) => o.overrideKind === 'excluded').map((o) => o.fileLocationId))
    )
    const gaps = detectTimelineGaps(datedPhotos)
    const thenAndNowDefault =
      datedPhotos.length >= 2
        ? {
            thenPhoto: datedPhotos[0]!,
            nowPhoto: datedPhotos[datedPhotos.length - 1]!,
            spanLabel: formatSpanLabel(
              datedPhotos[0]!.captureDate!,
              datedPhotos[datedPhotos.length - 1]!.captureDate!
            )
          }
        : datedPhotos.length === 1
          ? { thenPhoto: datedPhotos[0]!, nowPhoto: null, spanLabel: null }
          : null

    const coverageNotice = getRecognitionCoverageNotice(db, {
      needsHuman: idRow.kind === 'person',
      needsPet: idRow.kind === 'pet'
    })

    return {
      identityId: idRow.id,
      displayName: idRow.display_name ?? 'Unnamed',
      kind: idRow.kind,
      species: idRow.species,
      birthday,
      preferences: prefs,
      datedPhotos,
      unknownDatePhotos,
      groups,
      milestones,
      excludedMilestoneFileIds,
      gaps,
      thenAndNowDefault,
      coverageNotice
    }
  }
}
