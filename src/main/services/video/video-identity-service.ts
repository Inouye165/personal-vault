/**
 * Personal Vault — Shared Video Identity Recognition & Search Service
 *
 * Stores timestamped human face and pet detections from video keyframes inside
 * the existing shared `identity_observations` (`media_kind = 'video'`,
 * `video_timestamp_ms`) and `identity_embeddings` tables so people and pets
 * share one authoritative identity graph, alias list, birthday/age model, and
 * correction history across photos and videos.
 *
 * Key guarantees:
 * - Same-scene co-occurrence: "Dobby and Molly together" requires observations
 *   at the same video timestamp (within CO_OCCURRENCE_WINDOW_MS), never merely
 *   appearing at different times in the same recording.
 * - Conservative matching: reuses `HUMAN_THRESHOLDS` / `PET_THRESHOLDS` from
 *   the People & Pets clustering module. Generic detections never become named
 *   identities without embedding evidence.
 * - Never overwrites confirmed user assignments (`assignment_state = 'confirmed'`).
 */

import { randomUUID } from 'node:crypto'
import type { CatalogDatabase } from '../catalog/database'
import { HUMAN_THRESHOLDS, PET_THRESHOLDS } from '../people/clustering'
import {
  HUMAN_DETECTOR_MODEL_ID,
  HUMAN_EMBEDDER_MODEL_ID,
  HUMAN_PREPROCESSING_VERSION,
  PET_DETECTOR_MODEL_ID,
  PET_EMBEDDER_MODEL_ID,
  PET_PREPROCESSING_VERSION
} from '../people/manifest'
import {
  bufferToFloat32,
  cosineSimilarityNormalized,
  float32ToBuffer,
  l2NormalizeFloat32
} from '../people/math'
import type { NormalizedBbox } from '../people/types'

export const VIDEO_CO_OCCURRENCE_WINDOW_MS = 250

export interface VideoFrameIdentityDetection {
  readonly timestampMs: number
  readonly subjectKind: 'human_face' | 'pet'
  readonly species: string
  readonly bbox: NormalizedBbox
  readonly detectionConfidence: number
  readonly qualityScore: number | null
  readonly embedding: Float32Array | null
  readonly detectorModelId?: string
  readonly detectorVersion?: string
  readonly embedderModelId?: string
  readonly modelCommit?: string
  readonly modelManifestSha256?: string
  readonly preprocessingVersion?: string
}

export interface VideoIdentityRecordSummary {
  readonly observationsInserted: number
  readonly autoMatched: number
  readonly needsReview: number
  readonly unknown: number
}

export interface VideoIdentitySearchMatch {
  readonly fileLocationId: number
  readonly originalFilename: string
  readonly originalPath: string
  readonly bestTimestampMs: number
  readonly matchedIdentityNames: readonly string[]
  readonly assignmentState: 'confirmed' | 'auto_matched' | 'needs_review' | 'unknown'
  readonly score: number
  readonly matchReason: string
}

export interface VideoIdentitySearchOptions {
  readonly identityNames?: readonly string[]
  readonly requireTogetherInSameFrame?: boolean
  readonly excludeOtherSpecies?: string | null
  readonly species?: string | null
  readonly year?: number | null
  readonly limit?: number
}

function formatTimestamp(ms: number): string {
  const secs = Math.max(0, Math.floor(ms / 1000))
  const mm = Math.floor(secs / 60)
  const ss = String(secs % 60).padStart(2, '0')
  return `${mm}:${ss}`
}

export class VideoIdentityService {
  private readonly catalog: CatalogDatabase

  public constructor(catalog: CatalogDatabase) {
    this.catalog = catalog
  }

  /**
   * Resolves a human-readable name or alias to matching active identity IDs.
   */
  public resolveIdentityIdsByName(rawName: string): string[] {
    const normalized = rawName.trim().toLowerCase()
    if (!normalized) return []
    const db = this.catalog.getRawDb()
    const rows = db
      .prepare(
        `SELECT DISTINCT i.id
         FROM identities i
         LEFT JOIN identity_aliases a ON a.identity_id = i.id
         WHERE i.is_hidden = 0
           AND i.is_ignored_unknown = 0
           AND i.merged_into_identity_id IS NULL
           AND (LOWER(COALESCE(i.display_name, '')) = ? OR LOWER(COALESCE(a.normalized_alias, '')) = ?)`
      )
      .all(normalized, normalized) as Array<{ id: string }>
    return rows.map((r) => r.id)
  }

