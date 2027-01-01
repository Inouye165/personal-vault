// @vitest-environment node
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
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
    captureDateMs?: number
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

  if (typeof opts.captureDateMs === 'number') {
    const cal = new Date(opts.captureDateMs).toISOString().slice(0, 10)
    db.prepare(
      `INSERT INTO video_media_metadata (
         file_location_id, discovery_observation_id, content_sha256, container_format,
         duration_ms, capture_date_ms, capture_calendar_date, capture_date_source,
         is_playable_structure, inspected_at_ms
       ) VALUES (?, ?, ?, 'mp4', ?, ?, ?, 'embedded_creation_time', 1, ?)`
    ).run(locId, obsId, opts.sha, opts.durationMs, opts.captureDateMs, cal, opts.mtimeMs)
  }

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
        captureDateMs: Date.UTC(2021, 5, 1),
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
        captureDateMs: Date.UTC(2024, 5, 1),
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

  it('keeps unlisted scene/activity phrases after a known identity inside the mandatory identity gate', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'pv-vid-prefix-'))
    tempDirs.push(workDir)
    const dbPath = join(workDir, 'vault-catalog.db')
    const catalog = CatalogDatabase.open({ catalogPath: dbPath })

    try {
      const db = catalog.getRawDb()
      const now = Date.UTC(2024, 5, 1)

      db.prepare(
        `INSERT INTO identities (id, kind, species, display_name, normalized_name, is_named, recognition_enabled, is_hidden, is_ignored_unknown, created_at_ms, updated_at_ms)
         VALUES ('id-dobby', 'pet', 'dog', 'Dobby', 'dobby', 1, 1, 0, 0, ?, ?)`
      ).run(now, now)

      const parkVec = unitVec(11)
      const indoorVec = unitVec(12)

      // Dobby at the park
      const vDobbyPark = seedVideoWithKeyframe(catalog, workDir, {
        name: 'dobby_park.mp4',
        sha: 'a'.repeat(64),
        mtimeMs: now,
        durationMs: 10_000,
        vec: parkVec
      })
      addConfirmedObs(
        catalog,
        vDobbyPark.locId,
        vDobbyPark.obsId,
        'a'.repeat(64),
        'id-dobby',
        'dog',
        0,
        now
      )

      // Unknown dog at the park (MUST be excluded even though CLIP matches "at the park")
      const vUnknownPark = seedVideoWithKeyframe(catalog, workDir, {
        name: 'other_park.mp4',
        sha: 'b'.repeat(64),
        mtimeMs: now,
        durationMs: 10_000,
        vec: parkVec
      })
      addConfirmedObs(
        catalog,
        vUnknownPark.locId,
        vUnknownPark.obsId,
        'b'.repeat(64),
        null,
        'dog',
        0,
        now
      )

      // Dobby indoors (MUST be excluded because scene CLIP does not match "at the park")
      const vDobbyIndoor = seedVideoWithKeyframe(catalog, workDir, {
        name: 'dobby_indoor.mp4',
        sha: 'c'.repeat(64),
        mtimeMs: now,
        durationMs: 10_000,
        vec: indoorVec
      })
      addConfirmedObs(
        catalog,
        vDobbyIndoor.locId,
        vDobbyIndoor.obsId,
        'c'.repeat(64),
        'id-dobby',
        'dog',
        0,
        now
      )

      const service = new VideoVisualIndexService({
        catalog,
        userDataDir: workDir,
        isPackaged: false,
        getModelInstallDir: () => null,
        embedText: async (q) => (q.toLowerCase().includes('park') ? parkVec : indoorVec)
      })

      const hits = await service.searchVideos('Videos of Dobby at the park', { minScore: 0.5 })
      expect(hits.matches.map((m) => m.fileLocationId)).toEqual([vDobbyPark.locId])
    } finally {
      catalog.close()
    }
  })

  it.skipIf(!existsSync(join(process.cwd(), 'build', 'ffmpeg-win-x64', 'ffmpeg.exe')))(
    'backfills identity observations on previously CLIP-indexed videos without overwriting video_keyframes',
    async () => {
      const ffmpegBin = join(process.cwd(), 'build', 'ffmpeg-win-x64', 'ffmpeg.exe')
      const workDir = mkdtempSync(join(tmpdir(), 'pv-vid-backfill-'))
      tempDirs.push(workDir)
      const vidPath = join(workDir, 'clip_backfill.mp4')
      const gen = spawnSync(
        ffmpegBin,
        [
          '-y',
          '-loglevel',
          'error',
          '-f',
          'lavfi',
          '-i',
          'testsrc=duration=2:size=320x240:rate=10',
          '-c:v',
          'libx264',
          '-pix_fmt',
          'yuv420p',
          vidPath
        ],
        { shell: false }
      )
      expect(gen.status).toBe(0)
      const digest = createHash('sha256').update(readFileSync(vidPath)).digest('hex')

      const dbPath = join(workDir, 'vault-catalog.db')
      const catalog = CatalogDatabase.open({ catalogPath: dbPath })
      try {
        const db = catalog.getRawDb()
        const now = Date.UTC(2024, 5, 1)
        const src = catalog.registerSource(workDir)
        const loc = db
          .prepare(
            `INSERT INTO file_locations (source_id, original_path, normalized_path, file_name, extension, category, media_kind, created_at_ms, updated_at_ms)
             VALUES (?, ?, ?, 'clip_backfill.mp4', '.mp4', 'photo', 'video', ?, ?)`
          )
          .run(src.id, vidPath, vidPath.toLowerCase(), now, now)
        const locId = Number(loc.lastInsertRowid)
        const obs = db
          .prepare(
            `INSERT INTO discovery_observations (file_location_id, byte_size, filesystem_birthtime_ms, filesystem_mtime_ms, observed_at_ms, last_seen_at_ms, is_current)
             VALUES (?, ?, ?, ?, ?, ?, 1)`
          )
          .run(locId, readFileSync(vidPath).length, now, now, now, now)
        const obsId = Number(obs.lastInsertRowid)
        db.prepare(
          `INSERT INTO hash_observations (file_location_id, discovery_observation_id, sha256, observed_byte_size, observed_mtime_ms, hashed_at_ms, is_active)
           VALUES (?, ?, ?, ?, ?, ?, 1)`
        ).run(locId, obsId, digest, readFileSync(vidPath).length, now, now)

        // Pre-seed CLIP keyframe row (simulating video already CLIP-indexed before identity models existed)
        const vec = unitVec(5)
        db.prepare(
          `INSERT INTO video_keyframes (
             file_location_id, content_sha256, frame_index, timestamp_ms,
             embedding_dimensions, embedding_blob, model_id, created_at_ms, is_current
           ) VALUES (?, ?, 0, 500, 512, ?, ?, ?, 1)`
        ).run(
          locId,
          digest,
          Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength),
          SEMANTIC_MODEL_ID,
          now
        )

        let detectorReady = false
        const detectSpy = vi.fn().mockResolvedValue([
          {
            timestampMs: 500,
            subjectKind: 'pet' as const,
            species: 'dog',
            bbox: { x: 0.1, y: 0.1, w: 0.4, h: 0.4 },
            detectionConfidence: 0.9,
            qualityScore: 0.85,
            embedding: null
          }
        ])

        const service = new VideoVisualIndexService({
          catalog,
          userDataDir: workDir,
          isPackaged: false,
          getModelInstallDir: () => null,
          embedImage: async () => vec,
          detectFrameIdentities: detectSpy,
          isIdentityDetectorReady: () => detectorReady
        })

        // Before detector is ready, already-CLIP-indexed video is NOT re-scanned
        const before = await service.indexPendingVideos({ limit: 5, maxFramesPerVideo: 2 })
        expect(before.processedVideos).toBe(0)
        expect(detectSpy).not.toHaveBeenCalled()

        // Once detector becomes ready, backfill runs and inserts identity_observations without clobbering video_keyframes
        detectorReady = true
        const during = await service.indexPendingVideos({ limit: 5, maxFramesPerVideo: 2 })
        expect(during.processedVideos).toBe(1)
        expect(during.indexedVideos).toBe(1)
        expect(detectSpy).toHaveBeenCalled()

        const kfRows = db
          .prepare(
            `SELECT frame_index, timestamp_ms FROM video_keyframes WHERE file_location_id = ? AND is_current = 1`
          )
          .all(locId) as Array<{ frame_index: number; timestamp_ms: number }>
        expect(kfRows).toEqual([{ frame_index: 0, timestamp_ms: 500 }])

        const idObsCount = (
          db
            .prepare(
              `SELECT COUNT(*) AS cnt FROM identity_observations WHERE file_location_id = ? AND media_kind = 'video' AND is_active = 1`
            )
            .get(locId) as { cnt: number }
        ).cnt
        expect(idObsCount).toBeGreaterThanOrEqual(1)

        // Calling again does not re-scan the already-checked video unless resetIdentityBackfillTracking() is called
        detectSpy.mockClear()
        const after = await service.indexPendingVideos({ limit: 5, maxFramesPerVideo: 2 })
        expect(after.processedVideos).toBe(0)
        expect(detectSpy).not.toHaveBeenCalled()

        // Removing the durable processing state (e.g. model upgrade/reprocess) and resetting tracking allows clean re-run
        // AND concurrent callers coalesce on the active run instead of receiving premature processedVideos: 0.
        db.prepare(`UPDATE identity_observations SET is_active = 0 WHERE file_location_id = ?`).run(
          locId
        )
        db.prepare(`DELETE FROM video_identity_processing WHERE file_location_id = ?`).run(locId)
        service.resetIdentityBackfillTracking()
        detectSpy.mockImplementationOnce(async () => {
          await new Promise((r) => setTimeout(r, 80))
          return [
            {
              timestampMs: 500,
              subjectKind: 'pet' as const,
              species: 'dog',
              bbox: { x: 0.1, y: 0.1, w: 0.4, h: 0.4 },
              detectionConfidence: 0.9,
              qualityScore: 0.85,
              embedding: null
            }
          ]
        })
        const aborted = new AbortController()
        aborted.abort()
        const [firstCall, secondCall, abortedCall] = await Promise.all([
          service.indexPendingVideos({ limit: 5, maxFramesPerVideo: 2 }),
          service.indexPendingVideos({ limit: 5, maxFramesPerVideo: 2 }),
          service.indexPendingVideos({ limit: 5, maxFramesPerVideo: 2, signal: aborted.signal })
        ])
        expect(firstCall.processedVideos).toBe(1)
        expect(secondCall.processedVideos).toBe(1)
        expect(abortedCall.processedVideos).toBe(0)
        expect(detectSpy).toHaveBeenCalled()
      } finally {
        catalog.close()
      }
    },
    60_000
  )
})
