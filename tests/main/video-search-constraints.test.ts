// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CatalogDatabase } from '../../src/main/services/catalog/database'
import { SEMANTIC_MODEL_ID } from '../../src/main/services/semantic/manifest'
import { normalizeEmbeddingVector } from '../../src/main/services/semantic/vector'
import { AutoVideoIndexScheduler, VideoVisualIndexService } from '../../src/main/services/video'

function unitVec(seed: number, dims = 512): Float32Array {
  const arr = new Float32Array(dims)
  arr[seed % dims] = 1
  return normalizeEmbeddingVector(arr, dims)
}

function seedVideoWithKeyframe(
  catalog: CatalogDatabase,
  dir: string,
  opts: {
    name: string
    sha: string
    mtimeMs: number
    durationMs: number
    vec: Float32Array
    timestampMs?: number
  }
): { locId: number; obsId: number } {
  const db = catalog.getRawDb()
  const src = catalog.registerSource(dir)
  const p = join(dir, opts.name)
  const loc = db
    .prepare(
      `INSERT INTO file_locations (source_id, original_path, normalized_path, file_name, extension, category, media_kind, created_at_ms, updated_at_ms)
       VALUES (?, ?, ?, ?, '.mp4', 'photo', 'video', ?, ?)`
    )
    .run(src.id, p, p.toLowerCase(), opts.name, opts.mtimeMs, opts.mtimeMs)
  const locId = Number(loc.lastInsertRowid)
  const obs = db
    .prepare(
      `INSERT INTO discovery_observations (file_location_id, byte_size, filesystem_birthtime_ms, filesystem_mtime_ms, observed_at_ms, last_seen_at_ms, is_current)
       VALUES (?, 4096, ?, ?, ?, ?, 1)`
    )
    .run(locId, opts.mtimeMs, opts.mtimeMs, opts.mtimeMs, opts.mtimeMs)
  const obsId = Number(obs.lastInsertRowid)
  db.prepare(
    `INSERT INTO hash_observations (file_location_id, discovery_observation_id, sha256, observed_byte_size, observed_mtime_ms, hashed_at_ms, is_active)
     VALUES (?, ?, ?, 4096, ?, ?, 1)`
  ).run(locId, obsId, opts.sha, opts.mtimeMs, opts.mtimeMs)

  db.prepare(
    `INSERT INTO video_integrity_reports (
       file_location_id, detected_format, extension_mismatch, copy_verified,
       container_readable, video_stream_detected, audio_stream_detected, playback_supported,
       integrity_level, review_category, plain_summary, duration_ms, checked_at_ms
     ) VALUES (?, 'mp4', 0, 1, 1, 1, 1, 1, 'structure_only', 'ready_to_play', 'OK', ?, ?)`
  ).run(locId, opts.durationMs, opts.mtimeMs)

  db.prepare(
    `INSERT INTO video_keyframes (
       file_location_id, content_sha256, frame_index, timestamp_ms,
       embedding_dimensions, embedding_blob, model_id, created_at_ms, is_current
     ) VALUES (?, ?, 0, ?, 512, ?, ?, ?, 1)`
  ).run(
    locId,
    opts.sha,
    opts.timestampMs ?? 0,
    Buffer.from(opts.vec.buffer, opts.vec.byteOffset, opts.vec.byteLength),
    SEMANTIC_MODEL_ID,
    opts.mtimeMs
  )
  return { locId, obsId }
}

function addConfirmedObs(
  catalog: CatalogDatabase,
  locId: number,
  obsId: number,
  sha: string,
  identityId: string | null,
  species: string,
  timestampMs: number,
  nowMs: number
): void {
  catalog
    .getRawDb()
    .prepare(
      `INSERT INTO identity_observations (
         id, file_location_id, discovery_observation_id, content_sha256, content_revision,
         media_kind, video_timestamp_ms, subject_kind, species,
         bbox_x, bbox_y, bbox_w, bbox_h,
         detection_source, identity_id, assignment_state, is_active, created_at_ms, updated_at_ms
       ) VALUES (?, ?, ?, ?, 'sha', 'video', ?, 'pet', ?, 0.1, 0.1, 0.4, 0.4, 'user_manual', ?, ?, 1, ?, ?)`
    )
    .run(
      randomUUID(),
      locId,
      obsId,
      sha,
      timestampMs,
      species,
      identityId,
      identityId ? 'confirmed' : 'unknown',
      nowMs,
      nowMs
    )
}

