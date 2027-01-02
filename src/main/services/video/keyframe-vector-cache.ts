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
export const DEFAULT_LOAD_CHUNK_SIZE = 2048
const MAX_ASYNC_LOAD_RETRIES = 2
const YIELD_INTERVAL_KEYFRAMES = 512

const defaultYield = (): Promise<void> => new Promise<void>((resolve) => setImmediate(resolve))

export interface LocationSlice {
  readonly start: number
  readonly end: number
}

export interface PackedKeyframeSnapshot {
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

export interface KeyframeSnapshotLoadOptions {
  readonly signal?: AbortSignal
  readonly chunkSize?: number
  readonly yieldFn?: () => Promise<void>
}

interface SnapshotMeta {
  readonly dataVersion: number
  readonly dbRowCount: number
  readonly dbMaxId: number
  readonly localMutationSeq: number
  readonly modelMutationSeq: number
  readonly externalMutationSeq: number
}

interface InFlightLoad {
  readonly controller: AbortController
  promise: Promise<PackedKeyframeSnapshot | null>
  readonly waiters: Set<symbol>
  readonly startLocalMutationSeq: number
  readonly startModelMutationSeq: number
  readonly startExternalMutationSeq: number
  invalidationCount: number
  settled: boolean
}

interface KeyframeRow {
  id: number
  file_location_id: number
  content_sha256: string
  timestamp_ms: number
  embedding_blob: Uint8Array
}

interface NormalizedLoadOptions {
  readonly signal?: AbortSignal
  readonly chunkSize: number
  readonly yieldFn: () => Promise<void>
}

function createAbortError(message = 'Keyframe cache load aborted'): Error {
  const err = new Error(message)
  err.name = 'AbortError'
  return err
}

function isAbortError(err: unknown): boolean {
  return (
    (err instanceof Error && err.name === 'AbortError') ||
    (typeof err === 'object' &&
      err !== null &&
      'name' in err &&
      (err as { name: unknown }).name === 'AbortError')
  )
}

function normalizeLoadOptions(
  optionsOrSignal?: AbortSignal | KeyframeSnapshotLoadOptions
): NormalizedLoadOptions {
  if (optionsOrSignal === undefined) {
    return { chunkSize: DEFAULT_LOAD_CHUNK_SIZE, yieldFn: defaultYield }
  }
  if (
    typeof optionsOrSignal === 'object' &&
    optionsOrSignal !== null &&
    'aborted' in optionsOrSignal &&
    typeof (optionsOrSignal as AbortSignal).addEventListener === 'function'
  ) {
    return {
      signal: optionsOrSignal as AbortSignal,
      chunkSize: DEFAULT_LOAD_CHUNK_SIZE,
      yieldFn: defaultYield
    }
  }
  const opts = optionsOrSignal as KeyframeSnapshotLoadOptions
  const chunkSize =
    opts.chunkSize !== undefined && Number.isFinite(opts.chunkSize) && opts.chunkSize >= 1
      ? Math.floor(opts.chunkSize)
      : DEFAULT_LOAD_CHUNK_SIZE
  return {
    signal: opts.signal,
    chunkSize,
    yieldFn: opts.yieldFn ?? defaultYield
  }
}

class SnapshotBuilder {
  private readonly modelId: string
  private readonly dims: number
  private readonly maxRows: number
  private readonly vectors: Float32Array
  private readonly fileLocationIds: Int32Array
  private readonly timestampsMs: Float64Array
  private readonly sha256Ids: Int32Array
  private readonly sha256Table: string[] = []
  private readonly sha256ToId = new Map<string, number>()
  private readonly slicesByLocation = new Map<number, { start: number; end: number }>()
  private prevLocId = -1
  private prevSlice: { start: number; end: number } | null = null
  public count = 0

  public constructor(modelId: string, dims: number, dbRowCount: number) {
    this.modelId = modelId
    this.dims = dims
    this.maxRows = dbRowCount
    this.vectors = new Float32Array(dbRowCount * dims)
    this.fileLocationIds = new Int32Array(dbRowCount)
    this.timestampsMs = new Float64Array(dbRowCount)
    this.sha256Ids = new Int32Array(dbRowCount)
  }

