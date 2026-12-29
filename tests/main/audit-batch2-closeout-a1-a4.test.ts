// @vitest-environment node
import { createHash, randomUUID } from 'node:crypto'
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { CatalogDatabase } from '../../src/main/services/catalog/database'
import {
  CURRENT_SCHEMA_VERSION,
  MIGRATIONS,
  runMigrations
} from '../../src/main/services/catalog/migrations'
import { loadCatalogPhotoItemsByIds } from '../../src/main/services/home/memories'
import { IdentityRepository } from '../../src/main/services/people/identity-repository'
import { LifeStoryService } from '../../src/main/services/people/life-story-service'
import { resolveSubjectSearch } from '../../src/main/services/people/subject-search'
import {
  SEMANTIC_EMBEDDING_DIMENSIONS,
  SEMANTIC_MODEL_ID
} from '../../src/main/services/semantic/manifest'
import {
  normalizeEmbeddingVector,
  validateAndSerializeEmbeddingVector
} from '../../src/main/services/semantic/vector'
import { VideoIdentityService } from '../../src/main/services/video/video-identity-service'
import {
  resolveEffectiveVideoDuration,
  type VideoDurationSource
} from '../../src/main/services/video/video-metadata-policy'
import { VideoVisualIndexService } from '../../src/main/services/video/video-visual-index-service'
import {
  VideoSearchResponseSchema,
  VideoVisualCoverageDtoSchema
} from '../../src/shared/validation/video-doc-visual-schemas'
import { PhotoItemSchema } from '../../src/shared/validation/ipc-schemas'

