/**
 * Personal Vault — Packed Video Keyframe Vector Cache (Batch 4, Part D)
 *
 * Keeps current video keyframe embeddings for a given `(db, modelId)` pair
 * packed into a single contiguous `Float32Array` (`N * dimensions`) with
 * parallel typed arrays (`fileLocationIds`, `timestampsMs`, `sha256Ids`) and
 * an interned SHA-256 string table, plus a per-`fileLocationId` slice map for
 * O(candidates) selective scans.
 *
 * Freshness & Same-Connection Mutation Safety:
 * - Keyed by `WeakMap<DatabaseSync, Map<string, PackedKeyframeSnapshot>>` so
 *   separate database connections can never collide on `data_version`, row
 *   count, or `MAX(id)`, and closed/GC'd connections release memory cleanly.
 * - SQLite `PRAGMA data_version` only increments for writes from *other*
 *   connections. Same-connection inserts/deletes change `COUNT(*)` / `MAX(id)`
 *   and are caught automatically.
 * - In-place same-connection `UPDATE`s that leave `COUNT(*)` and `MAX(id)`
 *   unchanged (e.g., updating `timestamp_ms`, `embedding_blob`, or
 *   `content_sha256`) do NOT change `data_version`. Callers performing
 *   in-place same-connection mutations MUST call `invalidate(modelId?)` or
 *   `bumpMutationSeq()` (or supply `getMutationSeq`).
 * - Callers MUST still verify `meta.content_sha256 === rowSha256` per keyframe
 *   (enforced inside `scanCandidates`).
 * - Validates every embedding blob once at load time (skipping corrupt blobs
 *   without throwing) so warm scans perform zero allocations and zero redundant
 *   L2-norm checks.
 * - Global LRU cap across all `(db, modelId)` snapshots
 *   (`MAX_CACHED_KEYFRAMES = 100_000`, ~200 MB at 512-d float32). When a single
 *   model exceeds the cap, `scanCandidates` returns `null` so the caller
 *   transparently falls back to a chunked SQLite scan.
 */

import type { DatabaseSync } from 'node:sqlite'
import { SEMANTIC_EMBEDDING_DIMENSIONS } from '../semantic/manifest'
import {
  fastDotProduct,
  isValidUnitEmbeddingVector,
  tryViewAlignedEmbeddingVector
} from '../semantic/vector'

export const MAX_CACHED_KEYFRAMES = 100_000
const YIELD_INTERVAL_KEYFRAMES = 512

interface LocationSlice {
  readonly start: number
  readonly end: number
}

interface PackedKeyframeSnapshot {
  readonly lruKey: symbol
  readonly modelId: string
  readonly dimensions: number
  readonly count: number
  readonly estimatedBytes: number
  readonly dataVersion: number
  readonly dbRowCount: number
  readonly dbMaxId: number
  readonly localMutationSeq: number
  readonly modelMutationSeq: number
  readonly externalMutationSeq: number
  readonly vectors: Float32Array
  readonly fileLocationIds: Int32Array
  readonly timestampsMs: Float64Array
  readonly sha256Ids: Int32Array
  readonly sha256Table: readonly string[]
  readonly slicesByLocation: ReadonlyMap<number, LocationSlice>
  readonly uniqueVideoCount: number
}

interface LruEntry {
  readonly dbMapRef: WeakRef<Map<string, PackedKeyframeSnapshot>>
  readonly snapRef: WeakRef<PackedKeyframeSnapshot>
  readonly modelId: string
  readonly count: number
  readonly estimatedBytes: number
}

function estimateSha256TableBytes(sha256Table: readonly string[]): number {
  let bytes = 0
  for (let i = 0; i < sha256Table.length; i++) {
    bytes += sha256Table[i]!.length * 2 + 48
  }
  return bytes
}

export interface KeyframeCandidateMeta {
  readonly content_sha256: string | null
}

export interface KeyframeScanResult {
  readonly cancelled: boolean
  readonly bestByVideo: Map<number, { score: number; timestampMs: number }>
  readonly cacheHit: boolean
}

export interface KeyframeCacheStats {
  readonly cachedModels: number
  readonly totalKeyframes: number
  readonly estimatedBytes: number
  readonly loadCount: number
  readonly hitCount: number
  readonly fallbackCount: number
}

export class VideoKeyframeVectorCache {
  private readonly maxKeyframes: number
  private readonly dimensions: number
  private readonly getMutationSeq?: () => number
  private readonly snapshotsByDb = new WeakMap<DatabaseSync, Map<string, PackedKeyframeSnapshot>>()
  private readonly lruEntries = new Map<symbol, LruEntry>()
  private localMutationSeq = 0
  private readonly modelMutationSeqs = new Map<string, number>()
  private loadCount = 0
  private hitCount = 0
  private fallbackCount = 0