  public tryAppend(row: Omit<KeyframeRow, 'id'>): boolean {
    if (this.count >= this.maxRows) {
      return false
    }
    const vec = tryViewAlignedEmbeddingVector(row.embedding_blob, this.dims)
    if (!vec || !isValidUnitEmbeddingVector(vec, this.dims)) {
      return true
    }

    const idx = this.count
    this.vectors.set(vec, idx * this.dims)
    const locId = row.file_location_id
    this.fileLocationIds[idx] = locId
    this.timestampsMs[idx] = row.timestamp_ms

    let shaId = this.sha256ToId.get(row.content_sha256)
    if (shaId === undefined) {
      shaId = this.sha256Table.length
      this.sha256Table.push(row.content_sha256)
      this.sha256ToId.set(row.content_sha256, shaId)
    }
    this.sha256Ids[idx] = shaId

    if (locId === this.prevLocId && this.prevSlice !== null) {
      this.prevSlice.end = idx + 1
    } else {
      const slice = { start: idx, end: idx + 1 }
      this.slicesByLocation.set(locId, slice)
      this.prevLocId = locId
      this.prevSlice = slice
    }

    this.count = idx + 1
    return true
  }

  public build(meta: SnapshotMeta): PackedKeyframeSnapshot {
    const count = this.count
    const finalVectors =
      count === this.maxRows ? this.vectors : this.vectors.subarray(0, count * this.dims)
    const finalFileIds =
      count === this.maxRows ? this.fileLocationIds : this.fileLocationIds.subarray(0, count)
    const finalTimestamps =
      count === this.maxRows ? this.timestampsMs : this.timestampsMs.subarray(0, count)
    const finalShaIds = count === this.maxRows ? this.sha256Ids : this.sha256Ids.subarray(0, count)
    const estimatedBytes =
      finalVectors.byteLength +
      finalFileIds.byteLength +
      finalTimestamps.byteLength +
      finalShaIds.byteLength +
      estimateSha256TableBytes(this.sha256Table)

    return {
      lruKey: Symbol(this.modelId),
      modelId: this.modelId,
      dimensions: this.dims,
      count,
      estimatedBytes,
      dataVersion: meta.dataVersion,
      dbRowCount: meta.dbRowCount,
      dbMaxId: meta.dbMaxId,
      localMutationSeq: meta.localMutationSeq,
      modelMutationSeq: meta.modelMutationSeq,
      externalMutationSeq: meta.externalMutationSeq,
      vectors: finalVectors,
      fileLocationIds: finalFileIds,
      timestampsMs: finalTimestamps,
      sha256Ids: finalShaIds,
      sha256Table: this.sha256Table,
      slicesByLocation: this.slicesByLocation,
      uniqueVideoCount: this.slicesByLocation.size
    }
  }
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
  private readonly inFlightByDb = new WeakMap<DatabaseSync, Map<string, InFlightLoad>>()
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
      if (dbMap) {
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
      }
      const dbInFlight = this.inFlightByDb.get(db)
      if (dbInFlight) {
        if (modelId !== undefined) {
          const entry = dbInFlight.get(modelId)
          if (entry) {
            entry.invalidationCount += 1
            dbInFlight.delete(modelId)
            entry.controller.abort()
          }
        } else {
          for (const entry of dbInFlight.values()) {
            entry.invalidationCount += 1
            entry.controller.abort()
          }
          dbInFlight.clear()
        }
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

  private assertDbOpen(db: DatabaseSync): void {
    if (typeof db.isOpen === 'boolean' && !db.isOpen) {
      throw new Error('Cannot load video keyframe cache: database is closed')
    }
  }

  private getOrCreateDbMap(db: DatabaseSync): Map<string, PackedKeyframeSnapshot> {
    let dbMap = this.snapshotsByDb.get(db)
    if (!dbMap) {
      dbMap = new Map<string, PackedKeyframeSnapshot>()
      this.snapshotsByDb.set(db, dbMap)
    }
    return dbMap
  }

  private readSnapshotMeta(db: DatabaseSync, modelId: string): SnapshotMeta {
    this.assertDbOpen(db)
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

    return {
      dataVersion,
      dbRowCount: Number(metaRow?.cnt ?? 0),
      dbMaxId: Number(metaRow?.max_id ?? 0),
      localMutationSeq: this.localMutationSeq,
      modelMutationSeq,
      externalMutationSeq
    }
  }

  private metaMatches(a: SnapshotMeta | PackedKeyframeSnapshot, b: SnapshotMeta): boolean {
    return (
      a.dataVersion === b.dataVersion &&
      a.dbRowCount === b.dbRowCount &&
      a.dbMaxId === b.dbMaxId &&
      a.localMutationSeq === b.localMutationSeq &&
      a.modelMutationSeq === b.modelMutationSeq &&
      a.externalMutationSeq === b.externalMutationSeq
    )
  }

  private evictModelSnapshot(dbMap: Map<string, PackedKeyframeSnapshot>, modelId: string): void {
    const existing = dbMap.get(modelId)
    if (existing) {
      this.lruEntries.delete(existing.lruKey)
      dbMap.delete(modelId)
    }
  }

  private touchSnapshot(snap: PackedKeyframeSnapshot): void {
    const lruEntry = this.lruEntries.get(snap.lruKey)
    if (lruEntry) {
      this.lruEntries.delete(snap.lruKey)
      this.lruEntries.set(snap.lruKey, lruEntry)
    }
  }

  private createEmptySnapshot(modelId: string, meta: SnapshotMeta): PackedKeyframeSnapshot {
    return {
      lruKey: Symbol(modelId),
      modelId,
      dimensions: this.dimensions,
      count: 0,
      estimatedBytes: 0,
      dataVersion: meta.dataVersion,
      dbRowCount: 0,
      dbMaxId: meta.dbMaxId,
      localMutationSeq: meta.localMutationSeq,
      modelMutationSeq: meta.modelMutationSeq,
      externalMutationSeq: meta.externalMutationSeq,
      vectors: new Float32Array(0),
      fileLocationIds: new Int32Array(0),
      timestampsMs: new Float64Array(0),
      sha256Ids: new Int32Array(0),
      sha256Table: [],
      slicesByLocation: new Map(),
      uniqueVideoCount: 0
    }
  }

  private commitSnapshot(
    db: DatabaseSync,
    modelId: string,
    snapshot: PackedKeyframeSnapshot
  ): void {
    this.assertDbOpen(db)
    const dbMap = this.getOrCreateDbMap(db)
    this.evictModelSnapshot(dbMap, modelId)
    this.evictToFit(snapshot.count)
    dbMap.set(modelId, snapshot)
    this.lruEntries.set(snapshot.lruKey, {
      dbMapRef: new WeakRef(dbMap),
      snapRef: new WeakRef(snapshot),
      modelId,
      count: snapshot.count,
      estimatedBytes: snapshot.estimatedBytes
    })
  }

  /**
   * Synchronously loads (or returns the cached) packed snapshot for `(db, modelId)`.
   * Retained for backward compatibility with synchronous helpers and tests.
   * Prefer `getSnapshotAsync` on async runtime paths to avoid stalling the event loop.
   */
  public getSnapshot(db: DatabaseSync, modelId: string): PackedKeyframeSnapshot | null {
    const dbMap = this.getOrCreateDbMap(db)
    const meta = this.readSnapshotMeta(db, modelId)
    const existing = dbMap.get(modelId)

    if (meta.dbRowCount > this.maxKeyframes) {
      this.evictModelSnapshot(dbMap, modelId)
      this.fallbackCount += 1
      return null
    }

    if (existing && this.metaMatches(existing, meta)) {
      this.touchSnapshot(existing)
      this.hitCount += 1
      return existing
    }

    this.evictModelSnapshot(dbMap, modelId)
    this.loadCount += 1

    if (meta.dbRowCount === 0) {
      const emptySnap = this.createEmptySnapshot(modelId, meta)
      this.commitSnapshot(db, modelId, emptySnap)
      return emptySnap
    }

    const builder = new SnapshotBuilder(modelId, this.dimensions, meta.dbRowCount)
    const stmt = db.prepare(
      `SELECT vk.file_location_id, vk.content_sha256, vk.timestamp_ms, vk.embedding_blob
       FROM video_keyframes vk
       WHERE vk.is_current = 1 AND vk.model_id = ?
       ORDER BY vk.file_location_id ASC, vk.id ASC`
    )

    for (const row of stmt.iterate(modelId) as Iterable<Omit<KeyframeRow, 'id'>>) {
      if (!builder.tryAppend(row)) {
        break
      }
    }

    const snapshot = builder.build(meta)
    this.commitSnapshot(db, modelId, snapshot)
    return snapshot
  }

  private attachCallerToInFlight(
    db: DatabaseSync,
    modelId: string,
    entry: InFlightLoad,
    signal?: AbortSignal
  ): Promise<PackedKeyframeSnapshot | null> {
    if (signal?.aborted) {
      return Promise.reject(createAbortError())
    }
    const waiterId = Symbol()
    entry.waiters.add(waiterId)

    return new Promise<PackedKeyframeSnapshot | null>((resolve, reject) => {
      let settled = false

      const cleanup = (): void => {
        entry.waiters.delete(waiterId)
        if (signal) {
          signal.removeEventListener('abort', onAbort)
        }
      }

      const onAbort = (): void => {
        if (settled) return
        settled = true
        cleanup()
        if (entry.waiters.size === 0 && !entry.settled) {
          const dbInFlight = this.inFlightByDb.get(db)
          if (dbInFlight && dbInFlight.get(modelId) === entry) {
            dbInFlight.delete(modelId)
          }
          entry.controller.abort()
        }
        reject(createAbortError())
      }

      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true })
      }

      entry.promise.then(
        (snapshot) => {
          if (settled) return
          settled = true
          cleanup()
          resolve(snapshot)
        },
        (err) => {
          if (settled) return
          settled = true
          cleanup()
          reject(err)
        }
      )
    })
  }

  private async runChunkedLoad(
    db: DatabaseSync,
    modelId: string,
    entry: InFlightLoad,
    chunkSize: number,
    yieldFn: () => Promise<void>
  ): Promise<PackedKeyframeSnapshot | null> {
    const internalSignal = entry.controller.signal
    const firstChunkSql = `SELECT vk.id, vk.file_location_id, vk.content_sha256, vk.timestamp_ms, vk.embedding_blob
       FROM video_keyframes vk
       WHERE vk.is_current = 1 AND vk.model_id = ?
       ORDER BY vk.file_location_id ASC, vk.id ASC
       LIMIT ?`
    const nextChunkSql = `SELECT vk.id, vk.file_location_id, vk.content_sha256, vk.timestamp_ms, vk.embedding_blob
       FROM video_keyframes vk
       WHERE vk.is_current = 1 AND vk.model_id = ?
         AND (vk.file_location_id, vk.id) > (?, ?)
       ORDER BY vk.file_location_id ASC, vk.id ASC
       LIMIT ?`

    try {
      for (let attempt = 0; attempt <= MAX_ASYNC_LOAD_RETRIES; attempt++) {
        if (internalSignal.aborted) {
          throw createAbortError()
        }

        const startInvalidations = entry.invalidationCount
        const startMeta = this.readSnapshotMeta(db, modelId)
        const dbMap = this.getOrCreateDbMap(db)

        if (startMeta.dbRowCount > this.maxKeyframes) {
          this.evictModelSnapshot(dbMap, modelId)
          this.fallbackCount += 1
          return null
        }

        if (attempt > 0) {
          const existing = dbMap.get(modelId)
          if (existing && this.metaMatches(existing, startMeta)) {
            this.touchSnapshot(existing)
            this.hitCount += 1
            return existing
          }
        }

        this.loadCount += 1

        if (startMeta.dbRowCount === 0) {
          const emptySnap = this.createEmptySnapshot(modelId, startMeta)
          const afterMeta = this.readSnapshotMeta(db, modelId)
          if (internalSignal.aborted) {
            throw createAbortError()
          }
          if (
            entry.invalidationCount === startInvalidations &&
            this.metaMatches(startMeta, afterMeta)
          ) {
            this.commitSnapshot(db, modelId, emptySnap)
            return emptySnap
          }
          if (attempt === MAX_ASYNC_LOAD_RETRIES) {
            throw new Error('Video keyframe cache could not stabilize during concurrent updates')
          }
          continue
        }

        const builder = new SnapshotBuilder(modelId, this.dimensions, startMeta.dbRowCount)
        let hasCursor = false
        let lastLocId = -1
        let lastId = -1
        let capacityReached = false

        while (true) {
          if (internalSignal.aborted) {
            throw createAbortError()
          }
          this.assertDbOpen(db)

          const rows = hasCursor
            ? (db
                .prepare(nextChunkSql)
                .all(modelId, lastLocId, lastId, chunkSize) as unknown as KeyframeRow[])
            : (db.prepare(firstChunkSql).all(modelId, chunkSize) as unknown as KeyframeRow[])

          if (rows.length === 0) {
            break
          }

          for (let i = 0; i < rows.length; i++) {
            if (!builder.tryAppend(rows[i]!)) {
              capacityReached = true
              break
            }
          }

          const tail = rows[rows.length - 1]!
          lastLocId = tail.file_location_id
          lastId = tail.id
          hasCursor = true

          if (capacityReached || rows.length < chunkSize) {
            break
          }

          // Statement/cursor is already completed before yielding to the event loop
          await yieldFn()
          if (internalSignal.aborted) {
            throw createAbortError()
          }
        }

        const candidate = builder.build(startMeta)
        const afterMeta = this.readSnapshotMeta(db, modelId)
        if (internalSignal.aborted) {
          throw createAbortError()
        }

        const isConsistent =
          !capacityReached &&
          entry.invalidationCount === startInvalidations &&
          this.metaMatches(startMeta, afterMeta)

        if (isConsistent) {
          this.commitSnapshot(db, modelId, candidate)
          return candidate
        }

        if (attempt === MAX_ASYNC_LOAD_RETRIES) {
          throw new Error('Video keyframe cache could not stabilize during concurrent updates')
        }
      }

      throw new Error('Unexpected exhaustion of keyframe cache load retries')
    } finally {
      entry.settled = true
      const dbInFlight = this.inFlightByDb.get(db)
      if (dbInFlight && dbInFlight.get(modelId) === entry) {
        dbInFlight.delete(modelId)
      }
    }
  }

  /**
   * Asynchronously loads (or returns the cached) packed snapshot for `(db, modelId)`
   * using chunked keyset pagination with yields between chunks, single-flight
   * coalescing, per-caller AbortSignal isolation, and pre-commit freshness validation.
   */
  public async getSnapshotAsync(
    db: DatabaseSync,
    modelId: string,
    optionsOrSignal?: AbortSignal | KeyframeSnapshotLoadOptions
  ): Promise<PackedKeyframeSnapshot | null> {
    const opts = normalizeLoadOptions(optionsOrSignal)
    if (opts.signal?.aborted) {
      throw createAbortError()
    }

    const meta = this.readSnapshotMeta(db, modelId)
    const dbMap = this.getOrCreateDbMap(db)
    const existing = dbMap.get(modelId)

    if (meta.dbRowCount > this.maxKeyframes) {
      this.evictModelSnapshot(dbMap, modelId)
      this.fallbackCount += 1
      return null
    }

    if (existing && this.metaMatches(existing, meta)) {
      this.touchSnapshot(existing)
      this.hitCount += 1
      return existing
    }

    this.evictModelSnapshot(dbMap, modelId)

    let dbInFlight = this.inFlightByDb.get(db)
    if (!dbInFlight) {
      dbInFlight = new Map<string, InFlightLoad>()
      this.inFlightByDb.set(db, dbInFlight)
    }

    const currentInFlight = dbInFlight.get(modelId)
    if (
      currentInFlight &&
      !currentInFlight.settled &&
      currentInFlight.invalidationCount === 0 &&
      currentInFlight.startLocalMutationSeq === meta.localMutationSeq &&
      currentInFlight.startModelMutationSeq === meta.modelMutationSeq &&
      currentInFlight.startExternalMutationSeq === meta.externalMutationSeq
    ) {
      return this.attachCallerToInFlight(db, modelId, currentInFlight, opts.signal)
    }

    const entry: InFlightLoad = {
      controller: new AbortController(),
      promise: Promise.resolve(null),
      waiters: new Set(),
      startLocalMutationSeq: meta.localMutationSeq,
      startModelMutationSeq: meta.modelMutationSeq,
      startExternalMutationSeq: meta.externalMutationSeq,
      invalidationCount: 0,
      settled: false
    }
    dbInFlight.set(modelId, entry)

    entry.promise = this.runChunkedLoad(db, modelId, entry, opts.chunkSize, opts.yieldFn)
    return this.attachCallerToInFlight(db, modelId, entry, opts.signal)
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
    let snap: PackedKeyframeSnapshot | null
    try {
      snap = await this.getSnapshotAsync(db, modelId, { signal })
    } catch (err) {
      if (isAbortError(err) && signal?.aborted) {
        return { cancelled: true, bestByVideo: new Map(), cacheHit: true }
      }
      throw err
    }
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
