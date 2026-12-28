/**
 * Personal Vault — Document Visual Embeddings Repository (Migration 30)
 *
 * Stores and searches CLIP image embeddings extracted from embedded DOCX images
 * and rendered PDF pages strictly separately from BGE text embeddings.
 */

import type { DatabaseSync } from 'node:sqlite'
import { SEMANTIC_EMBEDDING_BYTE_LENGTH, SEMANTIC_EMBEDDING_DIMENSIONS } from '../semantic/manifest'
import {
  tryDeserializeEmbeddingVector,
  validateAndSerializeEmbeddingVector,
  validateEmbeddingVector
} from '../semantic/vector'

function computeDotProduct(a: Float32Array, b: Float32Array): number {
  let sum = 0
  const len = Math.min(a.length, b.length)
  for (let i = 0; i < len; i++) {
    sum += (a[i] ?? 0) * (b[i] ?? 0)
  }
  return sum
}

export interface DocumentVisualModelMeta {
  readonly modelId: string
  readonly modelCommit: string
  readonly modelManifestSha256: string
  readonly preprocessingVersion: string
  readonly dimensions?: number
}

export interface DocumentVisualEmbeddingInput {
  readonly sourceKind: 'pdf_page' | 'docx_image'
  readonly pageNumber: number | null
  readonly imageRef: string
  readonly vector: Float32Array
}

export interface DocumentVisualCandidate {
  readonly fileLocationId: number
  readonly discoveryObservationId: number
  readonly originalPath: string
  readonly originalFilename: string
  readonly extension: string
  readonly contentSha256: string
  readonly contentRevision: string
}

export interface DocumentVisualCoverage {
  readonly totalCandidates: number
  readonly indexedDocuments: number
  readonly pendingDocuments: number
  readonly totalEmbeddings: number
}

export interface DocumentVisualSearchMatch {
  readonly fileLocationId: number
  readonly originalPath: string
  readonly originalFilename: string
  readonly extension: string
  readonly sourceKind: 'pdf_page' | 'docx_image'
  readonly pageNumber: number | null
  readonly imageRef: string
  readonly score: number
  readonly provenanceLabel: string
}

export function formatDocumentVisualProvenance(
  sourceKind: 'pdf_page' | 'docx_image',
  pageNumber: number | null,
  imageRef: string
): string {
  if (sourceKind === 'pdf_page' && pageNumber !== null && pageNumber >= 1) {
    return `Found in image on page ${pageNumber}`
  }
  const cleanName = imageRef.split('/').pop()
  if (cleanName && cleanName.length > 0 && cleanName.length <= 48) {
    return `Found in embedded image (${cleanName})`
  }
  return 'Found in embedded image'
}

export function replaceDocumentVisualEmbeddings(
  db: DatabaseSync,
  params: {
    readonly fileLocationId: number
    readonly discoveryObservationId: number
    readonly contentSha256: string
    readonly contentRevision: string
    readonly modelMeta: DocumentVisualModelMeta
    readonly embeddings: readonly DocumentVisualEmbeddingInput[]
    readonly createdAtMs?: number
  }
): number {
  const dims = params.modelMeta.dimensions ?? SEMANTIC_EMBEDDING_DIMENSIONS
  const nowMs = params.createdAtMs ?? Date.now()
  const serialized = params.embeddings.map((entry) => ({
    entry,
    blob: validateAndSerializeEmbeddingVector(entry.vector, dims)
  }))

  db.exec('BEGIN IMMEDIATE;')
  try {
    db.prepare(
      `UPDATE document_visual_embeddings
       SET is_current = 0
       WHERE file_location_id = ?
         AND model_id = ?
         AND model_commit = ?
         AND model_manifest_sha256 = ?
         AND preprocessing_version = ?
         AND is_current = 1`
    ).run(
      params.fileLocationId,
      params.modelMeta.modelId,
      params.modelMeta.modelCommit,
      params.modelMeta.modelManifestSha256,
      params.modelMeta.preprocessingVersion
    )

    const insertStmt = db.prepare(
      `INSERT INTO document_visual_embeddings (
        file_location_id,
        discovery_observation_id,
        content_sha256,
        content_revision,
        source_kind,
        page_number,
        image_ref,
        model_id,
        model_commit,
        model_manifest_sha256,
        preprocessing_version,
        embedding_dimensions,
        embedding_blob,
        created_at_ms,
        is_current
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`
    )

    for (const { entry, blob } of serialized) {
      insertStmt.run(
        params.fileLocationId,
        params.discoveryObservationId,
        params.contentSha256,
        params.contentRevision,
        entry.sourceKind,
        entry.pageNumber,
        entry.imageRef,
        params.modelMeta.modelId,
        params.modelMeta.modelCommit,
        params.modelMeta.modelManifestSha256,
        params.modelMeta.preprocessingVersion,
        dims,
        blob,
        nowMs
      )
    }

    db.exec('COMMIT;')
    return serialized.length
  } catch (err) {
    try {
      db.exec('ROLLBACK;')
    } catch {
      // Preserve original error if rollback itself fails
    }
    throw err
  }
}

