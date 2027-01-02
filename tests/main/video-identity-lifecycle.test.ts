// @vitest-environment node
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { CatalogDatabase } from '../../src/main/services/catalog/database'
import { CURRENT_SCHEMA_VERSION } from '../../src/main/services/catalog/migrations'
import {
  HUMAN_RECOGNITION_VERSION,
  PET_RECOGNITION_VERSION
} from '../../src/main/services/people/manifest'
import { SEMANTIC_MODEL_ID } from '../../src/main/services/semantic/manifest'
import { normalizeEmbeddingVector } from '../../src/main/services/semantic/vector'
import {
  AutoVideoIndexScheduler,
  VideoVisualIndexService,
  type VideoFrameIdentityDetectResult
} from '../../src/main/services/video'

const FFMPEG_BIN = join(process.cwd(), 'build', 'ffmpeg-win-x64', 'ffmpeg.exe')
const HAS_REAL_FFMPEG = existsSync(FFMPEG_BIN)

function unitVec(seed: number, dims = 512): Float32Array {
  const arr = new Float32Array(dims)
  arr[seed % dims] = 1
  return normalizeEmbeddingVector(arr, dims)
}

function makeBaseMp4(dir: string): string {
  const out = join(dir, 'base.mp4')
  const gen = spawnSync(
    FFMPEG_BIN,
    [
      '-y',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc=duration=1:size=160x120:rate=5',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      out
    ],
    { shell: false }
  )
  expect(gen.status).toBe(0)
  return out
}

function seedClipIndexedVideo(
  catalog: CatalogDatabase,
  sourceDir: string,
  filePath: string,
  name: string,
  vec: Float32Array,
  nowMs: number
): { locId: number; sha: string } {
  const db = catalog.getRawDb()
  const bytes = readFileSync(filePath)
  const sha = createHash('sha256').update(bytes).digest('hex')
  const src = catalog.registerSource(sourceDir)
  const loc = db
    .prepare(
      `INSERT INTO file_locations (source_id, original_path, normalized_path, file_name, extension, category, media_kind, created_at_ms, updated_at_ms)
       VALUES (?, ?, ?, ?, '.mp4', 'photo', 'video', ?, ?)`
    )
    .run(src.id, filePath, filePath.toLowerCase(), name, nowMs, nowMs)
  const locId = Number(loc.lastInsertRowid)
  const obs = db
    .prepare(
      `INSERT INTO discovery_observations (file_location_id, byte_size, filesystem_birthtime_ms, filesystem_mtime_ms, observed_at_ms, last_seen_at_ms, is_current)
       VALUES (?, ?, ?, ?, ?, ?, 1)`
    )
    .run(locId, bytes.length, nowMs, nowMs, nowMs, nowMs)
  const obsId = Number(obs.lastInsertRowid)
  db.prepare(
    `INSERT INTO hash_observations (file_location_id, discovery_observation_id, sha256, observed_byte_size, observed_mtime_ms, hashed_at_ms, is_active)
     VALUES (?, ?, ?, ?, ?, ?, 1)`
  ).run(locId, obsId, sha, bytes.length, nowMs, nowMs)

  db.prepare(
    `INSERT INTO video_keyframes (
       file_location_id, content_sha256, frame_index, timestamp_ms,
       embedding_dimensions, embedding_blob, model_id, created_at_ms, is_current
     ) VALUES (?, ?, 0, 0, 512, ?, ?, ?, 1)`
  ).run(
    locId,
    sha,
    Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength),
    SEMANTIC_MODEL_ID,
    nowMs
  )

  return { locId, sha }
}