  /**
   * Loads active confirmed reference vectors grouped by identity for matching.
   */
  private loadReferenceVectors(subjectKind: 'human_face' | 'pet'): Array<{
    identityId: string
    modelId: string
    preprocessingVersion: string
    vector: Float32Array
  }> {
    const db = this.catalog.getRawDb()
    const rows = db
      .prepare(
        `SELECT io.identity_id, ie.model_id, ie.preprocessing_version, ie.vector_blob
         FROM identity_observations io
         INNER JOIN identity_embeddings ie ON ie.observation_id = io.id
         INNER JOIN identities i ON i.id = io.identity_id
         WHERE io.is_active = 1
           AND io.assignment_state = 'confirmed'
           AND io.subject_kind = ?
           AND io.identity_id IS NOT NULL
           AND i.is_hidden = 0
           AND i.is_ignored_unknown = 0
           AND i.recognition_enabled = 1`
      )
      .all(subjectKind) as Array<{
      identity_id: string
      model_id: string
      preprocessing_version: string
      vector_blob: Uint8Array
    }>

    const out: Array<{
      identityId: string
      modelId: string
      preprocessingVersion: string
      vector: Float32Array
    }> = []
    for (const r of rows) {
      try {
        const vec = l2NormalizeFloat32(bufferToFloat32(r.vector_blob))
        out.push({
          identityId: r.identity_id,
          modelId: r.model_id,
          preprocessingVersion: r.preprocessing_version,
          vector: vec
        })
      } catch {
        // Ignore corrupt/empty reference blobs
      }
    }
    return out
  }

  /**
   * Matches a normalized detection embedding against confirmed reference vectors.
   */
  private matchEmbedding(
    vec: Float32Array,
    subjectKind: 'human_face' | 'pet',
    refs: ReadonlyArray<{
      identityId: string
      modelId: string
      preprocessingVersion: string
      vector: Float32Array
    }>,
    embedderModelId?: string
  ): {
    identityId: string | null
    assignmentState: 'auto_matched' | 'needs_review' | 'unknown'
    suggestedIdentityId: string | null
    score: number | null
    margin: number | null
    reason: string | null
  } {
    if (refs.length === 0) {
      return {
        identityId: null,
        assignmentState: 'unknown',
        suggestedIdentityId: null,
        score: null,
        margin: null,
        reason: null
      }
    }
    const thresholds = subjectKind === 'human_face' ? HUMAN_THRESHOLDS : PET_THRESHOLDS
    const bestByIdentity = new Map<string, number>()

    for (const ref of refs) {
      if (ref.vector.length !== vec.length) continue
      if (embedderModelId && ref.modelId !== embedderModelId) continue
      const sim = cosineSimilarityNormalized(vec, ref.vector)
      const prev = bestByIdentity.get(ref.identityId)
      if (prev === undefined || sim > prev) {
        bestByIdentity.set(ref.identityId, sim)
      }
    }

    const ranked = Array.from(bestByIdentity.entries()).sort((a, b) => b[1] - a[1])
    const top = ranked[0]
    if (!top) {
      return {
        identityId: null,
        assignmentState: 'unknown',
        suggestedIdentityId: null,
        score: null,
        margin: null,
        reason: null
      }
    }
    const secondScore = ranked[1]?.[1] ?? -1
    const margin = top[1] - secondScore

    if (
      top[1] >= thresholds.autoSimilarity &&
      (ranked.length === 1 || margin >= thresholds.autoMargin)
    ) {
      return {
        identityId: top[0],
        assignmentState: 'auto_matched',
        suggestedIdentityId: top[0],
        score: top[1],
        margin,
        reason: `Matched video frame (${(top[1] * 100).toFixed(0)}%)`
      }
    }
    if (top[1] >= thresholds.reviewSimilarity) {
      return {
        identityId: null,
        assignmentState: 'needs_review',
        suggestedIdentityId: top[0],
        score: top[1],
        margin,
        reason: `Possible match needs review (${(top[1] * 100).toFixed(0)}%)`
      }
    }
    return {
      identityId: null,
      assignmentState: 'unknown',
      suggestedIdentityId: null,
      score: top[1],
      margin,
      reason: null
    }
  }

