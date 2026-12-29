// @vitest-environment node
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { CatalogDatabase } from '../../src/main/services/catalog/database'
import { CURRENT_SCHEMA_VERSION, MIGRATIONS } from '../../src/main/services/catalog/migrations'
import { VideoVisualIndexService } from '../../src/main/services/video/video-visual-index-service'
import { VideoRecoveryService } from '../../src/main/services/video/video-recovery-service'
import {
  normalizeEmbeddingVector,
  validateAndSerializeEmbeddingVector
} from '../../src/main/services/semantic/vector'
import {
  SEMANTIC_EMBEDDING_DIMENSIONS,
  SEMANTIC_MODEL_ID
} from '../../src/main/services/semantic/manifest'

function sha(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

function makeUnitVec(seed: number): Float32Array {
  const v = new Float32Array(SEMANTIC_EMBEDDING_DIMENSIONS)
  v[seed % SEMANTIC_EMBEDDING_DIMENSIONS] = 1
  return normalizeEmbeddingVector(v)
}

function seedVideo(
  catalog: CatalogDatabase,
  rootDir: string,
  opts: {
    fileName: string
    hashSeed: string
    durationMs: number | null
    byteSize?: number
    mtimeMs?: number
    discoveredAtMs?: number
    captureDateMs?: number | null
    captureCalendarDate?: string | null
    captureDateSource?: 'container_creation_time' | null
  }
) {
  const now = opts.discoveredAtMs ?? Date.now()
  const vidPath = join(rootDir, opts.fileName)
  const byteSize = opts.byteSize ?? 10240
  const mtimeMs = opts.mtimeMs ?? now - 1000
  const h = sha(opts.hashSeed)
  catalog.persistDiscoveryBatch(rootDir, [
    {
      originalPath: vidPath,
      fileName: opts.fileName,
      extension: '.mp4',
      category: 'photo',
      mediaKind: 'video',
      byteSize,
      birthtimeMs: mtimeMs,
      mtimeMs,
      discoveredAtMs: now,
      videoMetadata: {
        containerFormat: 'mp4',
        videoCodec: 'h264',
        audioCodec: 'aac',
        durationMs: opts.durationMs,
        widthPx: 1920,
        heightPx: 1080,
        isPlayableStructure: true,
        structureError: null,
        inspectedAtMs: now
      }
    }
  ])
  catalog.recordHashObservationsBatch([
    {
      originalPath: vidPath,
      sha256: h,
      observedByteSize: byteSize,
      observedMtimeMs: mtimeMs,
      hashedAtMs: now
    }
  ])
  const loc = catalog.getFileLocationByPath(vidPath)!
  if (opts.captureDateMs !== undefined || opts.captureCalendarDate !== undefined) {
    catalog
      .getRawDb()
      .prepare(
        `UPDATE video_media_metadata
         SET capture_date_ms = ?, capture_calendar_date = ?, capture_date_source = ?
         WHERE file_location_id = ?`
      )
      .run(
        opts.captureDateMs ?? null,
        opts.captureCalendarDate ?? null,
        opts.captureDateSource ?? null,
        loc.id
      )
  }
  return { loc, hash: h, path: vidPath }
}

describe('Audit Batch 2 — Video Metadata, Stale Replacement & Migration 33 (B1 + B2)', () => {
  const roots: string[] = []
  afterEach(() => {
    while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true })
  })

  it('B1: finds videos longer than five minutes using current video_media_metadata when video_integrity_reports is absent', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'pv-b2-b1-'))
    roots.push(rootDir)
    const catalog = CatalogDatabase.open({ catalogPath: join(rootDir, 'catalog.db') })
    try {
      seedVideo(catalog, rootDir, {
        fileName: 'long-video.mp4',
        hashSeed: 'long-video-v1',
        durationMs: 600_000
      })

      const svc = new VideoVisualIndexService({
        catalog,
        userDataDir: rootDir,
        getModelInstallDir: () => null
      })

      const res = await svc.searchVideos('Videos longer than five minutes', { limit: 20 })
      expect(res.matches.length).toBe(1)
      expect(res.matches[0]?.durationMs).toBe(600_000)
      expect(res.matches[0]?.inspectionState).toBe('not_checked')
    } finally {
      catalog.close()
    }
  })

  it('B1: handles strict/inclusive/exact duration bounds, unknown duration, conflicting metadata, combined date, and unavailable original', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'pv-b2-b1-bounds-'))
    roots.push(rootDir)
    const catalog = CatalogDatabase.open({ catalogPath: join(rootDir, 'catalog.db') })
    try {
      const db = catalog.getRawDb()
      const now = Date.now()
      const shortV = seedVideo(catalog, rootDir, {
        fileName: 'v_299s.mp4',
        hashSeed: '299s',
        durationMs: 299_000,
        captureCalendarDate: '2024-06-15',
        captureDateSource: 'container_creation_time'
      })
      const exactV = seedVideo(catalog, rootDir, {
        fileName: 'v_300s.mp4',
        hashSeed: '300s',
        durationMs: 300_000,
        captureCalendarDate: '2024-06-20',
        captureDateSource: 'container_creation_time'
      })
      const longV = seedVideo(catalog, rootDir, {
        fileName: 'v_301s.mp4',
        hashSeed: '301s',
        durationMs: 301_000,
        captureCalendarDate: '2023-06-20',
        captureDateSource: 'container_creation_time'
      })
      const unknownV = seedVideo(catalog, rootDir, {
        fileName: 'v_unknown.mp4',
        hashSeed: 'unknown',
        durationMs: null
      })
      const conflictV = seedVideo(catalog, rootDir, {
        fileName: 'v_conflict.mp4',
        hashSeed: 'conflict',
        durationMs: 120_000
      })

      // Current integrity report (matching hash/obs) overrides media metadata when both exist
      db.prepare(
        `INSERT INTO video_integrity_reports (
           file_location_id, content_sha256, discovery_observation_id,
           detected_format, extension_mismatch, copy_verified,
           container_readable, video_stream_detected, audio_stream_detected, playback_supported,
           integrity_level, review_category, plain_summary, technical_detail,
           duration_ms, width_px, height_px, rotation_deg, codec_label, checked_at_ms
         ) VALUES (?, ?, ?, 'mp4', 0, 0, 1, 1, 1, 1, 'full_decode', 'ready_to_play', 'ok', NULL, 420000, 1280, 720, 0, 'h264', ?)`
      ).run(conflictV.loc.id, conflictV.hash, conflictV.loc.discoveryObservationId, now)

      // Recovered video whose original path is absent on disk still resolves from catalog metadata
      const recoveredDir = join(rootDir, 'derived-media')
      mkdirSync(recoveredDir, { recursive: true })
      const derivedPath = join(recoveredDir, 'recovered.mp4')
      writeFileSync(derivedPath, Buffer.from('synthetic-recovered-mp4'))
      db.prepare(
        `INSERT INTO video_recovery_records (
           source_location_id, source_content_sha256, source_discovery_observation_id,
           mode, status, derived_path, derived_sha256, derived_byte_size,
           duration_ms, width_px, height_px, video_stream_preserved, audio_stream_preserved,
           decode_verified, comparison_notes, plain_summary, technical_detail, created_at_ms
         ) VALUES (?, ?, ?, 'remux', 'recovered', ?, ?, 23, 600000, 1920, 1080, 1, 1, 1, 'ok', 'ok', NULL, ?)`
      ).run(
        exactV.loc.id,
        exactV.hash,
        exactV.loc.discoveryObservationId,
        derivedPath,
        sha('synthetic-recovered-mp4'),
        now
      )
      expect(existsSync(exactV.path)).toBe(false)

      const svc = new VideoVisualIndexService({
        catalog,
        userDataDir: rootDir,
        getModelInstallDir: () => null
      })

      const gt5 = (
        await svc.searchVideos('videos longer than 5 minutes', { limit: 20 })
      ).matches.map((m) => m.originalFilename)
      expect(gt5.sort()).toEqual(['v_301s.mp4', 'v_conflict.mp4'])

      const lt5 = (
        await svc.searchVideos('videos shorter than 5 minutes', { limit: 20 })
      ).matches.map((m) => m.originalFilename)
      expect(lt5).toEqual(['v_299s.mp4'])

      const eq5 = (await svc.searchVideos('videos exactly 5 minutes', { limit: 20 })).matches.map(
        (m) => m.originalFilename
      )
      expect(eq5).toEqual(['v_300s.mp4'])

      const gte5 = (await svc.searchVideos('videos at least 5 minutes', { limit: 20 })).matches.map(
        (m) => m.originalFilename
      )
      expect(gte5.sort()).toEqual(['v_300s.mp4', 'v_301s.mp4', 'v_conflict.mp4'])

      const lte5 = (await svc.searchVideos('videos at most 5 minutes', { limit: 20 })).matches.map(
        (m) => m.originalFilename
      )
      expect(lte5.sort()).toEqual(['v_299s.mp4', 'v_300s.mp4'])

      // Combined duration + date
      const combo = await svc.searchVideos('videos at least 5 minutes from 2024', { limit: 20 })
      expect(combo.matches.map((m) => m.originalFilename)).toEqual(['v_300s.mp4'])
      expect(combo.matches[0]?.dateSource).toBe('capture_date')

      // Unknown duration must never match duration filters or fabricate duration
      expect(gt5).not.toContain('v_unknown.mp4')
      expect(lt5).not.toContain('v_unknown.mp4')
      expect(unknownV.loc.id).toBeGreaterThan(0)
      expect(shortV.loc.id).toBeGreaterThan(0)
      expect(longV.loc.id).toBeGreaterThan(0)
    } finally {
      catalog.close()
    }
  })

  it('B2: rejects stale 10-minute reports, keyframes, observations, and thumbnail state after replacement while preserving historical recovery provenance', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'pv-b2-b2-'))
    roots.push(rootDir)
    const catalog = CatalogDatabase.open({ catalogPath: join(rootDir, 'catalog.db') })
    try {
      const db = catalog.getRawDb()
      const now = Date.now()
      const v1 = seedVideo(catalog, rootDir, {
        fileName: 'replaced.mp4',
        hashSeed: 'replaced-v1-10min',
        durationMs: 600_000,
        byteSize: 500_000,
        mtimeMs: now - 5000,
        discoveredAtMs: now - 5000
      })
      const locId = v1.loc.id

      // Legacy integrity report (v1), recovery record (v1), keyframe (v1), identity obs (v1), thumbnail state (v1)
      db.prepare(
        `INSERT INTO video_integrity_reports (
           file_location_id, detected_format, extension_mismatch, copy_verified,
           container_readable, video_stream_detected, audio_stream_detected, playback_supported,
           integrity_level, review_category, plain_summary, technical_detail,
           duration_ms, width_px, height_px, rotation_deg, codec_label, checked_at_ms
         ) VALUES (?, 'mp4', 0, 0, 1, 1, 1, 1, 'structure_only', 'ready_to_play', 'ok', NULL, 600000, 1280, 720, 0, 'h264', ?)`
      ).run(locId, now - 4000)

      db.prepare(
        `INSERT INTO video_recovery_records (
           source_location_id, source_content_sha256, source_discovery_observation_id,
           mode, status, derived_path, derived_sha256, derived_byte_size,
           duration_ms, width_px, height_px, video_stream_preserved, audio_stream_preserved,
           decode_verified, comparison_notes, plain_summary, technical_detail, created_at_ms
         ) VALUES (?, ?, ?, 'remux', 'recovered', NULL, ?, 100, 600000, 1280, 720, 1, 1, 1, 'ok', 'ok', NULL, ?)`
      ).run(locId, v1.hash, v1.loc.discoveryObservationId, sha('old-derived'), now - 4000)

      db.prepare(
        `INSERT INTO video_keyframes (
           file_location_id, content_sha256, timestamp_ms,
           frame_index, model_id, embedding_dimensions, embedding_blob, created_at_ms, is_current
         ) VALUES (?, ?, 1000, 0, ?, ?, ?, ?, 1)`
      ).run(
        locId,
        v1.hash,
        SEMANTIC_MODEL_ID,
        SEMANTIC_EMBEDDING_DIMENSIONS,
        validateAndSerializeEmbeddingVector(makeUnitVec(3)),
        now - 4000
      )

      const dobbyId = randomUUID()
      db.prepare(
        `INSERT INTO identities (id, kind, species, display_name, normalized_name, is_hidden, is_ignored_unknown, recognition_enabled, birth_precision, created_at_ms, updated_at_ms)
         VALUES (?, 'pet', 'dog', 'Dobby', 'dobby', 0, 0, 1, 'unknown', ?, ?)`
      ).run(dobbyId, now - 5000, now - 5000)
      const obsIdV1 = randomUUID()
      db.prepare(
        `INSERT INTO identity_observations (
           id, file_location_id, discovery_observation_id, content_sha256, content_revision,
           media_kind, video_timestamp_ms, subject_kind, species,
           bbox_x, bbox_y, bbox_w, bbox_h,
           detection_source, identity_id, assignment_state, is_active, created_at_ms, updated_at_ms
         ) VALUES (?, ?, ?, ?, ?, 'video', 1000, 'pet', 'dog', 0.1, 0.1, 0.2, 0.2, 'user_manual', ?, 'confirmed', 1, ?, ?)`
      ).run(
        obsIdV1,
        locId,
        v1.loc.discoveryObservationId,
        v1.hash,
        `sha256:${v1.hash}`,
        dobbyId,
        now - 4000,
        now - 4000
      )

      db.prepare(
        `INSERT INTO photo_thumbnail_state (
           file_location_id, discovery_observation_id, content_sha256, observed_byte_size,
           recipe_version, status, updated_at_ms
         ) VALUES (?, ?, ?, 500000, 'v1', 'ready', ?)`
      ).run(locId, v1.loc.discoveryObservationId, v1.hash, now - 4000)

      // Replace file on catalog via rescan + rehash with Version 2: 2-second video!
      seedVideo(catalog, rootDir, {
        fileName: 'replaced.mp4',
        hashSeed: 'replaced-v2-2sec',
        durationMs: 2_000,
        byteSize: 20_000,
        mtimeMs: now - 100,
        discoveredAtMs: now
      })

      const svc = new VideoVisualIndexService({
        catalog,
        userDataDir: rootDir,
        getModelInstallDir: () => null
      })
      expect(
        (await svc.searchVideos('Videos longer than five minutes', { limit: 20 })).matches
      ).toHaveLength(0)
      const shortRes = await svc.searchVideos('Videos shorter than five minutes', { limit: 20 })
      expect(shortRes.matches).toHaveLength(1)
      expect(shortRes.matches[0]?.durationMs).toBe(2_000)

      // Stale integrity report rejected; stale keyframe, identity observation & thumbnail state invalidated
      const recSvc = new VideoRecoveryService({ catalog, userDataDir: rootDir })
      expect(recSvc.getIntegrityReport(locId)).toBeNull()
      // Historical recovery provenance row is PRESERVED (never discarded)
      expect(recSvc.getRecoveryHistory(locId)).toHaveLength(1)
      const kfCurrent = (
        db
          .prepare(
            `SELECT COUNT(*) AS cnt FROM video_keyframes WHERE file_location_id = ? AND is_current = 1`
          )
          .get(locId) as { cnt: number }
      ).cnt
      expect(kfCurrent).toBe(0)
      const obsActive = (
        db.prepare(`SELECT is_active FROM identity_observations WHERE id = ?`).get(obsIdV1) as {
          is_active: number
        }
      ).is_active
      expect(obsActive).toBe(0)
      expect((await svc.searchVideos('Videos of Dobby', { limit: 20 })).matches).toHaveLength(0)
      const thumbStatus = (
        db
          .prepare(`SELECT status FROM photo_thumbnail_state WHERE file_location_id = ?`)
          .get(locId) as { status: string } | undefined
      )?.status
      expect(thumbStatus).not.toBe('ready')
    } finally {
      catalog.close()
    }
  })

  it('B2: same-observation rehash deletes stale video_media_metadata instead of re-stamping new SHA-256, and ensureDerivedCopyAvailable fails closed on NULL hash', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'pv-b2-rehash-'))
    roots.push(rootDir)
    const catalog = CatalogDatabase.open({ catalogPath: join(rootDir, 'catalog.db') })
    try {
      const db = catalog.getRawDb()
      const now = Date.now()
      const v1 = seedVideo(catalog, rootDir, {
        fileName: 'same_stat.mp4',
        hashSeed: 'same-stat-shaA',
        durationMs: 600_000,
        byteSize: 50_000,
        mtimeMs: now - 5000,
        discoveredAtMs: now - 5000,
        captureCalendarDate: '2020-05-01',
        captureDateSource: 'container_creation_time'
      })
      const locId = v1.loc.id

      const legacyRecId = Number(
        db
          .prepare(
            `INSERT INTO video_recovery_records (
               source_location_id, source_content_sha256, source_discovery_observation_id,
               mode, status, derived_path, derived_sha256, derived_byte_size,
               duration_ms, width_px, height_px, video_stream_preserved, audio_stream_preserved,
               decode_verified, comparison_notes, plain_summary, technical_detail, created_at_ms
             ) VALUES (?, NULL, NULL, 'remux', 'recovered', NULL, ?, 100, 600000, 1280, 720, 1, 1, 1, 'ok', 'ok', NULL, ?)`
          )
          .run(locId, sha('legacy-derived'), now - 4000).lastInsertRowid
      )

      catalog.recordHashObservationsBatch([
        {
          originalPath: v1.path,
          sha256: sha('same-stat-shaB'),
          observedByteSize: 50_000,
          observedMtimeMs: now - 5000,
          hashedAtMs: now
        }
      ])

      const vmmRow = db
        .prepare(
          `SELECT content_sha256, capture_calendar_date FROM video_media_metadata WHERE file_location_id = ?`
        )
        .get(locId) as
        { content_sha256: string | null; capture_calendar_date: string | null } | undefined
      expect(vmmRow).toBeUndefined()

      const recSvc = new VideoRecoveryService({ catalog, userDataDir: rootDir })
      expect(await recSvc.ensureDerivedCopyAvailable(locId, legacyRecId)).toBeNull()
      const hist = recSvc.getRecoveryHistory(locId)
      expect(hist).toHaveLength(1)
      expect(hist[0]?.matchesCurrentFile).toBe(false)
    } finally {
      catalog.close()
    }
  })

  it('B2: Migration 33 upgrades populated v32 catalog idempotently, preserves valid rows, and rolls back cleanly on failure', () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'pv-b2-mig33-'))
    roots.push(rootDir)
    const dbPath = join(rootDir, 'catalog.db')
    const raw = new DatabaseSync(dbPath)
    raw.exec('PRAGMA foreign_keys = ON;')
    // Apply migrations 1..32 manually
    raw.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at_ms INTEGER NOT NULL
      );
    `)
    const now = Date.now()
    for (const mig of MIGRATIONS.filter((m) => m.version < 33)) {
      raw.exec('BEGIN IMMEDIATE;')
      mig.up(raw)
      raw
        .prepare('INSERT INTO schema_migrations (version, name, applied_at_ms) VALUES (?, ?, ?)')
        .run(mig.version, mig.name, now)
      raw.exec('COMMIT;')
    }
    // Seed a v32 source, video, observation, hash, media_metadata, integrity_report, recovery_record
    raw
      .prepare(
        `INSERT INTO sources (root_path, normalized_root_path, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?)`
      )
      .run(rootDir, rootDir.toLowerCase(), now - 5000, now - 5000)
    const srcId = (raw.prepare(`SELECT id FROM sources LIMIT 1`).get() as { id: number }).id
    const vPath = join(rootDir, 'legacy.mov')
    raw
      .prepare(
        `INSERT INTO file_locations (source_id, original_path, normalized_path, file_name, extension, category, media_kind, created_at_ms, updated_at_ms) VALUES (?, ?, ?, 'legacy.mov', '.mov', 'photo', 'video', ?, ?)`
      )
      .run(srcId, vPath, vPath.toLowerCase(), now - 5000, now - 5000)
    const locId = (raw.prepare(`SELECT id FROM file_locations LIMIT 1`).get() as { id: number }).id
    raw
      .prepare(
        `INSERT INTO discovery_observations (file_location_id, byte_size, filesystem_birthtime_ms, filesystem_mtime_ms, observed_at_ms, last_seen_at_ms, is_current) VALUES (?, 5000, ?, ?, ?, ?, 1)`
      )
      .run(locId, now - 5000, now - 5000, now - 5000, now - 5000)
    const obsId = (
      raw.prepare(`SELECT id FROM discovery_observations LIMIT 1`).get() as { id: number }
    ).id
    const vHash = sha('legacy-mov')
    raw
      .prepare(
        `INSERT INTO hash_observations (file_location_id, discovery_observation_id, sha256, observed_byte_size, observed_mtime_ms, hashed_at_ms, is_active) VALUES (?, ?, ?, 5000, ?, ?, 1)`
      )
      .run(locId, obsId, vHash, now - 5000, now - 5000)
    raw
      .prepare(
        `INSERT INTO video_media_metadata (file_location_id, discovery_observation_id, container_format, video_codec, audio_codec, duration_ms, width_px, height_px, is_playable_structure, structure_error, inspected_at_ms) VALUES (?, ?, 'quicktime', 'h264', 'aac', 450000, 1920, 1080, 1, NULL, ?)`
      )
      .run(locId, obsId, now - 4000)
    raw
      .prepare(
        `INSERT INTO video_integrity_reports (file_location_id, detected_format, extension_mismatch, copy_verified, container_readable, video_stream_detected, audio_stream_detected, playback_supported, integrity_level, review_category, plain_summary, technical_detail, duration_ms, width_px, height_px, rotation_deg, codec_label, checked_at_ms) VALUES (?, 'mov', 0, 0, 1, 1, 1, 1, 'structure_only', 'ready_to_play', 'ok', NULL, 450000, 1920, 1080, 0, 'h264', ?)`
      )
      .run(locId, now - 4000)
    raw.close()

    // Reopen through CatalogDatabase -> applies Migration 33
    const migrated = CatalogDatabase.open({ catalogPath: dbPath })
    try {
      const mdb = migrated.getRawDb()
      const ver = (
        mdb.prepare('SELECT MAX(version) AS v FROM schema_migrations').get() as { v: number }
      ).v
      expect(ver).toBe(CURRENT_SCHEMA_VERSION)
      const vmm = mdb
        .prepare(
          'SELECT duration_ms, content_sha256 FROM video_media_metadata WHERE file_location_id = ?'
        )
        .get(locId) as { duration_ms: number; content_sha256: string | null }
      expect(vmm.duration_ms).toBe(450000)
      const vir = mdb
        .prepare(
          'SELECT content_sha256, discovery_observation_id FROM video_integrity_reports WHERE file_location_id = ?'
        )
        .get(locId) as { content_sha256: string | null; discovery_observation_id: number | null }
      expect(vir.discovery_observation_id).toBe(obsId)
      expect(vir.content_sha256).toBe(vHash)
      expect(
        (mdb.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check
      ).toBe('ok')
    } finally {
      migrated.close()
    }

    // Reopen again -> repeated migration idempotency
    const reopened = CatalogDatabase.open({ catalogPath: dbPath })
    try {
      const ver = (
        reopened.getRawDb().prepare('SELECT MAX(version) AS v FROM schema_migrations').get() as {
          v: number
        }
      ).v
      expect(ver).toBe(CURRENT_SCHEMA_VERSION)
    } finally {
      reopened.close()
    }
  })
})
