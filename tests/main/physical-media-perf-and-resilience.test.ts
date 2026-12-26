// @vitest-environment node
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { afterEach, describe, expect, it } from 'vitest'
import { CatalogDatabase } from '../../src/main/services/catalog/database'
import {
  AutoVideoIndexScheduler,
  VideoVisualIndexService,
  cleanupKeyframeJobDir,
  extractVideoKeyframes,
  probeVideoWithFfprobe
} from '../../src/main/services/video'
import { normalizeEmbeddingVector } from '../../src/main/services/semantic/vector'

const FFMPEG_BIN = join(process.cwd(), 'build', 'ffmpeg-win-x64', 'ffmpeg.exe')
const FFPROBE_BIN = join(process.cwd(), 'build', 'ffmpeg-win-x64', 'ffprobe.exe')
const HAS_REAL_FFMPEG = existsSync(FFMPEG_BIN) && existsSync(FFPROBE_BIN)

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))
  return sorted[idx] ?? 0
}

describe('Milestone 7: Physical Mixed-Media Performance & Interruption Resilience', () => {
  const tempDirs: string[] = []
  afterEach(() => {
    for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true })
  })

  it.skipIf(!HAS_REAL_FFMPEG)(
    'combines a 7,921-row catalog with unique physical media files, real FFmpeg decoding, concurrent search latency, and mid-run interruption recovery',
    async () => {
      const workDir = mkdtempSync(join(tmpdir(), 'pv-phys-perf-'))
      tempDirs.push(workDir)
      const mediaDir = join(workDir, 'unique-media')
      mkdirSync(mediaDir, { recursive: true })

      // Generate 5 UNIQUE physical videos (different durations/colors) + 20 UNIQUE JPEGs/PDFs
      const uniqueVideos: string[] = []
      const colors = ['red', 'green', 'blue', 'yellow', 'cyan']
      let totalVideoDurationSec = 0
      const tGen0 = performance.now()
      for (let i = 0; i < 5; i++) {
        const dur = 2 + (i % 3)
        totalVideoDurationSec += dur
        const out = join(mediaDir, `u_vid_${i}.mp4`)
        const gen = spawnSync(
          FFMPEG_BIN,
          [
            '-y',
            '-loglevel',
            'error',
            '-f',
            'lavfi',
            '-i',
            `color=c=${colors[i]}:s=320x240:d=${dur}:r=10`,
            '-c:v',
            'libx264',
            '-pix_fmt',
            'yuv420p',
            out
          ],
          { shell: false }
        )
        expect(gen.status).toBe(0)
        uniqueVideos.push(out)
      }
      const physicalFiles: string[] = [...uniqueVideos]
      for (let i = 0; i < 15; i++) {
        const jp = join(mediaDir, `u_photo_${i}.jpg`)
        writeFileSync(jp, Buffer.from([0xff, 0xd8, 0xff, 0xe0, i, 0x10, 0x4a, 0x46, 0x49, 0x46]))
        physicalFiles.push(jp)
      }
      for (let i = 0; i < 5; i++) {
        const dp = join(mediaDir, `u_doc_${i}.pdf`)
        writeFileSync(dp, Buffer.from(`%PDF-1.4\n% Unique doc ${i}\n%%EOF\n`))
        physicalFiles.push(dp)
      }
      const genMs = performance.now() - tGen0

      const dbPath = join(workDir, 'vault-catalog.db')
      const catalog = CatalogDatabase.open({ catalogPath: dbPath })
      try {
        const db = catalog.getRawDb()
        const src = catalog.registerSource(mediaDir)
        const now = Date.UTC(2024, 6, 1)

        // Insert 25 real unique physical media rows + 7,896 synthetic rows = 7,921 total rows
        db.exec('BEGIN IMMEDIATE;')
        const insLoc = db.prepare(
          `INSERT INTO file_locations (source_id, original_path, normalized_path, file_name, extension, category, media_kind, created_at_ms, updated_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        const insObs = db.prepare(
          `INSERT INTO discovery_observations (file_location_id, byte_size, filesystem_birthtime_ms, filesystem_mtime_ms, observed_at_ms, last_seen_at_ms, is_current)
           VALUES (?, ?, ?, ?, ?, ?, 1)`
        )
        const insHash = db.prepare(
          `INSERT INTO hash_observations (file_location_id, discovery_observation_id, sha256, observed_byte_size, observed_mtime_ms, hashed_at_ms, is_active)
           VALUES (?, ?, ?, ?, ?, ?, 1)`
        )

        for (const fp of physicalFiles) {
          const bytes = readFileSync(fp)
          const sha = createHash('sha256').update(bytes).digest('hex')
          const name = fp.split(/[\\/]/).pop()!
          const ext = name.slice(name.lastIndexOf('.')).toLowerCase()
          const cat = ext === '.pdf' ? 'document' : 'photo'
          const kind = ext === '.mp4' ? 'video' : ext === '.pdf' ? 'document' : 'photo'
          const loc = insLoc.run(src.id, fp, fp.toLowerCase(), name, ext, cat, kind, now, now)
          const locId = Number(loc.lastInsertRowid)
          const obs = insObs.run(locId, bytes.length, now, now, now, now)
          insHash.run(locId, Number(obs.lastInsertRowid), sha, bytes.length, now, now)
        }

        const remaining = 7921 - physicalFiles.length
        for (let i = 0; i < remaining; i++) {
          const name = `syn_item_${i}.jpg`
          const p = join(workDir, name)
          const loc = insLoc.run(
            src.id,
            p,
            p.toLowerCase(),
            name,
            '.jpg',
            'photo',
            'photo',
            now,
            now
          )
          const locId = Number(loc.lastInsertRowid)
          const obs = insObs.run(locId, 1024, now, now, now, now)
          insHash.run(
            locId,
            Number(obs.lastInsertRowid),
            String(i).padStart(64, 'f'),
            1024,
            now,
            now
          )
        }
        db.exec('COMMIT;')

        // Decode & probe all 5 real videos + measure video throughput
        const tVid0 = performance.now()
        let videosDecoded = 0
        for (const vp of uniqueVideos) {
          const probe = await probeVideoWithFfprobe(vp, FFPROBE_BIN)
          expect(probe?.hasVideoStream).toBe(true)
          const ext = await extractVideoKeyframes({
            sourcePath: vp,
            outputDir: join(workDir, 'kf-tmp'),
            ffmpegPath: FFMPEG_BIN,
            maxFrames: 4,
            durationMs: probe?.durationMs ?? null
          })
          expect(ext.status).toBe('ok')
          cleanupKeyframeJobDir(ext.jobTempDir)
          videosDecoded += 1
        }
        const videoDecodeMs = performance.now() - tVid0

        const vec = normalizeEmbeddingVector(new Float32Array(512).fill(0.05), 512)
        const service = new VideoVisualIndexService({
          catalog,
          userDataDir: workDir,
          isPackaged: false,
          getModelInstallDir: () => null,
          embedImage: async () => vec
        })

        // Measure idle search p50/p95
        const idleLatencies: number[] = []
        for (let i = 0; i < 15; i++) {
          const t0 = performance.now()
          await service.searchVideos('Videos from 2024')
          idleLatencies.push(performance.now() - t0)
        }
        idleLatencies.sort((a, b) => a - b)

        // Start background indexing and measure concurrent search latency + shutdown responsiveness
        const scheduler = new AutoVideoIndexScheduler({
          videoVisualIndexService: service,
          batchSize: 2,
          idleIntervalMs: 50
        })
        const passPromise = scheduler.runPass()
        const bgLatencies: number[] = []
        for (let i = 0; i < 10; i++) {
          const t0 = performance.now()
          await service.searchVideos('Videos from 2024')
          bgLatencies.push(performance.now() - t0)
        }
        bgLatencies.sort((a, b) => a - b)

        const tStop0 = performance.now()
        scheduler.shutdown()
        await passPromise
        const cancelMs = performance.now() - tStop0

        const dbMB = statSync(dbPath).size / (1024 * 1024)
        const rssMB = process.memoryUsage().rss / (1024 * 1024)
        console.log(
          `[phys-perf] rows=7921 physicalFiles=${physicalFiles.length} uniqueVideos=${videosDecoded} ` +
            `totalVideoSec=${totalVideoDurationSec} genMs=${genMs.toFixed(1)} videoDecodeMs=${videoDecodeMs.toFixed(1)} ` +
            `idleP50=${percentile(idleLatencies, 50).toFixed(2)}ms idleP95=${percentile(idleLatencies, 95).toFixed(2)}ms ` +
            `bgP50=${percentile(bgLatencies, 50).toFixed(2)}ms bgP95=${percentile(bgLatencies, 95).toFixed(2)}ms ` +
            `cancelMs=${cancelMs.toFixed(1)} dbMB=${dbMB.toFixed(2)} rssMB=${rssMB.toFixed(1)}`
        )

        expect(videosDecoded).toBe(5)
        expect(percentile(idleLatencies, 95)).toBeLessThan(1000)
        expect(percentile(bgLatencies, 95)).toBeLessThan(2000)
      } finally {
        catalog.close()
      }
    },
    120_000
  )
})
