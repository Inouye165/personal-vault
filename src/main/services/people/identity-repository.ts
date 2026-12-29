import { resolveSubjectSearch } from './subject-search'
import { randomUUID } from 'node:crypto'
import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import { evaluatePreBirthConflict } from '../../../shared/people/matching-core.mjs'
import recognitionThresholds from '../../../shared/people/recognition-thresholds.json'
import { bufferToFloat32, computeAgeBucket, computeBboxIoU, float32ToBuffer } from './math'
import {
  CURRENT_IDENTITY_OBSERVATION_O_SQL,
  currentIdentityObservationSql
} from './identity-observation-policy'
import type {
  AssignObservationInput,
  BirthdaySpec,
  CreateAutoObservationInput,
  CreateIdentityInput,
  CreateManualObservationInput,
  IdentityAssignmentState,
  IdentityDetailDto,
  IdentityFilter,
  IdentityIndexJobRecord,
  IdentityJobItemRecord,
  IdentityKind,
  IdentityObservationDto,
  IdentityPhotoItemDto,
  IdentityReferenceVector,
  IdentitySortOrder,
  IdentitySubjectKind,
  IdentitySummaryDto,
  MatchUpdateDecision,
  NormalizedBbox,
  PendingMatchObservation,
  PeopleListIdentitiesResponse,
  PeopleLookupMatchDto,
  PeopleReviewQueueItem,
  UpdateIdentityInput
} from './types'

function normalizeText(value: string): string {
  return value
    .normalize('NFKC')
    .replace(/[\u2018\u2019\u2032]/g, "'")
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase()
}

const EFFECTIVE_DATE_EXPR =
  "CASE WHEN uda.date_precision = 'unreliable_exif' THEN uda.date_from ELSE COALESCE(uda.date_from, tm.capture_calendar_date) END"

const EFFECTIVE_DISPLAY_EXPR =
  "CASE WHEN uda.date_precision = 'unreliable_exif' THEN COALESCE(uda.display_label, uda.date_from) ELSE COALESCE(uda.display_label, uda.date_from, tm.capture_calendar_date) END"

function currentTechMetaJoin(fileLocationExpr: string): string {
  return `LEFT JOIN photo_technical_metadata tm ON tm.id = (
    SELECT t2.id FROM photo_technical_metadata t2
    WHERE t2.file_location_id = ${fileLocationExpr} AND t2.is_current = 1
    ORDER BY t2.parser_recipe_version DESC, t2.id DESC LIMIT 1
  )`
}

function defaultSpeciesForKind(kind: IdentityKind): string {
  return kind === 'person' ? 'human' : 'dog'
}

function expectedSubjectKindForIdentityKind(kind: IdentityKind): 'human_face' | 'pet' {
  return kind === 'person' ? 'human_face' : 'pet'
}

function isEmbeddingModelCompatibleWithKind(
  modelId: string | null | undefined,
  kind: IdentityKind
): boolean {
  if (!modelId) return false
  const lower = modelId.toLowerCase()
  if (kind === 'person') {
    return !lower.includes('dinov2')
  }
  return !lower.includes('sface')
}

interface RawIdentityRow {
  id: string
  kind: string
  species: string
  display_name: string | null
  normalized_name: string | null
  is_named: number
  birth_precision: string
  birth_date_iso: string | null
  birth_year: number | null
  birth_window_days: number | null
  death_date_iso: string | null
  preferred_observation_id: string | null
  preferred_file_location_id: number | null
  preferred_bbox_x: number | null
  preferred_bbox_y: number | null
  preferred_bbox_w: number | null
  preferred_bbox_h: number | null
  recognition_enabled: number
  is_hidden: number
  is_ignored_unknown: number
  is_pinned?: number
  last_viewed_at_ms?: number | null
  photo_count: number
  confirmed_count: number
  needs_review_count: number
  earliest_capture_date: string | null
  latest_capture_date: string | null
  created_at_ms: number
  updated_at_ms: number
}

interface RawObservationRow {
  id: string
  file_location_id: number
  discovery_observation_id: number
  media_kind: string
  subject_kind: string
  species: string
  bbox_x: number
  bbox_y: number
  bbox_w: number
  bbox_h: number
  detection_source: string
  detection_confidence: number | null
  quality_score: number | null
  identity_id: string | null
  identity_name: string | null
  identity_kind: string | null
  assignment_state: string
  suggested_identity_id: string | null
  suggested_identity_name: string | null
  suggestion_score: number | null
  suggestion_reason: string | null
  cluster_id: string | null
  created_at_ms: number
  updated_at_ms: number
}

export class IdentityRepository {
  public constructor(private readonly db: DatabaseSync) {}