describe('Video Search Constraint Enforcement & Adaptive Sampling', () => {
  const tempDirs: string[] = []
  afterEach(() => {
    for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true })
  })

  it('enforces puppy age, scene/activity CLIP gate, tight 250ms co-occurrence, exclusion, and duration without bypassing identity', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'pv-vid-constraints-'))
    tempDirs.push(workDir)
    const dbPath = join(workDir, 'vault-catalog.db')
    const catalog = CatalogDatabase.open({ catalogPath: dbPath })

    try {
      const db = catalog.getRawDb()
      const now = Date.UTC(2024, 5, 1)

      // Dobby born 2021-01-01 (exact)
      db.prepare(
        `INSERT INTO identities (id, kind, species, display_name, normalized_name, birth_precision, birth_date_iso, birth_year, is_named, recognition_enabled, is_hidden, is_ignored_unknown, created_at_ms, updated_at_ms)
         VALUES ('id-dobby', 'pet', 'dog', 'Dobby', 'dobby', 'exact', '2021-01-01', 2021, 1, 1, 0, 0, ?, ?)`
      ).run(now, now)
      db.prepare(
        `INSERT INTO identities (id, kind, species, display_name, normalized_name, is_named, recognition_enabled, is_hidden, is_ignored_unknown, created_at_ms, updated_at_ms)
         VALUES ('id-molly', 'pet', 'dog', 'Molly', 'molly', 1, 1, 0, 0, ?, ?)`
      ).run(now, now)

      const outsideVec = unitVec(1)
      const indoorVec = unitVec(2)

      // 1. Dobby as a puppy (2021-06-01, age 0.41 yrs), outside, 10s
      const vPuppy = seedVideoWithKeyframe(catalog, workDir, {
        name: 'v1.mp4',
        sha: '1'.repeat(64),
        mtimeMs: Date.UTC(2021, 5, 1),
        durationMs: 10_000,
        vec: outsideVec
      })
      addConfirmedObs(
        catalog,
        vPuppy.locId,
        vPuppy.obsId,
        '1'.repeat(64),
        'id-dobby',
        'dog',
        0,
        now
      )

      // 2. Adult Dobby (2024-06-01, age 3.41 yrs), indoors, 6 min (360_000ms)
      const vAdultIndoor = seedVideoWithKeyframe(catalog, workDir, {
        name: 'v2.mp4',
        sha: '2'.repeat(64),
        mtimeMs: Date.UTC(2024, 5, 1),
        durationMs: 360_000,
        vec: indoorVec
      })
      addConfirmedObs(
        catalog,
        vAdultIndoor.locId,
        vAdultIndoor.obsId,
        '2'.repeat(64),
        'id-dobby',
        'dog',
        0,
        now
      )

      // 3. Unknown dog outside (MUST NOT match "Dobby outside" even though CLIP matches "outside")
      const vOtherOutside = seedVideoWithKeyframe(catalog, workDir, {
        name: 'v3.mp4',
        sha: '3'.repeat(64),
        mtimeMs: Date.UTC(2024, 5, 2),
        durationMs: 15_000,
        vec: outsideVec
      })
      addConfirmedObs(
        catalog,
        vOtherOutside.locId,
        vOtherOutside.obsId,
        '3'.repeat(64),
        null,
        'dog',
        0,
        now
      )

      // 4. Dobby at 0ms and Molly at 600ms (rapid cut > 250ms, NOT together)
      const vCut = seedVideoWithKeyframe(catalog, workDir, {
        name: 'v4.mp4',
        sha: '4'.repeat(64),
        mtimeMs: Date.UTC(2024, 5, 3),
        durationMs: 15_000,
        vec: indoorVec
      })
      addConfirmedObs(catalog, vCut.locId, vCut.obsId, '4'.repeat(64), 'id-dobby', 'dog', 0, now)
      addConfirmedObs(catalog, vCut.locId, vCut.obsId, '4'.repeat(64), 'id-molly', 'dog', 600, now)

      // 5. Dobby at 1000ms and Molly at 1200ms (within 250ms same-scene window -> TOGETHER)
      const vTogether = seedVideoWithKeyframe(catalog, workDir, {
        name: 'v5.mp4',
        sha: '5'.repeat(64),
        mtimeMs: Date.UTC(2024, 5, 4),
        durationMs: 15_000,
        vec: indoorVec
      })
      addConfirmedObs(
        catalog,
        vTogether.locId,
        vTogether.obsId,
        '5'.repeat(64),
        'id-dobby',
        'dog',
        1000,
        now
      )
      addConfirmedObs(
        catalog,
        vTogether.locId,
        vTogether.obsId,
        '5'.repeat(64),
        'id-molly',
        'dog',
        1200,
        now
      )

      const service = new VideoVisualIndexService({
        catalog,
        userDataDir: workDir,
        isPackaged: false,
        getModelInstallDir: () => null,
        embedText: async (q) => (q.toLowerCase().includes('outside') ? outsideVec : indoorVec)
      })

      // Puppy check
      const puppyHits = await service.searchVideos('Videos of Dobby as a puppy')
      expect(puppyHits.matches.map((m) => m.fileLocationId)).toEqual([vPuppy.locId])

      // Combined identity + scene gate ("Dobby outside")
      const outsideHits = await service.searchVideos('Videos of Dobby outside', { minScore: 0.5 })
      expect(outsideHits.matches.map((m) => m.fileLocationId)).toEqual([vPuppy.locId])

      // Duration gate ("Dobby longer than 5 minutes")
      const longHits = await service.searchVideos('Videos of Dobby longer than five minutes')
      expect(longHits.matches.map((m) => m.fileLocationId)).toEqual([vAdultIndoor.locId])

      // Tight 250ms co-occurrence gate: 200ms matches, 600ms rapid cut MUST NOT match "together"
      const togetherHits = await service.searchVideos('Videos of Dobby and Molly together')
      expect(togetherHits.matches.map((m) => m.fileLocationId)).toEqual([vTogether.locId])

      // Exclusion check ("Dobby without other dogs") excludes vCut (has Molly)
      const soloHits = await service.searchVideos('Videos of Dobby without other dogs')
      expect(soloHits.matches.map((m) => m.fileLocationId).sort()).toEqual(
        [vPuppy.locId, vAdultIndoor.locId].sort()
      )
    } finally {
      catalog.close()
    }
  })

  it('does not override adaptive sampling with maxFramesPerVideo=6 in AutoVideoIndexScheduler', async () => {
    const spy = vi.fn().mockResolvedValue({
      processedVideos: 0,
      indexedVideos: 0,
      skippedVideos: 0,
      keyframesStored: 0,
      duplicatesSuppressed: 0,
      toolsAvailable: true,
      modelReady: true,
      coverage: { totalVideos: 0, indexedVideos: 0, pendingVideos: 0, totalKeyframes: 0 }
    })

    const scheduler = new AutoVideoIndexScheduler({
      videoVisualIndexService: { indexPendingVideos: spy } as unknown as VideoVisualIndexService,
      batchSize: 3,
      idleIntervalMs: 50
    })
    await scheduler.runPass()
    expect(spy).toHaveBeenCalledTimes(1)
    expect(spy.mock.calls[0]?.[0]).not.toHaveProperty('maxFramesPerVideo')
  })
})
