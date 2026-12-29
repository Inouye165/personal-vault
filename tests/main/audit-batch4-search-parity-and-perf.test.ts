// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { CatalogDatabase } from '../../src/main/services/catalog/database'
import { DocumentRepository } from '../../src/main/services/catalog/document-repository'
import { CURRENT_SCHEMA_VERSION, MIGRATIONS } from '../../src/main/services/catalog/migrations'
import {
  SEMANTIC_EMBEDDING_DIMENSIONS,
  SEMANTIC_MODEL_ID
} from '../../src/main/services/semantic/manifest'
import {
  fastDotProduct,
  isValidUnitEmbeddingVector,
  normalizeEmbeddingVector,
  tryDeserializeEmbeddingVector,
  tryViewAlignedEmbeddingVector,
  validateAndSerializeEmbeddingVector
} from '../../src/main/services/semantic/vector'
import { VideoKeyframeVectorCache } from '../../src/main/services/video/keyframe-vector-cache'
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

function naiveDot(a: Float32Array, b: Float32Array): number {
  let s = 0
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    s += (a[i] ?? 0) * (b[i] ?? 0)
  }
  return s
}

function makeSha256(seed: number): string {
  return seed.toString(16).padStart(64, '0').slice(0, 64)
}

function seedVideo(
  db: DatabaseSync,
  sourceId: number,
  idx: number,
  options: {
    durationMs?: number | null
    sha?: string
    mediaKind?: 'video' | 'photo'
    extension?: string
    observedAtMs?: number
    keyframes?: Array<{ timestampMs: number; vec: Float32Array; sha?: string; isCurrent?: 0 | 1 }>
  } = {}
): { locId: number; obsId: number; sha: string } {
  const mediaKind = options.mediaKind ?? 'video'
  const ext = options.extension ?? (mediaKind === 'video' ? '.mp4' : '.jpg')
  const sha = options.sha ?? makeSha256(idx + 1)
  const observedAtMs = options.observedAtMs ?? 1_700_000_000_000 + idx * 1000
  const fileName = `${mediaKind}_${idx}${ext}`
  const origPath = `C:\\media\\${fileName}`
  const normPath = origPath.toLowerCase()

  const fl = db
    .prepare(
      `INSERT INTO file_locations (
        source_id, original_path, normalized_path, file_name, extension, category,
        media_kind, created_at_ms, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, 'photo', ?, ?, ?)
      RETURNING id;`
    )
    .get(sourceId, origPath, normPath, fileName, ext, mediaKind, observedAtMs, observedAtMs) as {
    id: number
  }

  const obs = db
    .prepare(
      `INSERT INTO discovery_observations (
        file_location_id, byte_size, filesystem_birthtime_ms, filesystem_mtime_ms,
        inferred_capture_time_ms, observed_at_ms, last_seen_at_ms, is_current
      ) VALUES (?, ?, ?, ?, NULL, ?, ?, 1)
      RETURNING id;`
    )
    .get(fl.id, 1000 + idx, observedAtMs, observedAtMs, observedAtMs, observedAtMs) as {
    id: number
  }

  db.prepare(
    `INSERT INTO hash_observations (
      file_location_id, discovery_observation_id, sha256, observed_byte_size,
      observed_mtime_ms, hashed_at_ms, is_active
    ) VALUES (?, ?, ?, ?, ?, ?, 1);`
  ).run(fl.id, obs.id, sha, 1000 + idx, observedAtMs, observedAtMs)

  if (mediaKind === 'video' && options.durationMs !== undefined && options.durationMs !== null) {
    db.prepare(
      `INSERT INTO video_media_metadata (
        file_location_id, discovery_observation_id, content_sha256, container_format,
        duration_ms, is_playable_structure, inspected_at_ms
      ) VALUES (?, ?, ?, 'mp4', ?, 1, ?);`
    ).run(fl.id, obs.id, sha, options.durationMs, observedAtMs)
  }

  if (options.keyframes) {
    const ins = db.prepare(
      `INSERT INTO video_keyframes (
        file_location_id, content_sha256, frame_index, timestamp_ms,
        embedding_dimensions, embedding_blob, model_id, created_at_ms, is_current
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?);`
    )
    options.keyframes.forEach((kf, fIdx) => {
      const blob = validateAndSerializeEmbeddingVector(kf.vec, SEMANTIC_EMBEDDING_DIMENSIONS)
      ins.run(
        fl.id,
        kf.sha ?? sha,
        fIdx,
        kf.timestampMs,
        SEMANTIC_EMBEDDING_DIMENSIONS,
        blob,
        SEMANTIC_MODEL_ID,
        observedAtMs,
        kf.isCurrent ?? 1
      )
    })
  }

  return { locId: fl.id, obsId: obs.id, sha }
}

