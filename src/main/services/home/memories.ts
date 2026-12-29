import type { SQLInputValue } from 'node:sqlite'
import type { CatalogDatabase } from '../catalog/database'
import type { PhotoItem } from '../../../shared/validation/ipc-schemas'
import { METADATA_PARSER_RECIPE_VERSION } from '../metadata/types'
import {
  currentVirJoinSql,
  currentVmmJoinSql,
  guardedEffectiveDurationMsSql,
  guardedEffectiveDurationSourceSql,
  type VideoDurationSource
} from '../video/video-metadata-policy'
import type {
  HomeGetMemoryPhotosResponse,
  HomeMemoryCardDto,
  HomeMemoryFilterSpec
} from '../../../shared/validation/home-ipc-schemas'

const MONTH_NAMES = [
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
] as const

export const HOME_EFFECTIVE_DATE_EXPR =
  "CASE WHEN uda.date_precision = 'unreliable_exif' THEN uda.date_from ELSE COALESCE(uda.date_from, tm.capture_calendar_date) END"

export function buildHomeTechMetaJoin(alias = 'tm', fileIdExpr = 'f.id'): string {
  return `
    LEFT JOIN photo_technical_metadata ${alias} ON ${alias}.id = (
      SELECT t2.id FROM photo_technical_metadata t2
      WHERE t2.file_location_id = ${fileIdExpr}
        AND t2.is_current = 1
        AND t2.parser_recipe_version = '${METADATA_PARSER_RECIPE_VERSION}'
      ORDER BY t2.id DESC
      LIMIT 1
    )
  `
}

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

function getDateParts(nowMs: number): { year: number; month: number; day: number } {
  const d = new Date(nowMs)
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate()
  }
}