describe('Milestones 1–3: Video Identity Backfill Lifecycle, Independent Modalities & Honest Failures', () => {
  const tempDirs: string[] = []
  afterEach(() => {
    for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true })
  })

  it.skipIf(!HAS_REAL_FFMPEG)(
    'processes 27 previously CLIP-indexed videos across batchSize=3 scheduler runs with empty, failing, and later valid videos and no infinite retries',
    async () => {
      const workDir = mkdtempSync(join(tmpdir(), 'pv-id-lifecycle-27-'))
      tempDirs.push(workDir)
      const baseMp4 = makeBaseMp4(workDir)
      const dbPath = join(workDir, 'vault-catalog.db')
      const catalog = CatalogDatabase.open({ catalogPath: dbPath })

      try {
        const db = catalog.getRawDb()
        expect(CURRENT_SCHEMA_VERSION).toBeGreaterThanOrEqual(32)
        const now = Date.UTC(2024, 6, 1)
        const vec = unitVec(3)
        const seeded: Array<{ locId: number; sha: string }> = []
        for (let i = 0; i < 27; i++) {
          const p = join(workDir, `vid_${String(i).padStart(2, '0')}.mp4`)
          copyFileSync(baseMp4, p)
          seeded.push(seedClipIndexedVideo(catalog, workDir, p, `vid_${i}.mp4`, vec, now))
        }

        // Track how many times each video is actually invoked
        const callCounts = new Map<number, number>()
        let currentVidIdx = -1
        const service = new VideoVisualIndexService({
          catalog,
          userDataDir: workDir,
          isPackaged: false,
          getModelInstallDir: () => null,
          embedImage: async () => vec,
          getIdentityModalityAvailability: () => ({ humanAvailable: true, petAvailable: true }),
          detectFrameIdentitiesDetailed: async (
            _bytes,
            ts
          ): Promise<VideoFrameIdentityDetectResult> => {
            // Identify which video is running via active call counter approximation:
            // Deterministic: fail videos #3 and #4 on first run, empty on #0..#2, subject on rest
            const c = (callCounts.get(currentVidIdx) ?? 0) + 1
            callCounts.set(currentVidIdx, c)
            if (currentVidIdx === 3) {
              return {
                detections: [],
                humanOutcome: 'decode_failed',
                petOutcome: 'decode_failed',
                humanError: 'corrupt frame',
                petError: 'corrupt frame'
              }
            }
            if (currentVidIdx === 4) {
              return {
                detections: [],
                humanOutcome: 'ok',
                petOutcome: 'model_failed',
                humanError: null,
                petError: 'pet ONNX failure'
              }
            }
            if (currentVidIdx < 3) {
              return {
                detections: [],
                humanOutcome: 'ok',
                petOutcome: 'ok',
                humanError: null,
                petError: null
              }
            }
            return {
              detections: [
                {
                  timestampMs: ts,
                  subjectKind: 'pet',
                  species: 'dog',
                  bbox: { x: 0.1, y: 0.1, w: 0.3, h: 0.3 },
                  detectionConfidence: 0.9,
                  qualityScore: 0.85,
                  embedding: null
                }
              ],
              humanOutcome: 'ok',
              petOutcome: 'ok',
              humanError: null,
              petError: null
            }
          }
        })

        // Wrap detectFrameIdentitiesDetailed deterministically by tracking distinct calls per file
        // Use a real per-video invocation via direct override on internal counter:
        // Since extractVideoKeyframes extracts 1 frame/sec for 1s video, increment video index per new timestamp batch.
        let calls = 0
        const origDetect = (
          service as unknown as {
            detectFrameIdentitiesDetailed: (
              b: Buffer,
              ts: number,
              opts?: { runHuman?: boolean; runPet?: boolean }
            ) => Promise<VideoFrameIdentityDetectResult>
          }
        ).detectFrameIdentitiesDetailed
        ;(
          service as unknown as {
            detectFrameIdentitiesDetailed: typeof origDetect
          }
        ).detectFrameIdentitiesDetailed = async (b, ts, opts) => {
          if (ts === 0) {
            currentVidIdx = calls
            calls += 1
          }
          return origDetect(b, ts, opts)
        }

        const beforeCov = service.getCoverage()
        expect(beforeCov.pendingVideos).toBe(0)
        expect(beforeCov.pendingIdentityVideos).toBe(27)

        const scheduler = new AutoVideoIndexScheduler({
          videoVisualIndexService: service,
          batchSize: 3,
          idleIntervalMs: 50
        })
        const summary = await scheduler.runPass()
        expect(summary.stoppedReason).toBe('complete')
        expect(calls).toBe(27)

        // All 27 CLIP keyframe rows must remain completely intact
        const kfCount = (
          db.prepare(`SELECT COUNT(*) AS cnt FROM video_keyframes WHERE is_current = 1`).get() as {
            cnt: number
          }
        ).cnt
        expect(kfCount).toBe(27)

        // Honest failure reporting: videos #3 and #4 remain failed (never marked complete)
        const afterCov = service.getCoverage()
        expect(afterCov.failedIdentityVideos).toBe(2)
        expect(afterCov.pendingIdentityVideos).toBe(2)

        const partialRow = db
          .prepare(
            `SELECT modality, status, error_message FROM video_identity_processing WHERE file_location_id = ? ORDER BY modality`
          )
          .all(seeded[4]!.locId) as Array<{
          modality: string
          status: string
          error_message: string | null
        }>
        expect(partialRow).toEqual([
          { modality: 'human', status: 'completed_no_subjects', error_message: null },
          { modality: 'pet', status: 'failed', error_message: 'pet ONNX failure' }
        ])

        // Re-running the scheduler immediately does NOT infinitely retry failed videos in the same session
        const beforeRetryCalls = calls
        const rerun = await scheduler.runPass()
        expect(rerun.stoppedReason).toBe('complete')
        expect(calls).toBe(beforeRetryCalls)
      } finally {
        catalog.close()
      }
    },
    60_000
  )

  it.skipIf(!HAS_REAL_FFMPEG)(
    'supports independent human-first then pet-second processing without wiping prior modality observations or confirmed labels',
    async () => {
      const workDir = mkdtempSync(join(tmpdir(), 'pv-id-mod-order-'))
      tempDirs.push(workDir)
      const baseMp4 = makeBaseMp4(workDir)
      const p = join(workDir, 'both.mp4')
      copyFileSync(baseMp4, p)
      const dbPath = join(workDir, 'vault-catalog.db')
      const catalog = CatalogDatabase.open({ catalogPath: dbPath })

      try {
        const db = catalog.getRawDb()
        const now = Date.UTC(2024, 6, 1)
        const vec = unitVec(9)
        const { locId } = seedClipIndexedVideo(catalog, workDir, p, 'both.mp4', vec, now)

        let avail = { humanAvailable: true, petAvailable: false }
        const ranModalities: string[] = []
        const service = new VideoVisualIndexService({
          catalog,
          userDataDir: workDir,
          isPackaged: false,
          getModelInstallDir: () => null,
          embedImage: async () => vec,
          getIdentityModalityAvailability: () => avail,
          detectFrameIdentitiesDetailed: async (_b, ts, opts) => {
            if (opts?.runHuman) ranModalities.push('human')
            if (opts?.runPet) ranModalities.push('pet')
            return {
              detections: [
                ...(opts?.runHuman
                  ? [
                      {
                        timestampMs: ts,
                        subjectKind: 'human_face' as const,
                        species: 'human',
                        bbox: { x: 0.1, y: 0.1, w: 0.2, h: 0.2 },
                        detectionConfidence: 0.95,
                        qualityScore: 0.9,
                        embedding: null
                      }
                    ]
                  : []),
                ...(opts?.runPet
                  ? [
                      {
                        timestampMs: ts,
                        subjectKind: 'pet' as const,
                        species: 'dog',
                        bbox: { x: 0.5, y: 0.4, w: 0.3, h: 0.3 },
                        detectionConfidence: 0.92,
                        qualityScore: 0.88,
                        embedding: null
                      }
                    ]
                  : [])
              ],
              humanOutcome: opts?.runHuman ? 'ok' : 'skipped',
              petOutcome: opts?.runPet ? 'ok' : 'skipped',
              humanError: null,
              petError: null
            }
          }
        })

        // Step 1: Human models installed first
        const r1 = await service.indexPendingVideos({ limit: 5 })
        expect(r1.indexedVideos).toBe(1)
        expect(ranModalities).toContain('human')
        expect(ranModalities).not.toContain('pet')

        // Step 2: Pet models installed later
        ranModalities.length = 0
        avail = { humanAvailable: true, petAvailable: true }
        expect(service.getCoverage().pendingHumanVideos).toBe(0)
        expect(service.getCoverage().pendingPetVideos).toBe(1)

        const r2 = await service.indexPendingVideos({ limit: 5 })
        expect(r2.indexedVideos).toBe(1)
        expect(ranModalities).not.toContain('human')
        expect(ranModalities).toContain('pet')

        // Both human AND pet observations remain active!
        const activeKinds = db
          .prepare(
            `SELECT DISTINCT subject_kind FROM identity_observations WHERE file_location_id = ? AND media_kind = 'video' AND is_active = 1 ORDER BY subject_kind`
          )
          .all(locId) as Array<{ subject_kind: string }>
        expect(activeKinds.map((k) => k.subject_kind)).toEqual(['human_face', 'pet'])

        // Step 3: Model version upgrade makes modality pending again
        db.prepare(
          `UPDATE video_identity_processing SET model_version = 'old-v0' WHERE file_location_id = ? AND modality = 'human'`
        ).run(locId)
        expect(service.getCoverage().pendingHumanVideos).toBe(1)
        expect(service.getCoverage().pendingPetVideos).toBe(0)

        const statusRows = db
          .prepare(
            `SELECT modality, model_version FROM video_identity_processing WHERE file_location_id = ? ORDER BY modality`
          )
          .all(locId) as Array<{ modality: string; model_version: string }>
        expect(statusRows).toEqual([
          { modality: 'human', model_version: 'old-v0' },
          { modality: 'pet', model_version: PET_RECOGNITION_VERSION }
        ])

        // Step 4: Restart recovery re-runs outdated human version cleanly
        const restarted = new VideoVisualIndexService({
          catalog,
          userDataDir: workDir,
          isPackaged: false,
          getModelInstallDir: () => null,
          embedImage: async () => vec,
          getIdentityModalityAvailability: () => avail,
          detectFrameIdentitiesDetailed: async (_b, _ts, opts) => ({
            detections: [],
            humanOutcome: opts?.runHuman ? 'ok' : 'skipped',
            petOutcome: opts?.runPet ? 'ok' : 'skipped',
            humanError: null,
            petError: null
          })
        })
        const r3 = await restarted.indexPendingVideos({ limit: 5 })
        expect(r3.indexedVideos).toBe(1)
        const upgraded = db
          .prepare(
            `SELECT model_version, status FROM video_identity_processing WHERE file_location_id = ? AND modality = 'human'`
          )
          .get(locId) as { model_version: string; status: string }
        expect(upgraded).toEqual({
          model_version: HUMAN_RECOGNITION_VERSION,
          status: 'completed_no_subjects'
        })

        // Stale auto-detected human observation from Step 1 MUST now be deactivated (High #2 fix)
        const activeAutoHuman = (
          db
            .prepare(
              `SELECT COUNT(*) AS cnt FROM identity_observations
               WHERE file_location_id = ? AND media_kind = 'video'
                 AND subject_kind = 'human_face' AND detection_source = 'auto_detector' AND is_active = 1`
            )
            .get(locId) as { cnt: number }
        ).cnt
        expect(activeAutoHuman).toBe(0)

        // Confirmed user labels MUST survive upgrades returning 0 detections (same current file hash)
        const obsRow = db
          .prepare(
            `SELECT obs.id, ho.sha256
             FROM discovery_observations obs
             INNER JOIN hash_observations ho ON ho.discovery_observation_id = obs.id AND ho.is_active = 1
             WHERE obs.file_location_id = ? AND obs.is_current = 1 LIMIT 1`
          )
          .get(locId) as { id: number; sha256: string }
        db.prepare(
          `INSERT INTO identity_observations (
             id, file_location_id, discovery_observation_id, content_sha256, content_revision,
             media_kind, video_timestamp_ms, subject_kind, species,
             bbox_x, bbox_y, bbox_w, bbox_h,
             detection_source, assignment_state, is_active, created_at_ms, updated_at_ms
           ) VALUES ('confirmed-keep', ?, ?, ?, ?, 'video', 0, 'human_face', 'human', 0.1, 0.1, 0.2, 0.2, 'user_manual', 'confirmed', 1, ?, ?)`
        ).run(locId, obsRow.id, obsRow.sha256, `sha256:${obsRow.sha256}`, now, now)
        db.prepare(
          `UPDATE video_identity_processing SET model_version = 'old-v0' WHERE file_location_id = ? AND modality = 'human'`
        ).run(locId)
        await restarted.indexPendingVideos({ limit: 5 })
        const stillConfirmed = (
          db
            .prepare(`SELECT is_active FROM identity_observations WHERE id = 'confirmed-keep'`)
            .get() as { is_active: number }
        ).is_active
        expect(stillConfirmed).toBe(1)
      } finally {
        catalog.close()
      }
    },
    60_000
  )
})