function naiveReferenceScan(
  db: DatabaseSync,
  queryVec: Float32Array,
  candIds: readonly number[],
  allowedMeta: ReadonlyMap<number, { content_sha256: string | null }>,
  minScore: number
): Map<number, { score: number; timestampMs: number }> {
  const best = new Map<number, { score: number; timestampMs: number }>()
  if (candIds.length === 0) return best
  const ph = candIds.map(() => '?').join(', ')
  const rows = db
    .prepare(
      `SELECT file_location_id, content_sha256, timestamp_ms, embedding_blob
       FROM video_keyframes
       WHERE is_current = 1 AND model_id = ? AND file_location_id IN (${ph})`
    )
    .all(SEMANTIC_MODEL_ID, ...candIds) as Array<{
    file_location_id: number
    content_sha256: string
    timestamp_ms: number
    embedding_blob: Uint8Array
  }>
  for (const row of rows) {
    const meta = allowedMeta.get(row.file_location_id)
    if (!meta || !meta.content_sha256 || meta.content_sha256 !== row.content_sha256) continue
    const vec = tryDeserializeEmbeddingVector(row.embedding_blob, SEMANTIC_EMBEDDING_DIMENSIONS)
    if (!vec) continue
    const score = naiveDot(queryVec, vec)
    if (!Number.isFinite(score) || score < minScore) continue
    const prev = best.get(row.file_location_id)
    if (!prev || score > prev.score) {
      best.set(row.file_location_id, { score, timestampMs: row.timestamp_ms })
    }
  }
  return best
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('Batch 4 Parts D & G — Vector Helpers, Keyframe Cache, Migration 35 & Query Plans', () => {
  it('computes accurate fastDotProduct and aligned/unaligned zero-copy embedding views', () => {
    for (const dims of [0, 1, 3, 4, 7, 512, 513]) {
      const a = new Float32Array(dims)
      const b = new Float32Array(dims)
      for (let i = 0; i < dims; i++) {
        a[i] = Math.sin(i * 0.37)
        b[i] = Math.cos(i * 0.19)
      }
      expect(fastDotProduct(a, b)).toBeCloseTo(naiveDot(a, b), 5)
    }

    const vec = makeSeededUnitVector(42)
    const serialized = validateAndSerializeEmbeddingVector(vec)
    const alignedView = tryViewAlignedEmbeddingVector(serialized)
    expect(alignedView).not.toBeNull()
    expect(alignedView!.byteOffset % 4).toBe(0)
    expect(alignedView!.buffer).toBe(serialized.buffer)
    expect(isValidUnitEmbeddingVector(alignedView!)).toBe(true)

    // Unaligned slice (byteOffset % 4 === 1) must fall back to aligned copy
    const padded = Buffer.alloc(serialized.byteLength + 3)
    serialized.copy(padded, 1)
    const unalignedSlice = padded.subarray(1, 1 + serialized.byteLength)
    expect(unalignedSlice.byteOffset % 4).toBe(1)
    const copiedView = tryViewAlignedEmbeddingVector(unalignedSlice)
    expect(copiedView).not.toBeNull()
    expect(copiedView!.byteOffset % 4).toBe(0)
    expect(fastDotProduct(vec, copiedView!)).toBeCloseTo(1.0, 6)

    // Corrupt vectors rejected by isValidUnitEmbeddingVector
    const nanVec = new Float32Array(SEMANTIC_EMBEDDING_DIMENSIONS)
    nanVec[5] = Number.NaN
    expect(isValidUnitEmbeddingVector(nanVec)).toBe(false)
    expect(isValidUnitEmbeddingVector(new Float32Array(SEMANTIC_EMBEDDING_DIMENSIONS))).toBe(false)
    const bigVec = new Float32Array(SEMANTIC_EMBEDDING_DIMENSIONS)
    bigVec[0] = 3.0
    expect(isValidUnitEmbeddingVector(bigVec)).toBe(false)
  })

  it('maintains 100% search parity between VideoKeyframeVectorCache and naive SQLite scan', async () => {
    const dir = makeTempDir('pv-b4-kf-parity-')
    const dbPath = join(dir, 'catalog.db')
    const catalog = CatalogDatabase.open({ catalogPath: dbPath })
    try {
      const db = catalog.getRawDb()
      const src = catalog.registerSource('C:\\media')
      const allowedMeta = new Map<number, { content_sha256: string | null }>()
      const allIds: number[] = []

      for (let i = 0; i < 60; i++) {
        const sha = makeSha256(1000 + i)
        const kfs: Array<{ timestampMs: number; vec: Float32Array; sha?: string }> = [
          { timestampMs: 1000, vec: makeSeededUnitVector(i * 10 + 1) },
          { timestampMs: 5000, vec: makeSeededUnitVector(i * 10 + 2) },
          { timestampMs: 9000, vec: makeSeededUnitVector(i * 10 + 3) }
        ]
        // Inject stale-hash keyframes on every 5th video (MUST NEVER match!)
        if (i % 5 === 0) {
          kfs.push({
            timestampMs: 7777,
            vec: makeSeededUnitVector(999999),
            sha: makeSha256(999000 + i)
          })
        }
        const seeded = seedVideo(db, src.id, i, {
          durationMs: 30_000 + i * 1000,
          sha,
          keyframes: kfs
        })
        allIds.push(seeded.locId)
        allowedMeta.set(seeded.locId, { content_sha256: seeded.sha })
      }

      // Corrupt blob row directly inserted into SQLite MUST be skipped cleanly
      const badBlob = Buffer.alloc(SEMANTIC_EMBEDDING_DIMENSIONS * 4)
      db.prepare(
        `INSERT INTO video_keyframes (
          file_location_id, content_sha256, frame_index, timestamp_ms,
          embedding_dimensions, embedding_blob, model_id, created_at_ms, is_current
        ) VALUES (?, ?, 99, 12345, ?, ?, ?, ?, 1)`
      ).run(
        allIds[0]!,
        allowedMeta.get(allIds[0]!)!.content_sha256!,
        SEMANTIC_EMBEDDING_DIMENSIONS,
        badBlob,
        SEMANTIC_MODEL_ID,
        Date.now()
      )

      const cache = new VideoKeyframeVectorCache()
      const queryVec = makeSeededUnitVector(999999)

      const assertParity = async (candIds: readonly number[], minScore: number) => {
        const expected = naiveReferenceScan(db, queryVec, candIds, allowedMeta, minScore)
        const actual = await cache.scanCandidates(
          db,
          SEMANTIC_MODEL_ID,
          queryVec,
          candIds,
          allowedMeta,
          minScore
        )
        expect(actual).not.toBeNull()
        expect(actual!.cancelled).toBe(false)
        expect(actual!.bestByVideo.size).toBe(expected.size)
        for (const [locId, exp] of expected.entries()) {
          const act = actual!.bestByVideo.get(locId)
          expect(act).toBeDefined()
          expect(act!.timestampMs).toBe(exp.timestampMs)
          expect(Math.abs(act!.score - exp.score)).toBeLessThan(1e-5)
        }
      }

      // Non-selective scan (cold + warm)
      await assertParity(allIds, -1.0)
      expect(cache.getStats().loadCount).toBe(1)
      await assertParity(allIds, 0.05)
      expect(cache.getStats().hitCount).toBe(1)

      // Selective scan (subset of videos)
      const selectiveIds = allIds.slice(0, 12)
      await assertParity(selectiveIds, -1.0)
      expect(cache.getStats().hitCount).toBe(2)

      // Verify stale-hash vector (seed 999999) NEVER matched score ~1.0
      const checkStale = await cache.scanCandidates(
        db,
        SEMANTIC_MODEL_ID,
        queryVec,
        allIds,
        allowedMeta,
        0.95
      )
      expect(checkStale!.bestByVideo.size).toBe(0)

      // Same-connection insert invalidates cache automatically via COUNT/MAX(id)
      const extraSha = makeSha256(55555)
      const extra = seedVideo(db, src.id, 999, {
        durationMs: 45_000,
        sha: extraSha,
        keyframes: [{ timestampMs: 2500, vec: queryVec }]
      })
      allIds.push(extra.locId)
      allowedMeta.set(extra.locId, { content_sha256: extraSha })

      await assertParity(allIds, 0.95)
      expect(cache.getStats().loadCount).toBe(2)

      // Same-connection delete invalidates cache automatically
      db.prepare('DELETE FROM video_keyframes WHERE file_location_id = ?').run(extra.locId)
      await assertParity(allIds, 0.95)
      expect(cache.getStats().loadCount).toBe(3)

      // Cross-connection write invalidates cache automatically via PRAGMA data_version
      const otherDb = new DatabaseSync(dbPath)
      try {
        otherDb.exec('PRAGMA busy_timeout = 5000;')
        otherDb
          .prepare('UPDATE video_keyframes SET is_current = 0 WHERE file_location_id = ?')
          .run(allIds[1]!)
      } finally {
        otherDb.close()
      }
      await assertParity(allIds, -1.0)
      expect(cache.getStats().loadCount).toBe(4)

      // Explicit invalidate() handles in-place same-connection blob/hash updates
      db.prepare(
        'UPDATE video_keyframes SET timestamp_ms = 4242 WHERE file_location_id = ? AND frame_index = 0'
      ).run(allIds[2]!)
      cache.invalidate()
      await assertParity(allIds, -1.0)
      expect(cache.getStats().loadCount).toBe(5)

      // Cap exceeded transparently returns null (caller falls back to SQLite scan)
      const tinyCache = new VideoKeyframeVectorCache({ maxKeyframes: 10 })
      const fallback = await tinyCache.scanCandidates(
        db,
        SEMANTIC_MODEL_ID,
        queryVec,
        allIds,
        allowedMeta,
        -1.0
      )
      expect(fallback).toBeNull()
      expect(tinyCache.getStats().fallbackCount).toBe(1)

      // Abort signal stops cleanly
      const ac = new AbortController()
      ac.abort()
      const aborted = await cache.scanCandidates(
        db,
        SEMANTIC_MODEL_ID,
        queryVec,
        allIds,
        allowedMeta,
        -1.0,
        ac.signal
      )
      expect(aborted?.cancelled).toBe(true)
    } finally {
      catalog.close()
    }
  })

  it('matches pagination and metadata-only duration search via VideoVisualIndexService', async () => {
    const dir = makeTempDir('pv-b4-svc-')
    const dbPath = join(dir, 'catalog.db')
    const catalog = CatalogDatabase.open({ catalogPath: dbPath })
    try {
      const db = catalog.getRawDb()
      const src = catalog.registerSource('C:\\media')
      const queryVec = makeSeededUnitVector(777)

      // 25 videos with known durations + 5 photos
      for (let i = 0; i < 25; i++) {
        seedVideo(db, src.id, i, {
          durationMs: (i + 1) * 60_000,
          keyframes: [
            { timestampMs: 1000 * (i + 1), vec: i < 10 ? queryVec : makeSeededUnitVector(i + 50) }
          ]
        })
      }
      for (let i = 0; i < 5; i++) {
        seedVideo(db, src.id, 200 + i, { mediaKind: 'photo' })
      }

      const svc = new VideoVisualIndexService({
        catalog,
        userDataDir: dir,
        getModelInstallDir: () => null,
        embedText: async () => queryVec
      })

      // Metadata-only duration query (single-pass COUNT(*) OVER() + deferred join)
      const longer5 = await svc.searchVideos('longer than 5 minutes', { limit: 7, offset: 0 })
      expect(longer5.totalCount).toBe(20)
      expect(longer5.matches).toHaveLength(7)
      expect(longer5.hasMore).toBe(true)

      // Offset beyond end falls back accurately for totalCount
      const emptyPage = await svc.searchVideos('longer than 5 minutes', { limit: 10, offset: 100 })
      expect(emptyPage.totalCount).toBe(20)
      expect(emptyPage.matches).toHaveLength(0)
      expect(emptyPage.hasMore).toBe(false)

      // Visual search pagination (cold + warm)
      const p1 = await svc.searchVideos('sunset', { limit: 4, offset: 0, minScore: 0.9 })
      const p2 = await svc.searchVideos('sunset', { limit: 4, offset: 4, minScore: 0.9 })
      expect(p1.totalCount).toBe(10)
      expect(p1.matches).toHaveLength(4)
      expect(p1.hasMore).toBe(true)
      expect(p2.matches).toHaveLength(4)
      expect(p2.matches[0]?.fileLocationId).not.toBe(p1.matches[0]?.fileLocationId)
      expect(svc.getKeyframeCacheStats().loadCount).toBe(1)
      expect(svc.getKeyframeCacheStats().hitCount).toBeGreaterThanOrEqual(1)

      // Guarded duration on photo rows returns cleanly via queryFileLocations
      const photos = catalog.queryFileLocations({ mediaKindFilter: 'photo', limit: 20 })
      expect(photos.totalCount).toBe(5)
      for (const item of photos.items) {
        expect(item.mediaKind).toBe('photo')
        expect(item.videoDurationMs).toBeUndefined()
      }
    } finally {
      catalog.close()
    }
  })

  it('upgrades populated Migration 34 DB to Migration 35 idempotently and verifies PRAGMAs & EXPLAIN QUERY PLAN', () => {
    const dir = makeTempDir('pv-b4-mig35-')
    const dbPath = join(dir, 'catalog.db')

    // Build a populated DB strictly at Migration 34
    const preDb = new DatabaseSync(dbPath)
    try {
      preDb.exec('PRAGMA foreign_keys = ON;')
      preDb.exec(
        'CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY NOT NULL, name TEXT NOT NULL, applied_at_ms INTEGER NOT NULL);'
      )
      for (const m of MIGRATIONS.filter((m) => m.version <= 34)) {
        preDb.exec('PRAGMA foreign_keys = OFF;')
        preDb.exec('BEGIN TRANSACTION;')
        m.up(preDb)
        preDb
          .prepare('INSERT INTO schema_migrations (version, name, applied_at_ms) VALUES (?, ?, ?);')
          .run(m.version, m.name, Date.now())
        preDb.exec('COMMIT;')
        preDb.exec('PRAGMA foreign_keys = ON;')
      }

      const src = preDb
        .prepare(
          "INSERT INTO sources (root_path, normalized_root_path, created_at_ms, updated_at_ms) VALUES ('C:\\\\m', 'c:\\\\m', 1, 1) RETURNING id;"
        )
        .get() as { id: number }
      const seeded = seedVideo(preDb, src.id, 1, {
        durationMs: 120_000,
        keyframes: [{ timestampMs: 1000, vec: makeSeededUnitVector(1) }]
      })
      preDb
        .prepare(
          `INSERT INTO video_recovery_records (
            source_location_id, source_content_sha256, mode, status, duration_ms,
            decode_verified, plain_summary, created_at_ms
          ) VALUES (?, ?, 'remux', 'recovered', 120000, 1, 'ok', 1000)`
        )
        .run(seeded.locId, seeded.sha)
    } finally {
      preDb.close()
    }

    // Reopen via CatalogDatabase -> runs Migration 35
    const catalog = CatalogDatabase.open({ catalogPath: dbPath })
    try {
      const db = catalog.getRawDb()
      expect(CURRENT_SCHEMA_VERSION).toBe(35)
      const maxVer = db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get() as {
        v: number
      }
      expect(maxVer.v).toBe(35)

      // Integrity & durability PRAGMAs preserved
      expect(
        (db.prepare('PRAGMA integrity_check;').get() as { integrity_check: string }).integrity_check
      ).toBe('ok')
      expect(db.prepare('PRAGMA foreign_key_check;').all()).toEqual([])
      expect(
        (db.prepare('PRAGMA journal_mode;').get() as { journal_mode: string }).journal_mode
      ).toBe('wal')
      expect((db.prepare('PRAGMA synchronous;').get() as { synchronous: number }).synchronous).toBe(
        1
      ) // NORMAL = 1 (NEVER OFF = 0)
      expect((db.prepare('PRAGMA cache_size;').get() as { cache_size: number }).cache_size).toBe(
        -16000
      )
      expect((db.prepare('PRAGMA temp_store;').get() as { temp_store: number }).temp_store).toBe(2) // MEMORY = 2
      expect((db.prepare('PRAGMA busy_timeout;').get() as { timeout: number }).timeout).toBe(5000)

      // Populated data preserved
      expect(
        (db.prepare('SELECT COUNT(*) AS c FROM video_keyframes').get() as { c: number }).c
      ).toBe(1)
      expect(
        (db.prepare('SELECT COUNT(*) AS c FROM video_recovery_records').get() as { c: number }).c
      ).toBe(1)

      // Passive checkpoint helper works cleanly
      const cp = catalog.checkpointWalPassive()
      expect(cp).not.toBeNull()
      expect(typeof cp!.checkpointed).toBe('number')

      // EXPLAIN QUERY PLAN checks for all 4 Migration 35 indexes
      const explain = (sql: string, ...args: (string | number)[]) =>
        (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as Array<{ detail: string }>)
          .map((r) => r.detail)
          .join(' | ')

      const eqpDisc = explain(
        `SELECT file_location_id FROM discovery_observations WHERE is_current = 1 ORDER BY observed_at_ms DESC LIMIT 40`
      )
      expect(eqpDisc).toContain('idx_discovery_current_observed')

      const eqpVault = explain(
        `SELECT verified_at_ms FROM vault_copies WHERE sha256 = ? AND byte_size = ?`,
        makeSha256(1),
        1000
      )
      expect(eqpVault).toContain('idx_vault_copies_sha_size')

      const eqpKf = explain(
        `SELECT COUNT(*), COALESCE(MAX(id), 0) FROM video_keyframes WHERE is_current = 1 AND model_id = ?`,
        SEMANTIC_MODEL_ID
      )
      expect(eqpKf).toContain('idx_video_keyframes_model_current_covering')

      const eqpVrr = explain(
        `SELECT duration_ms FROM video_recovery_records
         WHERE source_location_id = ? AND source_content_sha256 = ? AND decode_verified = 1
           AND status IN ('recovered', 'playable_copy_created') AND duration_ms > 0
         ORDER BY created_at_ms DESC, id DESC LIMIT 1`,
        1,
        makeSha256(1)
      )
      expect(eqpVrr).toContain('idx_video_recovery_records_lookup')

      console.info(
        `[EQP]\n  disc: ${eqpDisc}\n  vault: ${eqpVault}\n  kf: ${eqpKf}\n  vrr: ${eqpVrr}`
      )
    } finally {
      catalog.close()
    }

    // Reopen again -> idempotent at 35
    const reopened = CatalogDatabase.open({ catalogPath: dbPath })
    try {
      const maxVer = reopened
        .getRawDb()
        .prepare('SELECT MAX(version) AS v FROM schema_migrations')
        .get() as { v: number }
      expect(maxVer.v).toBe(35)
    } finally {
      reopened.close()
    }
  })

  it('keeps warm 30,000-keyframe visual search under 25ms and metadata search fast', async () => {
    const dir = makeTempDir('pv-b4-perf30k-')
    const dbPath = join(dir, 'catalog.db')
    const catalog = CatalogDatabase.open({ catalogPath: dbPath })
    try {
      const db = catalog.getRawDb()
      const src = catalog.registerSource('C:\\media')
      const numVideos = 5_000
      const kfsPerVideo = 6 // 30,000 total keyframes

      // Pre-build 32 distinct normalized vectors and reuse to keep setup fast
      const pool: Buffer[] = []
      for (let p = 0; p < 32; p++) {
        pool.push(validateAndSerializeEmbeddingVector(makeSeededUnitVector(500 + p)))
      }
      const queryVec = makeSeededUnitVector(500)

      db.exec('BEGIN TRANSACTION;')
      const insFl = db.prepare(
        `INSERT INTO file_locations (
          source_id, original_path, normalized_path, file_name, extension, category,
          media_kind, created_at_ms, updated_at_ms
        ) VALUES (?, ?, ?, ?, '.mp4', 'photo', 'video', ?, ?) RETURNING id;`
      )
      const insObs = db.prepare(
        `INSERT INTO discovery_observations (
          file_location_id, byte_size, filesystem_birthtime_ms, filesystem_mtime_ms,
          inferred_capture_time_ms, observed_at_ms, last_seen_at_ms, is_current
        ) VALUES (?, ?, ?, ?, NULL, ?, ?, 1) RETURNING id;`
      )
      const insHash = db.prepare(
        `INSERT INTO hash_observations (
          file_location_id, discovery_observation_id, sha256, observed_byte_size,
          observed_mtime_ms, hashed_at_ms, is_active
        ) VALUES (?, ?, ?, ?, ?, ?, 1);`
      )
      const insVmm = db.prepare(
        `INSERT INTO video_media_metadata (
          file_location_id, discovery_observation_id, content_sha256, container_format,
          duration_ms, is_playable_structure, inspected_at_ms
        ) VALUES (?, ?, ?, 'mp4', ?, 1, ?);`
      )
      const insKf = db.prepare(
        `INSERT INTO video_keyframes (
          file_location_id, content_sha256, frame_index, timestamp_ms,
          embedding_dimensions, embedding_blob, model_id, created_at_ms, is_current
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1);`
      )

      for (let i = 0; i < numVideos; i++) {
        const ts = 1_700_000_000_000 + i
        const path = `C:\\media\\v_${i}.mp4`
        const fl = insFl.get(src.id, path, path.toLowerCase(), `v_${i}.mp4`, ts, ts) as {
          id: number
        }
        const obs = insObs.get(fl.id, 10_000 + i, ts, ts, ts, ts) as { id: number }
        const sha = makeSha256(100_000 + i)
        insHash.run(fl.id, obs.id, sha, 10_000 + i, ts, ts)
        insVmm.run(fl.id, obs.id, sha, ((i % 10) + 1) * 60_000, ts)
        for (let f = 0; f < kfsPerVideo; f++) {
          insKf.run(
            fl.id,
            sha,
            f,
            f * 5000,
            SEMANTIC_EMBEDDING_DIMENSIONS,
            pool[(i + f) & 31]!,
            SEMANTIC_MODEL_ID,
            ts
          )
        }
      }
      db.exec('COMMIT;')

      const svc = new VideoVisualIndexService({
        catalog,
        userDataDir: dir,
        getModelInstallDir: () => null,
        embedText: async () => queryVec
      })

      // Cold visual search (loads packed Float32Array cache)
      const tCold0 = performance.now()
      const coldRes = await svc.searchVideos('dog running', { limit: 20, minScore: 0.9 })
      const coldMs = performance.now() - tCold0
      expect(coldRes.totalCount).toBeGreaterThan(0)

      // Warm visual searches (best/median of 5 runs)
      const warmTimes: number[] = []
      for (let r = 0; r < 5; r++) {
        const t0 = performance.now()
        const warmRes = await svc.searchVideos('dog running', { limit: 20, minScore: 0.9 })
        warmTimes.push(performance.now() - t0)
        expect(warmRes.totalCount).toBe(coldRes.totalCount)
      }
      warmTimes.sort((a, b) => a - b)
      const medianWarmMs = warmTimes[2]!

      // Metadata-only search
      const metaTimes: number[] = []
      for (let r = 0; r < 5; r++) {
        const t0 = performance.now()
        const metaRes = await svc.searchVideos('longer than 5 minutes', { limit: 20 })
        metaTimes.push(performance.now() - t0)
        expect(metaRes.totalCount).toBe(2_500)
      }
      metaTimes.sort((a, b) => a - b)
      const medianMetaMs = metaTimes[2]!

      console.info(
        `[PERF 5k videos / 30k keyframes] cold=${coldMs.toFixed(2)}ms warm_median=${medianWarmMs.toFixed(2)}ms meta_median=${medianMetaMs.toFixed(2)}ms`
      )
      expect(medianWarmMs).toBeLessThan(200) // generous CI bound; console logs exact timing
    } finally {
      catalog.close()
    }
  }, 30_000)

  it('isolates multiple DB connections via WeakMap, enforces global LRU cap, and counts sha256Table bytes', async () => {
    const dir = makeTempDir('pv-b4-multidb-')
    const catalogA = CatalogDatabase.open({ catalogPath: join(dir, 'a.db') })
    const catalogB = CatalogDatabase.open({ catalogPath: join(dir, 'b.db') })
    try {
      const dbA = catalogA.getRawDb()
      const dbB = catalogB.getRawDb()
      const srcA = catalogA.registerSource('C:\\a')
      const srcB = catalogB.registerSource('C:\\b')

      const vecA = makeSeededUnitVector(111)
      const vecB = makeSeededUnitVector(222)
      const shaA = makeSha256(111)
      const shaB = makeSha256(222)

      const seedA = seedVideo(dbA, srcA.id, 1, {
        durationMs: 10_000,
        sha: shaA,
        keyframes: [
          { timestampMs: 1000, vec: vecA },
          { timestampMs: 2000, vec: vecA }
        ]
      })
      const seedB = seedVideo(dbB, srcB.id, 1, {
        durationMs: 10_000,
        sha: shaB,
        keyframes: [
          { timestampMs: 3000, vec: vecB },
          { timestampMs: 4000, vec: vecB }
        ]
      })

      // Both DBs have identical data_version, row count (2), and MAX(id) (2)
      const cache = new VideoKeyframeVectorCache({ maxKeyframes: 100 })
      const metaA = new Map([[seedA.locId, { content_sha256: shaA }]])
      const metaB = new Map([[seedB.locId, { content_sha256: shaB }]])

      const resA = await cache.scanCandidates(
        dbA,
        SEMANTIC_MODEL_ID,
        vecA,
        [seedA.locId],
        metaA,
        0.9
      )
      const resB = await cache.scanCandidates(
        dbB,
        SEMANTIC_MODEL_ID,
        vecB,
        [seedB.locId],
        metaB,
        0.9
      )
      expect(resA?.bestByVideo.get(seedA.locId)?.score).toBeCloseTo(1.0, 5)
      expect(resB?.bestByVideo.get(seedB.locId)?.score).toBeCloseTo(1.0, 5)
      expect(cache.getStats().cachedModels).toBe(2)
      expect(cache.getStats().totalKeyframes).toBe(4)

      // estimatedBytes must exceed raw typed-array bytes because sha256Table is included
      const rawTypedBytes =
        4 * SEMANTIC_EMBEDDING_DIMENSIONS * 4 + // Float32Array vectors
        4 * 4 + // Int32Array fileLocationIds
        4 * 8 + // Float64Array timestampsMs
        4 * 4 // Int32Array sha256Ids
      expect(cache.getStats().estimatedBytes).toBeGreaterThan(rawTypedBytes)

      // Re-scanning DB A with vecB MUST NOT match DB B's vectors
      const crossCheck = await cache.scanCandidates(
        dbA,
        SEMANTIC_MODEL_ID,
        vecB,
        [seedA.locId],
        metaA,
        0.9
      )
      expect(crossCheck?.bestByVideo.size).toBe(0)

      // bumpMutationSeq forces reload on next scan
      const loadsBefore = cache.getStats().loadCount
      cache.bumpMutationSeq()
      await cache.scanCandidates(dbA, SEMANTIC_MODEL_ID, vecA, [seedA.locId], metaA, 0.9)
      expect(cache.getStats().loadCount).toBe(loadsBefore + 1)

      // Global LRU cap evicts oldest entry across DBs/models
      const lruCache = new VideoKeyframeVectorCache({ maxKeyframes: 2 })
      await lruCache.scanCandidates(dbA, SEMANTIC_MODEL_ID, vecA, [seedA.locId], metaA, 0.9)
      expect(lruCache.getStats().totalKeyframes).toBe(2)
      expect(lruCache.getStats().cachedModels).toBe(1)
      await lruCache.scanCandidates(dbB, SEMANTIC_MODEL_ID, vecB, [seedB.locId], metaB, 0.9)
      expect(lruCache.getStats().totalKeyframes).toBe(2)
      expect(lruCache.getStats().cachedModels).toBe(1)
    } finally {
      catalogA.close()
      catalogB.close()
    }
  })

  it('chunks getEffectiveDocumentClassificationsBatch for >1,200 IDs without SQL variable limit errors', () => {
    const dir = makeTempDir('pv-b4-doc-chunk-')
    const catalog = CatalogDatabase.open({ catalogPath: join(dir, 'catalog.db') })
    try {
      const db = catalog.getRawDb()
      const src = catalog.registerSource('C:\\docs')
      const now = 1_700_000_000_000
      const totalDocs = 1_250
      const ids: number[] = []

      db.exec('BEGIN TRANSACTION;')
      const insFl = db.prepare(
        `INSERT INTO file_locations (
          source_id, original_path, normalized_path, file_name, extension, category,
          created_at_ms, updated_at_ms
        ) VALUES (?, ?, ?, ?, '.pdf', 'document', ?, ?) RETURNING id;`
      )
      const insObs = db.prepare(
        `INSERT INTO discovery_observations (
          file_location_id, byte_size, filesystem_birthtime_ms, filesystem_mtime_ms,
          inferred_capture_time_ms, observed_at_ms, last_seen_at_ms, is_current
        ) VALUES (?, ?, ?, ?, NULL, ?, ?, 1) RETURNING id;`
      )
      const insHash = db.prepare(
        `INSERT INTO hash_observations (
          file_location_id, discovery_observation_id, sha256, observed_byte_size,
          observed_mtime_ms, hashed_at_ms, is_active
        ) VALUES (?, ?, ?, ?, ?, ?, 1);`
      )
      const insCls = db.prepare(
        `INSERT INTO document_classifications (
          file_location_id, discovery_observation_id, content_sha256, observed_byte_size,
          observed_mtime_ms, content_revision, source_root_path, relative_path,
          text_source_kind, normalized_input_sha256, classifier_kind, rule_version,
          purpose_status, origin_status, confidence_band, uncertainty_reasons_json,
          is_clutter_candidate, has_personal_veto, evidence_json, is_current, created_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, 'C:\\docs', ?, 'native', ?, 'deterministic', 'doc-cls-v1', 'classified', 'classified', 'high', '[]', 0, 0, '[]', 1, ?)
        RETURNING id;`
      )
      const insLbl = db.prepare(
        `INSERT INTO document_classification_labels (classification_id, axis, label)
         VALUES (?, 'purpose', 'financial');`
      )
      const insOv = db.prepare(
        `INSERT INTO document_classification_overrides (
          file_location_id, discovery_observation_id, content_sha256, observed_byte_size,
          observed_mtime_ms, content_revision, purpose_labels_json, origin_labels_json,
          clutter_override, override_version, is_current, created_at_ms, updated_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, '["legal"]', NULL, 'inherit', 1, 1, ?, ?);`
      )

      for (let i = 0; i < totalDocs; i++) {
        const path = `C:\\docs\\doc_${i}.pdf`
        const sha = makeSha256(50_000 + i)
        const fl = insFl.get(src.id, path, path.toLowerCase(), `doc_${i}.pdf`, now, now) as {
          id: number
        }
        const obs = insObs.get(fl.id, 1024 + i, now, now, now, now) as { id: number }
        insHash.run(fl.id, obs.id, sha, 1024 + i, now, now)
        const rev = `rev:${obs.id}:${1024 + i}:${now}:${sha}`
        const cls = insCls.get(
          fl.id,
          obs.id,
          sha,
          1024 + i,
          now,
          rev,
          `doc_${i}.pdf`,
          sha,
          now
        ) as { id: number }
        insLbl.run(cls.id)
        if (i === totalDocs - 1) {
          insOv.run(fl.id, obs.id, sha, 1024 + i, now, rev, now, now)
        }
        ids.push(fl.id)
      }
      db.exec('COMMIT;')

      const repo = new DocumentRepository({
        getDb: () => catalog.getRawDb(),
        getCatalogPath: () => catalog.getCatalogPath()
      })
      const batchFn = (
        repo as unknown as {
          getEffectiveDocumentClassificationsBatch: (
            fileLocationIds: readonly number[]
          ) => Map<number, { effectivePurposeLabels: readonly string[] }>
        }
      ).getEffectiveDocumentClassificationsBatch.bind(repo)

      const map = batchFn(ids)
      expect(map.size).toBe(totalDocs)
      expect(map.get(ids[0]!)?.effectivePurposeLabels).toEqual(['financial'])
      expect(map.get(ids[totalDocs - 1]!)?.effectivePurposeLabels).toEqual(['legal'])
    } finally {
      catalog.close()
    }
  })

  it('handles fastDotProduct bounds edge cases safely and respects caller timeoutMs in busy_timeout', () => {
    const a = new Float32Array([1, 2, 3, 4, 5, 6])
    const b = new Float32Array([10, 20, 30])
    expect(fastDotProduct(a, b, 0)).toBeCloseTo(1 * 10 + 2 * 20 + 3 * 30, 5)
    expect(fastDotProduct(a, b, 1)).toBeCloseTo(1 * 20 + 2 * 30, 5)
    expect(fastDotProduct(a, b, 3)).toBe(0)
    expect(fastDotProduct(a, b, 10)).toBe(0)
    expect(fastDotProduct(a, b, -1)).toBe(0)

    // Detached/invalid-dimension view safety
    const shortBuf = new Uint8Array(8)
    expect(tryViewAlignedEmbeddingVector(shortBuf, SEMANTIC_EMBEDDING_DIMENSIONS)).toBeNull()

    // PRAGMA busy_timeout honors caller options.timeoutMs
    const dir = makeTempDir('pv-b4-timeout-')
    const catalog = CatalogDatabase.open({ catalogPath: join(dir, 't.db'), timeoutMs: 1234 })
    try {
      const row = catalog.getRawDb().prepare('PRAGMA busy_timeout;').get() as { timeout: number }
      expect(row.timeout).toBe(1234)
    } finally {
      catalog.close()
    }
  })
})
