// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { monitorEventLoopDelay, performance } from 'node:perf_hooks'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { CatalogDatabase } from '../../src/main/services/catalog/database'
import {
  SEMANTIC_EMBEDDING_DIMENSIONS,
  SEMANTIC_MODEL_ID
} from '../../src/main/services/semantic/manifest'
import {
  normalizeEmbeddingVector,
  validateAndSerializeEmbeddingVector
} from '../../src/main/services/semantic/vector'
import {
  DEFAULT_LOAD_CHUNK_SIZE,
  VideoKeyframeVectorCache,
  type PackedKeyframeSnapshot
} from '../../src/main/services/video/keyframe-vector-cache'
import { VideoVisualIndexService } from '../../src/main/services/video/video-visual-index-service'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeSeededUnitVector(seed: number, dims = SEMANTIC_EMBEDDING_DIMENSIONS): Float32Array {
  const raw = new Float32Array(dims)
  let x = seed >>> 0 || 1
  for (let i = 0; i < dims; i++) {
    x ^= x << 13
    x ^= x >>> 17
    x ^= x << 5
    raw[i] = ((x >>> 0) / 0xffffffff) * 2 - 1
  }
  return normalizeEmbeddingVector(raw, dims)
}

function makeSha256(seed: number): string {
  return seed.toString(16).padStart(64, '0').slice(0, 64)
}

function seedSyntheticKeyframes(
  db: DatabaseSync,
  sourceId: number,
  totalKeyframes: number,
  keyframesPerVideo = 6,
  options: { corruptIndices?: ReadonlySet<number>; startVideoIdx?: number } = {}
): {
  videoIds: number[]
  allowedMeta: Map<number, { content_sha256: string | null }>
} {
  const dims = SEMANTIC_EMBEDDING_DIMENSIONS
  const now = 1_700_000_000_000
  const numVideos = Math.ceil(totalKeyframes / keyframesPerVideo)
  const startVideoIdx = options.startVideoIdx ?? 0
  const videoIds: number[] = []
  const allowedMeta = new Map<number, { content_sha256: string | null }>()

  // Pre-build a pool of 64 normalized unit vectors so seeding 30k keyframes is fast
  // while keeping diverse embeddings across frames.
  const poolSize = 64
  const blobPool: Uint8Array[] = []
  for (let p = 0; p < poolSize; p++) {
    blobPool.push(validateAndSerializeEmbeddingVector(makeSeededUnitVector(p + 101, dims), dims))
  }
  const corruptBlob = Buffer.alloc(dims * 4) // zero-norm invalid vector

  const insFl = db.prepare(
    `INSERT INTO file_locations (
      source_id, original_path, normalized_path, file_name, extension, category,
      media_kind, created_at_ms, updated_at_ms
    ) VALUES (?, ?, ?, ?, '.mp4', 'photo', 'video', ?, ?)
    RETURNING id;`
  )
  const insObs = db.prepare(
    `INSERT INTO discovery_observations (
      file_location_id, byte_size, filesystem_birthtime_ms, filesystem_mtime_ms,
      inferred_capture_time_ms, observed_at_ms, last_seen_at_ms, is_current
    ) VALUES (?, ?, ?, ?, NULL, ?, ?, 1)
    RETURNING id;`
  )
  const insHash = db.prepare(
    `INSERT INTO hash_observations (
      file_location_id, discovery_observation_id, sha256, observed_byte_size,
      observed_mtime_ms, hashed_at_ms, is_active
    ) VALUES (?, ?, ?, ?, ?, ?, 1);`
  )
  const insKf = db.prepare(
    `INSERT INTO video_keyframes (
      file_location_id, content_sha256, frame_index, timestamp_ms,
      embedding_dimensions, embedding_blob, model_id, created_at_ms, is_current
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1);`
  )

  let inserted = 0
  db.exec('BEGIN TRANSACTION;')
  try {
    for (let v = 0; v < numVideos && inserted < totalKeyframes; v++) {
      const idx = startVideoIdx + v
      const sha = makeSha256(idx + 1)
      const fileName = `video_${idx}.mp4`
      const origPath = `C:\\media\\${fileName}`
      const fl = insFl.get(
        sourceId,
        origPath,
        origPath.toLowerCase(),
        fileName,
        now + idx,
        now + idx
      ) as {
        id: number
      }
      const obs = insObs.get(fl.id, 10_000 + idx, now + idx, now + idx, now + idx, now + idx) as {
        id: number
      }
      insHash.run(fl.id, obs.id, sha, 10_000 + idx, now + idx, now + idx)
      videoIds.push(fl.id)
      allowedMeta.set(fl.id, { content_sha256: sha })

      const framesForVideo = Math.min(keyframesPerVideo, totalKeyframes - inserted)
      for (let f = 0; f < framesForVideo; f++) {
        const isCorrupt = options.corruptIndices?.has(inserted) ?? false
        const blob = isCorrupt ? corruptBlob : blobPool[(idx * 7 + f * 13) % poolSize]!
        insKf.run(fl.id, sha, f, f * 2500, dims, blob, SEMANTIC_MODEL_ID, now + inserted)
        inserted += 1
      }
    }
    db.exec('COMMIT;')
  } catch (err) {
    db.exec('ROLLBACK;')
    throw err
  }

  return { videoIds, allowedMeta }
}

