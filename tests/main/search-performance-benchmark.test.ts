// @vitest-environment node
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { monitorEventLoopDelay, performance } from 'node:perf_hooks'
import { describe, expect, it } from 'vitest'
import { CatalogDatabase } from '../../src/main/services/catalog/database'
import {
  SEMANTIC_EMBEDDING_DIMENSIONS,
  SEMANTIC_MODEL_ID
} from '../../src/main/services/semantic/manifest'
import {
  normalizeEmbeddingVector,
  validateAndSerializeEmbeddingVector
} from '../../src/main/services/semantic/vector'
import { VideoVisualIndexService } from '../../src/main/services/video/video-visual-index-service'

const shouldRun = process.env.PV_RUN_SEARCH_BENCH === '1'

function makeUnitVec(seed: number): Float32Array {
  const arr = new Float32Array(SEMANTIC_EMBEDDING_DIMENSIONS)
  let s = seed | 0
  for (let i = 0; i < arr.length; i++) {
    s = (s * 1664525 + 1013904223) | 0
    arr[i] = ((s >>> 8) / 0xffffff) * 2 - 1
  }
  return normalizeEmbeddingVector(arr, SEMANTIC_EMBEDDING_DIMENSIONS)
}

function stats(samples: number[]): { p50: number; p95: number; max: number } {
  const sorted = [...samples].sort((a, b) => a - b)
  const at = (p: number) =>
    Number((sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)] ?? 0).toFixed(2))
  return { p50: at(0.5), p95: at(0.95), max: at(1) }
}