export function listDocumentsNeedingVisualIndex(
  db: DatabaseSync,
  modelMeta: DocumentVisualModelMeta,
  limit = 50
): DocumentVisualCandidate[] {
  const safeLimit = Math.max(1, Math.min(500, Math.floor(limit)))
  const rows = db
    .prepare(
      `SELECT
         fl.id AS file_location_id,
         obs.id AS discovery_observation_id,
         fl.original_path,
         fl.file_name AS original_filename,
         LOWER(fl.extension) AS extension,
         ho.sha256 AS content_sha256,
         ('rev:' || obs.id || ':' || obs.byte_size || ':' || COALESCE(obs.filesystem_mtime_ms, 0) || ':' || ho.sha256) AS content_revision
       FROM file_locations fl
       INNER JOIN discovery_observations obs
         ON obs.file_location_id = fl.id AND obs.is_current = 1
       INNER JOIN hash_observations ho
         ON ho.discovery_observation_id = obs.id AND ho.is_active = 1
       WHERE LOWER(fl.extension) IN ('.pdf', '.docx')
         AND NOT EXISTS (
           SELECT 1
           FROM document_visual_embeddings dve
           WHERE dve.file_location_id = fl.id
             AND dve.discovery_observation_id = obs.id
             AND dve.content_sha256 = ho.sha256
             AND dve.model_id = ?
             AND dve.model_commit = ?
             AND dve.model_manifest_sha256 = ?
             AND dve.preprocessing_version = ?
             AND dve.is_current = 1
         )
       ORDER BY fl.id ASC
       LIMIT ?`
    )
    .all(
      modelMeta.modelId,
      modelMeta.modelCommit,
      modelMeta.modelManifestSha256,
      modelMeta.preprocessingVersion,
      safeLimit
    ) as Array<{
    file_location_id: number
    discovery_observation_id: number
    original_path: string
    original_filename: string
    extension: string
    content_sha256: string
    content_revision: string
  }>

  return rows.map((r) => ({
    fileLocationId: r.file_location_id,
    discoveryObservationId: r.discovery_observation_id,
    originalPath: r.original_path,
    originalFilename: r.original_filename,
    extension: r.extension,
    contentSha256: r.content_sha256,
    contentRevision: r.content_revision
  }))
}

export function getDocumentVisualCoverage(
  db: DatabaseSync,
  modelMeta: DocumentVisualModelMeta
): DocumentVisualCoverage {
  const candRow = db
    .prepare(
      `SELECT COUNT(*) AS cnt
       FROM file_locations fl
       INNER JOIN discovery_observations obs
         ON obs.file_location_id = fl.id AND obs.is_current = 1
       INNER JOIN hash_observations ho
         ON ho.discovery_observation_id = obs.id AND ho.is_active = 1
       WHERE LOWER(fl.extension) IN ('.pdf', '.docx')`
    )
    .get() as { cnt: number }

  const indexedRow = db
    .prepare(
      `SELECT
         COUNT(DISTINCT dve.file_location_id) AS docs,
         COUNT(*) AS embeddings
       FROM document_visual_embeddings dve
       INNER JOIN file_locations fl
         ON fl.id = dve.file_location_id
       INNER JOIN discovery_observations obs
         ON obs.id = dve.discovery_observation_id AND obs.is_current = 1
       INNER JOIN hash_observations ho
         ON ho.discovery_observation_id = obs.id
        AND ho.is_active = 1
        AND ho.sha256 = dve.content_sha256
       WHERE LOWER(fl.extension) IN ('.pdf', '.docx')
         AND dve.model_id = ?
         AND dve.model_commit = ?
         AND dve.model_manifest_sha256 = ?
         AND dve.preprocessing_version = ?
         AND dve.is_current = 1`
    )
    .get(
      modelMeta.modelId,
      modelMeta.modelCommit,
      modelMeta.modelManifestSha256,
      modelMeta.preprocessingVersion
    ) as { docs: number; embeddings: number }

  const totalCandidates = candRow?.cnt ?? 0
  const indexedDocuments = indexedRow?.docs ?? 0
  return {
    totalCandidates,
    indexedDocuments,
    pendingDocuments: Math.max(0, totalCandidates - indexedDocuments),
    totalEmbeddings: indexedRow?.embeddings ?? 0
  }
}