  public constructor(options?: {
    readonly maxKeyframes?: number
    readonly dimensions?: number
    readonly getMutationSeq?: () => number
  }) {
    this.maxKeyframes = options?.maxKeyframes ?? MAX_CACHED_KEYFRAMES
    this.dimensions = options?.dimensions ?? SEMANTIC_EMBEDDING_DIMENSIONS
    this.getMutationSeq = options?.getMutationSeq
  }

  public bumpMutationSeq(): number {
    this.localMutationSeq += 1
    return this.localMutationSeq
  }

  public invalidate(modelId?: string, db?: DatabaseSync): void {
    if (db !== undefined) {
      const dbMap = this.snapshotsByDb.get(db)
      if (!dbMap) return
      if (modelId !== undefined) {
        const snap = dbMap.get(modelId)
        if (snap) {
          this.lruEntries.delete(snap.lruKey)
          dbMap.delete(modelId)
        }
      } else {
        for (const snap of dbMap.values()) {
          this.lruEntries.delete(snap.lruKey)
        }
        dbMap.clear()
      }
      return
    }

    if (modelId !== undefined) {
      this.modelMutationSeqs.set(modelId, (this.modelMutationSeqs.get(modelId) ?? 0) + 1)
      for (const [key, entry] of this.lruEntries) {
        if (entry.modelId !== modelId) continue
        const dbMap = entry.dbMapRef.deref()
        const snap = entry.snapRef.deref()
        if (dbMap && snap && dbMap.get(modelId) === snap) {
          dbMap.delete(modelId)
        }
        this.lruEntries.delete(key)
      }
    } else {
      this.localMutationSeq += 1
      for (const [key, entry] of this.lruEntries) {
        const dbMap = entry.dbMapRef.deref()
        const snap = entry.snapRef.deref()
        if (dbMap && snap && dbMap.get(entry.modelId) === snap) {
          dbMap.delete(entry.modelId)
        }
        this.lruEntries.delete(key)
      }
    }
  }

  private pruneLruAndSum(): { totalKeyframes: number; totalBytes: number } {
    let totalKeyframes = 0
    let totalBytes = 0
    for (const [key, entry] of this.lruEntries) {
      const dbMap = entry.dbMapRef.deref()
      const snap = entry.snapRef.deref()
      if (!dbMap || !snap || dbMap.get(entry.modelId) !== snap) {
        this.lruEntries.delete(key)
        continue
      }
      totalKeyframes += entry.count
      totalBytes += entry.estimatedBytes
    }
    return { totalKeyframes, totalBytes }
  }

  private evictToFit(incomingCount: number): void {
    let { totalKeyframes } = this.pruneLruAndSum()
    if (totalKeyframes + incomingCount <= this.maxKeyframes) {
      return
    }
    for (const [key, entry] of this.lruEntries) {
      if (totalKeyframes + incomingCount <= this.maxKeyframes) {
        break
      }
      const dbMap = entry.dbMapRef.deref()
      const snap = entry.snapRef.deref()
      if (dbMap && snap && dbMap.get(entry.modelId) === snap) {
        dbMap.delete(entry.modelId)
      }
      this.lruEntries.delete(key)
      totalKeyframes -= entry.count
    }
  }

  public getStats(): KeyframeCacheStats {
    const { totalKeyframes, totalBytes } = this.pruneLruAndSum()
    return {
      cachedModels: this.lruEntries.size,
      totalKeyframes,
      estimatedBytes: totalBytes,
      loadCount: this.loadCount,
      hitCount: this.hitCount,
      fallbackCount: this.fallbackCount
    }
  }

