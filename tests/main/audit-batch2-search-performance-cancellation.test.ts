// @vitest-environment node
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { CatalogDatabase } from '../../src/main/services/catalog/database'
import { VideoVisualIndexService } from '../../src/main/services/video/video-visual-index-service'
import { chunkIds } from '../../src/main/services/video/video-metadata-policy'
import {
  normalizeEmbeddingVector,
  validateAndSerializeEmbeddingVector
} from '../../src/main/services/semantic/vector'
import {
  SEMANTIC_EMBEDDING_DIMENSIONS,
  SEMANTIC_MODEL_ID
} from '../../src/main/services/semantic/manifest'

function sha(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

describe('Audit Batch 2 — SQL Chunking, Cancellation & Concurrent Indexing (B8 + B9)', () => {
  const roots: string[] = []
  afterEach(() => {
    while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true })
  })

  it('handles >1,000 video IDs via chunkIds and getFileLocationsByIds without hitting SQLite parameter limits', () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'pv-b2-chunk-'))
    roots.push(rootDir)
    const catalog = CatalogDatabase.open({ catalogPath: join(rootDir, 'catalog.db') })
    try {
      const now = Date.now()
      const items = Array.from({ length: 1_200 }, (_, i) => ({
        originalPath: join(rootDir, `v_${i}.mp4`),
        fileName: `v_${i}.mp4`,
        extension: '.mp4',
        category: 'photo' as const,
        mediaKind: 'video' as const,
        byteSize: 1000 + i,
        birthtimeMs: now - 1000,
        mtimeMs: now - 1000,
        discoveredAtMs: now
      }))
      catalog.persistDiscoveryBatch(rootDir, items.slice(0, 600))
      catalog.persistDiscoveryBatch(rootDir, items.slice(600))
      const ids = Array.from({ length: 1_200 }, (_, i) => i + 1)
      expect(chunkIds(ids).length).toBeGreaterThanOrEqual(3)
      const map = catalog.getFileLocationsByIds(ids)
      expect(map.size).toBe(1_200)
    } finally {
      catalog.close()
    }
  })

  it('honors AbortSignal cooperatively during keyframe embedding scan', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'pv-b2-cancel-'))
    roots.push(rootDir)
    const catalog = CatalogDatabase.open({ catalogPath: join(rootDir, 'catalog.db') })
    try {
      const db = catalog.getRawDb()
      const now = Date.now()
      const vec = new Float32Array(SEMANTIC_EMBEDDING_DIMENSIONS)
      vec[1] = 1
      const blob = validateAndSerializeEmbeddingVector(normalizeEmbeddingVector(vec))

      for (let i = 0; i < 60; i++) {
        const p = join(rootDir, `clip_${i}.mp4`)
        const h = sha(`clip-${i}`)
        catalog.persistDiscoveryBatch(rootDir, [
          {
            originalPath: p,
            fileName: `clip_${i}.mp4`,
            extension: '.mp4',
            category: 'photo',
            mediaKind: 'video',
            byteSize: 2048 + i,
            birthtimeMs: now - 1000,
            mtimeMs: now - 1000,
            discoveredAtMs: now
          }
        ])
        catalog.recordHashObservationsBatch([
          {
            originalPath: p,
            sha256: h,
            observedByteSize: 2048 + i,
            observedMtimeMs: now - 1000,
            hashedAtMs: now
          }
        ])
        const loc = catalog.getFileLocationByPath(p)!
        db.prepare(
          `INSERT INTO video_keyframes (
             file_location_id, content_sha256, timestamp_ms,
             frame_index, model_id, embedding_dimensions, embedding_blob, created_at_ms, is_current
           ) VALUES (?, ?, 1000, 0, ?, ?, ?, ?, 1)`
        ).run(loc.id, h, SEMANTIC_MODEL_ID, SEMANTIC_EMBEDDING_DIMENSIONS, blob, now)
      }

      const ac = new AbortController()
      ac.abort()
      const svc = new VideoVisualIndexService({
        catalog,
        userDataDir: rootDir,
        getModelInstallDir: () => null,
        embedText: async () => normalizeEmbeddingVector(vec)
      })
      const res = await svc.searchVideos('sunset', { limit: 20, signal: ac.signal })
      expect(res.cancelled).toBe(true)
      expect(res.matches).toHaveLength(0)
    } finally {
      catalog.close()
    }
  })

  it('aborts mid-scan across yielded batches (>512 keyframes) and allows concurrent DB writes without busy lock', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'pv-b2-midscan-'))
    roots.push(rootDir)
    const catalog = CatalogDatabase.open({ catalogPath: join(rootDir, 'catalog.db') })
    try {
      const db = catalog.getRawDb()
      const now = Date.now()
      const vec = new Float32Array(SEMANTIC_EMBEDDING_DIMENSIONS)
      vec[2] = 1
      const blob = validateAndSerializeEmbeddingVector(normalizeEmbeddingVector(vec))

      const items = Array.from({ length: 220 }, (_, i) => ({
        originalPath: join(rootDir, `ms_${i}.mp4`),
        fileName: `ms_${i}.mp4`,
        extension: '.mp4',
        category: 'photo' as const,
        mediaKind: 'video' as const,
        byteSize: 4096 + i,
        birthtimeMs: now - 1000,
        mtimeMs: now - 1000,
        discoveredAtMs: now
      }))
      catalog.persistDiscoveryBatch(rootDir, items)
      catalog.recordHashObservationsBatch(
        items.map((it) => ({
          originalPath: it.originalPath,
          sha256: sha(it.fileName),
          observedByteSize: it.byteSize,
          observedMtimeMs: it.mtimeMs,
          hashedAtMs: now
        }))
      )
      const insKf = db.prepare(
        `INSERT INTO video_keyframes (
           file_location_id, content_sha256, timestamp_ms,
           frame_index, model_id, embedding_dimensions, embedding_blob, created_at_ms, is_current
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)`
      )
      db.exec('BEGIN TRANSACTION;')
      for (const it of items) {
        const loc = catalog.getFileLocationByPath(it.originalPath)!
        const h = sha(it.fileName)
        for (let f = 0; f < 6; f++) {
          insKf.run(
            loc.id,
            h,
            f * 1000,
            f,
            SEMANTIC_MODEL_ID,
            SEMANTIC_EMBEDDING_DIMENSIONS,
            blob,
            now
          )
        }
      }
      db.exec('COMMIT;')

      // Concurrent write while yielded search runs must NOT throw database is locked
      const ac = new AbortController()
      const svc = new VideoVisualIndexService({
        catalog,
        userDataDir: rootDir,
        getModelInstallDir: () => null,
        embedText: async () => normalizeEmbeddingVector(vec)
      })
      const searchPromise = svc.searchVideos('ocean wave', {
        limit: 20,
        minScore: -1,
        signal: ac.signal
      })
      setImmediate(() => {
        catalog.persistDiscoveryBatch(rootDir, [
          {
            originalPath: join(rootDir, 'concurrent_new.mp4'),
            fileName: 'concurrent_new.mp4',
            extension: '.mp4',
            category: 'photo',
            mediaKind: 'video',
            byteSize: 9999,
            birthtimeMs: now,
            mtimeMs: now,
            discoveredAtMs: now
          }
        ])
        ac.abort()
      })
      const res = await searchPromise
      expect(res.cancelled).toBe(true)
      expect(catalog.getFileLocationByPath(join(rootDir, 'concurrent_new.mp4'))).not.toBeNull()
    } finally {
      catalog.close()
    }
  })
})