export function loadCatalogPhotoItemsByIds(
  catalog: CatalogDatabase,
  orderedIds: readonly number[]
): PhotoItem[] {
  if (orderedIds.length === 0) return []
  const db = catalog.getRawDb()
  const placeholders = orderedIds.map(() => '?').join(',')
  const rows = db
    .prepare(
      `
      SELECT
        f.id, f.source_id, f.original_path, f.file_name, f.extension,
        f.media_kind,
        vm.container_format as video_container,
        vm.video_codec as video_codec,
        vm.audio_codec as audio_codec,
        ${guardedEffectiveDurationMsSql('vir', 'vm', 'f', 'h')} as video_duration_ms,
        ${guardedEffectiveDurationSourceSql('vir', 'vm', 'f', 'h')} as video_duration_source,
        vm.width_px as video_width_px,
        vm.height_px as video_height_px,
        vm.structure_error as video_structure_error,
        d.id as discovery_observation_id,
        d.byte_size, d.filesystem_birthtime_ms, d.filesystem_mtime_ms, d.inferred_capture_time_ms,
        d.observed_at_ms as first_discovered_at_ms, d.last_seen_at_ms,
        h.sha256 as active_hash,
        h.hashed_at_ms as active_hash_verified_at_ms,
        a.rating as annotation_rating,
        a.flag as annotation_flag,
        COALESCE(pf.is_favorite, 0) as is_favorite,
        a.version as annotation_version
      FROM file_locations f
      JOIN discovery_observations d ON d.file_location_id = f.id AND d.is_current = 1
      LEFT JOIN hash_observations h ON h.discovery_observation_id = d.id AND h.is_active = 1
      ${currentVirJoinSql('vir', 'f', 'h')}
      ${currentVmmJoinSql('vm', 'f', 'h', 'd')}
      LEFT JOIN photo_annotations a ON a.file_location_id = f.id AND a.is_current = 1
        AND (a.discovery_observation_id = d.id OR (a.content_sha256 IS NOT NULL AND h.sha256 IS NOT NULL AND a.content_sha256 = h.sha256))
      LEFT JOIN photo_favorites pf ON pf.file_location_id = f.id AND pf.is_current = 1
        AND (pf.discovery_observation_id = d.id OR (pf.content_sha256 IS NOT NULL AND h.sha256 IS NOT NULL AND pf.content_sha256 = h.sha256))
      WHERE f.id IN (${placeholders}) AND f.category = 'photo';
    `
    )
    .all(...orderedIds) as Array<{
    id: number
    source_id: number
    original_path: string
    file_name: string
    extension: string
    media_kind?: 'photo' | 'video' | 'document'
    video_container?: PhotoItem['videoContainer']
    video_codec?: string | null
    audio_codec?: string | null
    video_duration_ms?: number | null
    video_duration_source?: VideoDurationSource | null
    video_width_px?: number | null
    video_height_px?: number | null
    video_structure_error?: string | null
    discovery_observation_id: number
    byte_size: number
    filesystem_birthtime_ms: number | null
    filesystem_mtime_ms: number | null
    inferred_capture_time_ms: number | null
    first_discovered_at_ms: number
    last_seen_at_ms: number
    active_hash: string | null
    active_hash_verified_at_ms: number | null
    annotation_rating?: number | null
    annotation_flag?: 'none' | 'pick' | 'reject' | null
    is_favorite?: number | null
    annotation_version?: number | null
  }>

  const byId = new Map<number, PhotoItem>()
  for (const row of rows) {
    byId.set(row.id, {
      id: row.id,
      sourceId: row.source_id,
      originalPath: row.original_path,
      fileName: row.file_name,
      extension: row.extension,
      category: 'photo',
      mediaKind: row.media_kind ?? 'photo',
      videoContainer: row.video_container ?? null,
      videoCodec: row.video_codec ?? null,
      audioCodec: row.audio_codec ?? null,
      videoDurationMs: row.video_duration_ms ?? null,
      videoDurationSource:
        row.media_kind === 'video' ? (row.video_duration_source ?? 'unknown') : undefined,
      videoWidthPx: row.video_width_px ?? null,
      videoHeightPx: row.video_height_px ?? null,
      videoStructureError: row.video_structure_error ?? null,
      discoveryObservationId: row.discovery_observation_id,
      byteSize: row.byte_size,
      filesystemBirthtimeMs: row.filesystem_birthtime_ms,
      filesystemMtimeMs: row.filesystem_mtime_ms,
      inferredCaptureTimeMs: row.inferred_capture_time_ms,
      firstDiscoveredAtMs: row.first_discovered_at_ms,
      lastSeenAtMs: row.last_seen_at_ms,
      activeHash: row.active_hash,
      activeHashVerifiedAtMs: row.active_hash_verified_at_ms,
      rating: row.annotation_rating ?? null,
      flag: row.annotation_flag ?? 'none',
      isFavorite: row.is_favorite === 1,
      annotationVersion: row.annotation_version ?? 0
    })
  }

  return orderedIds
    .map((id) => byId.get(id))
    .filter((item): item is PhotoItem => item !== undefined)
}