  private getSnapshot(db: DatabaseSync, modelId: string): PackedKeyframeSnapshot | null {
    let dbMap = this.snapshotsByDb.get(db)
    if (!dbMap) {
      dbMap = new Map<string, PackedKeyframeSnapshot>()
      this.snapshotsByDb.set(db, dbMap)
    }

    const dvRow = db.prepare('PRAGMA data_version;').get() as { data_version?: number } | undefined
    const dataVersion = Number(dvRow?.data_version ?? 0)
    const externalMutationSeq = this.getMutationSeq ? this.getMutationSeq() : 0
    const modelMutationSeq = this.modelMutationSeqs.get(modelId) ?? 0

    const metaRow = db
      .prepare(
        `SELECT COUNT(*) AS cnt, COALESCE(MAX(id), 0) AS max_id
         FROM video_keyframes
         WHERE is_current = 1 AND model_id = ?`
      )
      .get(modelId) as { cnt: number; max_id: number } | undefined

    const dbRowCount = Number(metaRow?.cnt ?? 0)
    const dbMaxId = Number(metaRow?.max_id ?? 0)

    const existing = dbMap.get(modelId)
    if (dbRowCount > this.maxKeyframes) {
      if (existing) {
        this.lruEntries.delete(existing.lruKey)
        dbMap.delete(modelId)
      }
      this.fallbackCount += 1
      return null
    }

    if (
      existing &&
      existing.dataVersion === dataVersion &&
      existing.dbRowCount === dbRowCount &&
      existing.dbMaxId === dbMaxId &&
      existing.localMutationSeq === this.localMutationSeq &&
      existing.modelMutationSeq === modelMutationSeq &&
      existing.externalMutationSeq === externalMutationSeq
    ) {
      const lruEntry = this.lruEntries.get(existing.lruKey)
      if (lruEntry) {
        this.lruEntries.delete(existing.lruKey)
        this.lruEntries.set(existing.lruKey, lruEntry)
      }
      this.hitCount += 1
      return existing
    }

    if (existing) {
      this.lruEntries.delete(existing.lruKey)
      dbMap.delete(modelId)
    }

    this.loadCount += 1
    if (dbRowCount === 0) {
      const emptySnap: PackedKeyframeSnapshot = {
        lruKey: Symbol(modelId),
        modelId,
        dimensions: this.dimensions,
        count: 0,
        estimatedBytes: 0,
        dataVersion,
        dbRowCount: 0,
        dbMaxId,
        localMutationSeq: this.localMutationSeq,
        modelMutationSeq,
        externalMutationSeq,
        vectors: new Float32Array(0),
        fileLocationIds: new Int32Array(0),
        timestampsMs: new Float64Array(0),
        sha256Ids: new Int32Array(0),
        sha256Table: [],
        slicesByLocation: new Map(),
        uniqueVideoCount: 0
      }
      this.evictToFit(0)
      dbMap.set(modelId, emptySnap)
      this.lruEntries.set(emptySnap.lruKey, {
        dbMapRef: new WeakRef(dbMap),
        snapRef: new WeakRef(emptySnap),
        modelId,
        count: 0,
        estimatedBytes: 0
      })
      return emptySnap
    }

    const dims = this.dimensions
    const vectors = new Float32Array(dbRowCount * dims)
    const fileLocationIds = new Int32Array(dbRowCount)
    const timestampsMs = new Float64Array(dbRowCount)
    const sha256Ids = new Int32Array(dbRowCount)
    const sha256Table: string[] = []
    const sha256ToId = new Map<string, number>()
    const slicesByLocation = new Map<number, { start: number; end: number }>()

    const stmt = db.prepare(
      `SELECT vk.file_location_id, vk.content_sha256, vk.timestamp_ms, vk.embedding_blob
       FROM video_keyframes vk
       WHERE vk.is_current = 1 AND vk.model_id = ?
       ORDER BY vk.file_location_id ASC, vk.id ASC`
    )

    let count = 0
    let prevLocId = -1
    let prevSlice: { start: number; end: number } | null = null

    for (const row of stmt.iterate(modelId) as Iterable<{
      file_location_id: number
      content_sha256: string
      timestamp_ms: number
      embedding_blob: Uint8Array
    }>) {
      if (count >= dbRowCount) break
      const vec = tryViewAlignedEmbeddingVector(row.embedding_blob, dims)
      if (!vec || !isValidUnitEmbeddingVector(vec, dims)) {
        continue
      }

      vectors.set(vec, count * dims)
      const locId = row.file_location_id
      fileLocationIds[count] = locId
      timestampsMs[count] = row.timestamp_ms

      let shaId = sha256ToId.get(row.content_sha256)
      if (shaId === undefined) {
        shaId = sha256Table.length
        sha256Table.push(row.content_sha256)
        sha256ToId.set(row.content_sha256, shaId)
      }
      sha256Ids[count] = shaId

      if (locId === prevLocId && prevSlice !== null) {
        prevSlice.end = count + 1
      } else {
        const slice = { start: count, end: count + 1 }
        slicesByLocation.set(locId, slice)
        prevLocId = locId
        prevSlice = slice
      }

      count += 1
    }

    const finalVectors = count === dbRowCount ? vectors : vectors.subarray(0, count * dims)
    const finalFileIds = count === dbRowCount ? fileLocationIds : fileLocationIds.subarray(0, count)
    const finalTimestamps = count === dbRowCount ? timestampsMs : timestampsMs.subarray(0, count)
    const finalShaIds = count === dbRowCount ? sha256Ids : sha256Ids.subarray(0, count)
    const estimatedBytes =
      finalVectors.byteLength +
      finalFileIds.byteLength +
      finalTimestamps.byteLength +
      finalShaIds.byteLength +
      estimateSha256TableBytes(sha256Table)

    const snapshot: PackedKeyframeSnapshot = {
      lruKey: Symbol(modelId),
      modelId,
      dimensions: dims,
      count,
      estimatedBytes,
      dataVersion,
      dbRowCount,
      dbMaxId,
      localMutationSeq: this.localMutationSeq,
      modelMutationSeq,
      externalMutationSeq,
      vectors: finalVectors,
      fileLocationIds: finalFileIds,
      timestampsMs: finalTimestamps,
      sha256Ids: finalShaIds,
      sha256Table,
      slicesByLocation,
      uniqueVideoCount: slicesByLocation.size
    }
    this.evictToFit(count)
    dbMap.set(modelId, snapshot)
    this.lruEntries.set(snapshot.lruKey, {
      dbMapRef: new WeakRef(dbMap),
      snapRef: new WeakRef(snapshot),
      modelId,
      count,
      estimatedBytes
    })
    return snapshot
  }