function sha(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

function makeUnitVec(seed: number, dims = SEMANTIC_EMBEDDING_DIMENSIONS): Float32Array {
  const v = new Float32Array(dims)
  v[seed % dims] = 1
  return normalizeEmbeddingVector(v, dims)
}

function buildDbUpToVersion(dbPath: string, maxVersion: number): DatabaseSync {
  const db = new DatabaseSync(dbPath)
  db.exec('PRAGMA foreign_keys = ON;')
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY NOT NULL,
      name TEXT NOT NULL,
      applied_at_ms INTEGER NOT NULL
    );
  `)
  for (const mig of MIGRATIONS.filter((m) => m.version <= maxVersion).sort(
    (a, b) => a.version - b.version
  )) {
    db.exec('PRAGMA foreign_keys = OFF;')
    db.exec('BEGIN TRANSACTION;')
    mig.up(db)
    db.prepare('INSERT INTO schema_migrations (version, name, applied_at_ms) VALUES (?, ?, ?)').run(
      mig.version,
      mig.name,
      Date.now()
    )
    db.exec('COMMIT;')
    db.exec('PRAGMA foreign_keys = ON;')
  }
  return db
}

/**
 * Rebuilds `identity_observations` with a nullable `discovery_observation_id` so tests can
 * faithfully simulate legacy pre-v34 catalogs that contain dual-NULL rows.
 */
function allowNullableIdentityObsDiscoveryId(db: DatabaseSync): void {
  const row = db
    .prepare(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'identity_observations';"
    )
    .get() as { sql: string }
  const nullableSql = row.sql.replace(
    /discovery_observation_id\s+INTEGER\s+NOT\s+NULL/i,
    'discovery_observation_id INTEGER'
  )
  db.exec('PRAGMA foreign_keys = OFF;')
  db.exec('PRAGMA legacy_alter_table = ON;')
  db.exec('BEGIN TRANSACTION;')
  db.exec('ALTER TABLE identity_observations RENAME TO identity_observations_old;')
  db.exec(nullableSql)
  db.exec('INSERT INTO identity_observations SELECT * FROM identity_observations_old;')
  db.exec('DROP TABLE identity_observations_old;')
  db.exec('COMMIT;')
  db.exec('PRAGMA legacy_alter_table = OFF;')
  db.exec('PRAGMA foreign_keys = ON;')
}

function insertIdentity(
  db: DatabaseSync,
  params: { id?: string; name: string; kind: 'person' | 'pet'; species: string }
): string {
  const id = params.id ?? randomUUID()
  const now = Date.now()
  db.prepare(
    `INSERT INTO identities (
       id, kind, species, display_name, normalized_name, is_named,
       is_hidden, is_ignored_unknown, recognition_enabled,
       birth_precision, created_at_ms, updated_at_ms
     ) VALUES (?, ?, ?, ?, ?, 1, 0, 0, 1, 'unknown', ?, ?)`
  ).run(id, params.kind, params.species, params.name, params.name.toLowerCase(), now, now)
  return id
}

function insertVideoRow(
  catalog: CatalogDatabase,
  rootDir: string,
  opts: {
    fileName: string
    extension?: string
    containerFormat?: 'mp4' | 'quicktime' | 'webm' | 'mkv' | 'avi' | 'mpeg' | 'other'
    hashSeed?: string | null
    byteSize?: number
    mtimeMs?: number
    discoveredAtMs?: number
    durationMs?: number | null
    captureDateMs?: number | null
    captureCalendarDate?: string | null
  }
) {
  const ext = opts.extension ?? '.mp4'
  const now = opts.discoveredAtMs ?? Date.now()
  const vidPath = join(rootDir, opts.fileName)
  const byteSize = opts.byteSize ?? 20480
  const mtimeMs = opts.mtimeMs ?? now - 2000
  catalog.persistDiscoveryBatch(rootDir, [
    {
      originalPath: vidPath,
      fileName: opts.fileName,
      extension: ext,
      category: 'photo',
      mediaKind: 'video',
      byteSize,
      birthtimeMs: mtimeMs,
      mtimeMs,
      discoveredAtMs: now,
      videoMetadata: {
        containerFormat: (opts.containerFormat ?? 'mp4') as 'mp4' | 'quicktime' | 'webm',
        videoCodec: 'h264',
        audioCodec: 'aac',
        durationMs: opts.durationMs ?? null,
        widthPx: 1920,
        heightPx: 1080,
        isPlayableStructure: true,
        structureError: null,
        inspectedAtMs: now
      }
    }
  ])
  let activeHash: string | null = null
  if (opts.hashSeed) {
    activeHash = sha(opts.hashSeed)
    catalog.recordHashObservationsBatch([
      {
        originalPath: vidPath,
        sha256: activeHash,
        observedByteSize: byteSize,
        observedMtimeMs: mtimeMs,
        hashedAtMs: now
      }
    ])
  }
  const loc = catalog.getFileLocationByPath(vidPath)!
  if (opts.captureDateMs !== undefined || opts.captureCalendarDate !== undefined) {
    catalog
      .getRawDb()
      .prepare(
        `UPDATE video_media_metadata
         SET capture_date_ms = ?, capture_calendar_date = ?, capture_date_source = 'container_creation_time'
         WHERE file_location_id = ?`
      )
      .run(opts.captureDateMs ?? null, opts.captureCalendarDate ?? null, loc.id)
  }
  return { loc, hash: activeHash, path: vidPath }
}

describe('Audit Batch 2 Closeout (A1–A4)', () => {
  const roots: string[] = []
  afterEach(() => {
    while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true })
  })

  // =========================================================================
  // A1: Legacy identity_observations correctness (no fail-open on dual-NULL)
  // =========================================================================
  describe('A1 — Legacy identity_observations fail-closed & Migration 34 reconciliation', () => {
    it('fails closed on dual-NULL identity observations across video search, photo filter, identity repo, and subject search', async () => {
      const rootDir = mkdtempSync(join(tmpdir(), 'pv-a1-failclosed-'))
      roots.push(rootDir)
      const catalog = CatalogDatabase.open({ catalogPath: join(rootDir, 'catalog.db') })
      try {
        const db = catalog.getRawDb()
        allowNullableIdentityObsDiscoveryId(db)

        const aliceId = insertIdentity(db, {
          name: 'Alice',
          kind: 'person',
          species: 'human'
        })
        const v1 = insertVideoRow(catalog, rootDir, {
          fileName: 'alice-video.mp4',
          hashSeed: 'alice-v1',
          durationMs: 30_000
        })
        const now = Date.now()
        const emb = makeUnitVec(7)

        // Insert a dual-NULL confirmed observation (legacy unprovable continuity)
        const dualNullObsId = randomUUID()
        db.exec('PRAGMA foreign_keys = OFF;')
        db.prepare(
          `INSERT INTO identity_observations (
             id, file_location_id, discovery_observation_id, content_sha256, content_revision,
             media_kind, video_timestamp_ms, subject_kind, species,
             bbox_x, bbox_y, bbox_w, bbox_h,
             detection_source, identity_id, assignment_state, is_active, created_at_ms, updated_at_ms
           ) VALUES (?, ?, NULL, NULL, 'legacy', 'video', 1000, 'human_face', 'human', 0.1, 0.1, 0.3, 0.3, 'user_manual', ?, 'confirmed', 1, ?, ?)`
        ).run(dualNullObsId, v1.loc.id, aliceId, now, now)
        db.prepare(
          `INSERT INTO identity_embeddings (
             observation_id, content_sha256, model_id, model_commit, model_manifest_sha256,
             preprocessing_version, dimensions, vector_blob, created_at_ms
           ) VALUES (?, ?, 'sface-test', 'c1', 'm1', 'v1', ?, ?, ?)`
        ).run(
          dualNullObsId,
          v1.hash!,
          emb.length,
          Buffer.from(emb.buffer, emb.byteOffset, emb.byteLength),
          now
        )
        db.exec('PRAGMA foreign_keys = ON;')

        // 1. VideoIdentityService.searchVideosByIdentity must NOT match dual-NULL
        const idSvc = new VideoIdentityService(catalog)
        expect(idSvc.searchVideosByIdentity({ identityNames: ['Alice'] })).toEqual([])

        // 2. VideoIdentityService.loadReferenceVectors (indirect via recordFrameIdentities) must NOT use dual-NULL
        const v2 = insertVideoRow(catalog, rootDir, {
          fileName: 'alice-candidate.mp4',
          hashSeed: 'alice-v2',
          durationMs: 20_000
        })
        const summary = idSvc.recordFrameIdentities(
          v2.loc.id,
          v2.loc.discoveryObservationId,
          v2.hash!,
          [
            {
              timestampMs: 500,
              subjectKind: 'human_face',
              species: 'human',
              bbox: { x: 0.1, y: 0.1, w: 0.3, h: 0.3 },
              detectionConfidence: 0.99,
              qualityScore: 0.9,
              embedding: emb,
              embedderModelId: 'sface-test'
            }
          ]
        )
        expect(summary.autoMatched).toBe(0)
        expect(summary.needsReview).toBe(0)

        // 3. Photo filter SQL must NOT match dual-NULL
        const photoRows = catalog.queryFileLocations({ subjectIds: [aliceId] })
        expect(photoRows.items).toEqual([])

        // 4. IdentityRepository summaries & recognized subjects must NOT count dual-NULL
        const repo = new IdentityRepository(db)
        const subjects = repo.getRecognizedSubjectsForPhotos([v1.loc.id])
        expect(subjects.get(v1.loc.id) ?? []).toEqual([])
        const detail = repo.getIdentityDetail(aliceId)
        expect(detail?.photoCount).toBe(0)
        expect(detail?.confirmedCount).toBe(0)

        // 5. Subject search metadata must NOT count dual-NULL as active photo count
        const resolved = resolveSubjectSearch(db, 'Alice')
        expect(resolved?.subjectIds).toEqual([aliceId])
        const listRes = repo.listIdentities({ filter: 'people' })
        expect(listRes.items.find((i) => i.id === aliceId)?.photoCount).toBe(0)

        // 6. Confirmed identity profile and name are preserved
        expect(detail?.displayName).toBe('Alice')
      } finally {
        catalog.close()
      }
    })

    it('Migration 34 safely backfills single-observation dual-NULL rows and non-destructively deactivates multi-observation replaced rows', () => {
      const rootDir = mkdtempSync(join(tmpdir(), 'pv-a1-mig34-'))
      roots.push(rootDir)
      const dbPath = join(rootDir, 'legacy-v33.db')
      const db = buildDbUpToVersion(dbPath, 33)
      allowNullableIdentityObsDiscoveryId(db)

      const t0 = 1_700_000_000_000
      const singleId = insertIdentity(db, { name: 'Bob', kind: 'person', species: 'human' })
      const multiId = insertIdentity(db, { name: 'Carol', kind: 'person', species: 'human' })

      const srcId = Number(
        db
          .prepare(
            'INSERT INTO sources (root_path, normalized_root_path, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?)'
          )
          .run(rootDir, rootDir.toLowerCase(), t0, t0).lastInsertRowid
      )

      // File 1: SINGLE discovery observation, current, observed before io.created_at_ms + 60s
      const f1Id = Number(
        db
          .prepare(
            `INSERT INTO file_locations (source_id, original_path, normalized_path, file_name, extension, category, media_kind, created_at_ms, updated_at_ms)
             VALUES (?, ?, ?, 'bob.mp4', '.mp4', 'photo', 'video', ?, ?)`
          )
          .run(srcId, join(rootDir, 'bob.mp4'), join(rootDir, 'bob.mp4').toLowerCase(), t0, t0)
          .lastInsertRowid
      )
      const f1ObsId = Number(
        db
          .prepare(
            `INSERT INTO discovery_observations (file_location_id, byte_size, filesystem_birthtime_ms, filesystem_mtime_ms, observed_at_ms, last_seen_at_ms, is_current)
             VALUES (?, 1000, ?, ?, ?, ?, 1)`
          )
          .run(f1Id, t0, t0, t0, t0).lastInsertRowid
      )
      const f1Hash = sha('bob-bytes')
      db.prepare(
        `INSERT INTO hash_observations (file_location_id, discovery_observation_id, sha256, observed_byte_size, observed_mtime_ms, hashed_at_ms, is_active)
         VALUES (?, ?, ?, 1000, ?, ?, 1)`
      ).run(f1Id, f1ObsId, f1Hash, t0, t0 + 10_000)

      // File 2: MULTIPLE discovery observations (file replaced at path!)
      const f2Id = Number(
        db
          .prepare(
            `INSERT INTO file_locations (source_id, original_path, normalized_path, file_name, extension, category, media_kind, created_at_ms, updated_at_ms)
             VALUES (?, ?, ?, 'carol.mp4', '.mp4', 'photo', 'video', ?, ?)`
          )
          .run(srcId, join(rootDir, 'carol.mp4'), join(rootDir, 'carol.mp4').toLowerCase(), t0, t0)
          .lastInsertRowid
      )
      db.prepare(
        `INSERT INTO discovery_observations (file_location_id, byte_size, filesystem_birthtime_ms, filesystem_mtime_ms, observed_at_ms, last_seen_at_ms, is_current)
         VALUES (?, 1000, ?, ?, ?, ?, 0)`
      ).run(f2Id, t0, t0, t0, t0)
      db.prepare(
        `INSERT INTO discovery_observations (file_location_id, byte_size, filesystem_birthtime_ms, filesystem_mtime_ms, observed_at_ms, last_seen_at_ms, is_current)
         VALUES (?, 2000, ?, ?, ?, ?, 1)`
      ).run(f2Id, t0 + 500_000, t0 + 500_000, t0 + 500_000, t0 + 500_000)

      // Insert legacy dual-NULL rows for both files
      db.exec('PRAGMA foreign_keys = OFF;')
      db.prepare(
        `INSERT INTO identity_observations (
           id, file_location_id, discovery_observation_id, content_sha256, content_revision,
           media_kind, subject_kind, species, bbox_x, bbox_y, bbox_w, bbox_h,
           detection_source, identity_id, assignment_state, suggestion_reason, is_active, created_at_ms, updated_at_ms
         ) VALUES ('obs-bob', ?, NULL, NULL, 'legacy', 'video', 'human_face', 'human', 0.1, 0.1, 0.3, 0.3, 'user_manual', ?, 'confirmed', NULL, 1, ?, ?)`
      ).run(f1Id, singleId, t0 + 5_000, t0 + 5_000)
      db.prepare(
        `INSERT INTO identity_observations (
           id, file_location_id, discovery_observation_id, content_sha256, content_revision,
           media_kind, subject_kind, species, bbox_x, bbox_y, bbox_w, bbox_h,
           detection_source, identity_id, assignment_state, suggestion_reason, is_active, created_at_ms, updated_at_ms
         ) VALUES ('obs-carol', ?, NULL, NULL, 'legacy', 'video', 'human_face', 'human', 0.1, 0.1, 0.3, 0.3, 'user_manual', ?, 'confirmed', NULL, 1, ?, ?)`
      ).run(f2Id, multiId, t0 + 5_000, t0 + 5_000)
      db.exec('PRAGMA foreign_keys = ON;')
      db.close()

      // Reopen via CatalogDatabase -> runs Migration 34
      const catalog = CatalogDatabase.open({ catalogPath: dbPath })
      try {
        const raw = catalog.getRawDb()
        const maxVer = raw.prepare('SELECT MAX(version) AS v FROM schema_migrations').get() as {
          v: number
        }
        expect(maxVer.v).toBeGreaterThanOrEqual(34)
        expect(maxVer.v).toBe(CURRENT_SCHEMA_VERSION)

        const bobObs = raw
          .prepare(
            'SELECT discovery_observation_id, content_sha256, is_active FROM identity_observations WHERE id = ?'
          )
          .get('obs-bob') as {
          discovery_observation_id: number | null
          content_sha256: string | null
          is_active: number
        }
        expect(bobObs.discovery_observation_id).toBe(f1ObsId)
        expect(bobObs.content_sha256).toBe(f1Hash)
        expect(bobObs.is_active).toBe(1)

        const carolObs = raw
          .prepare(
            'SELECT discovery_observation_id, content_sha256, is_active, identity_id, assignment_state, suggestion_reason FROM identity_observations WHERE id = ?'
          )
          .get('obs-carol') as {
          discovery_observation_id: number | null
          content_sha256: string | null
          is_active: number
          identity_id: string
          assignment_state: string
          suggestion_reason: string | null
        }
        expect(carolObs.is_active).toBe(0)
        expect(carolObs.identity_id).toBe(multiId)
        expect(carolObs.assignment_state).toBe('confirmed')
        expect(carolObs.suggestion_reason).toBe(
          'Legacy observation requires re-confirmation after file change'
        )
      } finally {
        catalog.close()
      }
    })

    it('fails closed on hashed files when observation content_sha256 is NULL even if discovery_observation_id matches, and enforces policy on review queue, refs, pending match, and life story', () => {
      const rootDir = mkdtempSync(join(tmpdir(), 'pv-a1-strict-2branch-'))
      roots.push(rootDir)
      const catalog = CatalogDatabase.open({ catalogPath: join(rootDir, 'catalog.db') })
      try {
        const db = catalog.getRawDb()
        const now = Date.now()
        const emb = makeUnitVec(11)
        const idA = insertIdentity(db, { name: 'Dana', kind: 'person', species: 'human' })
        const f = insertVideoRow(catalog, rootDir, {
          fileName: 'dana_hashed.mp4',
          hashSeed: 'dana-v1',
          durationMs: 12_000
        })

        // Observation linked to current discovery_observation_id, but content_sha256 is NULL on a HASHED file
        const obsConfirmed = randomUUID()
        const obsReview = randomUUID()
        const insObs = db.prepare(
          `INSERT INTO identity_observations (
             id, file_location_id, discovery_observation_id, content_sha256, content_revision,
             media_kind, subject_kind, species, bbox_x, bbox_y, bbox_w, bbox_h,
             detection_source, identity_id, suggested_identity_id, assignment_state, is_active, created_at_ms, updated_at_ms
           ) VALUES (?, ?, ?, NULL, 'legacy', 'video', 'human_face', 'human', 0.1, 0.1, 0.3, 0.3, 'user_manual', ?, ?, ?, 1, ?, ?)`
        )
        insObs.run(
          obsConfirmed,
          f.loc.id,
          f.loc.discoveryObservationId,
          idA,
          null,
          'confirmed',
          now,
          now
        )
        insObs.run(
          obsReview,
          f.loc.id,
          f.loc.discoveryObservationId,
          null,
          idA,
          'needs_review',
          now,
          now
        )

        const insEmb = db.prepare(
          `INSERT INTO identity_embeddings (
             observation_id, content_sha256, model_id, model_commit, model_manifest_sha256,
             preprocessing_version, dimensions, vector_blob, created_at_ms
           ) VALUES (?, ?, 'opencv/face_recognition_sface', 'c1', 'm1', 'sface_v1', ?, ?, ?)`
        )
        const vecBuf = Buffer.from(emb.buffer, emb.byteOffset, emb.byteLength)
        insEmb.run(obsConfirmed, f.hash!, emb.length, vecBuf, now)
        insEmb.run(obsReview, f.hash!, emb.length, vecBuf, now)
        db.prepare(
          `INSERT INTO identity_references (observation_id, identity_id, age_bucket, created_at_ms)
           VALUES (?, ?, 'adult', ?)`
        ).run(obsConfirmed, idA, now)

        const repo = new IdentityRepository(db)
        expect(repo.getReviewQueue({ kind: 'person' }).totalCount).toBe(0)
        expect(repo.getReviewQueue({ kind: 'person' }).items).toEqual([])
        expect(repo.getConfirmedReferenceVectors({ subjectKind: 'human_face' })).toEqual([])
        expect(repo.getObservationsPendingMatching({ subjectKind: 'human_face' })).toEqual([])

        const lifeStory = new LifeStoryService(() => db).getLifeStory({ identityId: idA })
        expect(lifeStory).not.toBeNull()
        expect(lifeStory!.unknownDatePhotos).toEqual([])
        expect(lifeStory!.groups).toEqual([])
      } finally {
        catalog.close()
      }
    })

    it('binds pre-hash observation on first hash and deactivates it on subsequent rehash with different SHA-256', () => {
      const rootDir = mkdtempSync(join(tmpdir(), 'pv-a1-first-hash-'))
      roots.push(rootDir)
      const catalog = CatalogDatabase.open({ catalogPath: join(rootDir, 'catalog.db') })
      try {
        const db = catalog.getRawDb()
        const now = Date.now()
        const fullPath = join(rootDir, 'prehash.jpg')
        catalog.registerSource(rootDir)
        catalog.persistDiscoveryBatch(rootDir, [
          {
            originalPath: fullPath,
            fileName: 'prehash.jpg',
            extension: '.jpg',
            category: 'photo',
            byteSize: 512,
            birthtimeMs: now,
            mtimeMs: now,
            discoveredAtMs: now
          }
        ])
        const loc = catalog.getFileLocationByOriginalPath(fullPath)!
        const idA = insertIdentity(db, { name: 'Eve', kind: 'person', species: 'human' })
        const obsId = randomUUID()
        db.prepare(
          `INSERT INTO identity_observations (
             id, file_location_id, discovery_observation_id, content_sha256, content_revision,
             media_kind, subject_kind, species, bbox_x, bbox_y, bbox_w, bbox_h,
             detection_source, identity_id, assignment_state, is_active, created_at_ms, updated_at_ms
           ) VALUES (?, ?, ?, NULL, 'prehash', 'photo', 'human_face', 'human', 0.1, 0.1, 0.3, 0.3, 'user_manual', ?, 'confirmed', 1, ?, ?)`
        ).run(obsId, loc.id, loc.discoveryObservationId, idA, now, now)

        const repo = new IdentityRepository(db)
        // Before first hash: visible via discovery_observation_id match
        expect(repo.getIdentityDetail(idA)?.confirmedCount).toBe(1)

        // First hash: binds content_sha256 to h1 and stays active/visible
        const h1 = sha('first-content')
        catalog.recordHashObservation({
          originalPath: fullPath,
          sha256: h1,
          observedByteSize: 512,
          observedMtimeMs: now,
          hashedAtMs: now + 100
        })
        const afterFirst = db
          .prepare('SELECT content_sha256, is_active FROM identity_observations WHERE id = ?')
          .get(obsId) as { content_sha256: string | null; is_active: number }
        expect(afterFirst.content_sha256).toBe(h1)
        expect(afterFirst.is_active).toBe(1)
        expect(repo.getIdentityDetail(idA)?.confirmedCount).toBe(1)

        // Rehash with different SHA-256: deactivates stale observation
        const h2 = sha('replaced-content')
        catalog.recordHashObservation({
          originalPath: fullPath,
          sha256: h2,
          observedByteSize: 512,
          observedMtimeMs: now,
          hashedAtMs: now + 200
        })
        const afterRehash = db
          .prepare('SELECT is_active FROM identity_observations WHERE id = ?')
          .get(obsId) as { is_active: number }
        expect(afterRehash.is_active).toBe(0)
        expect(repo.getIdentityDetail(idA)?.confirmedCount).toBe(0)
      } finally {
        catalog.close()
      }
    })

    it('Migration 34 leaves both binding columns NULL and deactivates row when single-observation file was rehashed after observation', () => {
      const rootDir = mkdtempSync(join(tmpdir(), 'pv-a1-mig34-rehash-'))
      roots.push(rootDir)
      const dbPath = join(rootDir, 'rehashed-v33.db')
      const db = buildDbUpToVersion(dbPath, 33)
      allowNullableIdentityObsDiscoveryId(db)

      const t0 = 1_700_000_000_000
      const idA = insertIdentity(db, { name: 'Frank', kind: 'person', species: 'human' })
      const srcId = Number(
        db
          .prepare(
            'INSERT INTO sources (root_path, normalized_root_path, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?)'
          )
          .run(rootDir, rootDir.toLowerCase(), t0, t0).lastInsertRowid
      )
      const fId = Number(
        db
          .prepare(
            `INSERT INTO file_locations (source_id, original_path, normalized_path, file_name, extension, category, media_kind, created_at_ms, updated_at_ms)
             VALUES (?, ?, ?, 'frank.mp4', '.mp4', 'photo', 'video', ?, ?)`
          )
          .run(srcId, join(rootDir, 'frank.mp4'), join(rootDir, 'frank.mp4').toLowerCase(), t0, t0)
          .lastInsertRowid
      )
      const obsId = Number(
        db
          .prepare(
            `INSERT INTO discovery_observations (file_location_id, byte_size, filesystem_birthtime_ms, filesystem_mtime_ms, observed_at_ms, last_seen_at_ms, is_current)
             VALUES (?, 1000, ?, ?, ?, ?, 1)`
          )
          .run(fId, t0, t0, t0, t0).lastInsertRowid
      )
      // Prior inactive hash + newer active hash AFTER observation creation
      db.prepare(
        `INSERT INTO hash_observations (file_location_id, discovery_observation_id, sha256, observed_byte_size, observed_mtime_ms, hashed_at_ms, is_active)
         VALUES (?, ?, ?, 1000, ?, ?, 0)`
      ).run(fId, obsId, sha('old'), t0, t0 + 1_000)
      db.prepare(
        `INSERT INTO hash_observations (file_location_id, discovery_observation_id, sha256, observed_byte_size, observed_mtime_ms, hashed_at_ms, is_active)
         VALUES (?, ?, ?, 1000, ?, ?, 1)`
      ).run(fId, obsId, sha('new'), t0, t0 + 500_000)

      db.exec('PRAGMA foreign_keys = OFF;')
      db.prepare(
        `INSERT INTO identity_observations (
           id, file_location_id, discovery_observation_id, content_sha256, content_revision,
           media_kind, subject_kind, species, bbox_x, bbox_y, bbox_w, bbox_h,
           detection_source, identity_id, assignment_state, suggestion_reason, is_active, created_at_ms, updated_at_ms
         ) VALUES ('obs-frank', ?, NULL, NULL, 'legacy', 'video', 'human_face', 'human', 0.1, 0.1, 0.3, 0.3, 'user_manual', ?, 'confirmed', NULL, 1, ?, ?)`
      ).run(fId, idA, t0 + 5_000, t0 + 5_000)
      db.exec('PRAGMA foreign_keys = ON;')
      db.close()

      const catalog = CatalogDatabase.open({ catalogPath: dbPath })
      try {
        const row = catalog
          .getRawDb()
          .prepare(
            'SELECT discovery_observation_id, content_sha256, is_active, suggestion_reason FROM identity_observations WHERE id = ?'
          )
          .get('obs-frank') as {
          discovery_observation_id: number | null
          content_sha256: string | null
          is_active: number
          suggestion_reason: string | null
        }
        expect(row.discovery_observation_id).toBeNull()
        expect(row.content_sha256).toBeNull()
        expect(row.is_active).toBe(0)
        expect(row.suggestion_reason).toBe(
          'Legacy observation requires re-confirmation after file change'
        )

        // Frank's identity profile & confirmed name are preserved
        const frankProfile = catalog
          .getRawDb()
          .prepare('SELECT display_name FROM identities WHERE id = ?')
          .get(idA) as { display_name: string } | undefined
        expect(frankProfile?.display_name).toBe('Frank')
      } finally {
        catalog.close()
      }
    })

    it('rehash and invalidateStaleObservations deactivate stale hash-mismatched and dual-NULL observations without deleting identity profiles', () => {
      const rootDir = mkdtempSync(join(tmpdir(), 'pv-a1-rehash-'))
      roots.push(rootDir)
      const catalog = CatalogDatabase.open({ catalogPath: join(rootDir, 'catalog.db') })
      try {
        const db = catalog.getRawDb()
        allowNullableIdentityObsDiscoveryId(db)

        const idAlice = insertIdentity(db, { name: 'Alice', kind: 'person', species: 'human' })
        const vid = insertVideoRow(catalog, rootDir, {
          fileName: 'clip.mp4',
          hashSeed: 'hash-v1',
          durationMs: 15_000
        })
        const now = Date.now()
        db.prepare(
          `INSERT INTO identity_observations (
             id, file_location_id, discovery_observation_id, content_sha256, content_revision,
             media_kind, subject_kind, species, bbox_x, bbox_y, bbox_w, bbox_h,
             detection_source, identity_id, assignment_state, is_active, created_at_ms, updated_at_ms
           ) VALUES ('obs-hash-v1', ?, ?, ?, 'v1', 'video', 'human_face', 'human', 0.1, 0.1, 0.3, 0.3, 'user_manual', ?, 'confirmed', 1, ?, ?)`
        ).run(vid.loc.id, vid.loc.discoveryObservationId, vid.hash!, idAlice, now, now)
        db.exec('PRAGMA foreign_keys = OFF;')
        db.prepare(
          `INSERT INTO identity_observations (
             id, file_location_id, discovery_observation_id, content_sha256, content_revision,
             media_kind, subject_kind, species, bbox_x, bbox_y, bbox_w, bbox_h,
             detection_source, identity_id, assignment_state, is_active, created_at_ms, updated_at_ms
           ) VALUES ('obs-dual-null', ?, NULL, NULL, 'legacy', 'video', 'human_face', 'human', 0.2, 0.2, 0.3, 0.3, 'user_manual', ?, 'confirmed', 1, ?, ?)`
        ).run(vid.loc.id, idAlice, now, now)
        db.exec('PRAGMA foreign_keys = ON;')

        // Rehash same observation to hash-v2
        const hashV2 = sha('hash-v2')
        catalog.recordHashObservationsBatch([
          {
            originalPath: vid.path,
            sha256: hashV2,
            observedByteSize: 20480,
            observedMtimeMs: vid.loc.filesystemMtimeMs,
            hashedAtMs: now + 5000
          }
        ])

        const states = db
          .prepare('SELECT id, is_active FROM identity_observations ORDER BY id')
          .all() as Array<{ id: string; is_active: number }>
        expect(states).toEqual([
          { id: 'obs-dual-null', is_active: 0 },
          { id: 'obs-hash-v1', is_active: 0 }
        ])

        // Re-activate & verify VideoIdentityService.invalidateStaleObservations also deactivates both
        db.prepare('UPDATE identity_observations SET is_active = 1').run()
        const idSvc = new VideoIdentityService(catalog)
        const changed = idSvc.invalidateStaleObservations(vid.loc.id, hashV2)
        expect(changed).toBe(2)

        // Identity profile remains untouched
        const profile = db
          .prepare('SELECT display_name FROM identities WHERE id = ?')
          .get(idAlice) as {
          display_name: string
        }
        expect(profile.display_name).toBe('Alice')
      } finally {
        catalog.close()
      }
    })
  })

  // =========================================================================
  // A2: Unhashed video search completeness
  // =========================================================================
  describe('A2 — Unhashed video search completeness & pendingHashNotice', () => {
    it('supports filename, date, format, and duration searches before, during, and after hashing while keeping derived visual/identity/integrity data strictly hash-bound', async () => {
      const rootDir = mkdtempSync(join(tmpdir(), 'pv-a2-unhashed-'))
      roots.push(rootDir)
      const catalog = CatalogDatabase.open({ catalogPath: join(rootDir, 'catalog.db') })
      try {
        const db = catalog.getRawDb()
        const vUnhashed = insertVideoRow(catalog, rootDir, {
          fileName: 'family_beach_2023.mkv',
          extension: '.mkv',
          containerFormat: 'mkv',
          hashSeed: null,
          durationMs: 420_000, // 7 minutes
          captureDateMs: new Date(2023, 6, 15, 12, 0, 0).getTime(),
          captureCalendarDate: '2023-07-15'
        })
        const vHashed = insertVideoRow(catalog, rootDir, {
          fileName: 'park_walk_2024.mp4',
          extension: '.mp4',
          containerFormat: 'mp4',
          hashSeed: 'park-walk-hashed',
          durationMs: 120_000, // 2 minutes
          captureDateMs: new Date(2024, 3, 10, 12, 0, 0).getTime(),
          captureCalendarDate: '2024-04-10'
        })

        // Attach a stale hash-bound integrity report & keyframe to the unhashed video location
        // to prove unhashed videos NEVER inherit derived hash-bound facts.
        const staleHash = sha('old-bytes-before-replace')
        db.prepare(
          `INSERT INTO video_integrity_reports (
             file_location_id, content_sha256, discovery_observation_id,
             detected_format, extension_mismatch, copy_verified,
             container_readable, video_stream_detected, audio_stream_detected, playback_supported,
             integrity_level, review_category, plain_summary, duration_ms, checked_at_ms
           ) VALUES (?, ?, ?, 'mkv', 0, 1, 1, 1, 1, 1, 'structure_only', 'possibly_damaged', 'Old stale report', 999_000, ?)`
        ).run(vUnhashed.loc.id, staleHash, vUnhashed.loc.discoveryObservationId, Date.now())

        const beachVec = makeUnitVec(3)
        db.prepare(
          `INSERT INTO video_keyframes (
             file_location_id, content_sha256, frame_index, timestamp_ms,
             embedding_dimensions, embedding_blob, model_id, created_at_ms, is_current
           ) VALUES (?, ?, 0, 5000, ?, ?, ?, ?, 1)`
        ).run(
          vUnhashed.loc.id,
          staleHash,
          SEMANTIC_EMBEDDING_DIMENSIONS,
          validateAndSerializeEmbeddingVector(beachVec, SEMANTIC_EMBEDDING_DIMENSIONS),
          SEMANTIC_MODEL_ID,
          Date.now()
        )
        db.prepare(
          `INSERT INTO video_keyframes (
             file_location_id, content_sha256, frame_index, timestamp_ms,
             embedding_dimensions, embedding_blob, model_id, created_at_ms, is_current
           ) VALUES (?, ?, 0, 2000, ?, ?, ?, ?, 1)`
        ).run(
          vHashed.loc.id,
          vHashed.hash!,
          SEMANTIC_EMBEDDING_DIMENSIONS,
          validateAndSerializeEmbeddingVector(beachVec, SEMANTIC_EMBEDDING_DIMENSIONS),
          SEMANTIC_MODEL_ID,
          Date.now()
        )

        const svc = new VideoVisualIndexService({
          catalog,
          userDataDir: rootDir,
          getModelInstallDir: () => null,
          embedText: async () => beachVec
        })

        // Coverage reports unhashedVideoCount = 1
        const covBefore = svc.getCoverage()
        expect(covBefore.unhashedVideoCount).toBe(1)
        expect(VideoVisualCoverageDtoSchema.safeParse(covBefore).success).toBe(true)

        // Structured searches BEFORE hashing: filename, date, format, duration
        const byDuration = await svc.searchVideos('Videos longer than 5 minutes')
        expect(byDuration.matches.map((m) => m.fileLocationId)).toEqual([vUnhashed.loc.id])
        expect(byDuration.matches[0]?.durationMs).toBe(420_000) // NOT stale 999_000!
        expect(byDuration.matches[0]?.inspectionState).toBe('not_checked') // NOT stale 'damaged'!

        const byDate = await svc.searchVideos('from 2023')
        expect(byDate.matches.map((m) => m.fileLocationId)).toEqual([vUnhashed.loc.id])

        const byFormat = await svc.searchVideos('.mkv')
        expect(byFormat.matches.map((m) => m.fileLocationId)).toEqual([vUnhashed.loc.id])

        const byFilename = await svc.searchVideos('family_beach_2023.mkv')
        expect(byFilename.matches.map((m) => m.fileLocationId)).toEqual([vUnhashed.loc.id])

        // Visual scene search MUST NOT match stale keyframe on unhashed video, and MUST return pendingHashNotice
        const byScene = await svc.searchVideos('beach sunset')
        expect(byScene.matches.map((m) => m.fileLocationId)).toEqual([vHashed.loc.id])
        expect(byScene.pendingHashNotice).toContain('1 video is still being checked')
        expect(
          VideoSearchResponseSchema.safeParse({
            modelReady: byScene.modelReady,
            matches: byScene.matches,
            pendingHashNotice: byScene.pendingHashNotice,
            coverage: covBefore
          }).success
        ).toBe(true)

        // AFTER hashing: pendingHashNotice clears and unhashedVideoCount drops to 0
        catalog.recordHashObservationsBatch([
          {
            originalPath: vUnhashed.path,
            sha256: sha('family-beach-real-bytes'),
            observedByteSize: 20480,
            observedMtimeMs: vUnhashed.loc.filesystemMtimeMs,
            hashedAtMs: Date.now() + 1000
          }
        ])
        expect(svc.getCoverage().unhashedVideoCount).toBe(0)
        const byDurationAfter = await svc.searchVideos('Videos longer than 5 minutes')
        expect(byDurationAfter.matches.map((m) => m.fileLocationId)).toEqual([vUnhashed.loc.id])
        const bySceneAfter = await svc.searchVideos('beach sunset')
        expect(bySceneAfter.pendingHashNotice ?? null).toBeNull()
      } finally {
        catalog.close()
      }
    })
  })

  // =========================================================================
  // A3: Consistent duration & recovery metadata across all surfaces
  // =========================================================================
  describe('A3 — Consistent duration & partial_recovery source across all surfaces', () => {
    it('resolves identical duration and durationSource across Video Search, Catalog/Gallery, and Home/Memories, distinguishing partial_recovery', async () => {
      const rootDir = mkdtempSync(join(tmpdir(), 'pv-a3-duration-'))
      roots.push(rootDir)
      const catalog = CatalogDatabase.open({ catalogPath: join(rootDir, 'catalog.db') })
      try {
        const db = catalog.getRawDb()

        // 1. Video with integrity_report duration (highest precedence)
        const vInt = insertVideoRow(catalog, rootDir, {
          fileName: 'integrity.mp4',
          hashSeed: 'v-int',
          durationMs: 111_000
        })
        db.prepare(
          `INSERT INTO video_integrity_reports (
             file_location_id, content_sha256, discovery_observation_id,
             detected_format, extension_mismatch, copy_verified,
             container_readable, video_stream_detected, audio_stream_detected, playback_supported,
             integrity_level, review_category, plain_summary, duration_ms, checked_at_ms
           ) VALUES (?, ?, ?, 'mp4', 0, 1, 1, 1, 1, 1, 'full_decode', 'ready_to_play', 'OK', 222000, ?)`
        ).run(vInt.loc.id, vInt.hash!, vInt.loc.discoveryObservationId, Date.now())

        // 2. Video with complete recovered copy (no integrity or media_metadata duration)
        const vRec = insertVideoRow(catalog, rootDir, {
          fileName: 'recovered.mp4',
          hashSeed: 'v-rec',
          durationMs: null
        })
        db.prepare(
          `INSERT INTO video_recovery_records (
             source_location_id, source_content_sha256, source_discovery_observation_id,
             mode, status, duration_ms, decode_verified, plain_summary, created_at_ms
           ) VALUES (?, ?, ?, 'playable_copy', 'playable_copy_created', 333000, 1, 'Playable copy created', ?)`
        ).run(vRec.loc.id, vRec.hash!, vRec.loc.discoveryObservationId, Date.now())

        // 3. Video with partial_recovery only (no integrity or media_metadata duration)
        const vPartial = insertVideoRow(catalog, rootDir, {
          fileName: 'partial.mp4',
          hashSeed: 'v-partial',
          durationMs: null
        })
        db.prepare(
          `INSERT INTO video_recovery_records (
             source_location_id, source_content_sha256, source_discovery_observation_id,
             mode, status, duration_ms, decode_verified, plain_summary, created_at_ms
           ) VALUES (?, ?, ?, 'partial_recovery', 'partial_recovery', 44000, 1, 'Partial recovery', ?)`
        ).run(vPartial.loc.id, vPartial.hash!, vPartial.loc.discoveryObservationId, Date.now())

        // Pure helper check
        expect(
          resolveEffectiveVideoDuration({
            recoveryDurationMs: 44_000,
            recoveryStatus: 'partial_recovery'
          })
        ).toEqual({ durationMs: 44_000, source: 'partial_recovery' })
        expect(
          resolveEffectiveVideoDuration({
            recoveryDurationMs: 333_000,
            recoveryStatus: 'playable_copy_created'
          })
        ).toEqual({ durationMs: 333_000, source: 'recovered_copy' })

        const expected: Record<number, { durationMs: number; source: VideoDurationSource }> = {
          [vInt.loc.id]: { durationMs: 222_000, source: 'integrity_report' },
          [vRec.loc.id]: { durationMs: 333_000, source: 'recovered_copy' },
          [vPartial.loc.id]: { durationMs: 44_000, source: 'partial_recovery' }
        }

        // Surface 1: VideoVisualIndexService.searchVideos
        const vs = new VideoVisualIndexService({
          catalog,
          userDataDir: rootDir,
          getModelInstallDir: () => null
        })
        const vsRes = await vs.searchVideos('longer than 1 second')
        for (const [locId, exp] of Object.entries(expected)) {
          const hit = vsRes.matches.find((m) => m.fileLocationId === Number(locId))
          expect(hit?.durationMs).toBe(exp.durationMs)
          expect(hit?.durationSource).toBe(exp.source)
        }

        // Surface 2: CatalogDatabase (getFileLocationById, getFileLocationsByIds, getFileLocationByPath, queryFileLocations)
        const page = catalog.queryFileLocations({ mediaKindFilter: 'video', limit: 20 })
        for (const [locIdStr, exp] of Object.entries(expected)) {
          const locId = Number(locIdStr)
          const byId = catalog.getFileLocationById(locId)!
          const byPath = catalog.getFileLocationByPath(byId.originalPath)!
          const byIds = catalog.getFileLocationsByIds([locId]).get(locId)!
          const inPage = page.items.find((i) => i.id === locId)!
          for (const rec of [byId, byPath, byIds, inPage]) {
            expect(rec.videoDurationMs).toBe(exp.durationMs)
            expect(rec.videoDurationSource).toBe(exp.source)
          }
        }

        // Surface 3: Home / Memories loadCatalogPhotoItemsByIds
        const homeItems = loadCatalogPhotoItemsByIds(catalog, Object.keys(expected).map(Number))
        for (const item of homeItems) {
          expect(PhotoItemSchema.safeParse(item).success).toBe(true)
          expect(item.videoDurationMs).toBe(expected[item.id]!.durationMs)
          expect(item.videoDurationSource).toBe(expected[item.id]!.source)
        }
      } finally {
        catalog.close()
      }
    })
  })

  // =========================================================================
  // A4: Migration 34 referential integrity & recovery
  // =========================================================================
  describe('A4 — Migration 34 FK integrity, observation deletion, backup & rollback recovery', () => {
    it.each([32, 33])(
      'upgrades populated v%i catalog cleanly to v34 with zero foreign_key_check violations and ON DELETE SET NULL on observation deletion',
      (fromVersion) => {
        const rootDir = mkdtempSync(join(tmpdir(), `pv-a4-mig-v${fromVersion}-`))
        roots.push(rootDir)
        const dbPath = join(rootDir, `v${fromVersion}.db`)
        const db = buildDbUpToVersion(dbPath, fromVersion)

        const t0 = 1_700_100_000_000
        const srcId = Number(
          db
            .prepare(
              'INSERT INTO sources (root_path, normalized_root_path, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?)'
            )
            .run(rootDir, rootDir.toLowerCase(), t0, t0).lastInsertRowid
        )
        const fId = Number(
          db
            .prepare(
              `INSERT INTO file_locations (source_id, original_path, normalized_path, file_name, extension, category, media_kind, created_at_ms, updated_at_ms)
               VALUES (?, ?, ?, 'vid.mp4', '.mp4', 'photo', 'video', ?, ?)`
            )
            .run(srcId, join(rootDir, 'vid.mp4'), join(rootDir, 'vid.mp4').toLowerCase(), t0, t0)
            .lastInsertRowid
        )
        const obsId = Number(
          db
            .prepare(
              `INSERT INTO discovery_observations (file_location_id, byte_size, filesystem_birthtime_ms, filesystem_mtime_ms, observed_at_ms, last_seen_at_ms, is_current)
               VALUES (?, 5000, ?, ?, ?, ?, 1)`
            )
            .run(fId, t0, t0, t0, t0).lastInsertRowid
        )
        const h = sha('vid-a4')
        db.prepare(
          `INSERT INTO hash_observations (file_location_id, discovery_observation_id, sha256, observed_byte_size, observed_mtime_ms, hashed_at_ms, is_active)
           VALUES (?, ?, ?, 5000, ?, ?, 1)`
        ).run(fId, obsId, h, t0, t0)
        db.prepare(
          `INSERT INTO video_media_metadata (file_location_id, discovery_observation_id, container_format, duration_ms, is_playable_structure, inspected_at_ms)
           VALUES (?, ?, 'mp4', 90000, 1, ?)`
        ).run(fId, obsId, t0)

        if (fromVersion === 32) {
          db.prepare(
            `INSERT INTO video_integrity_reports (
               file_location_id, detected_format, extension_mismatch, copy_verified,
               container_readable, video_stream_detected, audio_stream_detected, playback_supported,
               integrity_level, review_category, plain_summary, duration_ms, checked_at_ms
             ) VALUES (?, 'mp4', 0, 1, 1, 1, 1, 1, 'structure_only', 'ready_to_play', 'OK', 90000, ?)`
          ).run(fId, t0 + 1000)
          db.prepare(
            `INSERT INTO video_recovery_records (
               source_location_id, mode, status, duration_ms, decode_verified, plain_summary, created_at_ms
             ) VALUES (?, 'remux', 'recovered', 90000, 1, 'Recovered', ?)`
          ).run(fId, t0 + 2000)
        } else {
          // v33 with a dangling discovery_observation_id on both tables
          db.prepare(
            `INSERT INTO video_integrity_reports (
               file_location_id, content_sha256, discovery_observation_id,
               detected_format, extension_mismatch, copy_verified,
               container_readable, video_stream_detected, audio_stream_detected, playback_supported,
               integrity_level, review_category, plain_summary, duration_ms, checked_at_ms
             ) VALUES (?, ?, 999999, 'mp4', 0, 1, 1, 1, 1, 1, 'structure_only', 'ready_to_play', 'OK', 90000, ?)`
          ).run(fId, h, t0 + 1000)
          db.prepare(
            `INSERT INTO video_recovery_records (
               source_location_id, source_content_sha256, source_discovery_observation_id,
               mode, status, duration_ms, decode_verified, plain_summary, created_at_ms
             ) VALUES (?, ?, 999999, 'remux', 'recovered', 90000, 1, 'Recovered', ?)`
          ).run(fId, h, t0 + 2000)
        }
        db.close()

        // Backup copy to simulate restore
        const backupPath = join(rootDir, 'backup.db')
        copyFileSync(dbPath, backupPath)

        // Upgrade primary DB
        const catalog = CatalogDatabase.open({ catalogPath: dbPath })
        try {
          const raw = catalog.getRawDb()
          expect(
            (raw.prepare('SELECT MAX(version) AS v FROM schema_migrations').get() as { v: number })
              .v
          ).toBeGreaterThanOrEqual(34)
          expect(
            (raw.prepare('SELECT MAX(version) AS v FROM schema_migrations').get() as { v: number })
              .v
          ).toBe(CURRENT_SCHEMA_VERSION)
          expect(raw.prepare('PRAGMA foreign_key_check;').all()).toEqual([])

          // Verify FKs declared with ON DELETE SET NULL
          const virFks = raw
            .prepare("PRAGMA foreign_key_list('video_integrity_reports');")
            .all() as Array<{
            table: string
            from: string
            on_delete: string
          }>
          expect(
            virFks.some(
              (fk) =>
                fk.table === 'discovery_observations' &&
                fk.from === 'discovery_observation_id' &&
                fk.on_delete === 'SET NULL'
            )
          ).toBe(true)

          const vrrFks = raw
            .prepare("PRAGMA foreign_key_list('video_recovery_records');")
            .all() as Array<{
            table: string
            from: string
            on_delete: string
          }>
          expect(
            vrrFks.some(
              (fk) =>
                fk.table === 'discovery_observations' &&
                fk.from === 'source_discovery_observation_id' &&
                fk.on_delete === 'SET NULL'
            )
          ).toBe(true)

          // Re-point both rows at obsId, then delete obsId -> MUST set NULL cleanly and keep recovery history!
          raw
            .prepare(
              'UPDATE video_integrity_reports SET discovery_observation_id = ? WHERE file_location_id = ?'
            )
            .run(obsId, fId)
          raw
            .prepare(
              'UPDATE video_recovery_records SET source_discovery_observation_id = ? WHERE source_location_id = ?'
            )
            .run(obsId, fId)
          raw.prepare('DELETE FROM discovery_observations WHERE id = ?').run(obsId)

          const virAfter = raw
            .prepare(
              'SELECT discovery_observation_id FROM video_integrity_reports WHERE file_location_id = ?'
            )
            .get(fId) as { discovery_observation_id: number | null }
          expect(virAfter.discovery_observation_id).toBeNull()

          const vrrAfter = raw
            .prepare(
              'SELECT source_discovery_observation_id, plain_summary FROM video_recovery_records WHERE source_location_id = ?'
            )
            .get(fId) as { source_discovery_observation_id: number | null; plain_summary: string }
          expect(vrrAfter.source_discovery_observation_id).toBeNull()
          expect(vrrAfter.plain_summary).toBe('Recovered')
          expect(raw.prepare('PRAGMA foreign_key_check;').all()).toEqual([])
        } finally {
          catalog.close()
        }

        // Restored backup migrates cleanly too
        const restored = CatalogDatabase.open({ catalogPath: backupPath })
        try {
          expect(restored.getRawDb().prepare('PRAGMA foreign_key_check;').all()).toEqual([])
        } finally {
          restored.close()
        }
      }
    )

    it('rolls back Migration 34 atomically on injected failure and succeeds on retry', () => {
      const rootDir = mkdtempSync(join(tmpdir(), 'pv-a4-rollback-'))
      roots.push(rootDir)
      const dbPath = join(rootDir, 'rollback.db')
      const db = buildDbUpToVersion(dbPath, 33)
      try {
        // Inject a trigger that fails during video_integrity_reports rebuild insert
        db.exec(`
          CREATE TRIGGER fail_vrr_read BEFORE INSERT ON schema_migrations
          WHEN NEW.version = 34
          BEGIN
            SELECT RAISE(ABORT, 'simulated interruption during migration 34');
          END;
        `)
        expect(() => runMigrations(db)).toThrow(/simulated interruption/)
        const verAfterFail = db
          .prepare('SELECT MAX(version) AS v FROM schema_migrations')
          .get() as { v: number }
        expect(verAfterFail.v).toBe(33)

        // Remove trigger and retry -> succeeds cleanly
        db.exec('DROP TRIGGER fail_vrr_read;')
        runMigrations(db)
        const verAfterRetry = db
          .prepare('SELECT MAX(version) AS v FROM schema_migrations')
          .get() as { v: number }
        expect(verAfterRetry.v).toBeGreaterThanOrEqual(34)
        expect(verAfterRetry.v).toBe(CURRENT_SCHEMA_VERSION)
        expect(db.prepare('PRAGMA foreign_key_check;').all()).toEqual([])
      } finally {
        db.close()
      }
    })
  })
})
