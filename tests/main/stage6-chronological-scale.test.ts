// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { CatalogDatabase } from '../../src/main/services/catalog/database'
import {
  SEMANTIC_MODEL_COMMIT,
  SEMANTIC_MODEL_ID,
  SEMANTIC_PREPROCESSING_VERSION,
  REQUIRED_MODEL_ARTIFACTS,
  computeManifestSha256
} from '../../src/main/services/semantic/manifest'
import { executeSearchDatabaseQuery } from '../../src/main/services/semantic/search-worker'
import { validateAndSerializeEmbeddingVector } from '../../src/main/services/semantic/vector'

const tempRoots: string[] = []
afterEach(() => {
  while (tempRoots.length > 0) {
    rmSync(tempRoots.pop()!, { recursive: true, force: true })
  }
})

const MANIFEST_SHA = computeManifestSha256(REQUIRED_MODEL_ARTIFACTS)

function unitVec(x: number, y: number): Float32Array {
  const v = new Float32Array(512)
  const norm = Math.hypot(x, y)
  v[0] = x / norm
  v[1] = y / norm
  return v
}

function seedChronologicalCatalog(count: number): { dbPath: string; earliestId: number } {
  const dir = mkdtempSync(join(tmpdir(), `pv-chrono-${count}-`))
  tempRoots.push(dir)
  const dbPath = join(dir, 'vault-catalog.db')
  const catalog = CatalogDatabase.open({ catalogPath: dbPath })
  let earliestId = -1
  try {
    const db = catalog.getRawDb()
    const now = Date.now()
    const sourceId = Number(
      db
        .prepare(
          `INSERT INTO sources (root_path, normalized_root_path, created_at_ms, updated_at_ms)
           VALUES ('D:\\syn', 'd:\\syn', ?, ?);`
        )
        .run(now, now).lastInsertRowid
    )
    const insFile = db.prepare(
      `INSERT INTO file_locations (source_id, original_path, normalized_path, file_name, extension, category, created_at_ms, updated_at_ms)
       VALUES (?, ?, ?, ?, '.jpg', 'photo', ?, ?);`
    )
    const insObs = db.prepare(
      `INSERT INTO discovery_observations (file_location_id, byte_size, filesystem_birthtime_ms, filesystem_mtime_ms, observed_at_ms, last_seen_at_ms, is_current)
       VALUES (?, 1024, ?, ?, ?, ?, 1);`
    )
    const insMeta = db.prepare(
      `INSERT INTO photo_technical_metadata (
         file_location_id, discovery_observation_id, parser_recipe_version, extraction_status,
         content_revision, recorded_extension, capture_calendar_date, created_at_ms, is_current
       ) VALUES (?, ?, 'v1', 'extracted', ?, '.jpg', ?, ?, 1);`
    )
    const insEmb = db.prepare(
      `INSERT INTO photo_semantic_embeddings (
         file_location_id, discovery_observation_id, content_sha256, content_revision, source_path,
         observed_byte_size, observed_mtime_ms, model_id, model_commit, model_manifest_sha256,
         preprocessing_version, embedding_dimensions, embedding_blob, created_at_ms, is_current
       ) VALUES (?, ?, ?, ?, ?, 1024, ?, ?, ?, ?, ?, 512, ?, ?, 1);`
    )

    // Query vector is (1, 0).
    // High-score decoy photos get score ~0.95; the earliest photo (id=1) gets score ~0.25
    // (above the 0.2 threshold, yet strictly BELOW all 10,000+ decoys!).
    const highBlob = validateAndSerializeEmbeddingVector(unitVec(0.95, 0.31225))
    const lowPassingBlob = validateAndSerializeEmbeddingVector(unitVec(0.25, 0.96825))
    const shaDummy = 'a'.repeat(64)

    db.exec('BEGIN IMMEDIATE;')
    for (let i = 1; i <= count; i++) {
      const p = `D:\\syn\\p_${i}.jpg`
      const fid = Number(
        insFile.run(sourceId, p, p.toLowerCase(), `p_${i}.jpg`, now, now).lastInsertRowid
      )
      const oid = Number(insObs.run(fid, now, now, now, now).lastInsertRowid)
      const rev = `rev:${oid}:1024:${now}:${shaDummy}`
      const isEarliest = i === 1
      if (isEarliest) earliestId = fid
      const dateStr = isEarliest ? '2018-01-01' : i === count ? '2025-12-31' : '2024-06-15'
      insMeta.run(fid, oid, rev, dateStr, now)
      insEmb.run(
        fid,
        oid,
        shaDummy,
        rev,
        p,
        now,
        SEMANTIC_MODEL_ID,
        SEMANTIC_MODEL_COMMIT,
        MANIFEST_SHA,
        SEMANTIC_PREPROCESSING_VERSION,
        isEarliest ? lowPassingBlob : highBlob,
        now
      )
    }
    db.exec('COMMIT;')
  } finally {
    catalog.close()
  }
  return { dbPath, earliestId }
}

describe('Phase A2/A3: Complete chronological identity+visual search beyond 10,000 candidates', () => {
  it.each([10_001, 25_000, 50_000])(
    'returns the earliest & latest qualifying photos accurately with exact totals at %i candidates',
    (count) => {
      const { dbPath, earliestId } = seedChronologicalCatalog(count)
      const queryVector = unitVec(1, 0)

      const ascRes = executeSearchDatabaseQuery({
        catalogPath: dbPath,
        queryVector,
        limit: 5,
        offset: 0,
        minScore: 0,
        modelId: SEMANTIC_MODEL_ID,
        modelCommit: SEMANTIC_MODEL_COMMIT,
        modelManifestSha256: MANIFEST_SHA,
        preprocessingVersion: SEMANTIC_PREPROCESSING_VERSION,
        subjectOrder: 'asc',
        minVisualScoreForChronological: 0.2
      })
      expect(ascRes.totalMatched).toBe(count)
      expect(ascRes.hasMore).toBe(true)
      expect(ascRes.rankedItems[0]?.fileLocationId).toBe(earliestId)

      const descRes = executeSearchDatabaseQuery({
        catalogPath: dbPath,
        queryVector,
        limit: 5,
        offset: 0,
        minScore: 0,
        modelId: SEMANTIC_MODEL_ID,
        modelCommit: SEMANTIC_MODEL_COMMIT,
        modelManifestSha256: MANIFEST_SHA,
        preprocessingVersion: SEMANTIC_PREPROCESSING_VERSION,
        subjectOrder: 'desc',
        minVisualScoreForChronological: 0.2
      })
      expect(descRes.totalMatched).toBe(count)
      expect(descRes.hasMore).toBe(true)

      const lastPage = executeSearchDatabaseQuery({
        catalogPath: dbPath,
        queryVector,
        limit: 5,
        offset: count - 1,
        minScore: 0,
        modelId: SEMANTIC_MODEL_ID,
        modelCommit: SEMANTIC_MODEL_COMMIT,
        modelManifestSha256: MANIFEST_SHA,
        preprocessingVersion: SEMANTIC_PREPROCESSING_VERSION,
        subjectOrder: 'asc',
        minVisualScoreForChronological: 0.2
      })
      expect(lastPage.rankedItems).toHaveLength(1)
      expect(lastPage.hasMore).toBe(false)
    },
    30_000
  )
})