export function searchDocumentVisualEmbeddings(
  db: DatabaseSync,
  params: {
    readonly queryVector: Float32Array
    readonly modelMeta: DocumentVisualModelMeta
    readonly limit?: number
    readonly offset?: number
    readonly minScore?: number
  }
): DocumentVisualSearchMatch[] {
  return searchDocumentVisualEmbeddingsPaginated(db, params).matches
}

export function searchDocumentVisualEmbeddingsPaginated(
  db: DatabaseSync,
  params: {
    readonly queryVector: Float32Array
    readonly modelMeta: DocumentVisualModelMeta
    readonly limit?: number
    readonly offset?: number
    readonly minScore?: number
    readonly signal?: AbortSignal
  }
): {
  readonly matches: DocumentVisualSearchMatch[]
  readonly totalCount: number
  readonly offset: number
  readonly limit: number
  readonly hasMore: boolean
  readonly cancelled?: boolean
} {
  const dims = params.modelMeta.dimensions ?? SEMANTIC_EMBEDDING_DIMENSIONS
  validateEmbeddingVector(params.queryVector, dims)
  const expectedBytes =
    dims === SEMANTIC_EMBEDDING_DIMENSIONS ? SEMANTIC_EMBEDDING_BYTE_LENGTH : dims * 4
  const limit = Math.max(1, Math.min(200, Math.floor(params.limit ?? 25)))
  const offset = Math.max(0, Math.floor(params.offset ?? 0))
  const minScore = params.minScore ?? 0.2

  if (params.signal?.aborted) {
    return {
      matches: [],
      totalCount: 0,
      offset,
      limit,
      hasMore: false,
      cancelled: true
    }
  }

  const stmt = db.prepare(
    `SELECT
       dve.file_location_id,
       fl.original_path,
       fl.file_name AS original_filename,
       LOWER(fl.extension) AS extension,
       dve.source_kind,
       dve.page_number,
       dve.image_ref,
       dve.embedding_dimensions,
       dve.embedding_blob
     FROM document_visual_embeddings dve
     INNER JOIN file_locations fl
       ON fl.id = dve.file_location_id
     INNER JOIN discovery_observations obs
       ON obs.id = dve.discovery_observation_id AND obs.is_current = 1
     INNER JOIN hash_observations ho
       ON ho.discovery_observation_id = obs.id
      AND ho.is_active = 1
      AND ho.sha256 = dve.content_sha256
     WHERE LOWER(fl.extension) IN ('.pdf', '.docx')
       AND dve.model_id = ?
       AND dve.model_commit = ?
       AND dve.model_manifest_sha256 = ?
       AND dve.preprocessing_version = ?
       AND dve.is_current = 1`
  )

  const bestByDoc = new Map<number, DocumentVisualSearchMatch>()

  for (const row of stmt.iterate(
    params.modelMeta.modelId,
    params.modelMeta.modelCommit,
    params.modelMeta.modelManifestSha256,
    params.modelMeta.preprocessingVersion
  ) as Iterable<{
    file_location_id: number
    original_path: string
    original_filename: string
    extension: string
    source_kind: 'pdf_page' | 'docx_image'
    page_number: number | null
    image_ref: string
    embedding_dimensions: number
    embedding_blob: Uint8Array
  }>) {
    if (params.signal?.aborted) {
      return {
        matches: [],
        totalCount: 0,
        offset,
        limit,
        hasMore: false,
        cancelled: true
      }
    }
    if (row.embedding_dimensions !== dims || row.embedding_blob.byteLength !== expectedBytes) {
      continue
    }
    const vec = tryDeserializeEmbeddingVector(row.embedding_blob, dims)
    if (!vec) continue
    const score = computeDotProduct(params.queryVector, vec)
    if (!Number.isFinite(score) || score < minScore) continue

    const existing = bestByDoc.get(row.file_location_id)
    if (!existing || score > existing.score) {
      bestByDoc.set(row.file_location_id, {
        fileLocationId: row.file_location_id,
        originalPath: row.original_path,
        originalFilename: row.original_filename,
        extension: row.extension,
        sourceKind: row.source_kind,
        pageNumber: row.page_number,
        imageRef: row.image_ref,
        score,
        provenanceLabel: formatDocumentVisualProvenance(
          row.source_kind,
          row.page_number,
          row.image_ref
        )
      })
    }
  }

  const ranked = Array.from(bestByDoc.values()).sort(
    (a, b) => b.score - a.score || a.fileLocationId - b.fileLocationId
  )
  const page = ranked.slice(offset, offset + limit)
  return {
    matches: page,
    totalCount: ranked.length,
    offset,
    limit,
    hasMore: offset + page.length < ranked.length
  }
}
