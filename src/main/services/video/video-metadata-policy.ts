/**
 * Personal Vault — Current Video Metadata Resolution Policy (Batch 2: B1 + B2)
 *
 * Centralizes deterministic currentness rules, duration source precedence,
 * inspection state classification, and SQLite parameter-limit chunking so
 * video search, coverage, integrity, and recovery share one contract.
 */

export const SQLITE_ID_CHUNK_SIZE = 500

export const VIDEO_EXTENSIONS_SQL =
  "('.mp4', '.mov', '.m4v', '.webm', '.avi', '.mkv', '.mpg', '.mpeg')"
export const VIDEO_MATCH_SQL = `(fl.media_kind = 'video' OR LOWER(fl.extension) IN ${VIDEO_EXTENSIONS_SQL})`

export function currentVirJoinSql(virAlias = 'vir', fileAlias = 'fl', hashAlias = 'ho'): string {
  return `LEFT JOIN video_integrity_reports ${virAlias}
  ON ${virAlias}.file_location_id = ${fileAlias}.id
  AND ${virAlias}.content_sha256 IS NOT NULL
  AND ${hashAlias}.sha256 IS NOT NULL
  AND ${virAlias}.content_sha256 = ${hashAlias}.sha256`
}

/**
 * Joins `video_integrity_reports` ONLY when bound to the current active SHA-256.
 * Legacy rows with NULL `content_sha256` (e.g., predating a file replacement) are
 * never treated as current facts.
 */
export const CURRENT_VIR_JOIN_SQL = currentVirJoinSql()

export function currentVmmJoinSql(
  vmmAlias = 'vmm',
  fileAlias = 'fl',
  hashAlias = 'ho',
  obsAlias = 'obs'
): string {
  return `LEFT JOIN video_media_metadata ${vmmAlias}
  ON ${vmmAlias}.file_location_id = ${fileAlias}.id
  AND (
    (${vmmAlias}.content_sha256 IS NOT NULL AND ${hashAlias}.sha256 IS NOT NULL AND ${vmmAlias}.content_sha256 = ${hashAlias}.sha256)
    OR (${vmmAlias}.content_sha256 IS NULL AND ${vmmAlias}.discovery_observation_id = ${obsAlias}.id)
  )`
}

/**
 * Joins `video_media_metadata` ONLY when bound to the current active SHA-256
 * (or current `discovery_observation_id` when the row was just discovered before hashing).
 */
export const CURRENT_VMM_JOIN_SQL = currentVmmJoinSql()

export function effectiveDurationMsSql(
  virAlias = 'vir',
  vmmAlias = 'vmm',
  fileAlias = 'fl',
  hashAlias = 'ho'
): string {
  return `COALESCE(
  CASE WHEN ${virAlias}.container_readable = 1 AND ${virAlias}.duration_ms > 0 THEN ${virAlias}.duration_ms ELSE NULL END,
  CASE WHEN ${vmmAlias}.duration_ms > 0 THEN ${vmmAlias}.duration_ms ELSE NULL END,
  (SELECT vrr.duration_ms
     FROM video_recovery_records vrr
    WHERE vrr.source_location_id = ${fileAlias}.id
      AND vrr.source_content_sha256 IS NOT NULL
      AND ${hashAlias}.sha256 IS NOT NULL
      AND vrr.source_content_sha256 = ${hashAlias}.sha256
      AND vrr.decode_verified = 1
      AND vrr.status IN ('recovered', 'playable_copy_created')
      AND vrr.duration_ms > 0
    ORDER BY vrr.created_at_ms DESC, vrr.id DESC
    LIMIT 1),
  (SELECT vrr.duration_ms
     FROM video_recovery_records vrr
    WHERE vrr.source_location_id = ${fileAlias}.id
      AND vrr.source_content_sha256 IS NOT NULL
      AND ${hashAlias}.sha256 IS NOT NULL
      AND vrr.source_content_sha256 = ${hashAlias}.sha256
      AND vrr.decode_verified = 1
      AND vrr.status = 'partial_recovery'
      AND vrr.duration_ms > 0
    ORDER BY vrr.created_at_ms DESC, vrr.id DESC
    LIMIT 1)
)`
}

export function effectiveDurationSourceSql(
  virAlias = 'vir',
  vmmAlias = 'vmm',
  fileAlias = 'fl',
  hashAlias = 'ho'
): string {
  return `CASE
  WHEN ${virAlias}.container_readable = 1 AND ${virAlias}.duration_ms > 0 THEN 'integrity_report'
  WHEN ${vmmAlias}.duration_ms > 0 THEN 'media_metadata'
  WHEN EXISTS (
    SELECT 1
      FROM video_recovery_records vrr
     WHERE vrr.source_location_id = ${fileAlias}.id
       AND vrr.source_content_sha256 IS NOT NULL
       AND ${hashAlias}.sha256 IS NOT NULL
       AND vrr.source_content_sha256 = ${hashAlias}.sha256
       AND vrr.decode_verified = 1
       AND vrr.status IN ('recovered', 'playable_copy_created')
       AND vrr.duration_ms > 0
  ) THEN 'recovered_copy'
  WHEN EXISTS (
    SELECT 1
      FROM video_recovery_records vrr
     WHERE vrr.source_location_id = ${fileAlias}.id
       AND vrr.source_content_sha256 IS NOT NULL
       AND ${hashAlias}.sha256 IS NOT NULL
       AND vrr.source_content_sha256 = ${hashAlias}.sha256
       AND vrr.decode_verified = 1
       AND vrr.status = 'partial_recovery'
       AND vrr.duration_ms > 0
  ) THEN 'partial_recovery'
  ELSE 'unknown'
END`
}