function assertSnapshotsByteExact(
  expected: PackedKeyframeSnapshot,
  actual: PackedKeyframeSnapshot
): void {
  expect(actual.modelId).toBe(expected.modelId)
  expect(actual.dimensions).toBe(expected.dimensions)
  expect(actual.count).toBe(expected.count)
  expect(actual.uniqueVideoCount).toBe(expected.uniqueVideoCount)
  expect(actual.dbRowCount).toBe(expected.dbRowCount)
  expect(actual.dbMaxId).toBe(expected.dbMaxId)
  expect(actual.estimatedBytes).toBe(expected.estimatedBytes)

  // Byte-for-byte / float-exact vectors & parallel typed arrays
  expect(
    Buffer.from(actual.vectors.buffer, actual.vectors.byteOffset, actual.vectors.byteLength).equals(
      Buffer.from(expected.vectors.buffer, expected.vectors.byteOffset, expected.vectors.byteLength)
    )
  ).toBe(true)
  expect(
    Buffer.from(
      actual.fileLocationIds.buffer,
      actual.fileLocationIds.byteOffset,
      actual.fileLocationIds.byteLength
    ).equals(
      Buffer.from(
        expected.fileLocationIds.buffer,
        expected.fileLocationIds.byteOffset,
        expected.fileLocationIds.byteLength
      )
    )
  ).toBe(true)
  expect(
    Buffer.from(
      actual.timestampsMs.buffer,
      actual.timestampsMs.byteOffset,
      actual.timestampsMs.byteLength
    ).equals(
      Buffer.from(
        expected.timestampsMs.buffer,
        expected.timestampsMs.byteOffset,
        expected.timestampsMs.byteLength
      )
    )
  ).toBe(true)
  expect(
    Buffer.from(
      actual.sha256Ids.buffer,
      actual.sha256Ids.byteOffset,
      actual.sha256Ids.byteLength
    ).equals(
      Buffer.from(
        expected.sha256Ids.buffer,
        expected.sha256Ids.byteOffset,
        expected.sha256Ids.byteLength
      )
    )
  ).toBe(true)
  expect(actual.sha256Table).toEqual(expected.sha256Table)

  expect(actual.slicesByLocation.size).toBe(expected.slicesByLocation.size)
  for (const [locId, expSlice] of expected.slicesByLocation.entries()) {
    expect(actual.slicesByLocation.get(locId)).toEqual(expSlice)
  }
}

