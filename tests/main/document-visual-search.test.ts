// @vitest-environment node
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zipSync } from 'fflate'
import { afterEach, describe, expect, it } from 'vitest'
import { CatalogDatabase } from '../../src/main/services/catalog/database'
import {
  formatDocumentVisualProvenance,
  replaceDocumentVisualEmbeddings,
  searchDocumentVisualEmbeddings
} from '../../src/main/services/catalog/document-visual-repository'
import { DocumentVisualSearchCoordinator } from '../../src/main/services/documents/visual-search-coordinator'
import { normalizeEmbeddingVector } from '../../src/main/services/semantic/vector'

function makeUnitVec(seedIndex: number, dims = 512): Float32Array {
  const arr = new Float32Array(dims)
  arr[seedIndex % dims] = 1
  return normalizeEmbeddingVector(arr, dims)
}

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

describe('DocumentVisualSearch (Migration 30 + repository + coordinator)', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('formats explicit PDF page and DOCX embedded image provenance labels', () => {
    expect(formatDocumentVisualProvenance('pdf_page', 3, 'page:3')).toBe('Found in image on page 3')
    expect(formatDocumentVisualProvenance('docx_image', null, 'word/media/buffalo.png')).toBe(
      'Found in embedded image (buffalo.png)'
    )
  })

  it('indexes an unlabelled DOCX embedded image, preserves original bytes, and finds it via visual search', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pv-doc-visual-'))
    tempDirs.push(dir)

    const dbPath = join(dir, 'vault-catalog.db')
    const docPath = join(dir, 'field-notes.docx')
    const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])
    const docxBytes = Buffer.from(
      zipSync({
        'word/document.xml': Buffer.from('<w:document><w:body><w:p/></w:body></w:document>'),
        'word/media/buffalo.png': fakePng
      })
    )
    writeFileSync(docPath, docxBytes)
    const originalHash = sha256(readFileSync(docPath))

    const catalog = CatalogDatabase.open({ catalogPath: dbPath })
    try {
      const now = Date.now()
      const db = catalog.getRawDb()
      const source = catalog.registerSource(dir)
      const loc = db
        .prepare(
          `INSERT INTO file_locations (source_id, original_path, normalized_path, file_name, extension, category, created_at_ms, updated_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          source.id,
          docPath,
          docPath.toLowerCase(),
          'field-notes.docx',
          '.docx',
          'document',
          now,
          now
        )
      const fileLocationId = Number(loc.lastInsertRowid)
      const obs = db
        .prepare(
          `INSERT INTO discovery_observations (file_location_id, byte_size, filesystem_birthtime_ms, filesystem_mtime_ms, observed_at_ms, last_seen_at_ms, is_current)
           VALUES (?, ?, ?, ?, ?, ?, 1)`
        )
        .run(fileLocationId, docxBytes.length, now, now, now, now)
      const observationId = Number(obs.lastInsertRowid)
      db.prepare(
        `INSERT INTO hash_observations (file_location_id, discovery_observation_id, sha256, observed_byte_size, observed_mtime_ms, hashed_at_ms, is_active)
         VALUES (?, ?, ?, ?, ?, ?, 1)`
      ).run(fileLocationId, observationId, originalHash, docxBytes.length, now, now)

      const buffaloVec = makeUnitVec(42)
      const unrelatedVec = makeUnitVec(7)

      const coordinator = new DocumentVisualSearchCoordinator({
        catalog,
        getModelInstallDir: () => null,
        embedImage: async () => buffaloVec,
        embedText: async (q) => (q.toLowerCase().includes('buffalo') ? buffaloVec : unrelatedVec)
      })

      const beforeCoverage = coordinator.getCoverage()
      expect(beforeCoverage.totalCandidates).toBe(1)
      expect(beforeCoverage.indexedDocuments).toBe(0)
      expect(beforeCoverage.pendingDocuments).toBe(1)

      const summary = await coordinator.indexPendingDocuments({ limit: 10 })
      expect(summary.indexedDocuments).toBe(1)
      expect(summary.embeddingsStored).toBe(1)
      expect(summary.coverage.indexedDocuments).toBe(1)
      expect(summary.coverage.pendingDocuments).toBe(0)

      // Source file strictly untouched
      expect(sha256(readFileSync(docPath))).toBe(originalHash)

      // Search finds the document even with zero matching text
      const hit = await coordinator.searchByText('buffalo', { limit: 10, minScore: 0.5 })
      expect(hit.modelReady).toBe(true)
      expect(hit.matches).toHaveLength(1)
      expect(hit.matches[0]?.originalFilename).toBe('field-notes.docx')
      expect(hit.matches[0]?.sourceKind).toBe('docx_image')
      expect(hit.matches[0]?.provenanceLabel).toBe('Found in embedded image (buffalo.png)')
      expect(hit.matches[0]?.score).toBeGreaterThan(0.99)

      // Unrelated query returns no false match
      const miss = await coordinator.searchByText('airplane', { limit: 10, minScore: 0.5 })
      expect(miss.matches).toHaveLength(0)

      // Verify PDF page provenance picks highest-scoring page
      const pdfVec = makeUnitVec(99)
      const modelMeta = coordinator.getModelMeta()
      replaceDocumentVisualEmbeddings(db, {
        fileLocationId,
        discoveryObservationId: observationId,
        contentSha256: originalHash,
        contentRevision: `rev:${observationId}:${docxBytes.length}:0:${originalHash}`,
        modelMeta,
        embeddings: [
          { sourceKind: 'pdf_page', pageNumber: 1, imageRef: 'page:1', vector: unrelatedVec },
          { sourceKind: 'pdf_page', pageNumber: 3, imageRef: 'page:3', vector: pdfVec }
        ]
      })
      const pdfMatches = searchDocumentVisualEmbeddings(db, {
        queryVector: pdfVec,
        modelMeta,
        limit: 5,
        minScore: 0.5
      })
      expect(pdfMatches).toHaveLength(1)
      expect(pdfMatches[0]?.provenanceLabel).toBe('Found in image on page 3')

      // Corrupt embedding blob is skipped safely instead of crashing search
      const badBlob = Buffer.alloc(512 * 4)
      db.prepare(
        `INSERT INTO document_visual_embeddings (
          file_location_id, discovery_observation_id, content_sha256, content_revision,
          source_kind, page_number, image_ref, model_id, model_commit, model_manifest_sha256,
          preprocessing_version, embedding_dimensions, embedding_blob, created_at_ms, is_current
        ) VALUES (?, ?, ?, ?, 'pdf_page', 9, 'page:9', ?, ?, ?, ?, 512, ?, ?, 1)`
      ).run(
        fileLocationId,
        observationId,
        originalHash,
        `rev:${observationId}:${docxBytes.length}:0:${originalHash}`,
        modelMeta.modelId,
        modelMeta.modelCommit,
        modelMeta.modelManifestSha256,
        modelMeta.preprocessingVersion,
        badBlob,
        Date.now()
      )
      const resilientMatches = searchDocumentVisualEmbeddings(db, {
        queryVector: pdfVec,
        modelMeta,
        limit: 5,
        minScore: 0.5
      })
      expect(resilientMatches).toHaveLength(1)
      expect(resilientMatches[0]?.provenanceLabel).toBe('Found in image on page 3')

      // modelReady: false when no model directory or custom embedder is configured
      const noModelCoordinator = new DocumentVisualSearchCoordinator({
        catalog,
        getModelInstallDir: () => null
      })
      const noModelIndex = await noModelCoordinator.indexPendingDocuments({ limit: 5 })
      expect(noModelIndex.modelReady).toBe(false)
      const noModelSearch = await noModelCoordinator.searchByText('buffalo')
      expect(noModelSearch.modelReady).toBe(false)
      expect(noModelSearch.matches).toEqual([])
    } finally {
      catalog.close()
    }
  })

  it('does not commit partial embeddings when aborted mid-document', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pv-doc-vis-abort-'))
    tempDirs.push(dir)
    const dbPath = join(dir, 'vault-catalog.db')
    const docPath = join(dir, 'two-images.docx')
    const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])
    const docxBytes = Buffer.from(
      zipSync({
        'word/document.xml': Buffer.from('<w:document><w:body><w:p/></w:body></w:document>'),
        'word/media/img1.png': fakePng,
        'word/media/img2.png': fakePng
      })
    )
    writeFileSync(docPath, docxBytes)
    const originalHash = sha256(docxBytes)

    const catalog = CatalogDatabase.open({ catalogPath: dbPath })
    try {
      const now = Date.now()
      const db = catalog.getRawDb()
      const source = catalog.registerSource(dir)
      const loc = db
        .prepare(
          `INSERT INTO file_locations (source_id, original_path, normalized_path, file_name, extension, category, created_at_ms, updated_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          source.id,
          docPath,
          docPath.toLowerCase(),
          'two-images.docx',
          '.docx',
          'document',
          now,
          now
        )
      const fileLocationId = Number(loc.lastInsertRowid)
      const obs = db
        .prepare(
          `INSERT INTO discovery_observations (file_location_id, byte_size, filesystem_birthtime_ms, filesystem_mtime_ms, observed_at_ms, last_seen_at_ms, is_current)
           VALUES (?, ?, ?, ?, ?, ?, 1)`
        )
        .run(fileLocationId, docxBytes.length, now, now, now, now)
      const observationId = Number(obs.lastInsertRowid)
      db.prepare(
        `INSERT INTO hash_observations (file_location_id, discovery_observation_id, sha256, observed_byte_size, observed_mtime_ms, hashed_at_ms, is_active)
         VALUES (?, ?, ?, ?, ?, ?, 1)`
      ).run(fileLocationId, observationId, originalHash, docxBytes.length, now, now)

      const ac = new AbortController()
      let calls = 0
      const coordinator = new DocumentVisualSearchCoordinator({
        catalog,
        getModelInstallDir: () => null,
        embedImage: async () => {
          calls += 1
          ac.abort()
          return makeUnitVec(calls)
        }
      })

      const summary = await coordinator.indexPendingDocuments({ limit: 5, signal: ac.signal })
      expect(summary.indexedDocuments).toBe(0)
      expect(summary.embeddingsStored).toBe(0)
      expect(summary.coverage.pendingDocuments).toBe(1)
    } finally {
      catalog.close()
    }
  })
})
