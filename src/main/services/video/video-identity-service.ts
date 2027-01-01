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
 * - Filter before limiting: callers running combined duration/date/age/scene
 *   queries pass `applyLimit: false` and `allowedFileLocationIds` so premature
 *   limits never hide eligible matches.
 * - Chunked SQLite parameter binding (`chunkIds`) prevents bind-limit failures
 *   with large candidate sets (>999 videos).
 * - Never overwrites confirmed user assignments (`assignment_state = 'confirmed'`).
 */

import { randomUUID } from 'node:crypto'
import type { CatalogDatabase } from '../catalog/database'
import {
  computeLookalikePairs,
  decideObservationMatch,
  resolveSamePhotoSiblingConflicts,
  selectStratifiedReferenceBank
} from '../../../shared/people/matching-core.mjs'
import recognitionThresholds from '../../../shared/people/recognition-thresholds.json'
import { HUMAN_THRESHOLDS, PET_THRESHOLDS } from '../people/clustering'
import {
  HUMAN_DETECTOR_MODEL_ID,
  HUMAN_EMBEDDER_MODEL_ID,
  HUMAN_PREPROCESSING_VERSION,
  PET_DETECTOR_MODEL_ID,
  PET_EMBEDDER_MODEL_ID,
  PET_PREPROCESSING_VERSION
} from '../people/manifest'
import { bufferToFloat32, float32ToBuffer, l2NormalizeFloat32 } from '../people/math'
import { CURRENT_IDENTITY_OBSERVATION_IO_SQL } from '../people/identity-observation-policy'
import type { NormalizedBbox } from '../people/types'
import { chunkIds } from './video-metadata-policy'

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
  readonly excludeIdentityNames?: readonly string[]
  readonly identityIds?: readonly string[]
  readonly identityIdGroups?: ReadonlyArray<{
    readonly label: string
    readonly ids: readonly string[]
  }>
  readonly excludeIdentityIds?: readonly string[]
  readonly requireTogetherInSameFrame?: boolean
  readonly excludeOtherSpecies?: string | null
  readonly species?: string | null
  readonly year?: number | null
  readonly allowedFileLocationIds?: readonly number[] | null
  readonly applyLimit?: boolean
  readonly limit?: number
}

export interface VisibleIdentityEntry {
  readonly id: string
  readonly displayName: string
  readonly normalizedName: string
  readonly species: string
  readonly birthPrecision: string
  readonly birthDateIso: string | null
  readonly birthYear: number | null
  readonly terms: readonly string[]
}