function buildFilterWhere(filterSpec: HomeMemoryFilterSpec): {
  joinSql: string
  whereSql: string
  params: SQLInputValue[]
  orderSql: string
} {
  const baseJoins = `
    JOIN discovery_observations d ON d.file_location_id = f.id AND d.is_current = 1
    LEFT JOIN hash_observations h ON h.discovery_observation_id = d.id AND h.is_active = 1
    LEFT JOIN photo_user_date_annotations uda ON uda.file_location_id = f.id
    ${buildHomeTechMetaJoin('tm', 'f.id')}
  `
  const effDate = HOME_EFFECTIVE_DATE_EXPR

  switch (filterSpec.kind) {
    case 'exact_year_day': {
      const targetIso = `${filterSpec.year}-${pad2(filterSpec.month)}-${pad2(filterSpec.day)}`
      return {
        joinSql: baseJoins,
        whereSql: `f.category = 'photo' AND (${effDate}) = ?`,
        params: [targetIso],
        orderSql: `COALESCE(tm.capture_utc_epoch_ms, 0) DESC, f.id ASC`
      }
    }
    case 'on_this_day': {
      const mmdd = `${pad2(filterSpec.month)}-${pad2(filterSpec.day)}`
      const conditions = [
        "f.category = 'photo'",
        `(${effDate}) IS NOT NULL`,
        `length(${effDate}) >= 10`,
        `substr(${effDate}, 6, 5) = ?`
      ]
      const params: SQLInputValue[] = [mmdd]
      if (filterSpec.excludeYear !== undefined) {
        conditions.push(`CAST(substr(${effDate}, 1, 4) AS INTEGER) < ?`)
        params.push(filterSpec.excludeYear)
      }
      return {
        joinSql: baseJoins,
        whereSql: conditions.join(' AND '),
        params,
        orderSql: `${effDate} DESC, COALESCE(tm.capture_utc_epoch_ms, 0) DESC, f.id ASC`
      }
    }
    case 'month_previous_years': {
      const mm = pad2(filterSpec.month)
      return {
        joinSql: baseJoins,
        whereSql: `
          f.category = 'photo'
          AND (${effDate}) IS NOT NULL
          AND length(${effDate}) >= 7
          AND substr(${effDate}, 6, 2) = ?
          AND CAST(substr(${effDate}, 1, 4) AS INTEGER) < ?
        `,
        params: [mm, filterSpec.excludeYear],
        orderSql: `${effDate} DESC, COALESCE(tm.capture_utc_epoch_ms, 0) DESC, f.id ASC`
      }
    }
    case 'year_in_photos': {
      const prefix = `${filterSpec.year}-%`
      return {
        joinSql: baseJoins,
        whereSql: `f.category = 'photo' AND (${effDate}) LIKE ?`,
        params: [prefix],
        orderSql: `${effDate} DESC, COALESCE(tm.capture_utc_epoch_ms, 0) DESC, f.id ASC`
      }
    }
    case 'collection': {
      return {
        joinSql: `
          ${baseJoins}
          JOIN collection_memberships cm ON cm.file_location_id = f.id AND cm.collection_id = ? AND cm.is_current = 1
            AND (cm.discovery_observation_id = d.id OR (cm.content_sha256 IS NOT NULL AND h.sha256 IS NOT NULL AND cm.content_sha256 = h.sha256))
        `,
        whereSql: `f.category = 'photo'`,
        params: [filterSpec.collectionId],
        orderSql: `COALESCE(${effDate}, '') DESC, d.observed_at_ms DESC, f.id ASC`
      }
    }
    case 'date_range': {
      return {
        joinSql: baseJoins,
        whereSql: `
          f.category = 'photo'
          AND (${effDate}) IS NOT NULL
          AND (${effDate}) >= ?
          AND (${effDate}) <= ?
        `,
        params: [filterSpec.dateFrom, filterSpec.dateTo],
        orderSql: `${effDate} DESC, COALESCE(tm.capture_utc_epoch_ms, 0) DESC, f.id ASC`
      }
    }
  }
}

function summarizeMatchingPhotos(
  catalog: CatalogDatabase,
  filterSpec: HomeMemoryFilterSpec,
  previewLimit = 4
): { count: number; signatureIds: number[]; previewPhotoIds: number[] } {
  const db = catalog.getRawDb()
  const { joinSql, whereSql, params, orderSql } = buildFilterWhere(filterSpec)

  const countRow = db
    .prepare(
      `
      SELECT COUNT(DISTINCT f.id) as cnt
      FROM file_locations f
      ${joinSql}
      WHERE ${whereSql};
    `
    )
    .get(...params) as { cnt: number }
  const count = Number(countRow?.cnt ?? 0)
  if (count === 0) {
    return { count: 0, signatureIds: [], previewPhotoIds: [] }
  }

  const rows = db
    .prepare(
      `
      SELECT DISTINCT f.id
      FROM file_locations f
      ${joinSql}
      WHERE ${whereSql}
      ORDER BY ${orderSql}
      LIMIT 128;
    `
    )
    .all(...params) as Array<{ id: number }>

  const ids = rows.map((r) => Number(r.id))
  const signatureIds = [...ids].sort((a, b) => a - b)
  return {
    count,
    signatureIds,
    previewPhotoIds: ids.slice(0, previewLimit)
  }
}