  private runInTransaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE TRANSACTION;')
    try {
      const result = fn()
      this.db.exec('COMMIT;')
      return result
    } catch (err) {
      try {
        this.db.exec('ROLLBACK;')
      } catch {
        // ignore rollback failure
      }
      throw err
    }
  }

  private recordUndoAction(
    actionKind: string,
    summary: string,
    snapshot: unknown,
    now: number
  ): void {
    this.db
      .prepare(
        `INSERT INTO identity_action_history (id, action_kind, summary, snapshot_json, undone_at_ms, created_at_ms)
         VALUES (?, ?, ?, ?, NULL, ?);`
      )
      .run(randomUUID(), actionKind, summary, JSON.stringify(snapshot), now)
  }

  private mapIdentitySummary(row: RawIdentityRow): IdentitySummaryDto {
    const hasPreferredBox =
      row.preferred_file_location_id !== null &&
      row.preferred_bbox_x !== null &&
      row.preferred_bbox_y !== null &&
      row.preferred_bbox_w !== null &&
      row.preferred_bbox_h !== null

    return {
      id: row.id,
      kind: row.kind as IdentityKind,
      species: row.species,
      displayName: row.display_name,
      isNamed: row.is_named === 1,
      birthday: {
        precision: row.birth_precision as BirthdaySpec['precision'],
        isoDate: row.birth_date_iso,
        year: row.birth_year,
        windowDays: row.birth_window_days
      },
      deathDateIso: row.death_date_iso,
      preferredObservationId: row.preferred_observation_id,
      preferredFileLocationId: row.preferred_file_location_id,
      preferredBbox: hasPreferredBox
        ? {
            x: Number(row.preferred_bbox_x),
            y: Number(row.preferred_bbox_y),
            w: Number(row.preferred_bbox_w),
            h: Number(row.preferred_bbox_h)
          }
        : null,
      recognitionEnabled: row.recognition_enabled === 1,
      isHidden: row.is_hidden === 1,
      isIgnoredUnknown: row.is_ignored_unknown === 1,
      isPinned: row.is_pinned === 1,
      lastViewedAtMs:
        row.last_viewed_at_ms !== null && row.last_viewed_at_ms !== undefined
          ? Number(row.last_viewed_at_ms)
          : null,
      photoCount: Number(row.photo_count ?? 0),
      confirmedCount: Number(row.confirmed_count ?? 0),
      needsReviewCount: Number(row.needs_review_count ?? 0),
      earliestCaptureDate: row.earliest_capture_date ?? null,
      latestCaptureDate: row.latest_capture_date ?? null,
      createdAtMs: Number(row.created_at_ms),
      updatedAtMs: Number(row.updated_at_ms)
    }
  }

  private mapObservationRow(row: RawObservationRow): IdentityObservationDto {
    return {
      id: row.id,
      fileLocationId: Number(row.file_location_id),
      discoveryObservationId: Number(row.discovery_observation_id),
      mediaKind: row.media_kind === 'video' ? 'video' : 'photo',
      subjectKind: row.subject_kind as IdentitySubjectKind,
      species: row.species,
      bbox: {
        x: Number(row.bbox_x),
        y: Number(row.bbox_y),
        w: Number(row.bbox_w),
        h: Number(row.bbox_h)
      },
      detectionSource: row.detection_source as 'auto_detector' | 'user_manual',
      detectionConfidence:
        row.detection_confidence !== null && row.detection_confidence !== undefined
          ? Number(row.detection_confidence)
          : null,
      qualityScore:
        row.quality_score !== null && row.quality_score !== undefined
          ? Number(row.quality_score)
          : null,
      identityId: row.identity_id,
      identityName: row.identity_name,
      identityKind: (row.identity_kind as IdentityKind | null) ?? null,
      assignmentState: row.assignment_state as IdentityAssignmentState,
      suggestedIdentityId: row.suggested_identity_id,
      suggestedIdentityName: row.suggested_identity_name,
      suggestionScore:
        row.suggestion_score !== null && row.suggestion_score !== undefined
          ? Number(row.suggestion_score)
          : null,
      suggestionReason: row.suggestion_reason,
      clusterId: row.cluster_id,
      createdAtMs: Number(row.created_at_ms),
      updatedAtMs: Number(row.updated_at_ms)
    }
  }

  private getIdentitySummarySelectSql(): string {
    return `
      SELECT
        i.*,
        COALESCE(pref.file_location_id, rep.file_location_id) AS preferred_file_location_id,
        COALESCE(pref.bbox_x, rep.bbox_x) AS preferred_bbox_x,
        COALESCE(pref.bbox_y, rep.bbox_y) AS preferred_bbox_y,
        COALESCE(pref.bbox_w, rep.bbox_w) AS preferred_bbox_w,
        COALESCE(pref.bbox_h, rep.bbox_h) AS preferred_bbox_h,
        COALESCE(stats.photo_count, 0) AS photo_count,
        COALESCE(stats.confirmed_count, 0) AS confirmed_count,
        COALESCE(rev_stats.needs_review_count, 0) AS needs_review_count,
        stats.earliest_capture_date,
        stats.latest_capture_date
      FROM identities i
      LEFT JOIN identity_observations pref
        ON pref.id = i.preferred_observation_id
       AND pref.is_active = 1
       AND (pref.identity_id = i.id OR pref.suggested_identity_id = i.id)
       AND EXISTS (
         SELECT 1 FROM discovery_observations pd
         LEFT JOIN hash_observations ph ON ph.discovery_observation_id = pd.id AND ph.is_active = 1
         WHERE pd.file_location_id = pref.file_location_id
           AND pd.is_current = 1
           AND ${currentIdentityObservationSql('pref', 'ph', 'pd')}
       )
      LEFT JOIN identity_observations rep
        ON rep.id = (
          SELECT o2.id
          FROM identity_observations o2
          JOIN discovery_observations d2 ON d2.file_location_id = o2.file_location_id AND d2.is_current = 1
          LEFT JOIN hash_observations h2 ON h2.discovery_observation_id = d2.id AND h2.is_active = 1
          WHERE o2.identity_id = i.id AND o2.is_active = 1
            AND ${currentIdentityObservationSql('o2', 'h2', 'd2')}
          ORDER BY
            CASE o2.assignment_state WHEN 'confirmed' THEN 0 WHEN 'auto_matched' THEN 1 ELSE 2 END,
            COALESCE(o2.quality_score, 0) DESC,
            o2.created_at_ms ASC
          LIMIT 1
        )
      LEFT JOIN (
        SELECT
          o.identity_id,
          COUNT(DISTINCT o.file_location_id) AS photo_count,
          SUM(CASE WHEN o.assignment_state = 'confirmed' THEN 1 ELSE 0 END) AS confirmed_count,
          MIN(${EFFECTIVE_DATE_EXPR}) AS earliest_capture_date,
          MAX(${EFFECTIVE_DATE_EXPR}) AS latest_capture_date
        FROM identity_observations o
        JOIN discovery_observations d ON d.file_location_id = o.file_location_id AND d.is_current = 1
        LEFT JOIN hash_observations h ON h.discovery_observation_id = d.id AND h.is_active = 1
        LEFT JOIN photo_user_date_annotations uda ON uda.file_location_id = o.file_location_id
        ${currentTechMetaJoin('o.file_location_id')}
        WHERE o.is_active = 1
          AND o.identity_id IS NOT NULL
          AND ${CURRENT_IDENTITY_OBSERVATION_O_SQL}
        GROUP BY o.identity_id
      ) stats ON stats.identity_id = i.id
      LEFT JOIN (
        SELECT
          o.suggested_identity_id AS identity_id,
          COUNT(*) AS needs_review_count
        FROM identity_observations o
        JOIN discovery_observations d ON d.file_location_id = o.file_location_id AND d.is_current = 1
        LEFT JOIN hash_observations h ON h.discovery_observation_id = d.id AND h.is_active = 1
        WHERE o.is_active = 1
          AND o.assignment_state = 'needs_review'
          AND o.suggested_identity_id IS NOT NULL
          AND ${CURRENT_IDENTITY_OBSERVATION_O_SQL}
        GROUP BY o.suggested_identity_id
      ) rev_stats ON rev_stats.identity_id = i.id
    `
  }

  private syncReferenceRow(observationId: string, now: number): void {
    const row = this.db
      .prepare(
        `
        SELECT
          o.id, o.identity_id, o.subject_kind, o.assignment_state, o.is_active,
          i.kind, i.birth_precision, i.birth_date_iso, i.birth_year, i.birth_window_days,
          ${EFFECTIVE_DATE_EXPR} AS effective_date
        FROM identity_observations o
        LEFT JOIN identities i ON i.id = o.identity_id
        LEFT JOIN photo_user_date_annotations uda ON uda.file_location_id = o.file_location_id
        ${currentTechMetaJoin('o.file_location_id')}
        WHERE o.id = ?;
      `
      )
      .get(observationId) as
      | {
          id: string
          identity_id: string | null
          subject_kind: string
          assignment_state: string
          is_active: number
          kind: IdentityKind | null
          birth_precision: BirthdaySpec['precision'] | null
          birth_date_iso: string | null
          birth_year: number | null
          birth_window_days: number | null
          effective_date: string | null
        }
      | undefined

    this.db.prepare('DELETE FROM identity_references WHERE observation_id = ?;').run(observationId)

    if (
      !row ||
      row.is_active !== 1 ||
      row.assignment_state !== 'confirmed' ||
      !row.identity_id ||
      !row.kind
    ) {
      return
    }

    // Strict modality guard: never store a human_face reference for a pet or vice versa
    const expectedSubject = expectedSubjectKindForIdentityKind(row.kind)
    if (row.subject_kind !== expectedSubject) {
      return
    }

    // Require at least one embedding matching the target modality's model family
    const embeddings = this.db
      .prepare('SELECT model_id FROM identity_embeddings WHERE observation_id = ?;')
      .all(observationId) as Array<{ model_id: string | null }>
    const hasCompatibleEmbedding = embeddings.some((e) =>
      isEmbeddingModelCompatibleWithKind(e.model_id, row.kind!)
    )
    if (!hasCompatibleEmbedding) {
      return
    }

    const birthday: BirthdaySpec = {
      precision: row.birth_precision ?? 'unknown',
      isoDate: row.birth_date_iso,
      year: row.birth_year,
      windowDays: row.birth_window_days
    }
    const { bucket, ageYears } = computeAgeBucket(row.kind, birthday, row.effective_date)
    this.db
      .prepare(
        `INSERT INTO identity_references (observation_id, identity_id, age_bucket, age_at_photo_years, created_at_ms)
         VALUES (?, ?, ?, ?, ?);`
      )
      .run(observationId, row.identity_id, bucket, ageYears, now)
  }

  /**
   * Idempotent startup hygiene: removes any identity_references rows whose
   * observation subject_kind or embedding model does not match the identity's kind
   * (e.g. a legacy SFace human reference merged into a dog profile).
   * Never deletes photo associations or identity_observations.
   */
  public cleanupIncompatibleReferences(): number {
    const rows = this.db
      .prepare(
        `SELECT r.observation_id, o.subject_kind, i.kind, e.model_id
         FROM identity_references r
         LEFT JOIN identity_observations o ON o.id = r.observation_id
         LEFT JOIN identities i ON i.id = r.identity_id
         LEFT JOIN identity_embeddings e ON e.observation_id = r.observation_id;`
      )
      .all() as Array<{
      observation_id: string
      subject_kind: string | null
      kind: IdentityKind | null
      model_id: string | null
    }>

    const byObs = new Map<
      string,
      { subjectKind: string | null; kind: IdentityKind | null; models: (string | null)[] }
    >()
    for (const r of rows) {
      const existing = byObs.get(r.observation_id)
      if (existing) {
        existing.models.push(r.model_id)
      } else {
        byObs.set(r.observation_id, {
          subjectKind: r.subject_kind,
          kind: r.kind,
          models: [r.model_id]
        })
      }
    }

    const toDelete: string[] = []
    for (const [obsId, info] of byObs.entries()) {
      if (!info.kind || !info.subjectKind) {
        toDelete.push(obsId)
        continue
      }
      if (info.subjectKind !== expectedSubjectKindForIdentityKind(info.kind)) {
        toDelete.push(obsId)
        continue
      }
      if (!info.models.some((m) => isEmbeddingModelCompatibleWithKind(m, info.kind!))) {
        toDelete.push(obsId)
      }
    }

    if (toDelete.length === 0) return 0
    const delStmt = this.db.prepare('DELETE FROM identity_references WHERE observation_id = ?;')
    this.runInTransaction(() => {
      for (const obsId of toDelete) {
        delStmt.run(obsId)
      }
    })
    return toDelete.length
  }

  private syncAllReferencesForIdentity(identityId: string, now: number): void {
    const rows = this.db
      .prepare(
        `SELECT id FROM identity_observations WHERE identity_id = ? AND assignment_state = 'confirmed' AND is_active = 1;`
      )
      .all(identityId) as Array<{ id: string }>
    for (const r of rows) {
      this.syncReferenceRow(r.id, now)
    }
  }

  public getIdentityDetail(identityId: string): IdentityDetailDto | null {
    const row = this.db
      .prepare(
        `${this.getIdentitySummarySelectSql()} WHERE i.id = ? AND i.merged_into_identity_id IS NULL;`
      )
      .get(identityId) as RawIdentityRow | undefined
    if (!row) return null

    const aliases = this.db
      .prepare('SELECT id, alias FROM identity_aliases WHERE identity_id = ? ORDER BY id ASC;')
      .all(identityId) as Array<{ id: number; alias: string }>

    const relationships = this.db
      .prepare(
        `SELECT r.id, r.related_to_identity_id, i2.display_name AS related_to_name, r.relationship_label
         FROM identity_relationships r
         LEFT JOIN identities i2 ON i2.id = r.related_to_identity_id
         WHERE r.identity_id = ?
         ORDER BY r.id ASC;`
      )
      .all(identityId) as Array<{
      id: number
      related_to_identity_id: string | null
      related_to_name: string | null
      relationship_label: string
    }>

    const mismatchedRow = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM identity_observations
         WHERE identity_id = ? AND is_active = 1 AND subject_kind != ?;`
      )
      .get(identityId, expectedSubjectKindForIdentityKind(row.kind as IdentityKind)) as {
      cnt: number
    }

    return {
      ...this.mapIdentitySummary(row),
      mismatchedObservationCount: Number(mismatchedRow?.cnt ?? 0),
      aliases: aliases.map((a) => ({ id: Number(a.id), alias: a.alias })),
      relationships: relationships.map((r) => ({
        id: Number(r.id),
        relatedToIdentityId: r.related_to_identity_id,
        relatedToName: r.related_to_name,
        label: r.relationship_label
      }))
    }
  }

  public listIdentities(options?: {
    readonly filter?: IdentityFilter
    readonly query?: string
    readonly includeHidden?: boolean
    readonly offset?: number
    readonly limit?: number
  }): PeopleListIdentitiesResponse {
    const filter = options?.filter ?? 'everyone'
    const includeHidden = options?.includeHidden ?? false
    const offset = Math.max(0, options?.offset ?? 0)
    const limit = Math.min(200, Math.max(1, options?.limit ?? 100))
    const query = options?.query?.trim() ? normalizeText(options.query) : ''

    const baseSql = this.getIdentitySummarySelectSql()
    const allRows = this.db
      .prepare(
        `${baseSql} WHERE i.merged_into_identity_id IS NULL ORDER BY i.is_named DESC, COALESCE(stats.photo_count, 0) DESC, i.updated_at_ms DESC;`
      )
      .all() as unknown as RawIdentityRow[]

    const mapped = allRows.map((r) => this.mapIdentitySummary(r))
    const visible = includeHidden
      ? mapped
      : mapped.filter((m) => !m.isHidden && !m.isIgnoredUnknown)

    const counts = {
      everyone: visible.length,
      people: visible.filter((m) => m.kind === 'person').length,
      pets: visible.filter((m) => m.kind === 'pet').length,
      unnamed: visible.filter((m) => !m.isNamed).length,
      needsReview: visible.filter((m) => m.needsReviewCount > 0).length
    }

    let filtered = visible.filter((m) => {
      if (filter === 'people') return m.kind === 'person'
      if (filter === 'pets') return m.kind === 'pet'
      if (filter === 'unnamed') return !m.isNamed
      if (filter === 'needs_review') return m.needsReviewCount > 0
      return true
    })

    if (query) {
      const escapedQuery = query.replace(/[\\%_]/g, '\\$&')
      const aliasMatches = new Set(
        (
          this.db
            .prepare(
              "SELECT DISTINCT identity_id FROM identity_aliases WHERE normalized_alias LIKE ? ESCAPE '\\';"
            )
            .all(`%${escapedQuery}%`) as Array<{ identity_id: string }>
        ).map((r) => r.identity_id)
      )
      filtered = filtered.filter(
        (m) =>
          (m.displayName && normalizeText(m.displayName).includes(query)) ||
          m.species.toLowerCase().includes(query) ||
          aliasMatches.has(m.id)
      )
    }

    return {
      items: filtered.slice(offset, offset + limit),
      totalCount: filtered.length,
      counts
    }
  }

  private insertIdentityRow(input: CreateIdentityInput, now: number): string {
    const id = randomUUID()
    const species = (input.species?.trim() || defaultSpeciesForKind(input.kind)).toLowerCase()
    const displayName = input.displayName?.trim() || null
    const isNamed = input.isNamed ?? Boolean(displayName)
    const normalizedName = displayName ? normalizeText(displayName) : null
    const birthday = input.birthday ?? { precision: 'unknown' as const }

    this.db
      .prepare(
        `INSERT INTO identities (
          id, kind, species, display_name, normalized_name, is_named,
          birth_precision, birth_date_iso, birth_year, birth_window_days, death_date_iso,
          preferred_observation_id, recognition_enabled, is_hidden, is_ignored_unknown,
          merged_into_identity_id, created_at_ms, updated_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 1, 0, 0, NULL, ?, ?);`
      )
      .run(
        id,
        input.kind,
        species,
        displayName,
        normalizedName,
        isNamed ? 1 : 0,
        birthday.precision,
        birthday.isoDate ?? null,
        birthday.year ?? null,
        birthday.windowDays ?? null,
        input.deathDateIso ?? null,
        now,
        now
      )

    if (input.aliases) {
      for (const rawAlias of input.aliases) {
        const alias = rawAlias.trim()
        if (!alias) continue
        this.db
          .prepare(
            `INSERT OR IGNORE INTO identity_aliases (identity_id, alias, normalized_alias, created_at_ms)
             VALUES (?, ?, ?, ?);`
          )
          .run(id, alias, normalizeText(alias), now)
      }
    }

    if (input.relationships) {
      for (const rel of input.relationships) {
        const label = rel.label.trim()
        if (!label) continue
        this.db
          .prepare(
            `INSERT INTO identity_relationships (
              identity_id, related_to_identity_id, relationship_label, normalized_label, source, created_at_ms
            ) VALUES (?, ?, ?, ?, 'user', ?);`
          )
          .run(id, rel.relatedToIdentityId ?? null, label, normalizeText(label), now)
      }
    }

    return id
  }

  public createIdentity(input: CreateIdentityInput): IdentityDetailDto {
    const now = Date.now()
    let id = ''
    this.runInTransaction(() => {
      id = this.insertIdentityRow(input, now)
    })

    const created = this.getIdentityDetail(id)
    if (!created) throw new Error('Failed to load created identity')
    return created
  }

  public updateIdentity(input: UpdateIdentityInput): IdentityDetailDto {
    const now = Date.now()
    const before = this.getIdentityDetail(input.identityId)
    if (!before) {
      throw new Error(`Identity not found: ${input.identityId}`)
    }

    this.runInTransaction(() => {
      const nextKind = input.kind ?? before.kind
      const nextSpecies = (input.species?.trim() || before.species).toLowerCase()
      const nextDisplayName =
        input.displayName !== undefined ? input.displayName?.trim() || null : before.displayName
      const nextIsNamed = nextDisplayName !== null
      const nextNormalizedName = nextDisplayName ? normalizeText(nextDisplayName) : null
      const nextBirthday = input.birthday ?? before.birthday
      const nextDeath = input.deathDateIso !== undefined ? input.deathDateIso : before.deathDateIso
      const nextPreferred =
        input.preferredObservationId !== undefined
          ? input.preferredObservationId
          : before.preferredObservationId
      if (input.preferredObservationId) {
        const validPref = this.db
          .prepare(
            `SELECT 1 FROM identity_observations
             WHERE id = ? AND is_active = 1 AND (identity_id = ? OR suggested_identity_id = ?);`
          )
          .get(input.preferredObservationId, input.identityId, input.identityId)
        if (!validPref) {
          throw new Error('Preferred portrait observation must belong to this profile.')
        }
      }
      const nextRecEnabled =
        input.recognitionEnabled !== undefined
          ? input.recognitionEnabled
          : before.recognitionEnabled
      const nextHidden = input.isHidden !== undefined ? input.isHidden : before.isHidden
      const nextIgnored =
        input.isIgnoredUnknown !== undefined ? input.isIgnoredUnknown : before.isIgnoredUnknown
      const nextPinned = input.isPinned !== undefined ? input.isPinned : Boolean(before.isPinned)

      this.db
        .prepare(
          `UPDATE identities
           SET kind = ?, species = ?, display_name = ?, normalized_name = ?, is_named = ?,
               birth_precision = ?, birth_date_iso = ?, birth_year = ?, birth_window_days = ?,
               death_date_iso = ?, preferred_observation_id = ?, recognition_enabled = ?,
               is_hidden = ?, is_ignored_unknown = ?, is_pinned = ?, updated_at_ms = ?
           WHERE id = ?;`
        )
        .run(
          nextKind,
          nextSpecies,
          nextDisplayName,
          nextNormalizedName,
          nextIsNamed ? 1 : 0,
          nextBirthday.precision,
          nextBirthday.isoDate ?? null,
          nextBirthday.year ?? null,
          nextBirthday.windowDays ?? null,
          nextDeath ?? null,
          nextPreferred ?? null,
          nextRecEnabled ? 1 : 0,
          nextHidden ? 1 : 0,
          nextIgnored ? 1 : 0,
          nextPinned ? 1 : 0,
          now,
          input.identityId
        )

      if (input.aliases !== undefined) {
        this.db.prepare('DELETE FROM identity_aliases WHERE identity_id = ?;').run(input.identityId)
        for (const rawAlias of input.aliases) {
          const alias = rawAlias.trim()
          if (!alias) continue
          this.db
            .prepare(
              `INSERT OR IGNORE INTO identity_aliases (identity_id, alias, normalized_alias, created_at_ms)
               VALUES (?, ?, ?, ?);`
            )
            .run(input.identityId, alias, normalizeText(alias), now)
        }
      }

      let seededReference: {
        readonly observationId: string
        readonly previousAssignmentState: IdentityAssignmentState
      } | null = null

      if (!before.isNamed && nextIsNamed && before.confirmedCount === 0) {
        const graceDays = recognitionThresholds.ageAware.preBirthGraceDays ?? 2
        const candidates = this.db
          .prepare(
            `SELECT
               o.id,
               o.assignment_state,
               o.quality_score,
               o.detection_confidence,
               ${EFFECTIVE_DATE_EXPR} AS effective_date,
               CASE
                 WHEN uda.date_precision = 'unreliable_exif' AND uda.date_from IS NULL THEN 0
                 WHEN uda.file_location_id IS NOT NULL THEN 1
                 WHEN tm.capture_calendar_date IS NOT NULL THEN 1
                 ELSE 0
               END AS date_reliable
             FROM identity_observations o
             JOIN identity_embeddings e ON e.observation_id = o.id
             LEFT JOIN photo_user_date_annotations uda ON uda.file_location_id = o.file_location_id
             ${currentTechMetaJoin('o.file_location_id')}
             WHERE o.identity_id = ?
               AND o.is_active = 1
               AND o.assignment_state IN ('auto_matched', 'unknown')
               AND e.vector_blob IS NOT NULL
             ORDER BY COALESCE(o.quality_score, 0) DESC, COALESCE(o.detection_confidence, 0) DESC, o.created_at_ms ASC;`
          )
          .all(input.identityId) as Array<{
          id: string
          assignment_state: IdentityAssignmentState
          quality_score: number | null
          detection_confidence: number | null
          effective_date: string | null
          date_reliable: number
        }>

        const isSafeAnchor = (c: (typeof candidates)[number]): boolean =>
          !evaluatePreBirthConflict(
            c.effective_date,
            Number(c.date_reliable) === 1,
            nextBirthday,
            graceDays
          )

        const preferredIds = [
          input.seedReferenceObservationId,
          nextPreferred,
          before.preferredObservationId
        ].filter((v): v is string => Boolean(v))

        let anchor: (typeof candidates)[number] | undefined
        for (const prefId of preferredIds) {
          const match = candidates.find((c) => c.id === prefId && isSafeAnchor(c))
          if (match) {
            anchor = match
            break
          }
        }
        if (!anchor) {
          anchor = candidates.find(isSafeAnchor)
        }

        if (anchor) {
          this.db
            .prepare(
              `UPDATE identity_observations
               SET assignment_state = 'confirmed', updated_at_ms = ?
               WHERE id = ?;`
            )
            .run(now, anchor.id)
          this.syncReferenceRow(anchor.id, now)
          seededReference = {
            observationId: anchor.id,
            previousAssignmentState: anchor.assignment_state
          }
        }
      }

      if (input.birthday !== undefined || input.kind !== undefined) {
        this.syncAllReferencesForIdentity(input.identityId, now)
      }

      const undoSummary =
        !before.isNamed && nextIsNamed && nextDisplayName
          ? `Named ${nextDisplayName}`
          : before.isNamed &&
              nextIsNamed &&
              before.displayName &&
              nextDisplayName &&
              before.displayName !== nextDisplayName
            ? `Renamed ${before.displayName} to ${nextDisplayName}`
            : `Updated ${nextDisplayName || before.displayName || 'unnamed profile'}`

      this.recordUndoAction(
        'update_identity',
        undoSummary,
        seededReference ? { previous: before, seededReference } : { previous: before },
        now
      )
    })

    const updated = this.getIdentityDetail(input.identityId)
    if (!updated) throw new Error('Identity disappeared after update')
    return updated
  }

  public addRelationship(params: {
    readonly identityId: string
    readonly label: string
    readonly relatedToIdentityId?: string | null
  }): IdentityDetailDto {
    const now = Date.now()
    const label = params.label.trim()
    if (!label) throw new Error('Relationship label is required')
    this.runInTransaction(() => {
      const info = this.db
        .prepare(
          `INSERT INTO identity_relationships (
            identity_id, related_to_identity_id, relationship_label, normalized_label, source, created_at_ms
          ) VALUES (?, ?, ?, ?, 'user', ?);`
        )
        .run(
          params.identityId,
          params.relatedToIdentityId ?? null,
          label,
          normalizeText(label),
          now
        )
      this.db
        .prepare('UPDATE identities SET updated_at_ms = ? WHERE id = ?;')
        .run(now, params.identityId)
      this.recordUndoAction(
        'add_relationship',
        `Added ${label} relationship`,
        { relationshipId: Number(info.lastInsertRowid) },
        now
      )
    })
    const detail = this.getIdentityDetail(params.identityId)
    if (!detail) throw new Error('Identity not found')
    return detail
  }

  public removeRelationship(relationshipId: number): void {
    const existing = this.db
      .prepare('SELECT * FROM identity_relationships WHERE id = ?;')
      .get(relationshipId) as
      | {
          id: number
          identity_id: string
          related_to_identity_id: string | null
          relationship_label: string
          normalized_label: string
          source: string
          created_at_ms: number
        }
      | undefined
    if (!existing) return
    const now = Date.now()
    this.runInTransaction(() => {
      this.db.prepare('DELETE FROM identity_relationships WHERE id = ?;').run(relationshipId)
      this.recordUndoAction(
        'remove_relationship',
        `Removed ${existing.relationship_label} relationship`,
        { relationship: existing },
        now
      )
    })
  }

  public createManualObservation(input: CreateManualObservationInput): IdentityObservationDto {
    const now = Date.now()
    const fileRow = this.db
      .prepare(
        `SELECT f.id, d.id AS discovery_id, d.byte_size, d.filesystem_mtime_ms, h.sha256
         FROM file_locations f
         JOIN discovery_observations d ON d.file_location_id = f.id AND d.is_current = 1
         LEFT JOIN hash_observations h ON h.discovery_observation_id = d.id AND h.is_active = 1
         WHERE f.id = ?;`
      )
      .get(input.fileLocationId) as
      | {
          id: number
          discovery_id: number
          byte_size: number
          filesystem_mtime_ms: number | null
          sha256: string | null
        }
      | undefined

    if (!fileRow) {
      throw new Error(`Photo ${input.fileLocationId} not found in catalog`)
    }

    const obsId = randomUUID()
    const subjectKind: IdentitySubjectKind =
      input.subjectKind ?? (input.species.toLowerCase() === 'human' ? 'human_face' : 'pet')
    const contentRevision = `rev:${fileRow.discovery_id}:${fileRow.byte_size}:${fileRow.filesystem_mtime_ms ?? 'none'}:${fileRow.sha256 ?? 'none'}`

    this.runInTransaction(() => {
      let targetIdentityId = input.identityId ?? null
      let createdIdentityId: string | null = null
      if (!targetIdentityId && input.newIdentity) {
        createdIdentityId = this.insertIdentityRow(
          {
            kind: input.newIdentity.kind,
            species: input.newIdentity.species ?? input.species,
            displayName: input.newIdentity.displayName
          },
          now
        )
        targetIdentityId = createdIdentityId
      }

      this.db
        .prepare(
          `INSERT INTO identity_observations (
            id, file_location_id, discovery_observation_id, content_sha256, content_revision,
            media_kind, subject_kind, species, bbox_x, bbox_y, bbox_w, bbox_h,
            detection_source, detection_confidence, quality_score,
            identity_id, assignment_state, is_active, created_at_ms, updated_at_ms
          ) VALUES (?, ?, ?, ?, ?, 'photo', ?, ?, ?, ?, ?, ?, 'user_manual', 1.0, 1.0, ?, ?, 1, ?, ?);`
        )
        .run(
          obsId,
          fileRow.id,
          fileRow.discovery_id,
          fileRow.sha256 ? fileRow.sha256.toLowerCase() : null,
          contentRevision,
          subjectKind,
          input.species.toLowerCase(),
          input.bbox.x,
          input.bbox.y,
          input.bbox.w,
          input.bbox.h,
          targetIdentityId,
          targetIdentityId ? 'confirmed' : 'unknown',
          now,
          now
        )

      if (targetIdentityId) {
        this.syncReferenceRow(obsId, now)
      }

      this.recordUndoAction(
        'create_manual_observation',
        'Tagged person or pet in photo',
        { observationId: obsId, createdIdentityId },
        now
      )
    })

    const created = this.getObservationById(obsId)
    if (!created) throw new Error('Failed to read created manual observation')
    return created
  }

  public getObservationById(observationId: string): IdentityObservationDto | null {
    const row = this.db
      .prepare(
        `
        SELECT
          o.*,
          i.display_name AS identity_name,
          i.kind AS identity_kind,
          si.display_name AS suggested_identity_name
        FROM identity_observations o
        JOIN discovery_observations d ON d.file_location_id = o.file_location_id AND d.is_current = 1
        LEFT JOIN hash_observations h ON h.discovery_observation_id = d.id AND h.is_active = 1
        LEFT JOIN identities i ON i.id = o.identity_id
        LEFT JOIN identities si ON si.id = o.suggested_identity_id
        WHERE o.id = ? AND o.is_active = 1 AND ${CURRENT_IDENTITY_OBSERVATION_O_SQL};
      `
      )
      .get(observationId) as RawObservationRow | undefined
    return row ? this.mapObservationRow(row) : null
  }

  public getRecognizedSubjectsForPhotos(fileLocationIds: readonly number[]): Map<
    number,
    Array<{
      observationId: string
      identityId: string | null
      suggestedIdentityId: string | null
      displayName: string | null
      kind: 'person' | 'pet'
      species: string
      assignmentState: 'confirmed' | 'auto_matched' | 'needs_review' | 'unknown'
      suggestionReason: string | null
    }>
  > {
    const result = new Map<
      number,
      Array<{
        observationId: string
        identityId: string | null
        suggestedIdentityId: string | null
        displayName: string | null
        kind: 'person' | 'pet'
        species: string
        assignmentState: 'confirmed' | 'auto_matched' | 'needs_review' | 'unknown'
        suggestionReason: string | null
      }>
    >()
    const uniqueIds = Array.from(
      new Set(fileLocationIds.filter((id) => Number.isInteger(id) && id > 0))
    )
    if (uniqueIds.length === 0) return result

    const placeholders = uniqueIds.map(() => '?').join(', ')
    const rows = this.db
      .prepare(
        `
        SELECT
          o.id AS observation_id,
          o.file_location_id,
          o.subject_kind,
          o.species,
          o.identity_id,
          o.suggested_identity_id,
          o.assignment_state,
          o.suggestion_reason,
          i.display_name AS identity_name,
          i.kind AS identity_kind,
          i.is_hidden AS id_is_hidden,
          i.is_ignored_unknown AS id_is_ignored,
          i.merged_into_identity_id AS id_merged,
          si.display_name AS suggested_identity_name,
          si.kind AS suggested_identity_kind,
          si.is_hidden AS sugg_is_hidden,
          si.is_ignored_unknown AS sugg_is_ignored,
          si.merged_into_identity_id AS sugg_merged
        FROM identity_observations o
        JOIN file_locations f ON f.id = o.file_location_id
        JOIN discovery_observations d ON d.file_location_id = f.id AND d.is_current = 1
        LEFT JOIN hash_observations h ON h.discovery_observation_id = d.id AND h.is_active = 1
        LEFT JOIN identities i ON i.id = o.identity_id
        LEFT JOIN identities si ON si.id = o.suggested_identity_id
        WHERE o.file_location_id IN (${placeholders}) AND o.is_active = 1
          AND ${CURRENT_IDENTITY_OBSERVATION_O_SQL}
        ORDER BY
          o.file_location_id ASC,
          CASE o.assignment_state
            WHEN 'confirmed' THEN 0
            WHEN 'auto_matched' THEN 1
            WHEN 'needs_review' THEN 2
            ELSE 3
          END ASC,
          COALESCE(i.display_name, si.display_name, '') COLLATE NOCASE ASC,
          o.bbox_x ASC;
      `
      )
      .all(...uniqueIds) as unknown as Array<{
      observation_id: string
      file_location_id: number
      subject_kind: string
      species: string
      identity_id: string | null
      suggested_identity_id: string | null
      assignment_state: 'confirmed' | 'auto_matched' | 'needs_review' | 'unknown'
      suggestion_reason: string | null
      identity_name: string | null
      identity_kind: string | null
      id_is_hidden: number | null
      id_is_ignored: number | null
      id_merged: string | null
      suggested_identity_name: string | null
      suggested_identity_kind: string | null
      sugg_is_hidden: number | null
      sugg_is_ignored: number | null
      sugg_merged: string | null
    }>

    for (const r of rows) {
      const hideAssigned =
        Boolean(r.id_is_hidden) || Boolean(r.id_is_ignored) || Boolean(r.id_merged)
      const hideSuggested =
        Boolean(r.sugg_is_hidden) || Boolean(r.sugg_is_ignored) || Boolean(r.sugg_merged)
      if (hideAssigned && !r.suggested_identity_id) continue
      if (hideAssigned && hideSuggested) continue

      const effectiveIdentityId = hideAssigned ? null : r.identity_id
      const effectiveSuggestedId = hideSuggested ? null : r.suggested_identity_id
      const effectiveName = hideAssigned
        ? hideSuggested
          ? null
          : r.suggested_identity_name
        : (r.identity_name ?? (hideSuggested ? null : r.suggested_identity_name))
      const rawKind = effectiveIdentityId
        ? r.identity_kind
        : effectiveSuggestedId
          ? r.suggested_identity_kind
          : r.subject_kind === 'pet'
            ? 'pet'
            : 'person'
      const kind: 'person' | 'pet' = rawKind === 'pet' ? 'pet' : 'person'
      const effectiveState: 'confirmed' | 'auto_matched' | 'needs_review' | 'unknown' =
        hideAssigned && effectiveSuggestedId
          ? 'needs_review'
          : hideAssigned
            ? 'unknown'
            : r.assignment_state

      const list = result.get(r.file_location_id) ?? []
      list.push({
        observationId: r.observation_id,
        identityId: effectiveIdentityId,
        suggestedIdentityId: effectiveSuggestedId,
        displayName: effectiveName && effectiveName.trim().length > 0 ? effectiveName : null,
        kind,
        species: r.species,
        assignmentState: effectiveState,
        suggestionReason: hideSuggested ? null : r.suggestion_reason
      })
      result.set(r.file_location_id, list)
    }

    return result
  }

  public getPhotoObservations(fileLocationId: number): readonly IdentityObservationDto[] {
    const rows = this.db
      .prepare(
        `
        SELECT
          o.*,
          i.display_name AS identity_name,
          i.kind AS identity_kind,
          i.is_hidden AS id_is_hidden,
          i.is_ignored_unknown AS id_is_ignored,
          i.merged_into_identity_id AS id_merged,
          si.display_name AS suggested_identity_name,
          si.is_hidden AS sugg_is_hidden,
          si.is_ignored_unknown AS sugg_is_ignored,
          si.merged_into_identity_id AS sugg_merged
        FROM identity_observations o
        JOIN discovery_observations d ON d.file_location_id = o.file_location_id AND d.is_current = 1
        LEFT JOIN hash_observations h ON h.discovery_observation_id = d.id AND h.is_active = 1
        LEFT JOIN identities i ON i.id = o.identity_id
        LEFT JOIN identities si ON si.id = o.suggested_identity_id
        WHERE o.file_location_id = ? AND o.is_active = 1 AND ${CURRENT_IDENTITY_OBSERVATION_O_SQL}
        ORDER BY o.bbox_x ASC, o.bbox_y ASC;
      `
      )
      .all(fileLocationId) as unknown as (RawObservationRow & {
      id_is_hidden?: number | null
      id_is_ignored?: number | null
      id_merged?: string | null
      sugg_is_hidden?: number | null
      sugg_is_ignored?: number | null
      sugg_merged?: string | null
    })[]
    return rows.map((r) => {
      const dto = this.mapObservationRow(r)
      const hideAssigned =
        Boolean(r.id_is_hidden) || Boolean(r.id_is_ignored) || Boolean(r.id_merged)
      const hideSuggested =
        Boolean(r.sugg_is_hidden) || Boolean(r.sugg_is_ignored) || Boolean(r.sugg_merged)
      if (!hideAssigned && !hideSuggested) return dto
      return {
        ...dto,
        ...(hideAssigned
          ? {
              identityId: null,
              identityName: null,
              identityKind: null,
              assignmentState: dto.assignmentState === 'needs_review' ? 'needs_review' : 'unknown'
            }
          : {}),
        ...(hideSuggested
          ? {
              suggestedIdentityId: null,
              suggestedIdentityName: null,
              suggestionScore: null,
              suggestionReason: null,
              ...(dto.assignmentState === 'needs_review'
                ? { assignmentState: 'unknown' as const }
                : {})
            }
          : {})
      }
    })
  }

  public getAllIdentityMatchingMetadata(): readonly {
    readonly id: string
    readonly kind: IdentityKind
    readonly isNamed: boolean
    readonly isHidden: boolean
    readonly isIgnoredUnknown: boolean
    readonly recognitionEnabled: boolean
    readonly birthday: BirthdaySpec
  }[] {
    const rows = this.db
      .prepare(
        `SELECT id, kind, is_named, is_hidden, is_ignored_unknown, recognition_enabled,
                birth_precision, birth_date_iso, birth_year, birth_window_days
         FROM identities
         WHERE merged_into_identity_id IS NULL
         ORDER BY created_at_ms ASC, id ASC;`
      )
      .all() as Array<Record<string, unknown>>

    return rows.map((r) => ({
      id: String(r.id),
      kind: r.kind as IdentityKind,
      isNamed: Number(r.is_named ?? 0) === 1,
      isHidden: Number(r.is_hidden ?? 0) === 1,
      isIgnoredUnknown: Number(r.is_ignored_unknown ?? 0) === 1,
      recognitionEnabled: Number(r.recognition_enabled ?? 1) === 1,
      birthday: {
        precision: (r.birth_precision as BirthdaySpec['precision']) ?? 'unknown',
        isoDate:
          r.birth_date_iso !== null && r.birth_date_iso !== undefined
            ? String(r.birth_date_iso)
            : null,
        year: r.birth_year !== null && r.birth_year !== undefined ? Number(r.birth_year) : null,
        windowDays:
          r.birth_window_days !== null && r.birth_window_days !== undefined
            ? Number(r.birth_window_days)
            : null
      }
    }))
  }

  public getRejectedIdentityIds(observationId: string): readonly string[] {
    const rows = this.db
      .prepare(
        'SELECT identity_id FROM identity_observation_rejections WHERE observation_id = ? ORDER BY identity_id ASC;'
      )
      .all(observationId) as Array<{ identity_id: string }>
    return rows.map((r) => r.identity_id)
  }

  public assignObservation(input: AssignObservationInput): IdentityObservationDto {
    const now = Date.now()
    const current = this.db
      .prepare('SELECT * FROM identity_observations WHERE id = ? AND is_active = 1;')
      .get(input.observationId) as Record<string, unknown> | undefined

    if (!current) {
      throw new Error(`Observation not found: ${input.observationId}`)
    }

    const prevSnapshot = {
      observationId: input.observationId,
      identityId: current.identity_id as string | null,
      assignmentState: current.assignment_state as string,
      suggestedIdentityId: current.suggested_identity_id as string | null,
      suggestionScore: current.suggestion_score as number | null,
      suggestionMargin: current.suggestion_margin as number | null,
      suggestionReason: current.suggestion_reason as string | null,
      rejectedIdentityId: null as string | null,
      createdIdentityId: null as string | null,
      clearedPreferredIdentityId: null as string | null
    }

    this.runInTransaction(() => {
      const clearPreferredIfMatches = (ownerIdentityId: string | null): void => {
        if (!ownerIdentityId) return
        const ownerRow = this.db
          .prepare('SELECT preferred_observation_id FROM identities WHERE id = ?;')
          .get(ownerIdentityId) as { preferred_observation_id: string | null } | undefined
        if (ownerRow?.preferred_observation_id === input.observationId) {
          this.db
            .prepare(
              'UPDATE identities SET preferred_observation_id = NULL, updated_at_ms = ? WHERE id = ?;'
            )
            .run(now, ownerIdentityId)
          prevSnapshot.clearedPreferredIdentityId = ownerIdentityId
        }
      }

      if (input.action === 'confirm' || input.action === 'reassign') {
        let targetId =
          input.identityId ??
          (current.suggested_identity_id as string | null) ??
          (current.identity_id as string | null)
        if (!targetId && input.newIdentity) {
          const createdId = this.insertIdentityRow(
            {
              kind: input.newIdentity.kind,
              species: input.newIdentity.species ?? String(current.species ?? 'pet'),
              displayName: input.newIdentity.displayName
            },
            now
          )
          prevSnapshot.createdIdentityId = createdId
          targetId = createdId
        }
        if (!targetId) {
          throw new Error('Target identityId is required to confirm or reassign')
        }
        if (current.identity_id && current.identity_id !== targetId) {
          clearPreferredIfMatches(String(current.identity_id))
        }
        // If user explicitly confirms/reassigns an identity, clear any prior rejection for that identity
        this.db
          .prepare(
            'DELETE FROM identity_observation_rejections WHERE observation_id = ? AND identity_id = ?;'
          )
          .run(input.observationId, targetId)

        this.db
          .prepare(
            `UPDATE identity_observations
             SET identity_id = ?, assignment_state = 'confirmed',
                 suggested_identity_id = NULL, suggestion_score = NULL, suggestion_margin = NULL,
                 suggestion_reason = 'Confirmed by you', updated_at_ms = ?
             WHERE id = ?;`
          )
          .run(targetId, now, input.observationId)

        this.syncReferenceRow(input.observationId, now)
      } else if (input.action === 'reject') {
        const rejectedId =
          input.identityId ??
          (current.suggested_identity_id as string | null) ??
          (current.identity_id as string | null)
        if (rejectedId) {
          prevSnapshot.rejectedIdentityId = rejectedId
          this.db
            .prepare(
              `INSERT OR IGNORE INTO identity_observation_rejections (observation_id, identity_id, rejected_at_ms)
               VALUES (?, ?, ?);`
            )
            .run(input.observationId, rejectedId, now)
        }
        const clearAssigned = current.identity_id === rejectedId ? null : current.identity_id
        if (clearAssigned === null && current.identity_id) {
          clearPreferredIfMatches(String(current.identity_id))
        }
        this.db
          .prepare(
            `UPDATE identity_observations
             SET identity_id = ?,
                 assignment_state = CASE WHEN ? IS NULL THEN 'unknown' ELSE assignment_state END,
                 suggested_identity_id = NULL,
                 suggestion_score = NULL,
                 suggestion_margin = NULL,
                 suggestion_reason = NULL,
                 updated_at_ms = ?
             WHERE id = ?;`
          )
          .run(
            clearAssigned as SQLInputValue,
            clearAssigned as SQLInputValue,
            now,
            input.observationId
          )
        this.syncReferenceRow(input.observationId, now)
      } else if (input.action === 'unassign') {
        clearPreferredIfMatches((current.identity_id as string | null) ?? null)
        this.db
          .prepare(
            `UPDATE identity_observations
             SET identity_id = NULL, assignment_state = 'unknown',
                 suggested_identity_id = NULL, suggestion_score = NULL, suggestion_margin = NULL,
                 suggestion_reason = NULL, updated_at_ms = ?
             WHERE id = ?;`
          )
          .run(now, input.observationId)
        this.syncReferenceRow(input.observationId, now)
      } else if (input.action === 'unsure') {
        clearPreferredIfMatches((current.identity_id as string | null) ?? null)
        this.db
          .prepare(
            `UPDATE identity_observations
             SET identity_id = NULL, assignment_state = 'needs_review', updated_at_ms = ?
             WHERE id = ?;`
          )
          .run(now, input.observationId)
        this.syncReferenceRow(input.observationId, now)
      }

      this.recordUndoAction(
        'assign_observation',
        `Updated tag (${input.action})`,
        prevSnapshot,
        now
      )
    })

    const updated = this.getObservationById(input.observationId)
    if (!updated) throw new Error('Observation missing after update')
    return updated
  }

  public bulkConfirmObservations(params: {
    readonly observationIds: readonly string[]
    readonly identityId: string
  }): number {
    const now = Date.now()
    const snapshots: Array<{
      observationId: string
      identityId: string | null
      assignmentState: string
      suggestedIdentityId: string | null
      suggestionScore: number | null
      suggestionMargin: number | null
      suggestionReason: string | null
    }> = []

    this.runInTransaction(() => {
      for (const obsId of params.observationIds) {
        const row = this.db
          .prepare(
            'SELECT id, identity_id, assignment_state, suggested_identity_id, suggestion_score, suggestion_margin, suggestion_reason FROM identity_observations WHERE id = ? AND is_active = 1;'
          )
          .get(obsId) as
          | {
              id: string
              identity_id: string | null
              assignment_state: string
              suggested_identity_id: string | null
              suggestion_score: number | null
              suggestion_margin: number | null
              suggestion_reason: string | null
            }
          | undefined
        if (!row) continue
        if (row.identity_id && row.identity_id !== params.identityId) {
          this.db
            .prepare(
              'UPDATE identities SET preferred_observation_id = NULL, updated_at_ms = ? WHERE id = ? AND preferred_observation_id = ?;'
            )
            .run(now, row.identity_id, obsId)
        }
        snapshots.push({
          observationId: row.id,
          identityId: row.identity_id,
          assignmentState: row.assignment_state,
          suggestedIdentityId: row.suggested_identity_id,
          suggestionScore: row.suggestion_score,
          suggestionMargin: row.suggestion_margin,
          suggestionReason: row.suggestion_reason
        })
        this.db
          .prepare(
            'DELETE FROM identity_observation_rejections WHERE observation_id = ? AND identity_id = ?;'
          )
          .run(obsId, params.identityId)
        this.db
          .prepare(
            `UPDATE identity_observations
             SET identity_id = ?, assignment_state = 'confirmed',
                 suggested_identity_id = NULL, suggestion_score = NULL, suggestion_margin = NULL,
                 suggestion_reason = 'Confirmed by you', updated_at_ms = ?
             WHERE id = ?;`
          )
          .run(params.identityId, now, obsId)
        this.syncReferenceRow(obsId, now)
      }

      this.recordUndoAction(
        'bulk_confirm',
        `Confirmed ${snapshots.length} photos`,
        { items: snapshots },
        now
      )
    })

    return snapshots.length
  }

  public previewIdentityMerge(params: {
    readonly sourceIdentityId: string
    readonly targetIdentityId: string
    readonly limit?: number
  }): {
    readonly source: IdentityDetailDto
    readonly target: IdentityDetailDto
    readonly isCrossKind: boolean
    readonly totalSourceObservations: number
    readonly duplicatePhotoCount: number
    readonly items: readonly {
      readonly observationId: string
      readonly fileLocationId: number
      readonly fileName: string
      readonly bbox: NormalizedBbox
      readonly captureDate: string | null
      readonly assignmentState: IdentityAssignmentState
      readonly subjectKind: IdentitySubjectKind
      readonly alreadyInTarget: boolean
    }[]
  } {
    const source = this.getIdentityDetail(params.sourceIdentityId)
    const target = this.getIdentityDetail(params.targetIdentityId)
    if (!source || !target) {
      throw new Error('Source or target identity not found')
    }

    const targetFiles = new Set(
      (
        this.db
          .prepare(
            'SELECT DISTINCT file_location_id FROM identity_observations WHERE identity_id = ? AND is_active = 1;'
          )
          .all(params.targetIdentityId) as Array<{ file_location_id: number }>
      ).map((r) => Number(r.file_location_id))
    )

    const allSourceObs = this.db
      .prepare(
        `SELECT
           o.id, o.file_location_id, o.bbox_x, o.bbox_y, o.bbox_w, o.bbox_h,
           o.assignment_state, o.subject_kind,
           fl.file_name,
           ${EFFECTIVE_DATE_EXPR} AS effective_date
         FROM identity_observations o
         JOIN file_locations fl ON fl.id = o.file_location_id
         LEFT JOIN photo_user_date_annotations uda ON uda.file_location_id = o.file_location_id
         ${currentTechMetaJoin('o.file_location_id')}
         WHERE o.identity_id = ? AND o.is_active = 1
         ORDER BY
           CASE o.assignment_state WHEN 'confirmed' THEN 0 WHEN 'auto_matched' THEN 1 ELSE 2 END,
           COALESCE(o.quality_score, 0) DESC,
           o.created_at_ms ASC;`
      )
      .all(params.sourceIdentityId) as Array<{
      id: string
      file_location_id: number
      bbox_x: number
      bbox_y: number
      bbox_w: number
      bbox_h: number
      assignment_state: string
      subject_kind: string
      file_name: string
      effective_date: string | null
    }>

    const duplicatePhotoCount = allSourceObs.filter((o) =>
      targetFiles.has(Number(o.file_location_id))
    ).length
    const cap = Math.min(500, Math.max(1, params.limit ?? 200))

    return {
      source,
      target,
      isCrossKind: source.kind !== target.kind,
      totalSourceObservations: allSourceObs.length,
      duplicatePhotoCount,
      items: allSourceObs.slice(0, cap).map((o) => ({
        observationId: String(o.id),
        fileLocationId: Number(o.file_location_id),
        fileName: String(o.file_name),
        bbox: {
          x: Number(o.bbox_x),
          y: Number(o.bbox_y),
          w: Number(o.bbox_w),
          h: Number(o.bbox_h)
        },
        captureDate: o.effective_date ? String(o.effective_date) : null,
        assignmentState: o.assignment_state as IdentityAssignmentState,
        subjectKind: o.subject_kind as IdentitySubjectKind,
        alreadyInTarget: targetFiles.has(Number(o.file_location_id))
      }))
    }
  }

  public mergeIdentities(params: {
    readonly sourceIdentityId: string
    readonly targetIdentityId: string
    readonly excludeObservationIds?: readonly string[]
    readonly targetKind?: IdentityKind
    readonly targetSpecies?: string
  }): IdentityDetailDto & { readonly reembedObservationIds?: readonly string[] } {
    if (params.sourceIdentityId === params.targetIdentityId) {
      throw new Error('Cannot merge an identity into itself')
    }
    const now = Date.now()
    const source = this.getIdentityDetail(params.sourceIdentityId)
    const target = this.getIdentityDetail(params.targetIdentityId)
    if (!source || !target) {
      throw new Error('Source or target identity not found')
    }

    const excludedSet = new Set(params.excludeObservationIds ?? [])
    const finalKind: IdentityKind = params.targetKind ?? target.kind
    const finalSpecies = (
      params.targetSpecies?.trim() ||
      (finalKind === target.kind ? target.species : defaultSpeciesForKind(finalKind))
    ).toLowerCase()
    const expectedSubject = expectedSubjectKindForIdentityKind(finalKind)
    const reembedObservationIds: string[] = []

    this.runInTransaction(() => {
      const targetActiveFiles = new Set(
        (
          this.db
            .prepare(
              'SELECT DISTINCT file_location_id FROM identity_observations WHERE identity_id = ? AND is_active = 1;'
            )
            .all(params.targetIdentityId) as Array<{ file_location_id: number }>
        ).map((r) => Number(r.file_location_id))
      )

      const priorTargetKind = target.kind
      const priorTargetSpecies = target.species
      if (finalKind !== target.kind || finalSpecies !== target.species) {
        this.db
          .prepare('UPDATE identities SET kind = ?, species = ?, updated_at_ms = ? WHERE id = ?;')
          .run(finalKind, finalSpecies, now, params.targetIdentityId)
      }

      const movedObs = this.db
        .prepare(
          `SELECT id, file_location_id, identity_id, subject_kind, species, assignment_state, is_active,
                  suggested_identity_id, suggestion_score, suggestion_margin, suggestion_reason
           FROM identity_observations
           WHERE identity_id = ?;`
        )
        .all(params.sourceIdentityId) as Array<{
        id: string
        file_location_id: number
        identity_id: string | null
        subject_kind: string
        species: string
        assignment_state: string
        is_active: number
        suggested_identity_id: string | null
        suggestion_score: number | null
        suggestion_margin: number | null
        suggestion_reason: string | null
      }>

      const movedSuggestions = this.db
        .prepare('SELECT id FROM identity_observations WHERE suggested_identity_id = ?;')
        .all(params.sourceIdentityId) as Array<{ id: string }>

      const excludedRejectionObsIds: string[] = []
      const obsPriorSnapshots: Array<Record<string, unknown>> = []

      for (const obs of movedObs) {
        obsPriorSnapshots.push({
          id: obs.id,
          identityId: obs.identity_id,
          subjectKind: obs.subject_kind,
          species: obs.species,
          assignmentState: obs.assignment_state,
          isActive: obs.is_active,
          suggestedIdentityId: obs.suggested_identity_id,
          suggestionScore: obs.suggestion_score,
          suggestionMargin: obs.suggestion_margin,
          suggestionReason: obs.suggestion_reason
        })

        // Excluded during pre-merge review: unassign & record rejection against target
        if (excludedSet.has(obs.id)) {
          this.db
            .prepare(
              `UPDATE identity_observations
               SET identity_id = NULL, assignment_state = 'unknown',
                   suggested_identity_id = NULL, suggestion_score = NULL,
                   suggestion_margin = NULL, suggestion_reason = NULL, updated_at_ms = ?
               WHERE id = ?;`
            )
            .run(now, obs.id)
          const rejRes = this.db
            .prepare(
              `INSERT OR IGNORE INTO identity_observation_rejections (observation_id, identity_id, rejected_at_ms)
               VALUES (?, ?, ?);`
            )
            .run(obs.id, params.targetIdentityId, now)
          if (Number(rejRes.changes) > 0) {
            excludedRejectionObsIds.push(obs.id)
          }
          this.syncReferenceRow(obs.id, now)
          continue
        }

        const fileLocId = Number(obs.file_location_id)
        const isDuplicatePhoto = obs.is_active === 1 && targetActiveFiles.has(fileLocId)
        if (isDuplicatePhoto) {
          // Deduplicate: keep target's existing association, deactivate duplicate incoming row
          this.db
            .prepare(
              `UPDATE identity_observations
               SET is_active = 0, updated_at_ms = ?
               WHERE id = ?;`
            )
            .run(now, obs.id)
          this.syncReferenceRow(obs.id, now)
          continue
        }

        if (obs.is_active === 1) {
          targetActiveFiles.add(fileLocId)
        }

        const modalityChanged = obs.subject_kind !== expectedSubject
        const nextSubjectKind = modalityChanged ? expectedSubject : obs.subject_kind
        const nextObsSpecies = modalityChanged ? finalSpecies : obs.species

        this.db
          .prepare(
            `UPDATE identity_observations
             SET identity_id = ?, subject_kind = ?, species = ?, updated_at_ms = ?
             WHERE id = ?;`
          )
          .run(params.targetIdentityId, nextSubjectKind, nextObsSpecies, now, obs.id)

        if (obs.is_active === 1 && modalityChanged) {
          reembedObservationIds.push(obs.id)
        }
      }

      this.db
        .prepare(
          'UPDATE identity_observations SET suggested_identity_id = ?, updated_at_ms = ? WHERE suggested_identity_id = ?;'
        )
        .run(params.targetIdentityId, now, params.sourceIdentityId)

      // Move aliases (and if source had a distinct name, preserve it as alias on target)
      const insertedAliases: string[] = []
      const tryInsertAlias = (aliasText: string): void => {
        const res = this.db
          .prepare(
            `INSERT OR IGNORE INTO identity_aliases (identity_id, alias, normalized_alias, created_at_ms)
             VALUES (?, ?, ?, ?);`
          )
          .run(params.targetIdentityId, aliasText, normalizeText(aliasText), now)
        if (Number(res.changes) > 0) {
          insertedAliases.push(aliasText)
        }
      }
      const sourceAliases = this.db
        .prepare('SELECT alias FROM identity_aliases WHERE identity_id = ?;')
        .all(params.sourceIdentityId) as Array<{ alias: string }>
      for (const a of sourceAliases) {
        tryInsertAlias(a.alias)
      }
      if (
        source.displayName &&
        target.displayName &&
        normalizeText(source.displayName) !== normalizeText(target.displayName)
      ) {
        tryInsertAlias(source.displayName)
      }

      // Clear any pre-existing rejections on target for source's non-excluded confirmed observations moving in
      for (const obs of movedObs) {
        if (!excludedSet.has(obs.id) && obs.assignment_state === 'confirmed') {
          this.db
            .prepare(
              'DELETE FROM identity_observation_rejections WHERE observation_id = ? AND identity_id = ?;'
            )
            .run(obs.id, params.targetIdentityId)
        }
      }

      // Move rejections onto target without duplicates (never mark target's own confirmed observations as rejected)
      const sourceRej = this.db
        .prepare(
          `SELECT r.observation_id, r.rejected_at_ms
           FROM identity_observation_rejections r
           LEFT JOIN identity_observations o ON o.id = r.observation_id
           WHERE r.identity_id = ?
             AND NOT (o.identity_id = ? AND o.assignment_state = 'confirmed');`
        )
        .all(params.sourceIdentityId, params.targetIdentityId) as Array<{
        observation_id: string
        rejected_at_ms: number
      }>
      const insertedRejectionObsIds: string[] = [...excludedRejectionObsIds]
      for (const r of sourceRej) {
        const res = this.db
          .prepare(
            `INSERT OR IGNORE INTO identity_observation_rejections (observation_id, identity_id, rejected_at_ms)
             VALUES (?, ?, ?);`
          )
          .run(r.observation_id, params.targetIdentityId, r.rejected_at_ms)
        if (Number(res.changes) > 0) {
          insertedRejectionObsIds.push(r.observation_id)
        }
      }

      // Rebuild clean references strictly matching target's modality & compatible model family
      this.db
        .prepare('DELETE FROM identity_references WHERE identity_id = ? OR identity_id = ?;')
        .run(params.sourceIdentityId, params.targetIdentityId)
      this.syncAllReferencesForIdentity(params.targetIdentityId, now)

      // Mark source as merged tombstone so Undo can restore cleanly
      this.db
        .prepare(
          'UPDATE identities SET merged_into_identity_id = ?, updated_at_ms = ? WHERE id = ?;'
        )
        .run(params.targetIdentityId, now, params.sourceIdentityId)

      this.db
        .prepare('UPDATE identities SET updated_at_ms = ? WHERE id = ?;')
        .run(now, params.targetIdentityId)

      this.recordUndoAction(
        'merge_identities',
        `Merged ${source.displayName || 'unnamed group'} into ${target.displayName || 'unnamed group'}`,
        {
          sourceIdentityId: params.sourceIdentityId,
          targetIdentityId: params.targetIdentityId,
          priorTargetKind,
          priorTargetSpecies,
          movedObservationIds: movedObs.map((o) => o.id),
          observationSnapshots: obsPriorSnapshots,
          movedSuggestionIds: movedSuggestions.map((s) => s.id),
          insertedAliases,
          insertedRejectionObsIds
        },
        now
      )
    })

    const updated = this.getIdentityDetail(params.targetIdentityId)
    if (!updated) throw new Error('Target identity missing after merge')
    return { ...updated, reembedObservationIds }
  }

  public reclassifyIdentity(params: {
    readonly identityId: string
    readonly kind: IdentityKind
    readonly species?: string
  }): { readonly identity: IdentityDetailDto; readonly reembedObservationIds: readonly string[] } {
    const before = this.getIdentityDetail(params.identityId)
    if (!before) {
      throw new Error(`Identity not found: ${params.identityId}`)
    }
    const now = Date.now()
    const nextSpecies = (
      params.species?.trim() ||
      (params.kind === before.kind ? before.species : defaultSpeciesForKind(params.kind))
    ).toLowerCase()
    const expectedSubject = expectedSubjectKindForIdentityKind(params.kind)
    const reembedObservationIds: string[] = []

    this.runInTransaction(() => {
      const obsRows = this.db
        .prepare(
          `SELECT id, subject_kind, species, is_active
           FROM identity_observations
           WHERE identity_id = ?;`
        )
        .all(params.identityId) as Array<{
        id: string
        subject_kind: string
        species: string
        is_active: number
      }>

      this.db
        .prepare('UPDATE identities SET kind = ?, species = ?, updated_at_ms = ? WHERE id = ?;')
        .run(params.kind, nextSpecies, now, params.identityId)

      for (const obs of obsRows) {
        if (obs.subject_kind !== expectedSubject || obs.species !== nextSpecies) {
          this.db
            .prepare(
              'UPDATE identity_observations SET subject_kind = ?, species = ?, updated_at_ms = ? WHERE id = ?;'
            )
            .run(expectedSubject, nextSpecies, now, obs.id)
          if (obs.is_active === 1 && obs.subject_kind !== expectedSubject) {
            reembedObservationIds.push(obs.id)
          }
        }
      }

      // Drop incompatible references and rebuild clean modality-matched references
      this.db
        .prepare('DELETE FROM identity_references WHERE identity_id = ?;')
        .run(params.identityId)
      this.syncAllReferencesForIdentity(params.identityId, now)

      this.recordUndoAction(
        'reclassify_identity',
        `Changed ${before.displayName || 'profile'} to ${params.kind === 'person' ? 'Person' : nextSpecies}`,
        {
          identityId: params.identityId,
          priorKind: before.kind,
          priorSpecies: before.species,
          observationSnapshots: obsRows.map((o) => ({
            id: o.id,
            subjectKind: o.subject_kind,
            species: o.species
          }))
        },
        now
      )
    })

    const updated = this.getIdentityDetail(params.identityId)
    if (!updated) throw new Error('Identity disappeared after reclassification')
    return { identity: updated, reembedObservationIds }
  }

  public getAttentionItems(params?: { readonly limit?: number; readonly offset?: number }): {
    readonly items: readonly {
      readonly fileLocationId: number
      readonly fileName: string
      readonly originalPath: string
      readonly status: 'error' | 'unsupported'
      readonly errorCode: string | null
      readonly errorMessage: string | null
      readonly analyzedAtMs: number
    }[]
    readonly totalCount: number
  } {
    const limit = Math.min(500, Math.max(1, params?.limit ?? 100))
    const offset = Math.max(0, params?.offset ?? 0)
    const countRow = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM identity_photo_coverage
         WHERE status IN ('error', 'unsupported');`
      )
      .get() as { cnt: number }
    const rows = this.db
      .prepare(
        `SELECT c.file_location_id, fl.file_name, fl.original_path,
                c.status, c.error_code, c.error_message, c.analyzed_at_ms
         FROM identity_photo_coverage c
         JOIN file_locations fl ON fl.id = c.file_location_id
         WHERE c.status IN ('error', 'unsupported')
         ORDER BY c.status ASC, fl.file_name ASC
         LIMIT ? OFFSET ?;`
      )
      .all(limit, offset) as Array<{
      file_location_id: number
      file_name: string
      original_path: string
      status: 'error' | 'unsupported'
      error_code: string | null
      error_message: string | null
      analyzed_at_ms: number
    }>
    return {
      totalCount: Number(countRow?.cnt ?? 0),
      items: rows.map((r) => ({
        fileLocationId: Number(r.file_location_id),
        fileName: String(r.file_name),
        originalPath: String(r.original_path),
        status: r.status,
        errorCode: r.error_code,
        errorMessage: r.error_message,
        analyzedAtMs: Number(r.analyzed_at_ms)
      }))
    }
  }

  public splitObservationsToNewIdentity(params: {
    readonly observationIds: readonly string[]
    readonly kind: IdentityKind
    readonly species?: string
    readonly displayName?: string | null
  }): { readonly newIdentity: IdentityDetailDto; readonly movedCount: number } {
    const now = Date.now()
    const newId = randomUUID()
    const species = (params.species?.trim() || defaultSpeciesForKind(params.kind)).toLowerCase()
    const displayName = params.displayName?.trim() || null
    const normalizedName = displayName ? normalizeText(displayName) : null

    const priorStates: Array<{
      observationId: string
      identityId: string | null
      assignmentState: string
      suggestedIdentityId: string | null
      suggestionScore: number | null
      suggestionMargin: number | null
      suggestionReason: string | null
    }> = []
    const clearedPreferredIdentities: string[] = []

    this.runInTransaction(() => {
      this.db
        .prepare(
          `INSERT INTO identities (
            id, kind, species, display_name, normalized_name, is_named,
            birth_precision, recognition_enabled, is_hidden, is_ignored_unknown,
            created_at_ms, updated_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, 'unknown', 1, 0, 0, ?, ?);`
        )
        .run(
          newId,
          params.kind,
          species,
          displayName,
          normalizedName,
          displayName ? 1 : 0,
          now,
          now
        )

      for (const obsId of params.observationIds) {
        const row = this.db
          .prepare(
            'SELECT id, identity_id, assignment_state, suggested_identity_id, suggestion_score, suggestion_margin, suggestion_reason FROM identity_observations WHERE id = ? AND is_active = 1;'
          )
          .get(obsId) as
          | {
              id: string
              identity_id: string | null
              assignment_state: string
              suggested_identity_id: string | null
              suggestion_score: number | null
              suggestion_margin: number | null
              suggestion_reason: string | null
            }
          | undefined
        if (!row) continue
        priorStates.push({
          observationId: row.id,
          identityId: row.identity_id,
          assignmentState: row.assignment_state,
          suggestedIdentityId: row.suggested_identity_id,
          suggestionScore: row.suggestion_score,
          suggestionMargin: row.suggestion_margin,
          suggestionReason: row.suggestion_reason
        })
        if (row.identity_id) {
          const prefOwner = this.db
            .prepare('SELECT id FROM identities WHERE id = ? AND preferred_observation_id = ?;')
            .get(row.identity_id, obsId) as { id: string } | undefined
          if (prefOwner) {
            this.db
              .prepare(
                'UPDATE identities SET preferred_observation_id = NULL, updated_at_ms = ? WHERE id = ?;'
              )
              .run(now, prefOwner.id)
            clearedPreferredIdentities.push(prefOwner.id)
          }
        }
        this.db
          .prepare(
            `UPDATE identity_observations
             SET identity_id = ?, assignment_state = 'confirmed',
                 suggested_identity_id = NULL, suggestion_score = NULL, suggestion_margin = NULL,
                 updated_at_ms = ?
             WHERE id = ?;`
          )
          .run(newId, now, obsId)
        this.syncReferenceRow(obsId, now)
      }

      this.recordUndoAction(
        'split_observations',
        `Separated ${priorStates.length} photo(s) into ${displayName || 'a new group'}`,
        { newIdentityId: newId, priorStates, clearedPreferredIdentities },
        now
      )
    })

    const created = this.getIdentityDetail(newId)
    if (!created) throw new Error('Failed to load split identity')
    return { newIdentity: created, movedCount: priorStates.length }
  }

  public deleteIdentity(identityId: string): void {
    const detail = this.getIdentityDetail(identityId)
    if (!detail) return
    const now = Date.now()
    const obsSnapshots = this.db
      .prepare(
        `SELECT id, identity_id, assignment_state, suggested_identity_id,
                suggestion_score, suggestion_margin, suggestion_reason
         FROM identity_observations
         WHERE identity_id = ? OR suggested_identity_id = ?;`
      )
      .all(identityId, identityId) as Array<Record<string, unknown>>
    const rejectionRows = this.db
      .prepare(
        `SELECT observation_id, identity_id, rejected_at_ms
         FROM identity_observation_rejections
         WHERE identity_id = ?;`
      )
      .all(identityId) as Array<{
      observation_id: string
      identity_id: string
      rejected_at_ms: number
    }>
    const relRows = this.db
      .prepare(
        `SELECT id, identity_id, related_to_identity_id, relationship_label, normalized_label, source, created_at_ms
         FROM identity_relationships
         WHERE identity_id = ? OR related_to_identity_id = ?;`
      )
      .all(identityId, identityId) as Array<Record<string, unknown>>

    this.runInTransaction(() => {
      this.recordUndoAction(
        'delete_identity',
        `Deleted ${detail.displayName ?? 'profile'}`,
        {
          identity: detail,
          observations: obsSnapshots,
          rejections: rejectionRows,
          relationships: relRows
        },
        now
      )
      this.db
        .prepare(
          `UPDATE identity_observations
           SET identity_id = CASE WHEN identity_id = ? THEN NULL ELSE identity_id END,
               assignment_state = CASE
                 WHEN identity_id = ? THEN 'unknown'
                 WHEN suggested_identity_id = ? AND identity_id IS NULL THEN 'unknown'
                 ELSE assignment_state
               END,
               suggested_identity_id = CASE WHEN suggested_identity_id = ? THEN NULL ELSE suggested_identity_id END,
               suggestion_score = CASE WHEN suggested_identity_id = ? THEN NULL ELSE suggestion_score END,
               suggestion_margin = CASE WHEN suggested_identity_id = ? THEN NULL ELSE suggestion_margin END,
               suggestion_reason = CASE WHEN suggested_identity_id = ? THEN NULL ELSE suggestion_reason END,
               updated_at_ms = ?
           WHERE identity_id = ? OR suggested_identity_id = ?;`
        )
        .run(
          identityId,
          identityId,
          identityId,
          identityId,
          identityId,
          identityId,
          identityId,
          now,
          identityId,
          identityId
        )
      this.db.prepare('DELETE FROM identity_references WHERE identity_id = ?;').run(identityId)
      this.db.prepare('DELETE FROM identities WHERE id = ?;').run(identityId)
    })
  }

  public undoLastAction(): { readonly undone: boolean; readonly summary: string | null } {
    const row = this.db
      .prepare(
        'SELECT * FROM identity_action_history WHERE undone_at_ms IS NULL ORDER BY created_at_ms DESC, rowid DESC LIMIT 1;'
      )
      .get() as
      | {
          id: string
          action_kind: string
          summary: string
          snapshot_json: string
        }
      | undefined

    if (!row) return { undone: false, summary: null }
    const now = Date.now()
    const snap = JSON.parse(row.snapshot_json) as Record<string, unknown>

    this.runInTransaction(() => {
      if (row.action_kind === 'create_manual_observation') {
        const obsId = String(snap.observationId)
        this.db.prepare('DELETE FROM identity_references WHERE observation_id = ?;').run(obsId)
        this.db.prepare('DELETE FROM identity_observations WHERE id = ?;').run(obsId)
        if (snap.createdIdentityId) {
          this.db
            .prepare('DELETE FROM identities WHERE id = ?;')
            .run(String(snap.createdIdentityId))
        }
      } else if (row.action_kind === 'assign_observation') {
        const obsId = String(snap.observationId)
        if (snap.rejectedIdentityId) {
          this.db
            .prepare(
              'DELETE FROM identity_observation_rejections WHERE observation_id = ? AND identity_id = ?;'
            )
            .run(obsId, String(snap.rejectedIdentityId))
        }
        this.db
          .prepare(
            `UPDATE identity_observations
             SET identity_id = ?, assignment_state = ?, suggested_identity_id = ?,
                 suggestion_score = ?, suggestion_margin = ?, suggestion_reason = ?, updated_at_ms = ?
             WHERE id = ?;`
          )
          .run(
            (snap.identityId as string | null) ?? null,
            String(snap.assignmentState),
            (snap.suggestedIdentityId as string | null) ?? null,
            (snap.suggestionScore as number | null) ?? null,
            (snap.suggestionMargin as number | null) ?? null,
            (snap.suggestionReason as string | null) ?? null,
            now,
            obsId
          )
        this.syncReferenceRow(obsId, now)
        if (snap.clearedPreferredIdentityId) {
          this.db
            .prepare(
              'UPDATE identities SET preferred_observation_id = ?, updated_at_ms = ? WHERE id = ?;'
            )
            .run(obsId, now, String(snap.clearedPreferredIdentityId))
        }
        if (snap.createdIdentityId) {
          this.db
            .prepare('DELETE FROM identities WHERE id = ?;')
            .run(String(snap.createdIdentityId))
        }
      } else if (row.action_kind === 'add_relationship') {
        this.db
          .prepare('DELETE FROM identity_relationships WHERE id = ?;')
          .run(Number(snap.relationshipId))
      } else if (row.action_kind === 'remove_relationship') {
        const rel = snap.relationship as {
          id: number
          identity_id: string
          related_to_identity_id: string | null
          relationship_label: string
          normalized_label: string
          source: string
          created_at_ms: number
        }
        const identityExists = Boolean(
          this.db.prepare('SELECT 1 FROM identities WHERE id = ?;').get(rel.identity_id)
        )
        if (identityExists) {
          const relatedExists = rel.related_to_identity_id
            ? Boolean(
                this.db
                  .prepare('SELECT 1 FROM identities WHERE id = ?;')
                  .get(rel.related_to_identity_id)
              )
            : false
          this.db
            .prepare(
              `INSERT OR IGNORE INTO identity_relationships (
                 id, identity_id, related_to_identity_id, relationship_label, normalized_label, source, created_at_ms
               ) VALUES (?, ?, ?, ?, ?, ?, ?);`
            )
            .run(
              rel.id,
              rel.identity_id,
              relatedExists ? rel.related_to_identity_id : null,
              rel.relationship_label,
              rel.normalized_label,
              rel.source ?? 'user',
              rel.created_at_ms ?? now
            )
        }
      } else if (row.action_kind === 'bulk_confirm') {
        const items = (snap.items as Array<Record<string, unknown>>) ?? []
        for (const it of items) {
          const obsId = String(it.observationId)
          this.db
            .prepare(
              `UPDATE identity_observations
               SET identity_id = ?, assignment_state = ?, suggested_identity_id = ?,
                   suggestion_score = ?, suggestion_margin = ?, suggestion_reason = ?, updated_at_ms = ?
               WHERE id = ?;`
            )
            .run(
              (it.identityId as string | null) ?? null,
              String(it.assignmentState),
              (it.suggestedIdentityId as string | null) ?? null,
              (it.suggestionScore as number | null) ?? null,
              (it.suggestionMargin as number | null) ?? null,
              (it.suggestionReason as string | null) ?? null,
              now,
              obsId
            )
          this.syncReferenceRow(obsId, now)
        }
      } else if (row.action_kind === 'reclassify_identity') {
        const identityId = String(snap.identityId)
        const priorKind = String(snap.priorKind)
        const priorSpecies = String(snap.priorSpecies)
        const obsSnapshots = (snap.observationSnapshots as Array<Record<string, unknown>>) ?? []
        this.db
          .prepare('UPDATE identities SET kind = ?, species = ?, updated_at_ms = ? WHERE id = ?;')
          .run(priorKind, priorSpecies, now, identityId)
        for (const o of obsSnapshots) {
          this.db
            .prepare(
              'UPDATE identity_observations SET subject_kind = ?, species = ?, updated_at_ms = ? WHERE id = ?;'
            )
            .run(String(o.subjectKind), String(o.species), now, String(o.id))
        }
        this.db.prepare('DELETE FROM identity_references WHERE identity_id = ?;').run(identityId)
        this.syncAllReferencesForIdentity(identityId, now)
      } else if (row.action_kind === 'merge_identities') {
        const sourceId = String(snap.sourceIdentityId)
        const targetId = String(snap.targetIdentityId ?? '')
        const obsIds = (snap.movedObservationIds as string[]) ?? []
        const obsSnapshots = (snap.observationSnapshots as Array<Record<string, unknown>>) ?? []
        const sugIds = (snap.movedSuggestionIds as string[]) ?? []
        const insertedAliases = (snap.insertedAliases as string[]) ?? []
        const insertedRejObsIds = (snap.insertedRejectionObsIds as string[]) ?? []
        this.db
          .prepare(
            'UPDATE identities SET merged_into_identity_id = NULL, updated_at_ms = ? WHERE id = ?;'
          )
          .run(now, sourceId)
        if (targetId && snap.priorTargetKind && snap.priorTargetSpecies) {
          this.db
            .prepare('UPDATE identities SET kind = ?, species = ?, updated_at_ms = ? WHERE id = ?;')
            .run(String(snap.priorTargetKind), String(snap.priorTargetSpecies), now, targetId)
        }
        if (obsSnapshots.length > 0) {
          for (const o of obsSnapshots) {
            this.db
              .prepare(
                `UPDATE identity_observations
                 SET identity_id = ?, subject_kind = ?, species = ?, assignment_state = ?,
                     is_active = ?, suggested_identity_id = ?, suggestion_score = ?,
                     suggestion_margin = ?, suggestion_reason = ?, updated_at_ms = ?
                 WHERE id = ?;`
              )
              .run(
                (o.identityId as string | null) ?? sourceId,
                String(o.subjectKind),
                String(o.species),
                String(o.assignmentState),
                Number(o.isActive ?? 1),
                (o.suggestedIdentityId as string | null) ?? null,
                (o.suggestionScore as number | null) ?? null,
                (o.suggestionMargin as number | null) ?? null,
                (o.suggestionReason as string | null) ?? null,
                now,
                String(o.id)
              )
            this.syncReferenceRow(String(o.id), now)
          }
        } else {
          for (const obsId of obsIds) {
            this.db
              .prepare(
                'UPDATE identity_observations SET identity_id = ?, updated_at_ms = ? WHERE id = ?;'
              )
              .run(sourceId, now, obsId)
            this.syncReferenceRow(obsId, now)
          }
        }
        for (const obsId of sugIds) {
          this.db
            .prepare(
              'UPDATE identity_observations SET suggested_identity_id = ?, updated_at_ms = ? WHERE id = ?;'
            )
            .run(sourceId, now, obsId)
        }
        if (targetId) {
          for (const aliasText of insertedAliases) {
            this.db
              .prepare(
                'DELETE FROM identity_aliases WHERE identity_id = ? AND normalized_alias = ?;'
              )
              .run(targetId, normalizeText(aliasText))
          }
          for (const rejObsId of insertedRejObsIds) {
            this.db
              .prepare(
                'DELETE FROM identity_observation_rejections WHERE observation_id = ? AND identity_id = ?;'
              )
              .run(rejObsId, targetId)
          }
          this.syncAllReferencesForIdentity(targetId, now)
        }
        this.syncAllReferencesForIdentity(sourceId, now)
      } else if (row.action_kind === 'split_observations') {
        const newId = String(snap.newIdentityId)
        const priors = (snap.priorStates as Array<Record<string, unknown>>) ?? []
        const clearedPrefs = (snap.clearedPreferredIdentities as string[]) ?? []
        for (const p of priors) {
          const obsId = String(p.observationId)
          this.db
            .prepare(
              `UPDATE identity_observations
               SET identity_id = ?, assignment_state = ?, suggested_identity_id = ?,
                   suggestion_score = ?, suggestion_margin = ?, suggestion_reason = ?, updated_at_ms = ?
               WHERE id = ?;`
            )
            .run(
              (p.identityId as string | null) ?? null,
              String(p.assignmentState),
              (p.suggestedIdentityId as string | null) ?? null,
              (p.suggestionScore as number | null) ?? null,
              (p.suggestionMargin as number | null) ?? null,
              (p.suggestionReason as string | null) ?? null,
              now,
              obsId
            )
          this.syncReferenceRow(obsId, now)
          if (p.identityId && clearedPrefs.includes(String(p.identityId))) {
            this.db
              .prepare(
                'UPDATE identities SET preferred_observation_id = ?, updated_at_ms = ? WHERE id = ?;'
              )
              .run(obsId, now, String(p.identityId))
          }
        }
        this.db
          .prepare(
            "UPDATE identity_observations SET suggested_identity_id = NULL, assignment_state = CASE WHEN identity_id IS NULL THEN 'unknown' ELSE assignment_state END WHERE suggested_identity_id = ?;"
          )
          .run(newId)
        this.db.prepare('DELETE FROM identity_references WHERE identity_id = ?;').run(newId)
        this.db.prepare('DELETE FROM identities WHERE id = ?;').run(newId)
      } else if (row.action_kind === 'update_identity') {
        const prev = snap.previous as IdentityDetailDto
        this.db
          .prepare(
            `UPDATE identities
             SET kind = ?, species = ?, display_name = ?, normalized_name = ?, is_named = ?,
                 birth_precision = ?, birth_date_iso = ?, birth_year = ?, birth_window_days = ?,
                 death_date_iso = ?, preferred_observation_id = ?, recognition_enabled = ?,
                 is_hidden = ?, is_ignored_unknown = ?, is_pinned = ?, updated_at_ms = ?
             WHERE id = ?;`
          )
          .run(
            prev.kind,
            prev.species,
            prev.displayName,
            prev.displayName ? normalizeText(prev.displayName) : null,
            prev.isNamed ? 1 : 0,
            prev.birthday.precision,
            prev.birthday.isoDate ?? null,
            prev.birthday.year ?? null,
            prev.birthday.windowDays ?? null,
            prev.deathDateIso ?? null,
            prev.preferredObservationId ?? null,
            prev.recognitionEnabled ? 1 : 0,
            prev.isHidden ? 1 : 0,
            prev.isIgnoredUnknown ? 1 : 0,
            prev.isPinned ? 1 : 0,
            now,
            prev.id
          )
        this.db.prepare('DELETE FROM identity_aliases WHERE identity_id = ?;').run(prev.id)
        for (const aliasObj of prev.aliases ?? []) {
          this.db
            .prepare(
              `INSERT OR IGNORE INTO identity_aliases (identity_id, alias, normalized_alias, created_at_ms)
               VALUES (?, ?, ?, ?);`
            )
            .run(prev.id, aliasObj.alias, normalizeText(aliasObj.alias), now)
        }
        const seeded = snap.seededReference as
          { observationId: string; previousAssignmentState: IdentityAssignmentState } | undefined
        if (seeded && seeded.observationId) {
          this.db
            .prepare(
              `UPDATE identity_observations
               SET assignment_state = ?, updated_at_ms = ?
               WHERE id = ? AND identity_id = ?;`
            )
            .run(seeded.previousAssignmentState, now, seeded.observationId, prev.id)
          this.syncReferenceRow(seeded.observationId, now)
        }
        this.syncAllReferencesForIdentity(prev.id, now)
      } else if (row.action_kind === 'delete_identity') {
        const deleted = snap.identity as IdentityDetailDto
        const obsList = (snap.observations as Array<Record<string, unknown>>) ?? []
        const rejections =
          (snap.rejections as Array<{
            observation_id: string
            identity_id: string
            rejected_at_ms: number
          }>) ?? []
        const relSnapshots = (snap.relationships as Array<Record<string, unknown>>) ?? []

        this.db
          .prepare(
            `INSERT INTO identities (
               id, kind, species, display_name, normalized_name, is_named,
               birth_precision, birth_date_iso, birth_year, birth_window_days,
               death_date_iso, preferred_observation_id, recognition_enabled,
               is_hidden, is_ignored_unknown, is_pinned, last_viewed_at_ms, created_at_ms, updated_at_ms
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);`
          )
          .run(
            deleted.id,
            deleted.kind,
            deleted.species,
            deleted.displayName,
            deleted.displayName ? normalizeText(deleted.displayName) : null,
            deleted.isNamed ? 1 : 0,
            deleted.birthday.precision,
            deleted.birthday.isoDate ?? null,
            deleted.birthday.year ?? null,
            deleted.birthday.windowDays ?? null,
            deleted.deathDateIso ?? null,
            deleted.preferredObservationId ?? null,
            deleted.recognitionEnabled ? 1 : 0,
            deleted.isHidden ? 1 : 0,
            deleted.isIgnoredUnknown ? 1 : 0,
            deleted.isPinned ? 1 : 0,
            deleted.lastViewedAtMs ?? null,
            deleted.createdAtMs ?? now,
            now
          )

        for (const aliasObj of deleted.aliases ?? []) {
          this.db
            .prepare(
              `INSERT OR IGNORE INTO identity_aliases (identity_id, alias, normalized_alias, created_at_ms)
               VALUES (?, ?, ?, ?);`
            )
            .run(deleted.id, aliasObj.alias, normalizeText(aliasObj.alias), now)
        }

        if (relSnapshots.length > 0) {
          for (const rel of relSnapshots) {
            const srcId = String(rel.identity_id)
            const dstId = rel.related_to_identity_id ? String(rel.related_to_identity_id) : null
            const srcExists = Boolean(
              this.db.prepare('SELECT 1 FROM identities WHERE id = ?;').get(srcId)
            )
            if (!srcExists) continue
            const dstExists = dstId
              ? Boolean(this.db.prepare('SELECT 1 FROM identities WHERE id = ?;').get(dstId))
              : false
            this.db
              .prepare(
                `INSERT OR IGNORE INTO identity_relationships (
                   id, identity_id, related_to_identity_id, relationship_label, normalized_label, source, created_at_ms
                 ) VALUES (?, ?, ?, ?, ?, ?, ?);`
              )
              .run(
                Number(rel.id),
                srcId,
                dstExists ? dstId : null,
                String(rel.relationship_label),
                String(rel.normalized_label ?? normalizeText(String(rel.relationship_label))),
                String(rel.source ?? 'user'),
                Number(rel.created_at_ms ?? now)
              )
          }
        } else {
          for (const rel of deleted.relationships ?? []) {
            const linkedExists = rel.relatedToIdentityId
              ? Boolean(
                  this.db
                    .prepare('SELECT 1 FROM identities WHERE id = ?;')
                    .get(rel.relatedToIdentityId)
                )
              : false
            this.db
              .prepare(
                `INSERT INTO identity_relationships (
                   identity_id, related_to_identity_id, relationship_label, normalized_label, source, created_at_ms
                 ) VALUES (?, ?, ?, ?, 'user', ?);`
              )
              .run(
                deleted.id,
                linkedExists ? rel.relatedToIdentityId : null,
                rel.label,
                normalizeText(rel.label),
                now
              )
          }
        }

        for (const obs of obsList) {
          this.db
            .prepare(
              `UPDATE identity_observations
               SET identity_id = ?, assignment_state = ?, suggested_identity_id = ?,
                   suggestion_score = ?, suggestion_margin = ?, suggestion_reason = ?, updated_at_ms = ?
               WHERE id = ?;`
            )
            .run(
              (obs.identity_id as string | null) ?? null,
              String(obs.assignment_state),
              (obs.suggested_identity_id as string | null) ?? null,
              (obs.suggestion_score as number | null) ?? null,
              (obs.suggestion_margin as number | null) ?? null,
              (obs.suggestion_reason as string | null) ?? null,
              now,
              String(obs.id)
            )
        }

        for (const rej of rejections) {
          this.db
            .prepare(
              `INSERT OR IGNORE INTO identity_observation_rejections (observation_id, identity_id, rejected_at_ms)
               VALUES (?, ?, ?);`
            )
            .run(rej.observation_id, rej.identity_id, rej.rejected_at_ms)
        }

        this.syncAllReferencesForIdentity(deleted.id, now)
      }

      this.db
        .prepare('UPDATE identity_action_history SET undone_at_ms = ? WHERE id = ?;')
        .run(now, row.id)
    })

    return { undone: true, summary: row.summary }
  }

  public getIdentityPhotos(params: {
    readonly identityId: string
    readonly sortOrder?: IdentitySortOrder
    readonly confirmedOnly?: boolean
    readonly offset?: number
    readonly limit?: number
  }): {
    readonly datedPhotos: readonly IdentityPhotoItemDto[]
    readonly unknownDatePhotos: readonly IdentityPhotoItemDto[]
    readonly totalDatedCount: number
    readonly totalUnknownDateCount: number
  } {
    const sortDir = params.sortOrder === 'newest_first' ? 'DESC' : 'ASC'
    const offset = Math.max(0, params.offset ?? 0)
    const limit = Math.min(200, Math.max(1, params.limit ?? 100))
    const confirmedFilter = params.confirmedOnly ? "AND o.assignment_state = 'confirmed'" : ''

    const baseWhere = `
      FROM identity_observations o
      JOIN file_locations f ON f.id = o.file_location_id
      JOIN discovery_observations d ON d.file_location_id = f.id AND d.is_current = 1
      LEFT JOIN hash_observations h ON h.discovery_observation_id = d.id AND h.is_active = 1
      LEFT JOIN photo_user_date_annotations uda ON uda.file_location_id = f.id
      LEFT JOIN photo_favorites pf ON pf.file_location_id = f.id AND pf.is_current = 1
      ${currentTechMetaJoin('f.id')}
      LEFT JOIN identities si ON si.id = o.suggested_identity_id
      WHERE o.is_active = 1
        AND ${CURRENT_IDENTITY_OBSERVATION_O_SQL}
        AND o.media_kind = 'photo'
        AND (o.identity_id = ? OR o.suggested_identity_id = ?)
        ${confirmedFilter}
    `

    const selectCols = `
      SELECT
        f.id AS file_location_id,
        o.id AS observation_id,
        f.file_name,
        f.original_path,
        d.byte_size,
        d.filesystem_mtime_ms,
        h.sha256,
        ${EFFECTIVE_DATE_EXPR} AS capture_date,
        ${EFFECTIVE_DISPLAY_EXPR} AS capture_date_display,
        CASE
          WHEN uda.file_location_id IS NOT NULL AND uda.date_precision != 'unreliable_exif' THEN 'user'
          WHEN tm.capture_calendar_date IS NOT NULL AND (uda.date_precision IS NULL OR uda.date_precision != 'unreliable_exif') THEN 'exif'
          ELSE 'unknown'
        END AS date_source,
        o.assignment_state,
        o.bbox_x, o.bbox_y, o.bbox_w, o.bbox_h,
        o.species,
        o.identity_id,
        o.suggested_identity_id,
        si.display_name AS suggested_identity_name,
        o.suggestion_score,
        COALESCE(pf.is_favorite, 0) AS is_favorite
    `

    const mapPhotoRow = (r: Record<string, unknown>): IdentityPhotoItemDto => ({
      fileLocationId: Number(r.file_location_id),
      observationId: String(r.observation_id),
      fileName: String(r.file_name),
      originalPath: String(r.original_path),
      byteSize: Number(r.byte_size),
      filesystemMtimeMs:
        r.filesystem_mtime_ms !== null && r.filesystem_mtime_ms !== undefined
          ? Number(r.filesystem_mtime_ms)
          : null,
      sha256: r.sha256 ? String(r.sha256) : null,
      captureDate: r.capture_date ? String(r.capture_date) : null,
      captureDateDisplay: r.capture_date_display ? String(r.capture_date_display) : null,
      dateSource: r.date_source as 'exif' | 'user' | 'unknown',
      assignmentState: r.assignment_state as IdentityAssignmentState,
      bbox: {
        x: Number(r.bbox_x),
        y: Number(r.bbox_y),
        w: Number(r.bbox_w),
        h: Number(r.bbox_h)
      },
      species: String(r.species),
      identityId: r.identity_id ? String(r.identity_id) : null,
      suggestedIdentityId: r.suggested_identity_id ? String(r.suggested_identity_id) : null,
      suggestedIdentityName: r.suggested_identity_name ? String(r.suggested_identity_name) : null,
      suggestionScore:
        r.suggestion_score !== null && r.suggestion_score !== undefined
          ? Number(r.suggestion_score)
          : null,
      isFavorite: Number(r.is_favorite ?? 0) === 1
    })

    const datedCountRow = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt ${baseWhere} AND COALESCE(uda.date_from, CASE WHEN uda.date_precision = 'unreliable_exif' THEN NULL ELSE tm.capture_calendar_date END) IS NOT NULL;`
      )
      .get(params.identityId, params.identityId) as { cnt: number }

    const unknownCountRow = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt ${baseWhere} AND COALESCE(uda.date_from, CASE WHEN uda.date_precision = 'unreliable_exif' THEN NULL ELSE tm.capture_calendar_date END) IS NULL;`
      )
      .get(params.identityId, params.identityId) as { cnt: number }

    const datedRows = this.db
      .prepare(
        `${selectCols} ${baseWhere}
         AND COALESCE(uda.date_from, CASE WHEN uda.date_precision = 'unreliable_exif' THEN NULL ELSE tm.capture_calendar_date END) IS NOT NULL
         ORDER BY capture_date ${sortDir}, f.id ASC
         LIMIT ? OFFSET ?;`
      )
      .all(params.identityId, params.identityId, limit, offset) as Array<Record<string, unknown>>

    const unknownRows = this.db
      .prepare(
        `${selectCols} ${baseWhere}
         AND COALESCE(uda.date_from, CASE WHEN uda.date_precision = 'unreliable_exif' THEN NULL ELSE tm.capture_calendar_date END) IS NULL
         ORDER BY f.id ASC
         LIMIT ? OFFSET ?;`
      )
      .all(params.identityId, params.identityId, limit, offset) as Array<Record<string, unknown>>

    return {
      datedPhotos: datedRows.map(mapPhotoRow),
      unknownDatePhotos: unknownRows.map(mapPhotoRow),
      totalDatedCount: Number(datedCountRow?.cnt ?? 0),
      totalUnknownDateCount: Number(unknownCountRow?.cnt ?? 0)
    }
  }

  public getReviewQueue(params?: {
    readonly identityId?: string
    readonly kind?: IdentityKind
    readonly offset?: number
    readonly limit?: number
  }): { readonly items: readonly PeopleReviewQueueItem[]; readonly totalCount: number } {
    const offset = Math.max(0, params?.offset ?? 0)
    const limit = Math.min(100, Math.max(1, params?.limit ?? 50))
    const conditions: string[] = [
      "o.is_active = 1 AND o.assignment_state = 'needs_review'",
      CURRENT_IDENTITY_OBSERVATION_O_SQL,
      '(o.identity_id IS NULL OR (i.is_hidden = 0 AND i.is_ignored_unknown = 0 AND i.merged_into_identity_id IS NULL))',
      '(o.suggested_identity_id IS NULL OR (si.is_hidden = 0 AND si.is_ignored_unknown = 0 AND si.merged_into_identity_id IS NULL))'
    ]
    const args: SQLInputValue[] = []

    if (params?.identityId) {
      conditions.push('(o.suggested_identity_id = ? OR o.identity_id = ?)')
      args.push(params.identityId, params.identityId)
    }
    if (params?.kind) {
      conditions.push(
        "(si.kind = ? OR (o.subject_kind = 'human_face' AND ? = 'person') OR (o.subject_kind = 'pet' AND ? = 'pet'))"
      )
      args.push(params.kind, params.kind, params.kind)
    }
    const whereSql = conditions.join(' AND ')
    const countRow = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM identity_observations o
         JOIN discovery_observations d ON d.file_location_id = o.file_location_id AND d.is_current = 1
         LEFT JOIN hash_observations h ON h.discovery_observation_id = d.id AND h.is_active = 1
         LEFT JOIN identities i ON i.id = o.identity_id
         LEFT JOIN identities si ON si.id = o.suggested_identity_id
         WHERE ${whereSql};`
      )
      .get(...args) as { cnt: number }

    const rows = this.db
      .prepare(
        `
        SELECT
          o.*,
          i.display_name AS identity_name,
          i.kind AS identity_kind,
          si.display_name AS suggested_identity_name,
          f.file_name,
          f.original_path,
          ${EFFECTIVE_DISPLAY_EXPR} AS capture_date_display
        FROM identity_observations o
        JOIN file_locations f ON f.id = o.file_location_id
        JOIN discovery_observations d ON d.file_location_id = f.id AND d.is_current = 1
        LEFT JOIN hash_observations h ON h.discovery_observation_id = d.id AND h.is_active = 1
        LEFT JOIN identities i ON i.id = o.identity_id
        LEFT JOIN identities si ON si.id = o.suggested_identity_id
        LEFT JOIN photo_user_date_annotations uda ON uda.file_location_id = f.id
        ${currentTechMetaJoin('f.id')}
        WHERE ${whereSql}
        ORDER BY COALESCE(o.suggestion_score, 0) DESC, o.created_at_ms ASC
        LIMIT ? OFFSET ?;
      `
      )
      .all(...args, limit, offset) as Array<Record<string, unknown>>

    return {
      items: rows.map((r) => ({
        observation: this.mapObservationRow(r as unknown as RawObservationRow),
        fileName: String(r.file_name),
        originalPath: String(r.original_path),
        captureDateDisplay: r.capture_date_display ? String(r.capture_date_display) : null
      })),
      totalCount: Number(countRow?.cnt ?? 0)
    }
  }

  public setPhotoUserDateAnnotation(params: {
    readonly fileLocationId: number
    readonly datePrecision: 'exact' | 'month' | 'year' | 'range' | 'unreliable_exif'
    readonly dateFrom?: string | null
    readonly dateTo?: string | null
    readonly displayLabel?: string | null
    readonly note?: string | null
  }): void {
    const now = Date.now()
    this.runInTransaction(() => {
      this.db
        .prepare(
          `INSERT INTO photo_user_date_annotations (
            file_location_id, date_precision, date_from, date_to, display_label, note, created_at_ms, updated_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(file_location_id) DO UPDATE SET
            date_precision = excluded.date_precision,
            date_from = excluded.date_from,
            date_to = excluded.date_to,
            display_label = excluded.display_label,
            note = excluded.note,
            updated_at_ms = excluded.updated_at_ms;`
        )
        .run(
          params.fileLocationId,
          params.datePrecision,
          params.dateFrom ?? null,
          params.dateTo ?? null,
          params.displayLabel ?? null,
          params.note ?? null,
          now,
          now
        )

      const obsRows = this.db
        .prepare(
          "SELECT id FROM identity_observations WHERE file_location_id = ? AND assignment_state = 'confirmed' AND is_active = 1;"
        )
        .all(params.fileLocationId) as Array<{ id: string }>
      for (const r of obsRows) {
        this.syncReferenceRow(r.id, now)
      }
    })
  }

  // =========================================================================
  // Stage 3 & Stage 4: Automatic Recognition Persistence, Reuse & Jobs
  // =========================================================================

  public getCoverageCounts(params?: {
    readonly humanModelVersion?: string | null
    readonly petModelVersion?: string | null
  }): { readonly analyzedCount: number; readonly totalEligible: number } {
    const totalRow = this.db
      .prepare(
        "SELECT COUNT(*) AS cnt FROM file_locations WHERE category = 'photo' AND media_kind = 'photo';"
      )
      .get() as { cnt: number }

    const humanVer = params?.humanModelVersion ?? null
    const petVer = params?.petModelVersion ?? null

    const analyzedRow = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM identity_photo_coverage c
         JOIN discovery_observations d ON d.file_location_id = c.file_location_id AND d.is_current = 1
         WHERE c.discovery_observation_id = d.id
           AND c.status IN ('analyzed', 'no_subjects')
           AND (? IS NULL OR c.human_model_version = ?)
           AND (? IS NULL OR c.pet_model_version = ?);`
      )
      .get(humanVer, humanVer, petVer, petVer) as { cnt: number }

    return {
      analyzedCount: Number(analyzedRow?.cnt ?? 0),
      totalEligible: Number(totalRow?.cnt ?? 0)
    }
  }

  public findReusableObservationsBySha256(params: {
    readonly contentSha256: string
    readonly excludeFileLocationId: number
    readonly humanModelVersion?: string | null
    readonly petModelVersion?: string | null
  }): {
    readonly coverageStatus: string
    readonly observations: readonly {
      readonly subjectKind: 'human_face' | 'pet'
      readonly species: string
      readonly bbox: NormalizedBbox
      readonly landmarksJson: string | null
      readonly detectorModelId: string | null
      readonly detectorVersion: string | null
      readonly detectionConfidence: number | null
      readonly qualityScore: number | null
      readonly embedding: {
        readonly modelId: string
        readonly modelCommit: string
        readonly modelManifestSha256: string
        readonly preprocessingVersion: string
        readonly dimensions: number
        readonly vector: Float32Array
      } | null
    }[]
  } | null {
    const sha = params.contentSha256.toLowerCase()
    const cov = this.db
      .prepare(
        `SELECT c.file_location_id, c.status, c.human_model_version, c.pet_model_version
         FROM identity_photo_coverage c
         WHERE c.content_sha256 = ?
           AND c.file_location_id != ?
           AND c.status IN ('analyzed', 'no_subjects')
           AND (? IS NULL OR c.human_model_version = ?)
           AND (? IS NULL OR c.pet_model_version = ?)
         ORDER BY c.analyzed_at_ms DESC
         LIMIT 1;`
      )
      .get(
        sha,
        params.excludeFileLocationId,
        params.humanModelVersion ?? null,
        params.humanModelVersion ?? null,
        params.petModelVersion ?? null,
        params.petModelVersion ?? null
      ) as { file_location_id: number; status: string } | undefined

    if (!cov) return null

    const obsRows = this.db
      .prepare(
        `SELECT * FROM identity_observations
         WHERE file_location_id = ? AND is_active = 1 AND detection_source = 'auto_detector';`
      )
      .all(cov.file_location_id) as Array<Record<string, unknown>>

    const observations = obsRows.map((o) => {
      const embRow = this.db
        .prepare(
          'SELECT * FROM identity_embeddings WHERE observation_id = ? ORDER BY created_at_ms DESC LIMIT 1;'
        )
        .get(String(o.id)) as Record<string, unknown> | undefined

      return {
        subjectKind: o.subject_kind as 'human_face' | 'pet',
        species: String(o.species),
        bbox: {
          x: Number(o.bbox_x),
          y: Number(o.bbox_y),
          w: Number(o.bbox_w),
          h: Number(o.bbox_h)
        },
        landmarksJson: o.landmarks_json ? String(o.landmarks_json) : null,
        detectorModelId: o.detector_model_id ? String(o.detector_model_id) : null,
        detectorVersion: o.detector_version ? String(o.detector_version) : null,
        detectionConfidence:
          o.detection_confidence !== null && o.detection_confidence !== undefined
            ? Number(o.detection_confidence)
            : null,
        qualityScore:
          o.quality_score !== null && o.quality_score !== undefined
            ? Number(o.quality_score)
            : null,
        embedding: embRow
          ? {
              modelId: String(embRow.model_id),
              modelCommit: String(embRow.model_commit),
              modelManifestSha256: String(embRow.model_manifest_sha256),
              preprocessingVersion: String(embRow.preprocessing_version),
              dimensions: Number(embRow.dimensions),
              vector: bufferToFloat32(embRow.vector_blob as Uint8Array)
            }
          : null
      }
    })

    return { coverageStatus: cov.status, observations }
  }

  public saveAutoObservationsForPhoto(params: {
    readonly fileLocationId: number
    readonly discoveryObservationId: number
    readonly contentSha256: string | null
    readonly contentRevision: string
    readonly humanModelVersion: string | null
    readonly petModelVersion: string | null
    readonly status: 'analyzed' | 'no_subjects' | 'unsupported' | 'error'
    readonly errorCode?: string | null
    readonly errorMessage?: string | null
    readonly observations: readonly CreateAutoObservationInput[]
  }): readonly string[] {
    const now = Date.now()
    const createdIds: string[] = []
    const sha = params.contentSha256 ? params.contentSha256.toLowerCase() : null

    this.runInTransaction(() => {
      // Load existing active unconfirmed auto-detected observations for the analyzed modality
      // so matching detections can be updated in place without losing identity membership,
      // observation IDs, preferred portraits, or rejection history.
      const modalitiesToReset: ('human_face' | 'pet')[] = []
      if (params.humanModelVersion !== null) modalitiesToReset.push('human_face')
      if (params.petModelVersion !== null) modalitiesToReset.push('pet')

      interface ExistingAutoObs {
        id: string
        subject_kind: string
        bbox_x: number
        bbox_y: number
        bbox_w: number
        bbox_h: number
        assignment_state: string
      }

      const existingAutoUnconfirmed: ExistingAutoObs[] = []
      if (modalitiesToReset.length > 0) {
        const placeholders = modalitiesToReset.map(() => '?').join(', ')
        const rows = this.db
          .prepare(
            `SELECT id, subject_kind, bbox_x, bbox_y, bbox_w, bbox_h, assignment_state
             FROM identity_observations
             WHERE file_location_id = ?
               AND detection_source = 'auto_detector'
               AND assignment_state != 'confirmed'
               AND is_active = 1
               AND subject_kind IN (${placeholders})
             ORDER BY
               CASE assignment_state WHEN 'auto_matched' THEN 0 WHEN 'needs_review' THEN 1 ELSE 2 END,
               updated_at_ms DESC;`
          )
          .all(params.fileLocationId, ...modalitiesToReset) as unknown as ExistingAutoObs[]
        existingAutoUnconfirmed.push(...rows)
      }

      const existingConfirmed = this.db
        .prepare(
          `SELECT o.subject_kind, o.bbox_x, o.bbox_y, o.bbox_w, o.bbox_h, i.is_named
           FROM identity_observations o
           LEFT JOIN identities i ON i.id = o.identity_id
           WHERE o.file_location_id = ?
             AND o.is_active = 1
             AND (o.assignment_state = 'confirmed' OR i.is_named = 1);`
        )
        .all(params.fileLocationId) as Array<{
        subject_kind: string
        bbox_x: number
        bbox_y: number
        bbox_w: number
        bbox_h: number
        is_named: number | null
      }>

      const confirmedOnlyBoxes = this.db
        .prepare(
          `SELECT subject_kind, bbox_x, bbox_y, bbox_w, bbox_h
           FROM identity_observations
           WHERE file_location_id = ? AND is_active = 1 AND assignment_state = 'confirmed';`
        )
        .all(params.fileLocationId) as Array<{
        subject_kind: string
        bbox_x: number
        bbox_y: number
        bbox_w: number
        bbox_h: number
      }>

      const preservedExistingIds = new Set<string>()
      const upsertEmbeddingStmt = this.db.prepare(
        `INSERT INTO identity_embeddings (
          observation_id, content_sha256, model_id, model_commit,
          model_manifest_sha256, preprocessing_version, dimensions, vector_blob, created_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(observation_id, model_id, model_manifest_sha256, preprocessing_version) DO UPDATE SET
          content_sha256 = excluded.content_sha256,
          model_commit = excluded.model_commit,
          dimensions = excluded.dimensions,
          vector_blob = excluded.vector_blob,
          created_at_ms = excluded.created_at_ms;`
      )

      for (const obs of params.observations) {
        // Suppress re-creating same-modality detections over confirmed boxes, AND suppress
        // opposite-modality detections (e.g. YuNet human face on a dog) over boxes already
        // assigned to a named identity so reclassified profiles are never recreated.
        const overlapsConfirmedSameKind = confirmedOnlyBoxes.some(
          (c) =>
            c.subject_kind === obs.subjectKind &&
            computeBboxIoU(obs.bbox, {
              x: Number(c.bbox_x),
              y: Number(c.bbox_y),
              w: Number(c.bbox_w),
              h: Number(c.bbox_h)
            }) >= 0.45
        )
        const overlapsNamedOppositeKind = existingConfirmed.some(
          (c) =>
            c.is_named === 1 &&
            c.subject_kind !== obs.subjectKind &&
            computeBboxIoU(obs.bbox, {
              x: Number(c.bbox_x),
              y: Number(c.bbox_y),
              w: Number(c.bbox_w),
              h: Number(c.bbox_h)
            }) >= 0.45
        )
        if (overlapsConfirmedSameKind || overlapsNamedOppositeKind) {
          continue
        }

        let matchedExisting: ExistingAutoObs | null = null
        let bestIoU = 0.45
        for (const existing of existingAutoUnconfirmed) {
          if (preservedExistingIds.has(existing.id)) continue
          if (existing.subject_kind !== obs.subjectKind) continue
          const iou = computeBboxIoU(obs.bbox, {
            x: Number(existing.bbox_x),
            y: Number(existing.bbox_y),
            w: Number(existing.bbox_w),
            h: Number(existing.bbox_h)
          })
          if (iou >= bestIoU) {
            bestIoU = iou
            matchedExisting = existing
          }
        }

        let obsId: string
        if (matchedExisting) {
          obsId = matchedExisting.id
          preservedExistingIds.add(obsId)
          createdIds.push(obsId)
          this.db
            .prepare(
              `UPDATE identity_observations
               SET discovery_observation_id = ?,
                   content_sha256 = ?,
                   content_revision = ?,
                   species = ?,
                   bbox_x = ?,
                   bbox_y = ?,
                   bbox_w = ?,
                   bbox_h = ?,
                   landmarks_json = ?,
                   detector_model_id = ?,
                   detector_version = ?,
                   detection_confidence = ?,
                   quality_score = ?,
                   updated_at_ms = ?
               WHERE id = ?;`
            )
            .run(
              obs.discoveryObservationId,
              obs.contentSha256 ? obs.contentSha256.toLowerCase() : null,
              obs.contentRevision,
              obs.species.toLowerCase(),
              obs.bbox.x,
              obs.bbox.y,
              obs.bbox.w,
              obs.bbox.h,
              obs.landmarks ? JSON.stringify(obs.landmarks) : null,
              obs.detectorModelId,
              obs.detectorVersion,
              obs.detectionConfidence,
              obs.qualityScore,
              now,
              obsId
            )
        } else {
          obsId = randomUUID()
          createdIds.push(obsId)
          this.db
            .prepare(
              `INSERT INTO identity_observations (
                id, file_location_id, discovery_observation_id, content_sha256, content_revision,
                media_kind, subject_kind, species, bbox_x, bbox_y, bbox_w, bbox_h, landmarks_json,
                detection_source, detector_model_id, detector_version, detection_confidence, quality_score,
                identity_id, assignment_state, is_active, created_at_ms, updated_at_ms
              ) VALUES (?, ?, ?, ?, ?, 'photo', ?, ?, ?, ?, ?, ?, ?, 'auto_detector', ?, ?, ?, ?, NULL, 'unknown', 1, ?, ?);`
            )
            .run(
              obsId,
              obs.fileLocationId,
              obs.discoveryObservationId,
              obs.contentSha256 ? obs.contentSha256.toLowerCase() : null,
              obs.contentRevision,
              obs.subjectKind,
              obs.species.toLowerCase(),
              obs.bbox.x,
              obs.bbox.y,
              obs.bbox.w,
              obs.bbox.h,
              obs.landmarks ? JSON.stringify(obs.landmarks) : null,
              obs.detectorModelId,
              obs.detectorVersion,
              obs.detectionConfidence,
              obs.qualityScore,
              now,
              now
            )
        }

        if (obs.embedding) {
          upsertEmbeddingStmt.run(
            obsId,
            sha,
            obs.embedding.modelId,
            obs.embedding.modelCommit,
            obs.embedding.modelManifestSha256,
            obs.embedding.preprocessingVersion,
            obs.embedding.vector.length,
            float32ToBuffer(obs.embedding.vector),
            now
          )
        }
      }

      if (modalitiesToReset.length > 0) {
        const placeholders = modalitiesToReset.map(() => '?').join(', ')
        for (const existing of existingAutoUnconfirmed) {
          if (preservedExistingIds.has(existing.id)) continue
          this.db
            .prepare(
              `UPDATE identity_observations
               SET is_active = 0, updated_at_ms = ?
               WHERE id = ? AND subject_kind IN (${placeholders});`
            )
            .run(now, existing.id, ...modalitiesToReset)
        }
      }

      const activeRow = this.db
        .prepare(
          'SELECT COUNT(*) AS cnt FROM identity_observations WHERE file_location_id = ? AND is_active = 1;'
        )
        .get(params.fileLocationId) as { cnt: number }
      const activeCount = Number(activeRow?.cnt ?? 0)
      const effectiveStatus = activeCount > 0 ? 'analyzed' : params.status

      this.db
        .prepare(
          `INSERT INTO identity_photo_coverage (
            file_location_id, discovery_observation_id, content_sha256, content_revision,
            human_model_version, pet_model_version, status, subject_count,
            error_code, error_message, analyzed_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(file_location_id) DO UPDATE SET
            discovery_observation_id = excluded.discovery_observation_id,
            content_sha256 = excluded.content_sha256,
            content_revision = excluded.content_revision,
            human_model_version = COALESCE(excluded.human_model_version, identity_photo_coverage.human_model_version),
            pet_model_version = COALESCE(excluded.pet_model_version, identity_photo_coverage.pet_model_version),
            status = excluded.status,
            subject_count = excluded.subject_count,
            error_code = excluded.error_code,
            error_message = excluded.error_message,
            analyzed_at_ms = excluded.analyzed_at_ms;`
        )
        .run(
          params.fileLocationId,
          params.discoveryObservationId,
          sha,
          params.contentRevision,
          params.humanModelVersion,
          params.petModelVersion,
          effectiveStatus,
          activeCount,
          params.errorCode ?? null,
          params.errorMessage ?? null,
          now
        )
    })

    return createdIds
  }

  public getConfirmedReferenceVectors(params?: {
    readonly subjectKind?: 'human_face' | 'pet'
    readonly modelId?: string
  }): readonly IdentityReferenceVector[] {
    const conditions = [
      'o.is_active = 1',
      "o.assignment_state = 'confirmed'",
      CURRENT_IDENTITY_OBSERVATION_O_SQL,
      'i.merged_into_identity_id IS NULL',
      'i.recognition_enabled = 1',
      'i.is_hidden = 0',
      'i.is_ignored_unknown = 0',
      "((i.kind = 'person' AND o.subject_kind = 'human_face' AND LOWER(e.model_id) NOT LIKE '%dinov2%') OR (i.kind = 'pet' AND o.subject_kind = 'pet' AND LOWER(e.model_id) NOT LIKE '%sface%'))"
    ]
    const args: SQLInputValue[] = []
    if (params?.subjectKind) {
      conditions.push('o.subject_kind = ?')
      args.push(params.subjectKind)
    }
    if (params?.modelId) {
      conditions.push('e.model_id = ?')
      args.push(params.modelId)
    }

    const rows = this.db
      .prepare(
        `SELECT
           r.observation_id,
           o.file_location_id,
           r.identity_id,
           r.age_bucket,
           r.age_at_photo_years,
           o.quality_score,
           i.kind,
           CASE
             WHEN i.kind = 'pet' THEN COALESCE(NULLIF(LOWER(i.species), 'animal'), LOWER(o.species))
             ELSE LOWER(o.species)
           END AS species,
           e.model_id,
           e.preprocessing_version,
           e.vector_blob,
           ${EFFECTIVE_DATE_EXPR} AS effective_date,
           CASE
             WHEN uda.date_precision = 'unreliable_exif' AND uda.date_from IS NULL THEN 0
             WHEN uda.file_location_id IS NOT NULL THEN 1
             WHEN tm.capture_calendar_date IS NOT NULL THEN 1
             ELSE 0
           END AS date_reliable
         FROM identity_references r
         JOIN identity_observations o ON o.id = r.observation_id
         JOIN discovery_observations d ON d.file_location_id = o.file_location_id AND d.is_current = 1
         LEFT JOIN hash_observations h ON h.discovery_observation_id = d.id AND h.is_active = 1
         JOIN identities i ON i.id = r.identity_id
         JOIN identity_embeddings e ON e.observation_id = o.id
         LEFT JOIN photo_user_date_annotations uda ON uda.file_location_id = o.file_location_id
         ${currentTechMetaJoin('o.file_location_id')}
         WHERE ${conditions.join(' AND ')};`
      )
      .all(...args) as Array<Record<string, unknown>>

    return rows.map((r) => ({
      observationId: String(r.observation_id),
      fileLocationId: Number(r.file_location_id),
      identityId: String(r.identity_id),
      kind: r.kind as IdentityKind,
      species: String(r.species),
      ageBucket: String(r.age_bucket),
      ageAtPhotoYears:
        r.age_at_photo_years === null || r.age_at_photo_years === undefined
          ? null
          : Number(r.age_at_photo_years),
      qualityScore:
        r.quality_score === null || r.quality_score === undefined ? null : Number(r.quality_score),
      modelId: r.model_id ? String(r.model_id) : null,
      preprocessingVersion: r.preprocessing_version ? String(r.preprocessing_version) : null,
      vector: bufferToFloat32(r.vector_blob as Uint8Array),
      captureDateIso: r.effective_date ? String(r.effective_date) : null,
      dateReliable: Number(r.date_reliable) === 1,
      captureTimeMs: r.effective_date
        ? Date.parse(`${String(r.effective_date)}T12:00:00.000Z`)
        : null
    }))
  }

  public getObservationsPendingMatching(params?: {
    readonly subjectKind?: 'human_face' | 'pet'
    readonly modelId?: string
  }): readonly PendingMatchObservation[] {
    const conditions = [
      'o.is_active = 1',
      "o.assignment_state IN ('unknown', 'needs_review', 'auto_matched')",
      CURRENT_IDENTITY_OBSERVATION_O_SQL
    ]
    const args: SQLInputValue[] = []
    if (params?.subjectKind) {
      conditions.push('o.subject_kind = ?')
      args.push(params.subjectKind)
    }
    if (params?.modelId) {
      conditions.push('e.model_id = ?')
      args.push(params.modelId)
    }

    const rows = this.db
      .prepare(
        `SELECT
           o.id AS observation_id,
           o.file_location_id,
           o.subject_kind,
           o.species,
           o.assignment_state,
           o.identity_id,
           o.cluster_id,
           e.model_id,
           e.preprocessing_version,
           e.vector_blob,
           ${EFFECTIVE_DATE_EXPR} AS effective_date,
           CASE
             WHEN uda.date_precision = 'unreliable_exif' AND uda.date_from IS NULL THEN 0
             WHEN uda.file_location_id IS NOT NULL THEN 1
             WHEN tm.capture_calendar_date IS NOT NULL THEN 1
             ELSE 0
           END AS date_reliable
         FROM identity_observations o
         JOIN discovery_observations d ON d.file_location_id = o.file_location_id AND d.is_current = 1
         LEFT JOIN hash_observations h ON h.discovery_observation_id = d.id AND h.is_active = 1
         JOIN identity_embeddings e ON e.observation_id = o.id
         LEFT JOIN photo_user_date_annotations uda ON uda.file_location_id = o.file_location_id
         ${currentTechMetaJoin('o.file_location_id')}
         WHERE ${conditions.join(' AND ')};`
      )
      .all(...args) as Array<Record<string, unknown>>

    const rejectionsByObs = new Map<string, string[]>()
    if (rows.length > 0) {
      const rejRows = this.db
        .prepare(
          `SELECT DISTINCT r.observation_id, r.identity_id
           FROM identity_observation_rejections r
           JOIN identity_observations o ON o.id = r.observation_id
           JOIN discovery_observations d ON d.file_location_id = o.file_location_id AND d.is_current = 1
           LEFT JOIN hash_observations h ON h.discovery_observation_id = d.id AND h.is_active = 1
           JOIN identity_embeddings e ON e.observation_id = o.id
           WHERE ${conditions.join(' AND ')}
           ORDER BY r.observation_id ASC, r.identity_id ASC;`
        )
        .all(...args) as Array<{ observation_id: string; identity_id: string }>
      for (const rr of rejRows) {
        const key = String(rr.observation_id)
        const list = rejectionsByObs.get(key)
        if (list) list.push(String(rr.identity_id))
        else rejectionsByObs.set(key, [String(rr.identity_id)])
      }
    }

    return rows.map((r) => {
      const obsId = String(r.observation_id)
      return {
        observationId: obsId,
        fileLocationId: Number(r.file_location_id),
        subjectKind: r.subject_kind as IdentitySubjectKind,
        species: String(r.species),
        assignmentState: r.assignment_state as IdentityAssignmentState,
        identityId: r.identity_id ? String(r.identity_id) : null,
        clusterId: r.cluster_id ? String(r.cluster_id) : null,
        vector: bufferToFloat32(r.vector_blob as Uint8Array),
        captureDateIso: r.effective_date ? String(r.effective_date) : null,
        dateReliable: Number(r.date_reliable) === 1,
        modelId: r.model_id ? String(r.model_id) : null,
        preprocessingVersion: r.preprocessing_version ? String(r.preprocessing_version) : null,
        rejectedIdentityIds: rejectionsByObs.get(obsId) ?? []
      }
    })
  }

  public applyMatchDecisions(decisions: readonly MatchUpdateDecision[]): number {
    if (decisions.length === 0) return 0
    const now = Date.now()
    let updated = 0
    this.runInTransaction(() => {
      const stmt = this.db.prepare(
        `UPDATE identity_observations
         SET identity_id = ?,
             assignment_state = ?,
             suggested_identity_id = ?,
             suggestion_score = ?,
             suggestion_margin = ?,
             suggestion_reason = ?,
             cluster_id = COALESCE(?, cluster_id),
             updated_at_ms = ?
         WHERE id = ? AND assignment_state != 'confirmed';`
      )
      for (const d of decisions) {
        const res = stmt.run(
          d.identityId,
          d.assignmentState,
          d.suggestedIdentityId,
          d.suggestionScore,
          d.suggestionMargin,
          d.suggestionReason,
          d.clusterId ?? null,
          now,
          d.observationId
        )
        updated += Number(res.changes ?? 0)
      }
    })
    return updated
  }

  public saveEmbeddingForManualObservation(params: {
    readonly observationId: string
    readonly contentSha256: string | null
    readonly modelId: string
    readonly modelCommit: string
    readonly modelManifestSha256: string
    readonly preprocessingVersion: string
    readonly vector: Float32Array
  }): void {
    const now = Date.now()
    this.db
      .prepare(
        `INSERT INTO identity_embeddings (
          observation_id, content_sha256, model_id, model_commit,
          model_manifest_sha256, preprocessing_version, dimensions, vector_blob, created_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(observation_id, model_id, model_manifest_sha256, preprocessing_version) DO UPDATE SET
          vector_blob = excluded.vector_blob,
          dimensions = excluded.dimensions;`
      )
      .run(
        params.observationId,
        params.contentSha256 ? params.contentSha256.toLowerCase() : null,
        params.modelId,
        params.modelCommit,
        params.modelManifestSha256,
        params.preprocessingVersion,
        params.vector.length,
        float32ToBuffer(params.vector),
        now
      )
    this.syncReferenceRow(params.observationId, now)
  }

  // =========================================================================
  // Recognition Jobs (Snapshot Scope, Pause/Resume/Cancel, Crash Recovery)
  // =========================================================================

  public createRecognitionJob(params: {
    readonly scopeMode: 'all' | 'human' | 'pet' | 'incremental'
    readonly humanModelVersion: string | null
    readonly petModelVersion: string | null
  }): IdentityIndexJobRecord {
    const now = Date.now()
    const jobId = randomUUID()
    const batchSize = 500

    this.runInTransaction(() => {
      this.db
        .prepare(
          `INSERT INTO identity_index_jobs (
            id, status, scope_mode, human_model_version, pet_model_version,
            total_photos, processed_photos, reused_photos, analyzed_photos,
            unsupported_photos, failed_photos, detected_faces, detected_pets,
            started_at_ms, updated_at_ms, completed_at_ms
          ) VALUES (?, 'running', ?, ?, ?, 0, 0, 0, 0, 0, 0, 0, 0, ?, ?, NULL);`
        )
        .run(jobId, params.scopeMode, params.humanModelVersion, params.petModelVersion, now, now)

      const onlyMissing = params.scopeMode === 'incremental'
      const missingClause = onlyMissing
        ? `AND NOT EXISTS (
             SELECT 1 FROM identity_photo_coverage c
             WHERE c.file_location_id = f.id
               AND c.discovery_observation_id = d.id
               AND c.status IN ('analyzed', 'no_subjects')
               AND (? IS NULL OR c.human_model_version = ?)
               AND (? IS NULL OR c.pet_model_version = ?)
           )`
        : ''

      const selectStmt = this.db.prepare(
        `SELECT f.id AS file_location_id, f.original_path, d.id AS discovery_id, d.byte_size, d.filesystem_mtime_ms
         FROM file_locations f
         JOIN discovery_observations d ON d.file_location_id = f.id AND d.is_current = 1
         WHERE f.category = 'photo' AND f.media_kind = 'photo' AND f.id > ?
         ${missingClause}
         ORDER BY f.id ASC LIMIT ?;`
      )

      const insertStmt = this.db.prepare(
        `INSERT INTO identity_index_job_items (
          job_id, file_location_id, original_path, discovery_observation_id,
          expected_byte_size, expected_mtime_ms, status, updated_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?);`
      )

      let lastId = 0
      let total = 0
      while (true) {
        const rows = (
          onlyMissing
            ? selectStmt.all(
                lastId,
                params.humanModelVersion,
                params.humanModelVersion,
                params.petModelVersion,
                params.petModelVersion,
                batchSize
              )
            : selectStmt.all(lastId, batchSize)
        ) as Array<{
          file_location_id: number
          original_path: string
          discovery_id: number
          byte_size: number
          filesystem_mtime_ms: number | null
        }>

        if (rows.length === 0) break
        for (const r of rows) {
          insertStmt.run(
            jobId,
            r.file_location_id,
            r.original_path,
            r.discovery_id,
            r.byte_size,
            r.filesystem_mtime_ms,
            now
          )
          lastId = r.file_location_id
          total++
        }
        if (rows.length < batchSize) break
      }

      const initialStatus = total === 0 ? 'completed' : 'running'
      this.db
        .prepare(
          `UPDATE identity_index_jobs
           SET total_photos = ?, status = ?, completed_at_ms = ?, updated_at_ms = ?
           WHERE id = ?;`
        )
        .run(total, initialStatus, total === 0 ? now : null, now, jobId)
    })

    const job = this.getRecognitionJob(jobId)
    if (!job) throw new Error('Failed to create recognition job')
    return job
  }

  private mapJobRow(r: Record<string, unknown>): IdentityIndexJobRecord {
    return {
      id: String(r.id),
      status: r.status as IdentityIndexJobRecord['status'],
      scopeMode: r.scope_mode as IdentityIndexJobRecord['scopeMode'],
      humanModelVersion: r.human_model_version ? String(r.human_model_version) : null,
      petModelVersion: r.pet_model_version ? String(r.pet_model_version) : null,
      totalPhotos: Number(r.total_photos),
      processedPhotos: Number(r.processed_photos),
      reusedPhotos: Number(r.reused_photos),
      analyzedPhotos: Number(r.analyzed_photos),
      unsupportedPhotos: Number(r.unsupported_photos),
      failedPhotos: Number(r.failed_photos),
      detectedFaces: Number(r.detected_faces),
      detectedPets: Number(r.detected_pets),
      errorMessage: r.error_message ? String(r.error_message) : null,
      startedAtMs: Number(r.started_at_ms),
      updatedAtMs: Number(r.updated_at_ms),
      completedAtMs:
        r.completed_at_ms !== null && r.completed_at_ms !== undefined
          ? Number(r.completed_at_ms)
          : null
    }
  }

  public getRecognitionJob(jobId: string): IdentityIndexJobRecord | null {
    const row = this.db.prepare('SELECT * FROM identity_index_jobs WHERE id = ?;').get(jobId) as
      Record<string, unknown> | undefined
    return row ? this.mapJobRow(row) : null
  }

  public getLatestRecognitionJob(): IdentityIndexJobRecord | null {
    const row = this.db
      .prepare('SELECT * FROM identity_index_jobs ORDER BY started_at_ms DESC, rowid DESC LIMIT 1;')
      .get() as Record<string, unknown> | undefined
    return row ? this.mapJobRow(row) : null
  }

  public markRunningRecognitionJobsAsInterrupted(): number {
    const now = Date.now()
    const res = this.db
      .prepare(
        "UPDATE identity_index_jobs SET status = 'interrupted', updated_at_ms = ? WHERE status = 'running';"
      )
      .run(now)
    return Number(res.changes ?? 0)
  }

  public getPendingRecognitionJobItems(
    jobId: string,
    limit = 16
  ): readonly IdentityJobItemRecord[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM identity_index_job_items WHERE job_id = ? AND status = 'pending' ORDER BY id ASC LIMIT ?;"
      )
      .all(jobId, limit) as Array<Record<string, unknown>>
    return rows.map((r) => ({
      id: Number(r.id),
      jobId: String(r.job_id),
      fileLocationId: Number(r.file_location_id),
      originalPath: String(r.original_path),
      discoveryObservationId: Number(r.discovery_observation_id),
      expectedByteSize: Number(r.expected_byte_size),
      expectedMtimeMs:
        r.expected_mtime_ms !== null && r.expected_mtime_ms !== undefined
          ? Number(r.expected_mtime_ms)
          : null,
      status: r.status as IdentityJobItemRecord['status']
    }))
  }

  public markRecognitionJobItemDone(params: {
    readonly jobId: string
    readonly itemId: number
    readonly status: 'processed' | 'reused' | 'unsupported' | 'failed'
    readonly facesDetected: number
    readonly petsDetected: number
    readonly errorCode?: string | null
    readonly errorMessage?: string | null
  }): void {
    const now = Date.now()
    this.runInTransaction(() => {
      this.db
        .prepare(
          `UPDATE identity_index_job_items
           SET status = ?, error_code = ?, error_message = ?, updated_at_ms = ?
           WHERE id = ? AND job_id = ?;`
        )
        .run(
          params.status,
          params.errorCode ?? null,
          params.errorMessage ?? null,
          now,
          params.itemId,
          params.jobId
        )

      this.db
        .prepare(
          `UPDATE identity_index_jobs
           SET processed_photos = processed_photos + 1,
               reused_photos = reused_photos + CASE WHEN ? = 'reused' THEN 1 ELSE 0 END,
               analyzed_photos = analyzed_photos + CASE WHEN ? = 'processed' THEN 1 ELSE 0 END,
               unsupported_photos = unsupported_photos + CASE WHEN ? = 'unsupported' THEN 1 ELSE 0 END,
               failed_photos = failed_photos + CASE WHEN ? = 'failed' THEN 1 ELSE 0 END,
               detected_faces = detected_faces + ?,
               detected_pets = detected_pets + ?,
               updated_at_ms = ?
           WHERE id = ?;`
        )
        .run(
          params.status,
          params.status,
          params.status,
          params.status,
          params.facesDetected,
          params.petsDetected,
          now,
          params.jobId
        )
    })
  }

  public updateRecognitionJobStatus(
    jobId: string,
    status: IdentityIndexJobRecord['status'],
    errorMessage?: string | null
  ): void {
    const now = Date.now()
    const completedAt =
      status === 'completed' || status === 'cancelled' || status === 'failed' ? now : null
    this.db
      .prepare(
        `UPDATE identity_index_jobs
         SET status = ?,
             error_message = COALESCE(?, error_message),
             completed_at_ms = COALESCE(?, completed_at_ms),
             updated_at_ms = ?
         WHERE id = ?;`
      )
      .run(status, errorMessage ?? null, completedAt, now, jobId)
  }

  public hasUndoableAction(): boolean {
    const row = this.db
      .prepare('SELECT 1 FROM identity_action_history WHERE undone_at_ms IS NULL LIMIT 1;')
      .get()
    return Boolean(row)
  }

  public markIdentityViewed(identityId: string): void {
    const trimmed = identityId.trim()
    if (!trimmed) return
    const now = Date.now()
    this.db.prepare('UPDATE identities SET last_viewed_at_ms = ? WHERE id = ?;').run(now, trimmed)
  }

  public listHomePeopleRow(limit = 16): IdentitySummaryDto[] {
    const safeLimit = Math.max(1, Math.min(50, Math.floor(limit)))
    const rows = this.db
      .prepare(
        `
        SELECT sub.*
        FROM (${this.getIdentitySummarySelectSql()}) sub
        WHERE sub.is_named = 1
          AND sub.is_hidden = 0
          AND sub.is_ignored_unknown = 0
          AND sub.merged_into_identity_id IS NULL
        ORDER BY
          (CASE WHEN sub.photo_count > 0 THEN 1 ELSE 0 END) DESC,
          sub.is_pinned DESC,
          COALESCE(sub.last_viewed_at_ms, 0) DESC,
          sub.photo_count DESC,
          sub.id ASC
        LIMIT ?;
      `
      )
      .all(safeLimit) as unknown as RawIdentityRow[]

    return rows.map((r) => this.mapIdentitySummary(r))
  }

  public resolveSubjectSearch(query: string) {
    return resolveSubjectSearch(this.db, query)
  }

  public resolvePhotoSubjects(query: string) {
    return this.resolveSubjectSearch(query)?.subjectIds ?? []
  }

  public lookupNamedIdentitiesByName(query: string, limit = 12): PeopleLookupMatchDto[] {
    const normalized = normalizeText(query)
    if (!normalized) return []
    const safeLimit = Math.max(1, Math.min(20, Math.floor(limit)))
    const escaped = normalized.replace(/[\\%_]/g, '\\$&')
    const prefixPattern = `${escaped}%`
    const substrPattern = `%${escaped}%`

    const rows = this.db
      .prepare(
        `
        SELECT
          sub.*,
          CASE
            WHEN sub.normalized_name = ? THEN 0
            WHEN EXISTS (SELECT 1 FROM identity_aliases a WHERE a.identity_id = sub.id AND a.normalized_alias = ?) THEN 1
            WHEN sub.normalized_name LIKE ? ESCAPE '\\' THEN 2
            WHEN EXISTS (SELECT 1 FROM identity_aliases a WHERE a.identity_id = sub.id AND a.normalized_alias LIKE ? ESCAPE '\\') THEN 3
            WHEN sub.normalized_name LIKE ? ESCAPE '\\' THEN 4
            ELSE 5
          END AS match_rank,
          CASE
            WHEN sub.normalized_name = ? THEN NULL
            WHEN EXISTS (SELECT 1 FROM identity_aliases a WHERE a.identity_id = sub.id AND a.normalized_alias = ?)
              THEN (
                SELECT a.alias FROM identity_aliases a
                WHERE a.identity_id = sub.id AND a.normalized_alias = ?
                ORDER BY a.id ASC LIMIT 1
              )
            WHEN sub.normalized_name LIKE ? ESCAPE '\\' THEN NULL
            ELSE (
              SELECT a.alias FROM identity_aliases a
              WHERE a.identity_id = sub.id AND a.normalized_alias LIKE ? ESCAPE '\\'
              ORDER BY
                CASE WHEN a.normalized_alias LIKE ? ESCAPE '\\' THEN 0 ELSE 1 END,
                a.id ASC
              LIMIT 1
            )
          END AS matched_alias
        FROM (${this.getIdentitySummarySelectSql()}) sub
        WHERE sub.is_named = 1
          AND sub.is_hidden = 0
          AND sub.is_ignored_unknown = 0
          AND sub.merged_into_identity_id IS NULL
          AND (
            sub.normalized_name LIKE ? ESCAPE '\\'
            OR EXISTS (
              SELECT 1 FROM identity_aliases a
              WHERE a.identity_id = sub.id AND a.normalized_alias LIKE ? ESCAPE '\\'
            )
          )
        ORDER BY match_rank ASC, sub.is_pinned DESC, sub.photo_count DESC, sub.id ASC
        LIMIT ?;
      `
      )
      .all(
        normalized,
        normalized,
        prefixPattern,
        prefixPattern,
        substrPattern,
        normalized,
        normalized,
        normalized,
        substrPattern,
        substrPattern,
        prefixPattern,
        substrPattern,
        substrPattern,
        safeLimit
      ) as unknown as Array<RawIdentityRow & { matched_alias: string | null }>

    return rows.map((r) => ({
      ...this.mapIdentitySummary(r),
      matchedAlias: r.matched_alias ?? null
    }))
  }
}
