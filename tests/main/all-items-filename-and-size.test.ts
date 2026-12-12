// @vitest-environment node
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it } from 'vitest'
import { CatalogDatabase, buildDocumentContentRevision } from '../../src/main/services/catalog'
import { DEFAULT_DOC_SEMANTIC_COMPATIBILITY_SPEC } from '../../src/main/services/catalog/document-semantic-snapshot-query'
import {
  computeNormalizedTextSha256,
  DOC_SEMANTIC_EMBEDDING_DIMENSIONS,
  l2NormalizeDocVector,
  normalizeDocumentText
} from '../../src/main/services/documents/semantic'
import { DOCUMENT_EXTRACTION_RECIPE_VERSION } from '../../src/main/services/documents/types'
import { GetPhotosPageRequestSchema } from '../../src/shared/validation/ipc-schemas'
import { HydratedDocSearchItemSchema } from '../../src/shared/validation/document-schemas'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeUnitVec(seed: number): Float32Array {
  const raw = new Float32Array(DOC_SEMANTIC_EMBEDDING_DIMENSIONS)
  raw[0] = Math.cos(seed)
  raw[1] = Math.sin(seed)
  raw[2] = 0.25
  return l2NormalizeDocVector(raw, DOC_SEMANTIC_EMBEDDING_DIMENSIONS)
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

describe('All Items search backend support: photo filenameQuery & doc byteSize hydration', () => {
  afterEach(() => {
    for (const dir of tempDirs.splice(0, tempDirs.length)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('validates optional filenameQuery on GetPhotosPageRequestSchema and byteSize on HydratedDocSearchItemSchema', () => {
    const validReq = GetPhotosPageRequestSchema.safeParse({
      offset: 0,
      limit: 20,
      filenameQuery: 'staircase'
    })
    expect(validReq.success).toBe(true)
    if (validReq.success) {
      expect(validReq.data.filenameQuery).toBe('staircase')
    }

    const tooLongReq = GetPhotosPageRequestSchema.safeParse({
      offset: 0,
      limit: 20,
      filenameQuery: 'x'.repeat(201)
    })
    expect(tooLongReq.success).toBe(false)

    const parsedDocItem = HydratedDocSearchItemSchema.safeParse({
      fileLocationId: 1,
      score: 0.72,
      winningChunkId: 2,
      winningChunkIndex: 0,
      textSourceKind: 'native',
      charOffsetStart: 0,
      charOffsetEnd: 20,
      truncated: false,
      normalizedCharCount: 20,
      indexedCharCount: 20,
      coverageRatio: 1,
      originalPath: 'D:\\docs\\staircase.pdf',
      fileName: 'staircase.pdf',
      extension: '.pdf',
      winningSnippet: 'Spiral staircase specs',
      byteSize: 4096
    })
    expect(parsedDocItem.success).toBe(true)
    if (parsedDocItem.success) {
      expect(parsedDocItem.data.byteSize).toBe(4096)
    }
  })

  it('filters catalog photos by filenameQuery case-insensitively with SQL LIKE escaping', () => {
    const dir = makeTempDir('pv-all-items-photo-fn-')
    const catalog = CatalogDatabase.open({ catalogPath: join(dir, 'catalog.db') })
    try {
      const db = catalog.getRawDatabaseForTesting()
      const now = 1_700_000_000_000
      const srcRes = db
        .prepare(
          `INSERT INTO sources (root_path, normalized_root_path, created_at_ms, updated_at_ms)
           VALUES ('D:\\fixtures\\photos', 'd:\\fixtures\\photos', ?, ?);`
        )
        .run(now, now)
      const sourceId = Number(srcRes.lastInsertRowid)

      const insertPhoto = (fileName: string, ext: string, byteSize: number) => {
        const fRes = db
          .prepare(
            `INSERT INTO file_locations (
               source_id, original_path, normalized_path, file_name, extension, category, media_kind, created_at_ms, updated_at_ms
             ) VALUES (?, ?, ?, ?, ?, 'photo', 'photo', ?, ?);`
          )
          .run(
            sourceId,
            `D:\\fixtures\\photos\\${fileName}`,
            `d:\\fixtures\\photos\\${fileName.toLowerCase()}`,
            fileName,
            ext,
            now,
            now
          )
        const fileId = Number(fRes.lastInsertRowid)
        db.prepare(
          `INSERT INTO discovery_observations (
             file_location_id, byte_size, filesystem_birthtime_ms, filesystem_mtime_ms, observed_at_ms, last_seen_at_ms, is_current
           ) VALUES (?, ?, ?, ?, ?, ?, 1);`
        ).run(fileId, byteSize, now, now, now, now)
      }

      insertPhoto('Oak_Staircase_01.jpg', '.jpg', 2048)
      insertPhoto('staircase%plan.png', '.png', 1024)
      insertPhoto('garden_patio.jpg', '.jpg', 4096)

      const res = catalog.queryFileLocations({
        category: 'photo',
        filenameQuery: 'staircase',
        offset: 0,
        limit: 20
      })
      expect(res.totalCount).toBe(2)
      expect(res.items.map((p) => p.fileName)).toEqual([
        'Oak_Staircase_01.jpg',
        'staircase%plan.png'
      ])

      const escapedRes = catalog.queryFileLocations({
        category: 'photo',
        filenameQuery: '%plan',
        offset: 0,
        limit: 20
      })
      expect(escapedRes.totalCount).toBe(1)
      expect(escapedRes.items[0]?.fileName).toBe('staircase%plan.png')

      const combinedFilterRes = catalog.queryFileLocations({
        category: 'photo',
        filenameQuery: 'staircase',
        fileTypeBasis: 'filename_extension',
        fileTypeValue: '.jpg',
        offset: 0,
        limit: 20
      })
      expect(combinedFilterRes.totalCount).toBe(1)
      expect(combinedFilterRes.items[0]?.fileName).toBe('Oak_Staircase_01.jpg')
    } finally {
      catalog.close()
    }
  })

  it('hydrates byteSize on HydratedDocSearchItem in DocumentSemanticRepository.searchDocumentChunksBounded', () => {
    const dir = makeTempDir('pv-all-items-doc-size-')
    const catalog = CatalogDatabase.open({ catalogPath: join(dir, 'catalog.db') })
    try {
      const db = catalog.getRawDatabaseForTesting()
      const now = 1_700_000_000_000
      const srcRes = db
        .prepare(
          `INSERT INTO sources (root_path, normalized_root_path, created_at_ms, updated_at_ms)
           VALUES ('D:\\fixtures\\docs', 'd:\\fixtures\\docs', ?, ?);`
        )
        .run(now, now)
      const sourceId = Number(srcRes.lastInsertRowid)
      const fileName = 'staircase_specs.txt'
      const text = 'Custom oak staircase handrail measurements and balustrade details.'
      const byteSize = 8192
      const sha = sha256Hex(fileName)

      const fRes = db
        .prepare(
          `INSERT INTO file_locations (
             source_id, original_path, normalized_path, file_name, extension, category, created_at_ms, updated_at_ms
           ) VALUES (?, ?, ?, ?, '.txt', 'document', ?, ?);`
        )
        .run(
          sourceId,
          `D:\\fixtures\\docs\\${fileName}`,
          `d:\\fixtures\\docs\\${fileName}`,
          fileName,
          now,
          now
        )
      const fileId = Number(fRes.lastInsertRowid)
      const dRes = db
        .prepare(
          `INSERT INTO discovery_observations (
             file_location_id, byte_size, filesystem_birthtime_ms, filesystem_mtime_ms, observed_at_ms, last_seen_at_ms, is_current
           ) VALUES (?, ?, ?, ?, ?, ?, 1);`
        )
        .run(fileId, byteSize, now, now, now, now)
      const obsId = Number(dRes.lastInsertRowid)
      db.prepare(
        `INSERT INTO hash_observations (
           file_location_id, discovery_observation_id, sha256, observed_byte_size, observed_mtime_ms, hashed_at_ms, is_active
         ) VALUES (?, ?, ?, ?, ?, ?, 1);`
      ).run(fileId, obsId, sha, byteSize, now, now)

      const rev = buildDocumentContentRevision({
        discoveryObservationId: obsId,
        byteSize,
        filesystemMtimeMs: now,
        activeHash: sha
      })
      const eRes = db
        .prepare(
          `INSERT INTO document_extractions (
             file_location_id, discovery_observation_id, content_sha256, observed_byte_size, observed_mtime_ms,
             content_revision, recipe_version, extraction_status, extracted_text, extracted_char_count, is_current, extracted_at_ms
           ) VALUES (?, ?, ?, ?, ?, ?, ?, 'extracted', ?, ?, 1, ?);`
        )
        .run(
          fileId,
          obsId,
          sha,
          byteSize,
          now,
          rev,
          DOCUMENT_EXTRACTION_RECIPE_VERSION,
          text,
          text.length,
          now
        )

      const norm = normalizeDocumentText(text)
      catalog.getDocumentSemanticRepository().commitTrackChunks({
        jobId: null,
        fileLocationId: fileId,
        textSourceKind: 'native',
        discoveryObservationId: obsId,
        observedByteSize: byteSize,
        observedMtimeMs: now,
        contentSha256: sha,
        contentRevision: rev,
        sourceExtractionId: Number(eRes.lastInsertRowid),
        sourceRecipeVersion: DOCUMENT_EXTRACTION_RECIPE_VERSION,
        sourceOcrModelId: null,
        sourceOcrModelManifestSha256: null,
        sourceOcrLanguage: null,
        normalizedTextSha256: computeNormalizedTextSha256(norm),
        compat: DEFAULT_DOC_SEMANTIC_COMPATIBILITY_SPEC,
        status: 'indexed',
        normalizedCharCount: norm.length,
        indexedCharCount: norm.length,
        coverageRatio: 1,
        truncated: false,
        truncationReason: null,
        totalTokenCount: 8,
        uniqueIndexedTokenCount: 8,
        emittedChunkTokenSum: 8,
        chunks: [
          {
            chunk: {
              chunkIndex: 0,
              charOffsetStart: 0,
              charOffsetEnd: norm.length,
              contentTokenCount: 8,
              text: norm
            },
            vector: makeUnitVec(0)
          }
        ]
      })

      const result = catalog
        .getDocumentSemanticRepository()
        .searchDocumentChunksBounded(makeUnitVec(0), { limit: 10, offset: 0 })
      expect(result.items).toHaveLength(1)
      expect(result.items[0]?.byteSize).toBe(8192)
    } finally {
      catalog.close()
    }
  })
})