export function queryMemoryPhotos(
  catalog: CatalogDatabase,
  filterSpec: HomeMemoryFilterSpec,
  offset: number,
  limit: number
): HomeGetMemoryPhotosResponse {
  const db = catalog.getRawDb()
  const { joinSql, whereSql, params, orderSql } = buildFilterWhere(filterSpec)

  const countRow = db
    .prepare(
      `
      SELECT COUNT(DISTINCT f.id) as cnt
      FROM file_locations f
      ${joinSql}
      WHERE ${whereSql};
    `
    )
    .get(...params) as { cnt: number }
  const totalCount = Number(countRow?.cnt ?? 0)

  const idRows = db
    .prepare(
      `
      SELECT DISTINCT f.id
      FROM file_locations f
      ${joinSql}
      WHERE ${whereSql}
      ORDER BY ${orderSql}
      LIMIT ? OFFSET ?;
    `
    )
    .all(...params, limit, offset) as Array<{ id: number }>

  const items = loadCatalogPhotoItemsByIds(
    catalog,
    idRows.map((r) => Number(r.id))
  )

  return {
    items,
    totalCount,
    offset,
    limit,
    hasMore: offset + items.length < totalCount
  }
}

export function generateDeterministicMemories(
  catalog: CatalogDatabase,
  nowMs: number = Date.now()
): HomeMemoryCardDto[] {
  const db = catalog.getRawDb()
  const dismissedRows = db
    .prepare('SELECT memory_key FROM home_dismissed_memories;')
    .all() as Array<{ memory_key: string }>
  const dismissed = new Set(dismissedRows.map((r) => r.memory_key))

  const { year, month, day } = getDateParts(nowMs)
  const monthName = MONTH_NAMES[month - 1] ?? 'Month'
  const mmdd = `${pad2(month)}-${pad2(day)}`

  const candidates: HomeMemoryCardDto[] = []
  const seenSignatures = new Set<string>()
  const coveredDatePhotoIds = new Set<number>()

  const tryAddCandidate = (
    card: Omit<HomeMemoryCardDto, 'photoCount' | 'previewPhotoIds'>,
    options?: {
      readonly minPhotos?: number
      readonly trackCoveredIds?: boolean
      readonly requireUncoveredIds?: boolean
    }
  ) => {
    if (dismissed.has(card.key)) return
    const summary = summarizeMatchingPhotos(catalog, card.filterSpec, 4)
    if (summary.count === 0) return
    if (options?.minPhotos && summary.count < options.minPhotos) return
    if (
      options?.requireUncoveredIds &&
      summary.signatureIds.every((id) => coveredDatePhotoIds.has(id))
    ) {
      return
    }
    const sig = `${summary.count}:${summary.signatureIds.join(',')}`
    if (seenSignatures.has(sig)) return
    seenSignatures.add(sig)
    if (options?.trackCoveredIds) {
      for (const id of summary.signatureIds) {
        coveredDatePhotoIds.add(id)
      }
    }
    candidates.push({
      ...card,
      photoCount: summary.count,
      previewPhotoIds: summary.previewPhotoIds
    })
  }

  // 1. One year ago
  tryAddCandidate(
    {
      key: `one_year_ago:${year - 1}-${mmdd}`,
      kind: 'one_year_ago',
      title: 'One year ago',
      subtitle: `${monthName} ${day}, ${year - 1}`,
      filterSpec: { kind: 'exact_year_day', year: year - 1, month, day }
    },
    { trackCoveredIds: true }
  )

  // 2. Five years ago
  tryAddCandidate(
    {
      key: `five_years_ago:${year - 5}-${mmdd}`,
      kind: 'five_years_ago',
      title: 'Five years ago',
      subtitle: `${monthName} ${day}, ${year - 5}`,
      filterSpec: { kind: 'exact_year_day', year: year - 5, month, day }
    },
    { trackCoveredIds: true }
  )

  // 3. On this day (other past years — only when adding distinct uncovered photos)
  tryAddCandidate(
    {
      key: `on_this_day:${mmdd}`,
      kind: 'on_this_day',
      title: 'On this day',
      subtitle: `${monthName} ${day} across earlier years`,
      filterSpec: { kind: 'on_this_day', month, day, excludeYear: year }
    },
    { requireUncoveredIds: true, trackCoveredIds: true }
  )

  // 4. This month in previous years (require distinct content beyond already shown cards)
  tryAddCandidate(
    {
      key: `this_month:${pad2(month)}`,
      kind: 'this_month_previous_years',
      title: `${monthName} in previous years`,
      subtitle: `Moments captured in ${monthName}`,
      filterSpec: { kind: 'month_previous_years', month, excludeYear: year }
    },
    { minPhotos: 2, requireUncoveredIds: true, trackCoveredIds: true }
  )

  // 5. Most populated past year in photos (only when adding meaningful variety)
  const topYearRow = db
    .prepare(
      `
      SELECT CAST(substr(${HOME_EFFECTIVE_DATE_EXPR}, 1, 4) AS INTEGER) as cap_year, COUNT(DISTINCT f.id) as cnt
      FROM file_locations f
      JOIN discovery_observations d ON d.file_location_id = f.id AND d.is_current = 1
      LEFT JOIN photo_user_date_annotations uda ON uda.file_location_id = f.id
      ${buildHomeTechMetaJoin('tm', 'f.id')}
      WHERE f.category = 'photo'
        AND (${HOME_EFFECTIVE_DATE_EXPR}) IS NOT NULL
        AND length(${HOME_EFFECTIVE_DATE_EXPR}) >= 4
        AND CAST(substr(${HOME_EFFECTIVE_DATE_EXPR}, 1, 4) AS INTEGER) < ?
      GROUP BY cap_year
      ORDER BY cnt DESC, cap_year DESC
      LIMIT 1;
    `
    )
    .get(year) as { cap_year: number; cnt: number } | undefined

  if (topYearRow && topYearRow.cap_year >= 1826 && topYearRow.cnt >= 2) {
    tryAddCandidate(
      {
        key: `year_in_photos:${topYearRow.cap_year}`,
        kind: 'year_in_photos',
        title: `${topYearRow.cap_year} in photos`,
        subtitle: `${topYearRow.cnt} ${topYearRow.cnt === 1 ? 'photo' : 'photos'} from ${topYearRow.cap_year}`,
        filterSpec: { kind: 'year_in_photos', year: topYearRow.cap_year }
      },
      { minPhotos: 2, requireUncoveredIds: true }
    )
  }

  // 6. Existing named albums (never invent event/trip/holiday words)
  const collections = catalog.listCollections({ offset: 0, limit: 8 }).items
  for (const col of collections) {
    if ((col.photoCount ?? 0) <= 0) continue
    tryAddCandidate({
      key: `collection:${col.id}`,
      kind: 'named_collection',
      title: col.name,
      subtitle: `Album · ${col.photoCount} ${col.photoCount === 1 ? 'item' : 'items'}`,
      filterSpec: { kind: 'collection', collectionId: col.id }
    })
  }

  // 7. Existing user-created saved events
  const savedEvents = db
    .prepare(
      'SELECT id, name, date_from, date_to FROM saved_events ORDER BY date_from DESC LIMIT 4;'
    )
    .all() as Array<{ id: number; name: string; date_from: string; date_to: string }>

  for (const ev of savedEvents) {
    tryAddCandidate({
      key: `saved_event:${ev.id}`,
      kind: 'saved_event',
      title: ev.name,
      subtitle: ev.date_from === ev.date_to ? ev.date_from : `${ev.date_from} to ${ev.date_to}`,
      filterSpec: { kind: 'date_range', dateFrom: ev.date_from, dateTo: ev.date_to }
    })
  }

  return candidates.slice(0, 6)
}
