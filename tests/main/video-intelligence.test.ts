// @vitest-environment node
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { CatalogDatabase } from '../../src/main/services/catalog/database'
import { normalizeEmbeddingVector } from '../../src/main/services/semantic/vector'
import {
  VideoRecoveryService,
  VideoVisualIndexService,
  parseVideoSearchQuery
} from '../../src/main/services/video'

const FFMPEG_BIN = join(process.cwd(), 'build', 'ffmpeg-win-x64', 'ffmpeg.exe')
const HAS_REAL_FFMPEG = existsSync(FFMPEG_BIN)

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

function unitVec(seed: number, dims = 512): Float32Array {
  const arr = new Float32Array(dims)
  arr[seed % dims] = 1
  return normalizeEmbeddingVector(arr, dims)
}

describe('Phase C: Video Intelligence & Natural-Language Query Parsing', () => {
  const tempDirs: string[] = []
  afterEach(() => {
    for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true })
  })

  it('parses duration, year, attention, and visual query clauses accurately', () => {
    expect(parseVideoSearchQuery('Videos longer than five minutes')).toMatchObject({
      minDurationMs: 5 * 60_000,
      needsAttention: false,
      visualText: ''
    })
    expect(parseVideoSearchQuery('Videos from 2024')).toMatchObject({
      year: 2024,
      visualText: ''
    })
    expect(parseVideoSearchQuery('Videos needing attention')).toMatchObject({
      needsAttention: true,
      visualText: ''
    })
    expect(parseVideoSearchQuery('Videos at the beach')).toMatchObject({
      visualText: 'the beach'
    })
    expect(parseVideoSearchQuery('Videos of Dobby and Molly together from 2023')).toMatchObject({
      year: 2023,
      visualText: 'Dobby and Molly together'
    })
  })

  it.skipIf(!HAS_REAL_FFMPEG)(
    'indexes real FFmpeg keyframes with duplicate suppression, timestamped search, stale invalidation, and recovery deduplication',
    async () => {
      const workDir = mkdtempSync(join(tmpdir(), 'pv-vid-intel-'))
      tempDirs.push(workDir)
      const vidPath = join(workDir, 'beach_scene.mp4')
      const gen = spawnSync(
        FFMPEG_BIN,
        [
          '-y',
          '-loglevel',
          'error',
          '-f',
          'lavfi',
          '-i',
          'testsrc=duration=3:size=320x240:rate=15',
          '-c:v',
          'libx264',
          '-pix_fmt',
          'yuv420p',
          vidPath
        ],
        { shell: false }
      )
      expect(gen.status).toBe(0)
      const bytes = readFileSync(vidPath)
      const digest = sha256(bytes)

      const dbPath = join(workDir, 'vault-catalog.db')
      const catalog = CatalogDatabase.open({ catalogPath: dbPath })
      try {
        const db = catalog.getRawDb()
        const src = catalog.registerSource(workDir)
        const now = Date.UTC(2024, 6, 15)
        const loc = db
          .prepare(
            `INSERT INTO file_locations (source_id, original_path, normalized_path, file_name, extension, category, created_at_ms, updated_at_ms)
             VALUES (?, ?, ?, ?, '.mp4', 'photo', ?, ?)`
          )
          .run(src.id, vidPath, vidPath.toLowerCase(), 'beach_scene.mp4', now, now)
        const locId = Number(loc.lastInsertRowid)
        const obs = db
          .prepare(
            `INSERT INTO discovery_observations (file_location_id, byte_size, filesystem_birthtime_ms, filesystem_mtime_ms, observed_at_ms, last_seen_at_ms, is_current)
             VALUES (?, ?, ?, ?, ?, ?, 1)`
          )
          .run(locId, bytes.length, now, now, now, now)
        const obsId = Number(obs.lastInsertRowid)
        db.prepare(
          `INSERT INTO hash_observations (file_location_id, discovery_observation_id, sha256, observed_byte_size, observed_mtime_ms, hashed_at_ms, is_active)
           VALUES (?, ?, ?, ?, ?, ?, 1)`
        ).run(locId, obsId, digest, bytes.length, now, now)

        const beachVec = unitVec(12)
        const otherVec = unitVec(34)
        let callIdx = 0
        const service = new VideoVisualIndexService({
          catalog,
          userDataDir: workDir,
          isPackaged: false,
          getModelInstallDir: () => null,
          // Return duplicate on frame 2 to exercise near-duplicate suppression
          embedImage: async () => {
            callIdx += 1
            return callIdx <= 2 ? beachVec : otherVec
          },
          embedText: async (q) => (q.toLowerCase().includes('beach') ? beachVec : unitVec(99))
        })

        const indexed = await service.indexPendingVideos({ limit: 5, maxFramesPerVideo: 4 })
        expect(indexed.toolsAvailable).toBe(true)
        expect(indexed.indexedVideos).toBe(1)
        expect(indexed.duplicatesSuppressed).toBeGreaterThanOrEqual(1)
        expect(indexed.keyframesStored).toBeGreaterThanOrEqual(1)

        const hits = await service.searchVideos('Videos at the beach from 2024', { minScore: 0.5 })
        expect(hits.matches).toHaveLength(1)
        expect(hits.matches[0]?.originalFilename).toBe('beach_scene.mp4')
        expect(hits.matches[0]?.bestTimestampMs).toBe(0)
        expect(hits.matches[0]?.matchReason).toContain('Matched scene around')

        // Wrong year filters out
        const wrongYear = await service.searchVideos('Videos at the beach from 2019', {
          minScore: 0.5
        })
        expect(wrongYear.matches).toHaveLength(0)

        // Recovery deduplication: second call reuses existing verified derived file
        const recSvc = new VideoRecoveryService({
          catalog,
          userDataDir: workDir,
          isPackaged: false
        })
        const first = await recSvc.recoverVideo(locId, 'remux', 'job-1')
        const second = await recSvc.recoverVideo(locId, 'remux', 'job-2')
        expect(first.status).toBe('recovered')
        expect(second.id).toBe(first.id)
        expect(second.derivedPath).toBe(first.derivedPath)

        // Stale invalidation removes matches when hash changes
        db.prepare(`UPDATE hash_observations SET is_active = 0 WHERE file_location_id = ?`).run(
          locId
        )
        const afterInvalid = await service.searchVideos('Videos at the beach', { minScore: 0.5 })
        expect(afterInvalid.matches).toHaveLength(0)

        // Source video untouched
        expect(sha256(readFileSync(vidPath))).toBe(digest)
      } finally {
        catalog.close()
      }
    },
    60_000
  )
})
