// @vitest-environment node
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { CatalogDatabase } from '../../src/main/services/catalog/database'
import { VideoVisualIndexService } from '../../src/main/services/video'
import { resolveVerifiedClipModelDir } from '../helpers/verified-model-paths'

const FFMPEG_BIN = join(process.cwd(), 'build', 'ffmpeg-win-x64', 'ffmpeg.exe')
const MODEL_DIR = resolveVerifiedClipModelDir()
const FIXTURE_DIR = join(process.cwd(), 'temp', 'real-visual-fixtures')

const CAN_RUN =
  existsSync(FFMPEG_BIN) &&
  existsSync(join(MODEL_DIR, 'onnx', 'vision_model_quantized.onnx')) &&
  existsSync(join(FIXTURE_DIR, 'sample-a.jpg')) &&
  existsSync(join(FIXTURE_DIR, 'sample-b.jpg')) &&
  existsSync(join(FIXTURE_DIR, 'sample-c.jpg')) &&
  existsSync(join(FIXTURE_DIR, 'sample-d.jpg'))

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

function makeStillVideo(imgPath: string, outPath: string, durationSec: number): void {
  const res = spawnSync(
    FFMPEG_BIN,
    [
      '-y',
      '-loglevel',
      'error',
      '-loop',
      '1',
      '-i',
      imgPath,
      '-vf',
      'scale=320:240:force_original_aspect_ratio=decrease,pad=320:240:(ow-iw)/2:(oh-ih)/2',
      '-t',
      String(durationSec),
      '-r',
      '10',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-map_metadata',
      '-1',
      outPath
    ],
    { shell: false, encoding: 'utf8' }
  )
  if (res.status !== 0) {
    throw new Error(`ffmpeg still video failed: ${res.stderr || res.status}`)
  }
}

function registerVideo(
  catalog: CatalogDatabase,
  sourceId: number,
  filePath: string,
  fileName: string
): { fileLocationId: number; digest: string } {
  const db = catalog.getRawDb()
  const bytes = readFileSync(filePath)
  const digest = sha256(bytes)
  const now = Date.UTC(2024, 5, 10)
  const loc = db
    .prepare(
      `INSERT INTO file_locations (source_id, original_path, normalized_path, file_name, extension, category, created_at_ms, updated_at_ms)
       VALUES (?, ?, ?, ?, '.mp4', 'photo', ?, ?)`
    )
    .run(sourceId, filePath, filePath.toLowerCase(), fileName, now, now)
  const fileLocationId = Number(loc.lastInsertRowid)
  const obs = db
    .prepare(
      `INSERT INTO discovery_observations (file_location_id, byte_size, filesystem_birthtime_ms, filesystem_mtime_ms, observed_at_ms, last_seen_at_ms, is_current)
       VALUES (?, ?, ?, ?, ?, ?, 1)`
    )
    .run(fileLocationId, bytes.length, now, now, now, now)
  const obsId = Number(obs.lastInsertRowid)
  db.prepare(
    `INSERT INTO hash_observations (file_location_id, discovery_observation_id, sha256, observed_byte_size, observed_mtime_ms, hashed_at_ms, is_active)
     VALUES (?, ?, ?, ?, ?, ?, 1)`
  ).run(fileLocationId, obsId, digest, bytes.length, now, now)
  return { fileLocationId, digest }
}