export function guardedEffectiveDurationMsSql(
  virAlias = 'vir',
  vmmAlias = 'vmm',
  fileAlias = 'fl',
  hashAlias = 'ho'
): string {
  return `CASE WHEN ${fileAlias}.media_kind = 'video' THEN ${effectiveDurationMsSql(virAlias, vmmAlias, fileAlias, hashAlias)} ELSE NULL END`
}

export function guardedEffectiveDurationSourceSql(
  virAlias = 'vir',
  vmmAlias = 'vmm',
  fileAlias = 'fl',
  hashAlias = 'ho'
): string {
  return `CASE WHEN ${fileAlias}.media_kind = 'video' THEN ${effectiveDurationSourceSql(virAlias, vmmAlias, fileAlias, hashAlias)} ELSE 'unknown' END`
}

/**
 * Deterministic effective duration precedence (strictly > 0; NULL = Unknown):
 * 1. Current hash-bound `video_integrity_reports.duration_ms` (container_readable = 1)
 * 2. Current hash/observation-bound `video_media_metadata.duration_ms`
 * 3. Latest current hash-bound verified `video_recovery_records.duration_ms`
 *    with complete status (`recovered`, `playable_copy_created`)
 * 4. Latest current hash-bound verified `video_recovery_records.duration_ms`
 *    with `partial_recovery` status
 */
export const EFFECTIVE_DURATION_MS_SQL = effectiveDurationMsSql()

export const EFFECTIVE_DURATION_SOURCE_SQL = effectiveDurationSourceSql()

export type VideoDurationSource =
  'integrity_report' | 'media_metadata' | 'recovered_copy' | 'partial_recovery' | 'unknown'

export type VideoInspectionState =
  'not_checked' | 'healthy' | 'needs_attention' | 'damaged' | 'unsupported'

export function resolveEffectiveVideoDuration(sources: {
  readonly integrityReadable?: boolean | null
  readonly integrityDurationMs?: number | null
  readonly mediaMetadataDurationMs?: number | null
  readonly recoveryDurationMs?: number | null
  readonly recoveryStatus?: string | null
}): { readonly durationMs: number | null; readonly source: VideoDurationSource } {
  if (
    sources.integrityReadable === true &&
    typeof sources.integrityDurationMs === 'number' &&
    Number.isFinite(sources.integrityDurationMs) &&
    sources.integrityDurationMs > 0
  ) {
    return { durationMs: Math.round(sources.integrityDurationMs), source: 'integrity_report' }
  }
  if (
    typeof sources.mediaMetadataDurationMs === 'number' &&
    Number.isFinite(sources.mediaMetadataDurationMs) &&
    sources.mediaMetadataDurationMs > 0
  ) {
    return { durationMs: Math.round(sources.mediaMetadataDurationMs), source: 'media_metadata' }
  }
  if (
    typeof sources.recoveryDurationMs === 'number' &&
    Number.isFinite(sources.recoveryDurationMs) &&
    sources.recoveryDurationMs > 0
  ) {
    const source: VideoDurationSource =
      sources.recoveryStatus === 'partial_recovery' ? 'partial_recovery' : 'recovered_copy'
    return { durationMs: Math.round(sources.recoveryDurationMs), source }
  }
  return { durationMs: null, source: 'unknown' }
}

export function classifyVideoInspectionState(
  reviewCategory: string | null | undefined
): VideoInspectionState {
  if (!reviewCategory) return 'not_checked'
  if (reviewCategory === 'ready_to_play' || reviewCategory === 'recovered_copy') return 'healthy'
  if (reviewCategory === 'possibly_damaged') return 'damaged'
  if (reviewCategory === 'unsupported_format') return 'unsupported'
  return 'needs_attention'
}

export function normalizeVideoContainerFormat(
  rawFormat: string | null | undefined
): 'mp4' | 'quicktime' | 'webm' | 'avi' | 'mkv' | 'mpeg' | 'other' {
  const lower = (rawFormat ?? '').toLowerCase()
  if (lower.includes('webm')) return 'webm'
  if (lower.includes('matroska') || lower.includes('mkv')) return 'mkv'
  if (lower.includes('avi')) return 'avi'
  if (lower.includes('mpeg')) return 'mpeg'
  if (lower.includes('mov') || lower.includes('quicktime')) return 'quicktime'
  if (lower.includes('mp4') || lower.includes('isom') || lower.includes('m4v')) return 'mp4'
  return 'other'
}

/**
 * Splits an array into bounded chunks so SQLite `IN (?, ?, ...)` queries
 * never hit SQLite's bind-parameter limit (999 / 32,766).
 */
export function chunkIds<T>(ids: readonly T[], chunkSize = SQLITE_ID_CHUNK_SIZE): T[][] {
  if (ids.length === 0) return []
  const safeSize = Math.max(1, Math.min(900, Math.floor(chunkSize)))
  const out: T[][] = []
  for (let i = 0; i < ids.length; i += safeSize) {
    out.push(ids.slice(i, i + safeSize))
  }
  return out
}