async function measureEventLoop<T>(fn: () => Promise<T>): Promise<{
  result: T
  elapsedMs: number
  p50Ms: number
  p95Ms: number
  maxMs: number
}> {
  const h = monitorEventLoopDelay({ resolution: 1 })
  // Yield once before starting so baseline ticks don't skew measurement
  await new Promise<void>((resolve) => setImmediate(resolve))
  h.enable()
  const t0 = performance.now()
  const result = await fn()
  const elapsedMs = performance.now() - t0
  // Let histogram record final tick
  await new Promise<void>((resolve) => setImmediate(resolve))
  h.disable()
  return {
    result,
    elapsedMs,
    p50Ms: h.percentile(50) / 1e6,
    p95Ms: h.percentile(95) / 1e6,
    maxMs: h.max / 1e6
  }
}

function measureSyncEventLoop<T>(fn: () => T): {
  result: T
  elapsedMs: number
} {
  const t0 = performance.now()
  const result = fn()
  const elapsedMs = performance.now() - t0
  return { result, elapsedMs }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore temp cleanup errors on Windows
    }
  }
})

describe('VideoKeyframeVectorCache async chunked loading (Batch 5 Section 3C)', () => {
  it.each([3_000, 15_000, 30_000])(
    'matches sync getSnapshot byte-for-byte, preserves ranking, and lowers event-loop stall at %i keyframes',
    async (count) => {
      const dir = makeTempDir(`pv-b5-kf-${count}-`)
      const catalog = CatalogDatabase.open({ catalogPath: join(dir, 'catalog.db') })
      try {
        const db = catalog.getRawDb()
        const src = catalog.registerSource('C:\\media')
        // Inject corrupt blobs right on chunk boundaries to ensure keyset cursor still advances
        const corruptIndices = new Set<number>([
          0,
          DEFAULT_LOAD_CHUNK_SIZE - 1,
          DEFAULT_LOAD_CHUNK_SIZE
        ])
        const { videoIds, allowedMeta } = seedSyntheticKeyframes(db, src.id, count, 6, {
          corruptIndices
        })

        const syncCache = new VideoKeyframeVectorCache()
        const syncMeasure = measureSyncEventLoop(() => syncCache.getSnapshot(db, SEMANTIC_MODEL_ID))
        expect(syncMeasure.result).not.toBeNull()
        const syncSnap = syncMeasure.result!
        expect(syncSnap.count).toBe(count - corruptIndices.size)

        const asyncCache = new VideoKeyframeVectorCache()
        let yieldCount = 0
        const coldMeasure = await measureEventLoop(() =>
          asyncCache.getSnapshotAsync(db, SEMANTIC_MODEL_ID, {
            chunkSize: DEFAULT_LOAD_CHUNK_SIZE,
            yieldFn: async () => {
              yieldCount += 1
              await new Promise<void>((resolve) => setImmediate(resolve))
            }
          })
        )
        expect(coldMeasure.result).not.toBeNull()
        const asyncSnap = coldMeasure.result!

        // Exact byte-for-byte parity across vectors, IDs, metadata, slices, byte estimate
        assertSnapshotsByteExact(syncSnap, asyncSnap)
        expect(yieldCount).toBeGreaterThanOrEqual(Math.floor(count / DEFAULT_LOAD_CHUNK_SIZE))

        // Warm fast path must return immediately with ZERO chunking and ZERO yields
        const yieldsBeforeWarm = yieldCount
        const warmMeasure = await measureEventLoop(() =>
          asyncCache.getSnapshotAsync(db, SEMANTIC_MODEL_ID, {
            chunkSize: DEFAULT_LOAD_CHUNK_SIZE,
            yieldFn: async () => {
              yieldCount += 1
              await new Promise<void>((resolve) => setImmediate(resolve))
            }
          })
        )
        expect(warmMeasure.result).toBe(asyncSnap)
        expect(yieldCount).toBe(yieldsBeforeWarm)
        expect(asyncCache.getStats().hitCount).toBe(1)

        // Exact ranking parity via scanCandidates
        const queryVec = makeSeededUnitVector(105)
        const syncScan = await syncCache.scanCandidates(
          db,
          SEMANTIC_MODEL_ID,
          queryVec,
          videoIds,
          allowedMeta,
          -1.0
        )
        const asyncScan = await asyncCache.scanCandidates(
          db,
          SEMANTIC_MODEL_ID,
          queryVec,
          videoIds,
          allowedMeta,
          -1.0
        )
        expect(syncScan).not.toBeNull()
        expect(asyncScan).not.toBeNull()
        expect(asyncScan!.bestByVideo.size).toBe(syncScan!.bestByVideo.size)
        for (const [locId, exp] of syncScan!.bestByVideo.entries()) {
          const act = asyncScan!.bestByVideo.get(locId)
          expect(act).toBeDefined()
          expect(act!.timestampMs).toBe(exp.timestampMs)
          expect(act!.score).toBe(exp.score)
        }

        // Report latency & event-loop delay telemetry for acceptance log
        console.info(
          `[perf ${count} keyframes] syncCold=${syncMeasure.elapsedMs.toFixed(1)}ms | ` +
            `asyncCold=${coldMeasure.elapsedMs.toFixed(1)}ms (yields=${yieldsBeforeWarm}, ` +
            `elDelay p50=${coldMeasure.p50Ms.toFixed(2)}ms p95=${coldMeasure.p95Ms.toFixed(2)}ms max=${coldMeasure.maxMs.toFixed(2)}ms) | ` +
            `warm=${warmMeasure.elapsedMs.toFixed(2)}ms`
        )

        // At 30k keyframes, verify async chunked load stays dramatically below a 251ms sync stall
        if (count >= 30_000) {
          expect(coldMeasure.maxMs).toBeLessThan(120)
        }
      } finally {
        catalog.close()
      }
    },
    60_000
  )

  it('coalesces concurrent cold callers into a single chunked scan (single-flight)', async () => {
    const dir = makeTempDir('pv-b5-kf-sf-')
    const catalog = CatalogDatabase.open({ catalogPath: join(dir, 'catalog.db') })
    try {
      const db = catalog.getRawDb()
      const src = catalog.registerSource('C:\\media')
      seedSyntheticKeyframes(db, src.id, 1_200, 6)

      const cache = new VideoKeyframeVectorCache()
      let yieldCount = 0
      const yieldFn = async () => {
        yieldCount += 1
        await new Promise<void>((resolve) => setImmediate(resolve))
      }

      const [a, b, c] = await Promise.all([
        cache.getSnapshotAsync(db, SEMANTIC_MODEL_ID, { chunkSize: 300, yieldFn }),
        cache.getSnapshotAsync(db, SEMANTIC_MODEL_ID, { chunkSize: 300, yieldFn }),
        cache.getSnapshotAsync(db, SEMANTIC_MODEL_ID, { chunkSize: 300, yieldFn })
      ])

      expect(a).not.toBeNull()
      expect(b).toBe(a)
      expect(c).toBe(a)
      expect(a!.count).toBe(1_200)
      expect(cache.getStats().loadCount).toBe(1)
      expect(yieldCount).toBeGreaterThanOrEqual(3)
    } finally {
      catalog.close()
    }
  })

  it('isolates per-caller AbortSignal so aborting Caller A never poisons Caller B', async () => {
    const dir = makeTempDir('pv-b5-kf-abort-iso-')
    const catalog = CatalogDatabase.open({ catalogPath: join(dir, 'catalog.db') })
    try {
      const db = catalog.getRawDb()
      const src = catalog.registerSource('C:\\media')
      seedSyntheticKeyframes(db, src.id, 1_000, 5)

      const cache = new VideoKeyframeVectorCache()
      const acA = new AbortController()
      const acB = new AbortController()
      let yields = 0

      const pA = cache.getSnapshotAsync(db, SEMANTIC_MODEL_ID, {
        signal: acA.signal,
        chunkSize: 200,
        yieldFn: async () => {
          yields += 1
          if (yields === 1) {
            acA.abort()
          }
          await new Promise<void>((resolve) => setImmediate(resolve))
        }
      })
      const pB = cache.getSnapshotAsync(db, SEMANTIC_MODEL_ID, {
        signal: acB.signal,
        chunkSize: 200
      })

      await expect(pA).rejects.toMatchObject({ name: 'AbortError' })
      const snapB = await pB
      expect(snapB).not.toBeNull()
      expect(snapB!.count).toBe(1_000)
      expect(cache.getStats().loadCount).toBe(1)
      expect(cache.getStats().cachedModels).toBe(1)
    } finally {
      catalog.close()
    }
  })

  it('aborts the underlying scan promptly without mutating the cache when all callers abort', async () => {
    const dir = makeTempDir('pv-b5-kf-abort-all-')
    const catalog = CatalogDatabase.open({ catalogPath: join(dir, 'catalog.db') })
    try {
      const db = catalog.getRawDb()
      const src = catalog.registerSource('C:\\media')
      seedSyntheticKeyframes(db, src.id, 2_000, 5)

      const cache = new VideoKeyframeVectorCache()
      const acA = new AbortController()
      const acB = new AbortController()
      let yields = 0

      const pA = cache.getSnapshotAsync(db, SEMANTIC_MODEL_ID, {
        signal: acA.signal,
        chunkSize: 200,
        yieldFn: async () => {
          yields += 1
          if (yields === 2) {
            acA.abort()
            acB.abort()
          }
          await new Promise<void>((resolve) => setImmediate(resolve))
        }
      })
      const pB = cache.getSnapshotAsync(db, SEMANTIC_MODEL_ID, {
        signal: acB.signal,
        chunkSize: 200
      })

      await expect(pA).rejects.toMatchObject({ name: 'AbortError' })
      await expect(pB).rejects.toMatchObject({ name: 'AbortError' })

      // Give event loop a couple turns to confirm no trailing chunks ran
      await new Promise<void>((resolve) => setImmediate(resolve))
      await new Promise<void>((resolve) => setImmediate(resolve))

      expect(yields).toBe(2)
      expect(cache.getStats().cachedModels).toBe(0)
      expect(cache.getStats().totalKeyframes).toBe(0)

      // Subsequent fresh caller succeeds normally (no poisoned single-flight entry)
      const recovered = await cache.getSnapshotAsync(db, SEMANTIC_MODEL_ID, { chunkSize: 500 })
      expect(recovered).not.toBeNull()
      expect(recovered!.count).toBe(2_000)
    } finally {
      catalog.close()
    }
  })

  it('discards stale candidate on concurrent write mid-load and retries to include fresh rows', async () => {
    const dir = makeTempDir('pv-b5-kf-write-mid-')
    const catalog = CatalogDatabase.open({ catalogPath: join(dir, 'catalog.db') })
    try {
      const db = catalog.getRawDb()
      const src = catalog.registerSource('C:\\media')
      seedSyntheticKeyframes(db, src.id, 600, 6, { startVideoIdx: 0 })

      const cache = new VideoKeyframeVectorCache()
      let injected = false

      const snap = await cache.getSnapshotAsync(db, SEMANTIC_MODEL_ID, {
        chunkSize: 200,
        yieldFn: async () => {
          if (!injected) {
            injected = true
            // Insert 12 fresh keyframes mid-load on the same connection
            seedSyntheticKeyframes(db, src.id, 12, 6, { startVideoIdx: 1000 })
          }
          await new Promise<void>((resolve) => setImmediate(resolve))
        }
      })

      expect(injected).toBe(true)
      expect(snap).not.toBeNull()
      expect(snap!.count).toBe(612)
      expect(cache.getStats().loadCount).toBe(2)

      // Next call hits warm cache with fresh 612-row snapshot
      const warm = await cache.getSnapshotAsync(db, SEMANTIC_MODEL_ID)
      expect(warm).toBe(snap)
      expect(warm!.count).toBe(612)
    } finally {
      catalog.close()
    }
  })

  it('fails cleanly when database is closed mid-load without poisoning single-flight state', async () => {
    const dir = makeTempDir('pv-b5-kf-db-close-')
    const dbPath = join(dir, 'catalog.db')
    const catalog = CatalogDatabase.open({ catalogPath: dbPath })
    const db = catalog.getRawDb()
    const src = catalog.registerSource('C:\\media')
    seedSyntheticKeyframes(db, src.id, 600, 6)

    const cache = new VideoKeyframeVectorCache()
    let closed = false

    await expect(
      cache.getSnapshotAsync(db, SEMANTIC_MODEL_ID, {
        chunkSize: 200,
        yieldFn: async () => {
          if (!closed) {
            closed = true
            catalog.close()
          }
          await new Promise<void>((resolve) => setImmediate(resolve))
        }
      })
    ).rejects.toThrow()

    expect(cache.getStats().cachedModels).toBe(0)

    // Reopening a new connection works cleanly with the same cache instance
    const reopened = CatalogDatabase.open({ catalogPath: dbPath })
    try {
      const snap = await cache.getSnapshotAsync(reopened.getRawDb(), SEMANTIC_MODEL_ID)
      expect(snap).not.toBeNull()
      expect(snap!.count).toBe(600)
    } finally {
      reopened.close()
    }
  })

  it('leaves accurate searchable state after interrupted indexing', async () => {
    const dir = makeTempDir('pv-b5-kf-interrupted-')
    const catalog = CatalogDatabase.open({ catalogPath: join(dir, 'catalog.db') })
    try {
      const db = catalog.getRawDb()
      const src = catalog.registerSource('C:\\media')

      const targetVec = makeSeededUnitVector(42)
      const otherVec = makeSeededUnitVector(999)
      const targetBlob = validateAndSerializeEmbeddingVector(
        targetVec,
        SEMANTIC_EMBEDDING_DIMENSIONS
      )
      const otherBlob = validateAndSerializeEmbeddingVector(otherVec, SEMANTIC_EMBEDDING_DIMENSIONS)

      // Seed 2 videos already indexed before interruption
      const seeded = seedSyntheticKeyframes(db, src.id, 12, 6)
      // Update first video's frame 0 to match targetVec, invalidate cache
      db.prepare(
        `UPDATE video_keyframes SET embedding_blob = ? WHERE file_location_id = ? AND frame_index = 0`
      ).run(targetBlob, seeded.videoIds[0]!)

      // Simulate a 3rd video whose indexing transaction was rolled back mid-write
      const third = seedSyntheticKeyframes(db, src.id, 0, 6, { startVideoIdx: 500 })
      const now = 1_700_000_010_000
      const fl3 = db
        .prepare(
          `INSERT INTO file_locations (
            source_id, original_path, normalized_path, file_name, extension, category,
            media_kind, created_at_ms, updated_at_ms
          ) VALUES (?, ?, ?, ?, '.mp4', 'photo', 'video', ?, ?) RETURNING id;`
        )
        .get(
          src.id,
          'C:\\media\\video_interrupted.mp4',
          'c:\\media\\video_interrupted.mp4',
          'video_interrupted.mp4',
          now,
          now
        ) as {
        id: number
      }
      const obs3 = db
        .prepare(
          `INSERT INTO discovery_observations (
            file_location_id, byte_size, filesystem_birthtime_ms, filesystem_mtime_ms,
            inferred_capture_time_ms, observed_at_ms, last_seen_at_ms, is_current
          ) VALUES (?, 5000, ?, ?, NULL, ?, ?, 1) RETURNING id;`
        )
        .get(fl3.id, now, now, now, now) as { id: number }
      const sha3 = makeSha256(5001)
      db.prepare(
        `INSERT INTO hash_observations (
          file_location_id, discovery_observation_id, sha256, observed_byte_size,
          observed_mtime_ms, hashed_at_ms, is_active
        ) VALUES (?, ?, ?, 5000, ?, ?, 1);`
      ).run(fl3.id, obs3.id, sha3, now, now)

      db.exec('BEGIN IMMEDIATE;')
      db.prepare(
        `INSERT INTO video_keyframes (
          file_location_id, content_sha256, frame_index, timestamp_ms,
          embedding_dimensions, embedding_blob, model_id, created_at_ms, is_current
        ) VALUES (?, ?, 0, 1000, ?, ?, ?, ?, 1)`
      ).run(fl3.id, sha3, SEMANTIC_EMBEDDING_DIMENSIONS, otherBlob, SEMANTIC_MODEL_ID, now)
      db.exec('ROLLBACK;')
      expect(third.videoIds.length).toBe(0)

      const service = new VideoVisualIndexService({
        catalog,
        userDataDir: dir,
        getModelInstallDir: () => dir,
        embedText: async () => targetVec
      })
      service.invalidateKeyframeCache()

      const res = await service.searchVideos('test scene', { limit: 10 })
      expect(res.modelReady).toBe(true)
      expect(res.cancelled).toBeFalsy()
      expect(res.matches.length).toBeGreaterThanOrEqual(1)
      expect(res.matches[0]!.fileLocationId).toBe(seeded.videoIds[0])
      expect(res.matches.some((m) => m.fileLocationId === fl3.id)).toBe(false)
      expect(service.getKeyframeCacheStats().totalKeyframes).toBe(12)
    } finally {
      catalog.close()
    }
  })

  it('throws a retryable error on MAX_ASYNC_LOAD_RETRIES exhaustion instead of returning an inconsistent snapshot', async () => {
    const dir = makeTempDir('pv-b5-kf-exhaust-')
    const catalog = CatalogDatabase.open({ catalogPath: join(dir, 'catalog.db') })
    try {
      const db = catalog.getRawDb()
      const src = catalog.registerSource('C:\\media')
      seedSyntheticKeyframes(db, src.id, 300, 6, { startVideoIdx: 0 })

      const cache = new VideoKeyframeVectorCache()
      let nextIdx = 1000
      let yields = 0

      await expect(
        cache.getSnapshotAsync(db, SEMANTIC_MODEL_ID, {
          chunkSize: 100,
          yieldFn: async () => {
            yields += 1
            // Mutate DB on every attempt's first yield so no snapshot can stabilize
            seedSyntheticKeyframes(db, src.id, 6, 6, { startVideoIdx: nextIdx })
            nextIdx += 10
            await new Promise<void>((resolve) => setImmediate(resolve))
          }
        })
      ).rejects.toThrow(/could not stabilize during concurrent updates/i)

      expect(yields).toBeGreaterThanOrEqual(3)
      expect(cache.getStats().cachedModels).toBe(0)
      expect(cache.getStats().totalKeyframes).toBe(0)

      // Once concurrent mutations stop, a fresh load succeeds cleanly
      const recovered = await cache.getSnapshotAsync(db, SEMANTIC_MODEL_ID, { chunkSize: 200 })
      expect(recovered).not.toBeNull()
      expect(recovered!.count).toBeGreaterThan(300)
    } finally {
      catalog.close()
    }
  })

  it('aborts superseded in-flight loads promptly when invalidate(modelId, db) is called', async () => {
    const dir = makeTempDir('pv-b5-kf-inv-abort-')
    const catalog = CatalogDatabase.open({ catalogPath: join(dir, 'catalog.db') })
    try {
      const db = catalog.getRawDb()
      const src = catalog.registerSource('C:\\media')
      seedSyntheticKeyframes(db, src.id, 1_000, 5)

      const cache = new VideoKeyframeVectorCache()
      let yields = 0

      const supersededPromise = cache.getSnapshotAsync(db, SEMANTIC_MODEL_ID, {
        chunkSize: 100,
        yieldFn: async () => {
          yields += 1
          if (yields === 1) {
            cache.invalidate(SEMANTIC_MODEL_ID, db)
          }
          await new Promise<void>((resolve) => setImmediate(resolve))
        }
      })

      await expect(supersededPromise).rejects.toMatchObject({ name: 'AbortError' })
      // Must abort immediately after the invalidating yield instead of reading all 10 chunks
      expect(yields).toBe(1)
      expect(cache.getStats().cachedModels).toBe(0)

      // Fresh load after invalidation succeeds normally
      const fresh = await cache.getSnapshotAsync(db, SEMANTIC_MODEL_ID, { chunkSize: 500 })
      expect(fresh).not.toBeNull()
      expect(fresh!.count).toBe(1_000)
    } finally {
      catalog.close()
    }
  })
})