describe.skipIf(!CAN_RUN)(
  'Phase 3: Real-Model Video AI Acceptance (real FFmpeg + real CLIP ViT-B/32, zero mocks)',
  () => {
    let workDir: string
    let dbPath: string
    const origHashes = new Map<string, string>()

    beforeAll(() => {
      workDir = mkdtempSync(join(tmpdir(), 'pv-real-vid-clip-'))
      dbPath = join(workDir, 'vault-catalog.db')

      // clip-01.mp4: 3s lighthouse intro followed by 3s American bison (target appears well after 0:00!)
      const part1 = join(workDir, 'part1.mp4')
      const part2 = join(workDir, 'part2.mp4')
      makeStillVideo(join(FIXTURE_DIR, 'sample-c.jpg'), part1, 3)
      makeStillVideo(join(FIXTURE_DIR, 'sample-a.jpg'), part2, 3)

      const concatRes = spawnSync(
        FFMPEG_BIN,
        [
          '-y',
          '-loglevel',
          'error',
          '-i',
          part1,
          '-i',
          part2,
          '-filter_complex',
          '[0:v][1:v]concat=n=2:v=1:a=0[v]',
          '-map',
          '[v]',
          '-c:v',
          'libx264',
          '-pix_fmt',
          'yuv420p',
          '-map_metadata',
          '-1',
          join(workDir, 'clip-01.mp4')
        ],
        { shell: false, encoding: 'utf8' }
      )
      if (concatRes.status !== 0) {
        throw new Error(`ffmpeg concat failed: ${concatRes.stderr || concatRes.status}`)
      }
      rmSync(part1, { force: true })
      rmSync(part2, { force: true })

      makeStillVideo(join(FIXTURE_DIR, 'sample-b.jpg'), join(workDir, 'clip-02.mp4'), 3)
      makeStillVideo(join(FIXTURE_DIR, 'sample-d.jpg'), join(workDir, 'clip-03.mp4'), 3)

      for (const name of ['clip-01.mp4', 'clip-02.mp4', 'clip-03.mp4']) {
        const p = join(workDir, name)
        origHashes.set(p, sha256(readFileSync(p)))
      }
    }, 60_000)

    afterAll(() => {
      for (const [p, expected] of origHashes.entries()) {
        expect(sha256(readFileSync(p))).toBe(expected)
      }
      rmSync(workDir, { recursive: true, force: true })
    })

    it('ranks multi-scene bison video #1 at its actual later timestamp, generalizes to bald eagle & cat, persists across restart, and invalidates stale hashes', async () => {
      const catalog1 = CatalogDatabase.open({ catalogPath: dbPath })
      try {
        const src = catalog1.registerSource(workDir)
        registerVideo(catalog1, src.id, join(workDir, 'clip-01.mp4'), 'clip-01.mp4')
        registerVideo(catalog1, src.id, join(workDir, 'clip-02.mp4'), 'clip-02.mp4')
        registerVideo(catalog1, src.id, join(workDir, 'clip-03.mp4'), 'clip-03.mp4')

        const svc1 = new VideoVisualIndexService({
          catalog: catalog1,
          userDataDir: workDir,
          isPackaged: false,
          getModelInstallDir: () => MODEL_DIR
        })
        try {
          const indexed = await svc1.indexPendingVideos({ limit: 10, maxFramesPerVideo: 6 })
          console.log('[REAL VIDEO INDEX]', JSON.stringify(indexed))
          expect(indexed.toolsAvailable).toBe(true)
          expect(indexed.modelReady).toBe(true)
          expect(indexed.indexedVideos).toBe(3)
          expect(indexed.duplicatesSuppressed).toBeGreaterThanOrEqual(1)

          const buffalo = await svc1.searchVideos('buffalo', { minScore: 0.15 })
          console.log(
            '[REAL VIDEO "buffalo"]',
            buffalo.matches.map(
              (m) => `${m.originalFilename}:${m.score.toFixed(4)} @ ${m.bestTimestampMs}ms`
            )
          )
          expect(buffalo.matches[0]?.originalFilename).toBe('clip-01.mp4')
          // Bison appears at 3s–6s (NOT during the 0s–3s lighthouse intro!)
          expect(buffalo.matches[0]?.bestTimestampMs ?? 0).toBeGreaterThanOrEqual(2000)

          const eagle = await svc1.searchVideos('bald eagle', { minScore: 0.15 })
          console.log(
            '[REAL VIDEO "bald eagle"]',
            eagle.matches.map(
              (m) => `${m.originalFilename}:${m.score.toFixed(4)} @ ${m.bestTimestampMs}ms`
            )
          )
          expect(eagle.matches[0]?.originalFilename).toBe('clip-02.mp4')

          const cat = await svc1.searchVideos('cat', { minScore: 0.15 })
          console.log(
            '[REAL VIDEO "cat"]',
            cat.matches.map(
              (m) => `${m.originalFilename}:${m.score.toFixed(4)} @ ${m.bestTimestampMs}ms`
            )
          )
          expect(cat.matches[0]?.originalFilename).toBe('clip-03.mp4')
        } finally {
          await svc1.dispose()
        }
      } finally {
        catalog1.close()
      }

      // Restart persistence + stale invalidation
      const catalog2 = CatalogDatabase.open({ catalogPath: dbPath })
      try {
        const svc2 = new VideoVisualIndexService({
          catalog: catalog2,
          userDataDir: workDir,
          isPackaged: false,
          getModelInstallDir: () => MODEL_DIR
        })
        try {
          const cov = svc2.getCoverage()
          expect(cov.indexedVideos).toBe(3)
          expect(cov.pendingVideos).toBe(0)
          const afterRestart = await svc2.searchVideos('buffalo', { minScore: 0.15 })
          expect(afterRestart.matches[0]?.originalFilename).toBe('clip-01.mp4')

          catalog2
            .getRawDb()
            .prepare(
              `UPDATE hash_observations SET is_active = 0
               WHERE file_location_id = (SELECT id FROM file_locations WHERE file_name = 'clip-01.mp4')`
            )
            .run()
          const afterInvalid = await svc2.searchVideos('buffalo', { minScore: 0.15 })
          expect(afterInvalid.matches.some((m) => m.originalFilename === 'clip-01.mp4')).toBe(false)
        } finally {
          await svc2.dispose()
        }
      } finally {
        catalog2.close()
      }
    }, 120_000)
  }
)