describe.skipIf(!shouldRun)('Search Performance Benchmark (B8 opt-in)', () => {
  it('measures metadata search, filtered & full keyframe embedding scan at 3k, 15k, 30k', async () => {
    const scales = [3000, 15000, 30000]
    const results: Record<string, unknown>[] = []
    const queryVec = makeUnitVec(42)

    for (const totalKeyframes of scales) {
      const rootDir = mkdtempSync(join(tmpdir(), `pv-search-bench-${totalKeyframes}-`))
      const catalogPath = join(rootDir, 'catalog.db')
      const sourceDir = join(rootDir, 'sources')
      const catalog = CatalogDatabase.open({ catalogPath })
      try {
        const db = catalog.getRawDb()
        const framesPerVideo = 6
        const videoCount = Math.floor(totalKeyframes / framesPerVideo)
        const nowMs = Date.now()

        db.exec('BEGIN TRANSACTION;')
        const srcRow = db
          .prepare(
            'INSERT INTO sources (root_path, normalized_root_path, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?) RETURNING id'
          )
          .get(sourceDir, sourceDir.toLowerCase(), nowMs, nowMs) as { id: number }
        const insertLoc = db.prepare(
          `INSERT INTO file_locations (
             source_id, original_path, normalized_path, file_name, extension, category, media_kind, created_at_ms, updated_at_ms
           ) VALUES (?, ?, ?, ?, '.mp4', 'photo', 'video', ?, ?) RETURNING id`
        )
        const insertObs = db.prepare(
          `INSERT INTO discovery_observations (
             file_location_id, byte_size, filesystem_birthtime_ms, filesystem_mtime_ms, observed_at_ms, last_seen_at_ms, is_current
           ) VALUES (?, 1048576, ?, ?, ?, ?, 1) RETURNING id`
        )
        const insertHash = db.prepare(
          `INSERT INTO hash_observations (
             file_location_id, discovery_observation_id, sha256, observed_byte_size, observed_mtime_ms, hashed_at_ms, is_active
           ) VALUES (?, ?, ?, 1048576, ?, ?, 1)`
        )
        const insertVir = db.prepare(
          `INSERT INTO video_integrity_reports (
             file_location_id, content_sha256, discovery_observation_id,
             detected_format, extension_mismatch, copy_verified, container_readable,
             video_stream_detected, audio_stream_detected, playback_supported, integrity_level,
             review_category, plain_summary, technical_detail, duration_ms, width_px, height_px, rotation_deg, codec_label, checked_at_ms
           ) VALUES (?, ?, ?, 'mp4', 0, 0, 1, 1, 1, 1, 'structure_only', 'ready_to_play', 'ok', NULL, ?, 1280, 720, 0, 'h264', ?)`
        )
        const insertKf = db.prepare(
          `INSERT INTO video_keyframes (
             file_location_id, content_sha256, frame_index, timestamp_ms, embedding_dimensions, embedding_blob, model_id, created_at_ms, is_current
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)`
        )

        const blobPool = Array.from({ length: 16 }, (_, idx) =>
          validateAndSerializeEmbeddingVector(makeUnitVec(100 + idx), SEMANTIC_EMBEDDING_DIMENSIONS)
        )

        for (let v = 0; v < videoCount; v++) {
          const path = join(sourceDir, `vid_${v}.mp4`)
          const sha = createHash('sha256').update(`vid_${v}`).digest('hex')
          const loc = insertLoc.get(
            srcRow.id,
            path,
            path.toLowerCase(),
            `vid_${v}.mp4`,
            nowMs,
            nowMs
          ) as { id: number }
          const obs = insertObs.get(loc.id, nowMs, nowMs, nowMs, nowMs) as { id: number }
          insertHash.run(loc.id, obs.id, sha, nowMs, nowMs)
          // 5% of videos are > 5 minutes (600,000 ms)
          const durationMs = v % 20 === 0 ? 600_000 : 120_000
          insertVir.run(loc.id, sha, obs.id, durationMs, nowMs)
          for (let f = 0; f < framesPerVideo; f++) {
            insertKf.run(
              loc.id,
              sha,
              f,
              f * 10_000,
              SEMANTIC_EMBEDDING_DIMENSIONS,
              blobPool[(v + f) % blobPool.length]!,
              SEMANTIC_MODEL_ID,
              nowMs
            )
          }
        }
        db.exec('COMMIT;')

        const svc = new VideoVisualIndexService({
          catalog,
          userDataDir: rootDir,
          getModelInstallDir: () => null,
          embedText: async () => queryVec
        })

        const h = monitorEventLoopDelay({ resolution: 5 })
        h.enable()

        const metadataSamples: number[] = []
        const filteredEmbedSamples: number[] = []
        const fullEmbedSamples: number[] = []

        // Measure cold cache build separately on fresh VideoVisualIndexService
        const tCold = performance.now()
        const coldRes = await svc.searchVideos('sunny outdoor park', { limit: 20, minScore: -1 })
        const coldCacheBuildMs = Number((performance.now() - tCold).toFixed(2))
        expect(coldRes.totalCount).toBe(videoCount)

        for (let i = 0; i < 30; i++) {
          const t0 = performance.now()
          const metaRes = await svc.searchVideos('Videos longer than five minutes', { limit: 20 })
          metadataSamples.push(performance.now() - t0)
          expect(metaRes.totalCount).toBe(Math.ceil(videoCount / 20))

          const t1 = performance.now()
          const filtRes = await svc.searchVideos(
            'Videos longer than five minutes playing outside',
            {
              limit: 20,
              minScore: -1
            }
          )
          filteredEmbedSamples.push(performance.now() - t1)
          expect(filtRes.totalCount).toBe(Math.ceil(videoCount / 20))

          const t2 = performance.now()
          const fullRes = await svc.searchVideos('sunny outdoor park', { limit: 20, minScore: -1 })
          fullEmbedSamples.push(performance.now() - t2)
          expect(fullRes.totalCount).toBe(videoCount)
        }

        h.disable()
        const mem = process.memoryUsage()
        results.push({
          totalKeyframes,
          videoCount,
          coldCacheBuildMs,
          metadataSearchMs: stats(metadataSamples),
          filteredEmbeddingSearchMs: stats(filteredEmbedSamples),
          fullEmbeddingSearchMs: stats(fullEmbedSamples),
          eventLoopDelayMs: {
            p50: Number((h.percentile(50) / 1e6).toFixed(2)),
            p95: Number((h.percentile(95) / 1e6).toFixed(2)),
            max: Number((h.max / 1e6).toFixed(2))
          },
          memoryMB: {
            rss: Number((mem.rss / 1024 ** 2).toFixed(1)),
            heapUsed: Number((mem.heapUsed / 1024 ** 2).toFixed(1))
          }
        })
      } finally {
        catalog.close()
        rmSync(rootDir, { recursive: true, force: true })
      }
    }

    const outPath = process.env.PV_SEARCH_BENCH_OUTPUT
    if (outPath) {
      writeFileSync(outPath, JSON.stringify({ results }, null, 2))
    }
    expect(results.length).toBe(3)
  })
})