  /**
   * Atomically replaces stale automatic video observations for a file location
   * and inserts new timestamped detections with shared-identity matching.
   * Confirmed user assignments on this video are preserved.
   */
  public recordFrameIdentities(
    fileLocationId: number,
    discoveryObservationId: number,
    contentSha256: string,
    detections: readonly VideoFrameIdentityDetection[],
    options: { readonly modalities?: readonly ('human' | 'pet')[] } = {}
  ): VideoIdentityRecordSummary {
    const db = this.catalog.getRawDb()
    const humanRefs = this.loadReferenceVectors('human_face')
    const petRefs = this.loadReferenceVectors('pet')
    const nowMs = Date.now()
    const targetModalities = options.modalities
    const replaceHuman = !targetModalities || targetModalities.includes('human')
    const replacePet = !targetModalities || targetModalities.includes('pet')

    let observationsInserted = 0
    let autoMatched = 0
    let needsReview = 0
    let unknown = 0

    db.exec('BEGIN IMMEDIATE;')
    try {
      // Deactivate only stale auto-detected video observations for the modality(ies)
      // being replaced; never touch confirmed user labels or the other modality.
      if (replaceHuman && replacePet) {
        db.prepare(
          `UPDATE identity_observations
           SET is_active = 0, updated_at_ms = ?
           WHERE file_location_id = ?
             AND media_kind = 'video'
             AND detection_source = 'auto_detector'
             AND assignment_state != 'confirmed'
             AND is_active = 1`
        ).run(nowMs, fileLocationId)
      } else if (replaceHuman) {
        db.prepare(
          `UPDATE identity_observations
           SET is_active = 0, updated_at_ms = ?
           WHERE file_location_id = ?
             AND media_kind = 'video'
             AND subject_kind = 'human_face'
             AND detection_source = 'auto_detector'
             AND assignment_state != 'confirmed'
             AND is_active = 1`
        ).run(nowMs, fileLocationId)
      } else if (replacePet) {
        db.prepare(
          `UPDATE identity_observations
           SET is_active = 0, updated_at_ms = ?
           WHERE file_location_id = ?
             AND media_kind = 'video'
             AND subject_kind = 'pet'
             AND detection_source = 'auto_detector'
             AND assignment_state != 'confirmed'
             AND is_active = 1`
        ).run(nowMs, fileLocationId)
      }

      const insertObs = db.prepare(
        `INSERT INTO identity_observations (
           id, file_location_id, discovery_observation_id, content_sha256, content_revision,
           media_kind, video_timestamp_ms, subject_kind, species,
           bbox_x, bbox_y, bbox_w, bbox_h,
           detection_source, detector_model_id, detector_version,
           detection_confidence, quality_score,
           identity_id, assignment_state, suggested_identity_id,
           suggestion_score, suggestion_margin, suggestion_reason,
           is_active, created_at_ms, updated_at_ms
         ) VALUES (?, ?, ?, ?, ?, 'video', ?, ?, ?, ?, ?, ?, ?, 'auto_detector', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
      )

      const insertEmb = db.prepare(
        `INSERT INTO identity_embeddings (
           observation_id, content_sha256, model_id, model_commit, model_manifest_sha256,
           preprocessing_version, dimensions, vector_blob, created_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )

      for (const det of detections) {
        let normalizedVec: Float32Array | null = null
        if (det.embedding) {
          try {
            normalizedVec = l2NormalizeFloat32(det.embedding)
          } catch {
            normalizedVec = null
          }
        }

        const refs = det.subjectKind === 'human_face' ? humanRefs : petRefs
        const match = normalizedVec
          ? this.matchEmbedding(normalizedVec, det.subjectKind, refs, det.embedderModelId)
          : {
              identityId: null,
              assignmentState: 'unknown' as const,
              suggestedIdentityId: null,
              score: null,
              margin: null,
              reason: null
            }

        const obsId = randomUUID()
        const detectorModelId =
          det.detectorModelId ??
          (det.subjectKind === 'human_face' ? HUMAN_DETECTOR_MODEL_ID : PET_DETECTOR_MODEL_ID)
        const embedderModelId =
          det.embedderModelId ??
          (det.subjectKind === 'human_face' ? HUMAN_EMBEDDER_MODEL_ID : PET_EMBEDDER_MODEL_ID)
        const preprocessingVersion =
          det.preprocessingVersion ??
          (det.subjectKind === 'human_face'
            ? HUMAN_PREPROCESSING_VERSION
            : PET_PREPROCESSING_VERSION)

        insertObs.run(
          obsId,
          fileLocationId,
          discoveryObservationId,
          contentSha256,
          `sha256:${contentSha256}`,
          Math.max(0, Math.floor(det.timestampMs)),
          det.subjectKind,
          det.species.toLowerCase(),
          det.bbox.x,
          det.bbox.y,
          det.bbox.w,
          det.bbox.h,
          detectorModelId,
          det.detectorVersion ?? 'video-keyframe-v1',
          det.detectionConfidence,
          det.qualityScore,
          match.identityId,
          match.assignmentState,
          match.suggestedIdentityId,
          match.score,
          match.margin,
          match.reason,
          nowMs,
          nowMs
        )

        if (normalizedVec) {
          insertEmb.run(
            obsId,
            contentSha256,
            embedderModelId,
            det.modelCommit ?? 'pinned-local',
            det.modelManifestSha256 ?? 'local',
            preprocessingVersion,
            normalizedVec.length,
            float32ToBuffer(normalizedVec),
            nowMs
          )
        }

        observationsInserted += 1
        if (match.assignmentState === 'auto_matched') autoMatched += 1
        else if (match.assignmentState === 'needs_review') needsReview += 1
        else unknown += 1
      }

      db.exec('COMMIT;')
    } catch (err) {
      try {
        db.exec('ROLLBACK;')
      } catch {
        // preserve original error
      }
      throw err
    }

    return { observationsInserted, autoMatched, needsReview, unknown }
  }

  /**
   * Reassigns a video observation to a confirmed identity (or clears it).
   * Persists in the shared `identity_observations` table across restarts.
   */
  public reassignVideoObservationIdentity(
    observationId: string,
    identityId: string | null,
    assignmentState: 'confirmed' | 'unknown' = identityId ? 'confirmed' : 'unknown'
  ): boolean {
    const db = this.catalog.getRawDb()
    const res = db
      .prepare(
        `UPDATE identity_observations
         SET identity_id = ?, assignment_state = ?, updated_at_ms = ?
         WHERE id = ? AND media_kind = 'video'`
      )
      .run(identityId, assignmentState, Date.now(), observationId)
    return res.changes > 0
  }

  /**
   * Invalidates stale video observations when a video's active content hash changes.
   */
  public invalidateStaleObservations(fileLocationId: number, currentSha256: string | null): number {
    const db = this.catalog.getRawDb()
    const res = currentSha256
      ? db
          .prepare(
            `UPDATE identity_observations
             SET is_active = 0, updated_at_ms = ?
             WHERE file_location_id = ?
               AND media_kind = 'video'
               AND is_active = 1
               AND content_sha256 IS NOT NULL
               AND content_sha256 != ?`
          )
          .run(Date.now(), fileLocationId, currentSha256)
      : db
          .prepare(
            `UPDATE identity_observations
             SET is_active = 0, updated_at_ms = ?
             WHERE file_location_id = ?
               AND media_kind = 'video'
               AND is_active = 1`
          )
          .run(Date.now(), fileLocationId)
    return Number(res.changes)
  }

  /**
   * Searches indexed videos by shared People & Pets identities, aliases,
   * species, optional year, exclusion ("without other dogs"), and same-scene
   * co-occurrence ("Dobby and Molly together").
   */
  public searchVideosByIdentity(options: VideoIdentitySearchOptions): VideoIdentitySearchMatch[] {
    const db = this.catalog.getRawDb()
    const limit = Math.max(1, Math.min(100, Math.floor(options.limit ?? 20)))
    const requestedNames = (options.identityNames ?? []).map((n) => n.trim()).filter(Boolean)

    const resolvedSets: Array<{ name: string; ids: Set<string> }> = []
    for (const name of requestedNames) {
      const ids = this.resolveIdentityIdsByName(name)
      if (ids.length === 0) return []
      resolvedSets.push({ name, ids: new Set(ids) })
    }

    const params: (string | number)[] = []
    const where: string[] = [
      `io.media_kind = 'video'`,
      `io.is_active = 1`,
      `io.content_sha256 = ho.sha256`
    ]
    if (options.species) {
      where.push(`LOWER(io.species) = ?`)
      params.push(options.species.trim().toLowerCase())
    }
    if (options.year !== null && options.year !== undefined) {
      where.push(
        `COALESCE(obs.filesystem_mtime_ms, fl.created_at_ms) >= ? AND COALESCE(obs.filesystem_mtime_ms, fl.created_at_ms) < ?`
      )
      params.push(Date.UTC(options.year, 0, 1), Date.UTC(options.year + 1, 0, 1))
    }

    const rows = db
      .prepare(
        `SELECT
           io.file_location_id,
           fl.file_name,
           fl.original_path,
           io.video_timestamp_ms,
           io.identity_id,
           i.display_name,
           io.species,
           io.assignment_state,
           COALESCE(io.suggestion_score, 1.0) AS score
         FROM identity_observations io
         INNER JOIN file_locations fl ON fl.id = io.file_location_id
         INNER JOIN discovery_observations obs
           ON obs.file_location_id = fl.id AND obs.is_current = 1
         INNER JOIN hash_observations ho
           ON ho.discovery_observation_id = obs.id AND ho.is_active = 1
         LEFT JOIN identities i ON i.id = io.identity_id
         WHERE ${where.join(' AND ')}
         ORDER BY io.file_location_id ASC, COALESCE(io.video_timestamp_ms, 0) ASC`
      )
      .all(...params) as Array<{
      file_location_id: number
      file_name: string
      original_path: string
      video_timestamp_ms: number | null
      identity_id: string | null
      display_name: string | null
      species: string
      assignment_state: 'confirmed' | 'auto_matched' | 'needs_review' | 'unknown'
      score: number
    }>

    const byVideo = new Map<number, typeof rows>()
    for (const row of rows) {
      const list = byVideo.get(row.file_location_id)
      if (list) list.push(row)
      else byVideo.set(row.file_location_id, [row])
    }

    const matches: VideoIdentitySearchMatch[] = []
    for (const [fileLocationId, obsRows] of byVideo.entries()) {
      const first = obsRows[0]!

      // Species-only query (e.g. "Videos containing rabbits")
      if (resolvedSets.length === 0) {
        matches.push({
          fileLocationId,
          originalFilename: first.file_name,
          originalPath: first.original_path,
          bestTimestampMs: first.video_timestamp_ms ?? 0,
          matchedIdentityNames: first.display_name ? [first.display_name] : [],
          assignmentState: first.assignment_state,
          score: first.score,
          matchReason: `Detected ${options.species ?? first.species} around ${formatTimestamp(first.video_timestamp_ms ?? 0)}`
        })
        continue
      }

      const matchedBySet = resolvedSets.map((set) =>
        obsRows.filter(
          (r) =>
            r.identity_id !== null &&
            (r.assignment_state === 'confirmed' || r.assignment_state === 'auto_matched') &&
            set.ids.has(r.identity_id)
        )
      )
      if (matchedBySet.some((list) => list.length === 0)) continue

      // Exclusion check: e.g. "Videos of Dobby without other dogs"
      if (options.excludeOtherSpecies) {
        const targetSpecies = options.excludeOtherSpecies.trim().toLowerCase()
        const allowedIds = new Set(resolvedSets.flatMap((s) => Array.from(s.ids)))
        const hasOther = obsRows.some(
          (r) =>
            r.species.toLowerCase() === targetSpecies &&
            (!r.identity_id || !allowedIds.has(r.identity_id))
        )
        if (hasOther) continue
      }

      let bestTimestampMs = matchedBySet[0]![0]!.video_timestamp_ms ?? 0
      const bestScore = Math.max(...matchedBySet.flatMap((l) => l.map((r) => r.score)))
      let matchReason = `Saw ${resolvedSets.map((s) => s.name).join(', ')} around ${formatTimestamp(bestTimestampMs)}`

      if (options.requireTogetherInSameFrame && resolvedSets.length >= 2) {
        let foundCoTimestamp: number | null = null
        // Check if there exists a frame timestamp where every requested identity is present
        for (const anchor of matchedBySet[0]!) {
          const t0 = anchor.video_timestamp_ms ?? 0
          const allPresent = matchedBySet.every((list) =>
            list.some(
              (r) => Math.abs((r.video_timestamp_ms ?? 0) - t0) <= VIDEO_CO_OCCURRENCE_WINDOW_MS
            )
          )
          if (allPresent) {
            foundCoTimestamp = t0
            break
          }
        }
        if (foundCoTimestamp === null) continue
        bestTimestampMs = foundCoTimestamp
        matchReason = `${resolvedSets.map((s) => s.name).join(' and ')} together around ${formatTimestamp(foundCoTimestamp)}`
      }

      const bestState = matchedBySet.flat().some((r) => r.assignment_state === 'confirmed')
        ? 'confirmed'
        : 'auto_matched'

      matches.push({
        fileLocationId,
        originalFilename: first.file_name,
        originalPath: first.original_path,
        bestTimestampMs,
        matchedIdentityNames: resolvedSets.map((s) => s.name),
        assignmentState: bestState,
        score: bestScore,
        matchReason
      })
    }

    return matches
      .sort((a, b) => b.score - a.score || a.fileLocationId - b.fileLocationId)
      .slice(0, limit)
  }
}
