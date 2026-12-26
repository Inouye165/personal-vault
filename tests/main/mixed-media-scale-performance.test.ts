// @vitest-environment node
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { afterEach, describe, expect, it } from 'vitest'
import { CatalogDatabase } from '../../src/main/services/catalog/database'
import {
  VideoVisualIndexService,
  cleanupKeyframeJobDir,
  extractVideoKeyframes
} from '../../src/main/services/video'

const FFMPEG_BIN = join(process.cwd(), 'build', 'ffmpeg-win-x64', 'ffmpeg.exe')
const HAS_REAL_FFMPEG = existsSync(FFMPEG_BIN)

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))
  return sorted[idx] ?? 0
}

describe('Batch 1B Milestone 6: Mixed-Media 7,921-Item Scale & Interruption Benchmark', () => {
  const tempDirs: string[] = []
  afterEach(() => {
    for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true })
  })

  it('measures 7,921-item synthetic catalog coverage, video search p50/p95, DB size, memory, and real FFmpeg cancellation cleanup', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'pv-perf-7921-'))
    tempDirs.push(workDir)
    const dbPath = join(workDir, 'vault-catalog.db')
    const catalog = CatalogDatabase.open({ catalogPath: dbPath })

    try {
      const db = catalog.getRawDb()
      const src = catalog.registerSource(workDir)
      const now = Date.UTC(2024, 6, 1)

      // Populate 7,921 synthetic catalog rows (7,500 photos + 321 docs + 100 videos)
      const tSeed0 = performance.now()
      db.exec('BEGIN IMMEDIATE;')
      const insLoc = db.prepare(
        `INSERT INTO file_locations (source_id, original_path, normalized_path, file_name, extension, category, media_kind, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      const insObs = db.prepare(
        `INSERT INTO discovery_observations (file_location_id, byte_size, filesystem_birthtime_ms, filesystem_mtime_ms, observed_at_ms, last_seen_at_ms, is_current)
         VALUES (?, 4096, ?, ?, ?, ?, 1)`
      )
      const insHash = db.prepare(
        `INSERT INTO hash_observations (file_location_id, discovery_observation_id, sha256, observed_byte_size, observed_mtime_ms, hashed_at_ms, is_active)
         VALUES (?, ?, ?, 4096, ?, ?, 1)`
      )
      for (let i = 0; i < 7921; i++) {
        const isVideo = i >= 7821
        const isDoc = !isVideo && i >= 7500
        const ext = isVideo ? '.mp4' : isDoc ? '.pdf' : '.jpg'
        const cat = isDoc ? 'document' : 'photo'
        const kind = isVideo ? 'video' : isDoc ? 'document' : 'photo'
        const name = `item_${i}${ext}`
        const p = join(workDir, name)
        const loc = insLoc.run(src.id, p, p.toLowerCase(), name, ext, cat, kind, now, now)
        const locId = Number(loc.lastInsertRowid)
        const obs = insObs.run(locId, now, now, now, now)
        const obsId = Number(obs.lastInsertRowid)
        insHash.run(locId, obsId, String(i).padStart(64, '0'), now, now)
      }
      db.exec('COMMIT;')
      const seedMs = performance.now() - tSeed0
      const dbBytes = statSync(dbPath).size

      const service = new VideoVisualIndexService({
        catalog,
        userDataDir: workDir,
        isPackaged: false,
        getModelInstallDir: () => null
      })

      // Measure getCoverage() latency on 7,921-row catalog
      const covLatencies: number[] = []
      let totalVideos = 0
      for (let i = 0; i < 20; i++) {
        const t0 = performance.now()
        totalVideos = service.getCoverage().totalVideos
        covLatencies.push(performance.now() - t0)
      }
      covLatencies.sort((a, b) => a - b)
      expect(totalVideos).toBe(100)

      // Measure searchVideos() structured query p50/p95 across 20 runs
      const searchLatencies: number[] = []
      for (let i = 0; i < 20; i++) {
        const t0 = performance.now()
        const res = await service.searchVideos('Videos from 2024')
        expect(res.matches.length).toBeGreaterThan(0)
        searchLatencies.push(performance.now() - t0)
      }
      searchLatencies.sort((a, b) => a - b)

      const memMb = Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10
      console.log(
        `[perf-7921] seedMs=${seedMs.toFixed(1)} dbMB=${(dbBytes / 1048576).toFixed(2)} ` +
          `covP50=${percentile(covLatencies, 50).toFixed(2)}ms covP95=${percentile(covLatencies, 95).toFixed(2)}ms ` +
          `searchP50=${percentile(searchLatencies, 50).toFixed(2)}ms searchP95=${percentile(searchLatencies, 95).toFixed(2)}ms ` +
          `rssMB=${memMb}`
      )

      expect(percentile(searchLatencies, 95)).toBeLessThan(1000)

      // Real FFmpeg extraction + abort/cleanup safety
      if (HAS_REAL_FFMPEG) {
        const vidPath = join(workDir, 'perf_sample.mp4')
        const gen = spawnSync(
          FFMPEG_BIN,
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

        const tempParent = join(workDir, 'kf-temp')
        const ac = new AbortController()
        ac.abort()
        const aborted = await extractVideoKeyframes({
          sourcePath: vidPath,
          outputDir: tempParent,
          ffmpegPath: FFMPEG_BIN,
          maxFrames: 6,
          durationMs: 2000,
          signal: ac.signal
        })
        cleanupKeyframeJobDir(aborted.jobTempDir)
        if (aborted.jobTempDir) {
          expect(existsSync(aborted.jobTempDir)).toBe(false)
        }
      }
    } finally {
      catalog.close()
    }
  }, 60_000)
})