  /**
   * Scans cached keyframes for `candIds` matching `allowedMeta` SHA-256 hashes.
   * Returns `null` if the model's keyframe count exceeds `maxKeyframes` (caller
   * should transparently fall back to chunked SQLite scan).
   */
  public async scanCandidates(
    db: DatabaseSync,
    modelId: string,
    queryVec: Float32Array,
    candIds: readonly number[],
    allowedMeta: ReadonlyMap<number, KeyframeCandidateMeta>,
    minScore: number,
    signal?: AbortSignal
  ): Promise<KeyframeScanResult | null> {
    if (signal?.aborted) {
      return { cancelled: true, bestByVideo: new Map(), cacheHit: true }
    }
    const snap = this.getSnapshot(db, modelId)
    if (snap === null) {
      return null
    }

    const best = new Map<number, { score: number; timestampMs: number }>()
    if (snap.count === 0 || candIds.length === 0) {
      return { cancelled: false, bestByVideo: best, cacheHit: true }
    }

    const { dimensions, vectors, fileLocationIds, timestampsMs, sha256Ids, sha256Table } = snap
    const useSelectiveSlices = candIds.length * 2 < snap.uniqueVideoCount
    let sinceYield = 0

    if (useSelectiveSlices) {
      for (let c = 0; c < candIds.length; c++) {
        const locId = candIds[c]!
        const slice = snap.slicesByLocation.get(locId)
        if (!slice) continue
        const meta = allowedMeta.get(locId)
        const expectedSha = meta?.content_sha256
        if (!expectedSha) continue

        let bestScore = -Infinity
        let bestTs = 0
        let found = false

        for (let i = slice.start; i < slice.end; i++) {
          sinceYield += 1
          if (sinceYield >= YIELD_INTERVAL_KEYFRAMES) {
            sinceYield = 0
            await new Promise<void>((resolve) => setImmediate(resolve))
            if (signal?.aborted) {
              return { cancelled: true, bestByVideo: best, cacheHit: true }
            }
          }
          if (sha256Table[sha256Ids[i]!] !== expectedSha) continue
          const score = fastDotProduct(queryVec, vectors, i * dimensions)
          if (!Number.isFinite(score) || score < minScore) continue
          if (!found || score > bestScore) {
            bestScore = score
            bestTs = timestampsMs[i]!
            found = true
          }
        }

        if (found) {
          best.set(locId, { score: bestScore, timestampMs: bestTs })
        }
      }
    } else {
      let curLocId = -1
      let curExpectedSha: string | null = null
      let curBestScore = -Infinity
      let curBestTs = 0
      let curHasBest = false

      for (let i = 0; i < snap.count; i++) {
        sinceYield += 1
        if (sinceYield >= YIELD_INTERVAL_KEYFRAMES) {
          sinceYield = 0
          await new Promise<void>((resolve) => setImmediate(resolve))
          if (signal?.aborted) {
            return { cancelled: true, bestByVideo: best, cacheHit: true }
          }
        }

        const locId = fileLocationIds[i]!
        if (locId !== curLocId) {
          if (curHasBest) {
            best.set(curLocId, { score: curBestScore, timestampMs: curBestTs })
          }
          curLocId = locId
          const meta = allowedMeta.get(locId)
          curExpectedSha = meta?.content_sha256 ?? null
          curBestScore = -Infinity
          curBestTs = 0
          curHasBest = false
        }

        if (!curExpectedSha || sha256Table[sha256Ids[i]!] !== curExpectedSha) {
          continue
        }

        const score = fastDotProduct(queryVec, vectors, i * dimensions)
        if (!Number.isFinite(score) || score < minScore) continue
        if (!curHasBest || score > curBestScore) {
          curBestScore = score
          curBestTs = timestampsMs[i]!
          curHasBest = true
        }
      }

      if (curHasBest) {
        best.set(curLocId, { score: curBestScore, timestampMs: curBestTs })
      }
    }

    if (signal?.aborted) {
      return { cancelled: true, bestByVideo: best, cacheHit: true }
    }
    return { cancelled: false, bestByVideo: best, cacheHit: true }
  }
}