function normalizeIdentityText(raw: string): string {
  return raw
    .normalize('NFKC')
    .replace(/[\u2018\u2019\u2032]/g, "'")
    .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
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
   * Loads visible named identities with their aliases and birth metadata in two queries
   * (zero N+1) for longest-match query parsing and puppy/age filtering.
   */
  public loadVisibleIdentities(): VisibleIdentityEntry[] {
    const db = this.catalog.getRawDb()
    const idRows = db
      .prepare(
        `SELECT id, display_name, normalized_name, species, birth_precision, birth_date_iso, birth_year
         FROM identities
         WHERE is_hidden = 0
           AND is_ignored_unknown = 0
           AND merged_into_identity_id IS NULL
           AND display_name IS NOT NULL
           AND TRIM(display_name) != ''`
      )
      .all() as Array<{
      id: string
      display_name: string
      normalized_name: string | null
      species: string
      birth_precision: string
      birth_date_iso: string | null
      birth_year: number | null
    }>
    if (idRows.length === 0) return []

    const aliasRows = db
      .prepare(
        `SELECT a.identity_id, a.alias, a.normalized_alias
         FROM identity_aliases a
         INNER JOIN identities i ON i.id = a.identity_id
         WHERE i.is_hidden = 0
           AND i.is_ignored_unknown = 0
           AND i.merged_into_identity_id IS NULL`
      )
      .all() as Array<{
      identity_id: string
      alias: string
      normalized_alias: string | null
    }>

    const aliasesByIdentity = new Map<string, string[]>()
    for (const a of aliasRows) {
      const norm = normalizeIdentityText(a.normalized_alias ?? a.alias)
      if (!norm) continue
      const list = aliasesByIdentity.get(a.identity_id)
      if (list) list.push(norm)
      else aliasesByIdentity.set(a.identity_id, [norm])
    }

    return idRows.map((r) => {
      const normName = normalizeIdentityText(r.normalized_name ?? r.display_name)
      const aliases = aliasesByIdentity.get(r.id) ?? []
      const terms = Array.from(new Set([normName, ...aliases].filter(Boolean)))
      return {
        id: r.id,
        displayName: r.display_name,
        normalizedName: normName,
        species: r.species,
        birthPrecision: r.birth_precision,
        birthDateIso: r.birth_date_iso,
        birthYear: r.birth_year,
        terms
      }
    })
  }

  /**
   * Resolves a human-readable name or alias to matching active identity IDs
   * using NFKC & curly-apostrophe normalization.
   */
  public resolveIdentityIdsByName(rawName: string): string[] {
    const normalized = normalizeIdentityText(rawName)
    if (!normalized) return []
    const db = this.catalog.getRawDb()
    const rows = db
      .prepare(
        `SELECT DISTINCT i.id, i.display_name, i.normalized_name, a.alias, a.normalized_alias
         FROM identities i
         LEFT JOIN identity_aliases a ON a.identity_id = i.id
         WHERE i.is_hidden = 0
           AND i.is_ignored_unknown = 0
           AND i.merged_into_identity_id IS NULL`
      )
      .all() as Array<{
      id: string
      display_name: string | null
      normalized_name: string | null
      alias: string | null
      normalized_alias: string | null
    }>
    const matched = new Set<string>()
    for (const r of rows) {
      const dn = r.display_name ? normalizeIdentityText(r.display_name) : ''
      const nn = r.normalized_name ? normalizeIdentityText(r.normalized_name) : ''
      const al = r.alias ? normalizeIdentityText(r.alias) : ''
      const nal = r.normalized_alias ? normalizeIdentityText(r.normalized_alias) : ''
      if (dn === normalized || nn === normalized || al === normalized || nal === normalized) {
        matched.add(r.id)
      }
    }
    return Array.from(matched)
  }

  /**
   * Loads active confirmed reference vectors grouped by identity for matching.
   * Strictly rejects stale observations whose hash does not match current active content
   * and excludes merged identities so species, quality, lookalike, and rejection rules
   * stay unified with photo recognition.
   */
  private loadReferenceVectors(subjectKind: 'human_face' | 'pet'): Map<
    string,
    Array<{
      identityId: string
      species: string
      qualityScore: number
      modelId: string
      preprocessingVersion: string
      ageBucket: string
      dateReliable: boolean
      vector: Float32Array
    }>
  > {
    const db = this.catalog.getRawDb()
    const rows = db
      .prepare(
        `SELECT io.identity_id,
                COALESCE(NULLIF(LOWER(i.species), 'animal'), LOWER(io.species)) AS eff_species,
                io.quality_score,
                COALESCE(ir.age_bucket, 'undated') AS age_bucket,
                ir.age_at_photo_years AS age_at_photo_years,
                ie.model_id,
                ie.preprocessing_version,
                ie.vector_blob
         FROM identity_observations io
         INNER JOIN identity_embeddings ie ON ie.observation_id = io.id
         INNER JOIN identities i ON i.id = io.identity_id
         LEFT JOIN identity_references ir ON ir.observation_id = io.id
         INNER JOIN discovery_observations obs
           ON obs.file_location_id = io.file_location_id AND obs.is_current = 1
         LEFT JOIN hash_observations ho
           ON ho.discovery_observation_id = obs.id AND ho.is_active = 1
         WHERE io.is_active = 1
           AND io.assignment_state = 'confirmed'
           AND io.subject_kind = ?
           AND io.identity_id IS NOT NULL
           AND ${CURRENT_IDENTITY_OBSERVATION_IO_SQL}
           AND i.is_hidden = 0
           AND i.is_ignored_unknown = 0
           AND i.merged_into_identity_id IS NULL
           AND i.recognition_enabled = 1`
      )
      .all(subjectKind) as Array<{
      identity_id: string
      eff_species: string | null
      quality_score: number | null
      age_bucket: string
      age_at_photo_years: number | null
      model_id: string
      preprocessing_version: string
      vector_blob: Uint8Array
    }>

    const rawByIdentity = new Map<
      string,
      Array<{
        identityId: string
        species: string
        qualityScore: number
        modelId: string
        preprocessingVersion: string
        ageBucket: string
        dateReliable: boolean
        vector: Float32Array
      }>
    >()
    for (const r of rows) {
      try {
        const vec = l2NormalizeFloat32(bufferToFloat32(r.vector_blob))
        const species = (r.eff_species || 'unknown').toLowerCase()
        const entry = {
          identityId: r.identity_id,
          species,
          qualityScore: r.quality_score ?? 0.5,
          modelId: r.model_id,
          preprocessingVersion: r.preprocessing_version,
          ageBucket: r.age_bucket || 'undated',
          dateReliable: r.age_at_photo_years !== null,
          vector: vec
        }
        const list = rawByIdentity.get(r.identity_id)
        if (list) list.push(entry)
        else rawByIdentity.set(r.identity_id, [entry])
      } catch {
        // Ignore corrupt/empty reference blobs
      }
    }

    const bank = new Map<
      string,
      Array<{
        identityId: string
        species: string
        qualityScore: number
        modelId: string
        preprocessingVersion: string
        ageBucket: string
        dateReliable: boolean
        vector: Float32Array
      }>
    >()
    const maxPerBucket = recognitionThresholds.ageAware.maxRefsPerBucket
    for (const [identityId, idRefs] of rawByIdentity.entries()) {
      bank.set(identityId, selectStratifiedReferenceBank(idRefs, maxPerBucket))
    }
    return bank
  }

  /**
   * Matches a normalized detection embedding against confirmed reference vectors
   * using the shared `matching-core.mjs` decision engine.
   */
  private matchEmbedding(
    vec: Float32Array,
    subjectKind: 'human_face' | 'pet',
    species: string,
    refsByIdentity: Map<
      string,
      Array<{
        identityId: string
        species: string
        qualityScore: number
        modelId: string
        preprocessingVersion: string
        ageBucket: string
        dateReliable: boolean
        vector: Float32Array
      }>
    >,
    lookalikePairs: Map<string, Set<string>>,
    embedderModelId?: string,
    preprocessingVersion?: string
  ): {
    identityId: string | null
    assignmentState: 'auto_matched' | 'needs_review' | 'unknown'
    suggestedIdentityId: string | null
    score: number | null
    margin: number | null
    reason: string | null
  } {
    if (refsByIdentity.size === 0) {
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
    const decision = decideObservationMatch({
      subjectKind,
      obs: {
        species: species.toLowerCase(),
        vector: vec,
        modelId: embedderModelId ?? undefined,
        preprocessingVersion: preprocessingVersion ?? undefined,
        rejectedIdentityIds: [],
        captureDateIso: null,
        dateReliable: false
      },
      refsByIdentity,
      thresholds,
      birthdayByIdentity: new Map(),
      ageAwareConfig: recognitionThresholds.ageAware,
      lookalikePairs
    })
    return {
      identityId: decision.identityId,
      assignmentState: decision.assignmentState,
      suggestedIdentityId: decision.suggestedIdentityId,
      score: decision.suggestionScore,
      margin: decision.suggestionMargin,
      reason: decision.suggestionReason
    }
  }

  /**
   * Atomically replaces stale automatic video observations for a file location
   * and inserts new timestamped detections with shared-identity matching.
   * Confirmed user assignments matching the current content hash are preserved.
   */
  public recordFrameIdentities(
    fileLocationId: number,
    discoveryObservationId: number,
    contentSha256: string,
    detections: readonly VideoFrameIdentityDetection[],
    options: { readonly modalities?: readonly ('human' | 'pet')[] } = {}
  ): VideoIdentityRecordSummary {
    const db = this.catalog.getRawDb()
    const targetModalities = options.modalities
    const replaceHuman = !targetModalities || targetModalities.includes('human')
    const replacePet = !targetModalities || targetModalities.includes('pet')
    const hasHumanDetections = detections.some((d) => d.subjectKind === 'human_face' && d.embedding)
    const hasPetDetections = detections.some((d) => d.subjectKind === 'pet' && d.embedding)
    const humanRefs = hasHumanDetections ? this.loadReferenceVectors('human_face') : new Map()
    const petRefs = hasPetDetections ? this.loadReferenceVectors('pet') : new Map()
    const humanLookalikes = computeLookalikePairs(
      humanRefs,
      'human_face',
      recognitionThresholds.ageAware.human.lookalikeCentroidThreshold
    )
    const petLookalikes = computeLookalikePairs(
      petRefs,
      'pet',
      recognitionThresholds.ageAware.pet.lookalikeCentroidThreshold
    )
    const nowMs = Date.now()

    let observationsInserted = 0
    let autoMatched = 0
    let needsReview = 0
    let unknown = 0

    db.exec('BEGIN IMMEDIATE;')
    try {
      // Deactivate any active observations from a DIFFERENT content hash or unproven dual-NULL
      // rows (even confirmed ones!) because the video bytes at this path have changed.
      db.prepare(
        `UPDATE identity_observations
         SET is_active = 0, updated_at_ms = ?
         WHERE file_location_id = ?
           AND media_kind = 'video'
           AND is_active = 1
           AND (
             (content_sha256 IS NOT NULL AND content_sha256 != ?)
             OR (content_sha256 IS NULL AND discovery_observation_id IS NULL)
             OR (content_sha256 IS NULL AND discovery_observation_id != ?)
           )`
      ).run(nowMs, fileLocationId, contentSha256, discoveryObservationId)

      // Deactivate stale auto-detected video observations for the modality(ies)
      // being replaced; never touch confirmed user labels on the same content hash.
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

      const pendingWrites: Array<{
        obsId: string
        det: VideoFrameIdentityDetection
        normalizedVec: Float32Array | null
        match: {
          identityId: string | null
          assignmentState: 'auto_matched' | 'needs_review' | 'unknown'
          suggestedIdentityId: string | null
          score: number | null
          margin: number | null
          reason: string | null
        }
      }> = []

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
        const lookalikes = det.subjectKind === 'human_face' ? humanLookalikes : petLookalikes
        const embedderModelId =
          det.embedderModelId ??
          (det.subjectKind === 'human_face' ? HUMAN_EMBEDDER_MODEL_ID : PET_EMBEDDER_MODEL_ID)
        const preprocessingVersion =
          det.preprocessingVersion ??
          (det.subjectKind === 'human_face'
            ? HUMAN_PREPROCESSING_VERSION
            : PET_PREPROCESSING_VERSION)

        const match = normalizedVec
          ? this.matchEmbedding(
              normalizedVec,
              det.subjectKind,
              det.species,
              refs,
              lookalikes,
              embedderModelId,
              preprocessingVersion
            )
          : {
              identityId: null,
              assignmentState: 'unknown' as const,
              suggestedIdentityId: null,
              score: null,
              margin: null,
              reason: null
            }

        pendingWrites.push({ obsId: randomUUID(), det, normalizedVec, match })
      }

      // Load preserved confirmed video observations so re-indexing never auto-matches a
      // second detection in the same scene/window to an already-confirmed identity.
      const confirmedVideoObs = db
        .prepare(
          `SELECT identity_id, subject_kind, video_timestamp_ms
           FROM identity_observations
           WHERE file_location_id = ?
             AND media_kind = 'video'
             AND assignment_state = 'confirmed'
             AND is_active = 1
             AND identity_id IS NOT NULL
             AND (content_sha256 = ? OR (content_sha256 IS NULL AND discovery_observation_id = ?))`
        )
        .all(fileLocationId, contentSha256, discoveryObservationId) as Array<{
        identity_id: string
        subject_kind: string
        video_timestamp_ms: number | null
      }>

      // Resolve same-frame sibling conflicts using sliding-window co-occurrence
      // (|t_a - t_b| <= VIDEO_CO_OCCURRENCE_WINDOW_MS) so grid boundaries never split a pair.
      for (const kind of ['human_face', 'pet'] as const) {
        const subset = pendingWrites.filter((w) => w.det.subjectKind === kind)
        if (subset.length === 0) continue
        const margin =
          kind === 'human_face' ? HUMAN_THRESHOLDS.autoMargin : PET_THRESHOLDS.autoMargin
        const confirmedForKind = confirmedVideoObs.filter((c) => c.subject_kind === kind)

        // First downgrade any auto-match that collides with an already-confirmed identity within window
        for (const w of subset) {
          if (w.match.assignmentState !== 'auto_matched' || !w.match.identityId) continue
          const ts = Math.max(0, Math.floor(w.det.timestampMs))
          const collidesWithConfirmed = confirmedForKind.some(
            (c) =>
              c.identity_id === w.match.identityId &&
              c.video_timestamp_ms !== null &&
              Math.abs(c.video_timestamp_ms - ts) <= VIDEO_CO_OCCURRENCE_WINDOW_MS
          )
          if (collidesWithConfirmed) {
            w.match = {
              ...w.match,
              identityId: null,
              assignmentState: 'needs_review',
              suggestedIdentityId: w.match.identityId,
              reason:
                'Another subject in this scene is already assigned this name — please confirm who is who'
            }
          }
        }

        // Group same-identity auto-matches by connected components within VIDEO_CO_OCCURRENCE_WINDOW_MS
        const autoByIdentity = new Map<string, typeof subset>()
        for (const w of subset) {
          if (w.match.assignmentState !== 'auto_matched' || !w.match.identityId) continue
          const list = autoByIdentity.get(w.match.identityId)
          if (list) list.push(w)
          else autoByIdentity.set(w.match.identityId, [w])
        }
        for (const group of autoByIdentity.values()) {
          if (group.length < 2) continue
          group.sort((a, b) => Math.max(0, a.det.timestampMs) - Math.max(0, b.det.timestampMs))
          let start = 0
          for (let end = 1; end <= group.length; end++) {
            const isBreak =
              end === group.length ||
              Math.max(0, group[end]!.det.timestampMs) -
                Math.max(0, group[end - 1]!.det.timestampMs) >
                VIDEO_CO_OCCURRENCE_WINDOW_MS
            if (isBreak) {
              const comp = group.slice(start, end)
              if (comp.length >= 2) {
                const obsById = new Map<string, { fileLocationId: number }>()
                const decisionInputs = comp.map((w) => {
                  obsById.set(w.obsId, { fileLocationId })
                  return {
                    observationId: w.obsId,
                    identityId: w.match.identityId,
                    assignmentState: w.match.assignmentState,
                    suggestedIdentityId: w.match.suggestedIdentityId,
                    suggestionScore: w.match.score,
                    suggestionMargin: w.match.margin,
                    suggestionReason: w.match.reason
                  }
                })
                const resolved = resolveSamePhotoSiblingConflicts(decisionInputs, obsById, margin)
                for (let i = 0; i < comp.length; i++) {
                  const r = resolved[i]
                  if (r) {
                    comp[i]!.match = {
                      identityId: r.identityId,
                      assignmentState: r.assignmentState,
                      suggestedIdentityId: r.suggestedIdentityId,
                      score: r.suggestionScore,
                      margin: r.suggestionMargin,
                      reason: r.suggestionReason
                    }
                  }
                }
              }
              start = end
            }
          }
        }
      }

      for (const { obsId, det, normalizedVec, match } of pendingWrites) {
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
   * Also deactivates unproven dual-NULL rows while preserving identity profiles.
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
               AND (
                 (content_sha256 IS NOT NULL AND content_sha256 != ?)
                 OR (content_sha256 IS NULL AND discovery_observation_id IS NULL)
                 OR (
                   content_sha256 IS NULL
                   AND discovery_observation_id NOT IN (
                     SELECT id FROM discovery_observations
                      WHERE file_location_id = ? AND is_current = 1
                   )
                 )
               )`
          )
          .run(Date.now(), fileLocationId, currentSha256, fileLocationId)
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
   * species, optional year, exclusions ("without other dogs", "without Molly"),
   * and same-scene co-occurrence ("Dobby and Molly together").
   */
  public searchVideosByIdentity(options: VideoIdentitySearchOptions): VideoIdentitySearchMatch[] {
    const db = this.catalog.getRawDb()
    const applyLimit = options.applyLimit !== false
    const limit = Math.max(1, Math.min(100, Math.floor(options.limit ?? 20)))
    const requestedNames = (options.identityNames ?? []).map((n) => n.trim()).filter(Boolean)
    const excludedNames = (options.excludeIdentityNames ?? []).map((n) => n.trim()).filter(Boolean)

    if (options.allowedFileLocationIds && options.allowedFileLocationIds.length === 0) {
      return []
    }

    const resolvedSets: Array<{ name: string; ids: Set<string> }> = []
    if (options.identityIdGroups && options.identityIdGroups.length > 0) {
      for (const group of options.identityIdGroups) {
        const cleanIds = group.ids.filter(Boolean)
        if (cleanIds.length === 0) return []
        resolvedSets.push({ name: group.label, ids: new Set(cleanIds) })
      }
    } else if (options.identityIds && options.identityIds.length > 0) {
      const lookupName = db.prepare(`SELECT display_name FROM identities WHERE id = ? LIMIT 1`)
      for (const directId of options.identityIds) {
        const row = lookupName.get(directId) as { display_name: string | null } | undefined
        const label = row?.display_name?.trim() || 'Recognized person or pet'
        resolvedSets.push({ name: label, ids: new Set([directId]) })
      }
    } else {
      for (const name of requestedNames) {
        const ids = this.resolveIdentityIdsByName(name)
        if (ids.length === 0) return []
        resolvedSets.push({ name, ids: new Set(ids) })
      }
    }

    const excludedIds = new Set<string>(options.excludeIdentityIds ?? [])
    for (const name of excludedNames) {
      for (const id of this.resolveIdentityIdsByName(name)) {
        excludedIds.add(id)
      }
    }

    const baseWhere: string[] = [
      `io.media_kind = 'video'`,
      `io.is_active = 1`,
      CURRENT_IDENTITY_OBSERVATION_IO_SQL
    ]
    const baseParams: (string | number)[] = []

    if (options.species && resolvedSets.length === 0) {
      baseWhere.push(`LOWER(io.species) = ?`)
      baseWhere.push(
        `(i.id IS NULL OR (i.is_hidden = 0 AND i.is_ignored_unknown = 0 AND i.merged_into_identity_id IS NULL))`
      )
      baseParams.push(options.species.trim().toLowerCase())
    }
    if (options.year !== null && options.year !== undefined) {
      const localStart = new Date(options.year, 0, 1, 0, 0, 0, 0).getTime()
      const localEnd = new Date(options.year + 1, 0, 1, 0, 0, 0, 0).getTime()
      const yFrom = `${options.year}-01-01`
      const yTo = `${options.year}-12-31`
      baseWhere.push(
        `((vmm.capture_calendar_date IS NOT NULL AND vmm.capture_calendar_date >= ? AND vmm.capture_calendar_date <= ?) OR (vmm.capture_calendar_date IS NULL AND obs.filesystem_mtime_ms IS NOT NULL AND obs.filesystem_mtime_ms >= ? AND obs.filesystem_mtime_ms < ?))`
      )
      baseParams.push(yFrom, yTo, localStart, localEnd)
    }

    type ObsRow = {
      file_location_id: number
      file_name: string
      original_path: string
      video_timestamp_ms: number | null
      identity_id: string | null
      display_name: string | null
      species: string
      assignment_state: 'confirmed' | 'auto_matched' | 'needs_review' | 'unknown'
      score: number
    }

    const selectCols = `
      SELECT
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
      LEFT JOIN video_media_metadata vmm
        ON vmm.file_location_id = fl.id
       AND vmm.discovery_observation_id = obs.id
       AND (vmm.content_sha256 IS NULL OR vmm.content_sha256 = ho.sha256)
      LEFT JOIN identities i ON i.id = io.identity_id
    `

    // Narrow to candidate video IDs via SQL first when identityNames/identityIds or allowedFileLocationIds are provided.
    let candidateVideoIds: number[] | null = options.allowedFileLocationIds
      ? Array.from(new Set(options.allowedFileLocationIds))
      : null

    if (resolvedSets.length > 0) {
      const matchedIdSets: Set<number>[] = []
      const allowedSet = candidateVideoIds ? new Set(candidateVideoIds) : null

      for (const idSet of resolvedSets) {
        const idsArr = Array.from(idSet.ids)
        const found = new Set<number>()
        for (const idChunk of chunkIds(idsArr)) {
          const idPlaceholders = idChunk.map(() => '?').join(', ')
          if (allowedSet) {
            for (const chunk of chunkIds(candidateVideoIds!)) {
              const locPlaceholders = chunk.map(() => '?').join(', ')
              const qRows = db
                .prepare(
                  `SELECT DISTINCT io.file_location_id
                   FROM identity_observations io
                   INNER JOIN file_locations fl ON fl.id = io.file_location_id
                   INNER JOIN discovery_observations obs ON obs.file_location_id = fl.id AND obs.is_current = 1
                   INNER JOIN hash_observations ho ON ho.discovery_observation_id = obs.id AND ho.is_active = 1
                   LEFT JOIN video_media_metadata vmm
                     ON vmm.file_location_id = fl.id
                    AND vmm.discovery_observation_id = obs.id
                    AND (vmm.content_sha256 IS NULL OR vmm.content_sha256 = ho.sha256)
                   LEFT JOIN identities i ON i.id = io.identity_id
                   WHERE ${baseWhere.join(' AND ')}
                     AND io.assignment_state IN ('confirmed', 'auto_matched')
                     AND io.identity_id IN (${idPlaceholders})
                     AND io.file_location_id IN (${locPlaceholders})`
                )
                .all(...baseParams, ...idChunk, ...chunk) as Array<{ file_location_id: number }>
              for (const r of qRows) found.add(r.file_location_id)
            }
          } else {
            const qRows = db
              .prepare(
                `SELECT DISTINCT io.file_location_id
                 FROM identity_observations io
                 INNER JOIN file_locations fl ON fl.id = io.file_location_id
                 INNER JOIN discovery_observations obs ON obs.file_location_id = fl.id AND obs.is_current = 1
                 INNER JOIN hash_observations ho ON ho.discovery_observation_id = obs.id AND ho.is_active = 1
                 LEFT JOIN video_media_metadata vmm
                   ON vmm.file_location_id = fl.id
                  AND vmm.discovery_observation_id = obs.id
                  AND (vmm.content_sha256 IS NULL OR vmm.content_sha256 = ho.sha256)
                 LEFT JOIN identities i ON i.id = io.identity_id
                 WHERE ${baseWhere.join(' AND ')}
                   AND io.assignment_state IN ('confirmed', 'auto_matched')
                   AND io.identity_id IN (${idPlaceholders})`
              )
              .all(...baseParams, ...idChunk) as Array<{ file_location_id: number }>
            for (const r of qRows) found.add(r.file_location_id)
          }
        }
        matchedIdSets.push(found)
        if (found.size === 0) return []
      }

      // Intersect across all required identities
      const [firstSet, ...restSets] = matchedIdSets
      candidateVideoIds = Array.from(firstSet!).filter((vidId) =>
        restSets.every((s) => s.has(vidId))
      )
      if (candidateVideoIds.length === 0) return []
    }

    // Load observations ONLY for matching candidate videos (chunked <= 500 to stay well under SQLite limits).
    const rows: ObsRow[] = []
    if (candidateVideoIds !== null) {
      for (const chunk of chunkIds(candidateVideoIds)) {
        const locPlaceholders = chunk.map(() => '?').join(', ')
        const chunkRows = db
          .prepare(
            `${selectCols}
             WHERE ${baseWhere.join(' AND ')}
               AND io.file_location_id IN (${locPlaceholders})
             ORDER BY io.file_location_id ASC, COALESCE(io.video_timestamp_ms, 0) ASC`
          )
          .all(...baseParams, ...chunk) as ObsRow[]
        for (const r of chunkRows) rows.push(r)
      }
    } else {
      const allRows = db
        .prepare(
          `${selectCols}
           WHERE ${baseWhere.join(' AND ')}
           ORDER BY io.file_location_id ASC, COALESCE(io.video_timestamp_ms, 0) ASC`
        )
        .all(...baseParams) as ObsRow[]
      for (const r of allRows) rows.push(r)
    }

    const byVideo = new Map<number, ObsRow[]>()
    for (const row of rows) {
      const list = byVideo.get(row.file_location_id)
      if (list) list.push(row)
      else byVideo.set(row.file_location_id, [row])
    }

    const matches: VideoIdentitySearchMatch[] = []
    for (const [fileLocationId, obsRows] of byVideo.entries()) {
      const first = obsRows[0]!

      // Exclude videos containing explicitly excluded named identities
      if (excludedIds.size > 0) {
        const hasExcludedIdentity = obsRows.some(
          (r) =>
            r.identity_id !== null &&
            (r.assignment_state === 'confirmed' || r.assignment_state === 'auto_matched') &&
            excludedIds.has(r.identity_id)
        )
        if (hasExcludedIdentity) continue
      }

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

    const sorted = matches.sort((a, b) => b.score - a.score || a.fileLocationId - b.fileLocationId)
    return applyLimit ? sorted.slice(0, limit) : sorted
  }
}
