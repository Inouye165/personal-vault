/**
 * Personal Vault — Document Visual Search Coordinator (Phase D2)
 *
 * Indexes embedded images from DOCX files and rendered PDF pages with the
 * existing local CLIP ViT-B/32 vision encoder into `document_visual_embeddings`
 * (Migration 30), and answers text queries against those visual vectors with
 * explicit page/image provenance.
 *
 * Original documents remain strictly read-only.
 */

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type * as OrtType from 'onnxruntime-node'
import sharp from 'sharp'

sharp.cache(false)
sharp.concurrency(1)
import { resolveReadableFileLocation } from '../backup/recovered-file-resolver'
import {
  getDocumentVisualCoverage,
  listDocumentsNeedingVisualIndex,
  replaceDocumentVisualEmbeddings,
  searchDocumentVisualEmbeddingsPaginated,
  type DocumentVisualCoverage,
  type DocumentVisualModelMeta,
  type DocumentVisualSearchMatch
} from '../catalog/document-visual-repository'
import type { CatalogDatabase } from '../catalog/database'
import {
  CLIP_IMAGE_SIZE,
  CLIP_MEAN,
  CLIP_STD,
  SEMANTIC_EMBEDDING_DIMENSIONS,
  SEMANTIC_MODEL_COMMIT,
  SEMANTIC_MODEL_ID,
  SEMANTIC_PREPROCESSING_VERSION,
  computeManifestSha256
} from '../semantic/manifest'
import type { OnnxMediaWorkerClient } from '../onnx/media-inference-client'
import { embedQueryText } from '../semantic/text-embedder'
import { normalizeEmbeddingVector } from '../semantic/vector'
import {
  extractVisualsFromDocumentFile,
  type DocumentVisualExtractionLimits
} from './visual-extractor'

export interface DocumentVisualSearchCoordinatorOptions {
  readonly catalog: CatalogDatabase
  readonly getModelInstallDir: () => string | null
  readonly onnxClient?: OnnxMediaWorkerClient
  readonly extractionLimits?: Partial<DocumentVisualExtractionLimits>
  readonly modelMeta?: DocumentVisualModelMeta
  readonly embedImage?: (imageBytes: Buffer) => Promise<Float32Array | null>
  readonly embedText?: (query: string, signal?: AbortSignal) => Promise<Float32Array | null>
}

export interface DocumentVisualIndexSummary {
  readonly processedDocuments: number
  readonly indexedDocuments: number
  readonly skippedDocuments: number
  readonly truncatedDocuments: number
  readonly embeddingsStored: number
  readonly modelReady: boolean
  readonly coverage: DocumentVisualCoverage
}

export class DocumentVisualSearchCoordinator {
  private readonly catalog: CatalogDatabase
  private readonly getModelInstallDir: () => string | null
  private readonly onnxClient?: OnnxMediaWorkerClient
  private readonly extractionLimits: Partial<DocumentVisualExtractionLimits>
  private readonly modelMeta: DocumentVisualModelMeta
  private readonly customEmbedImage?: (imageBytes: Buffer) => Promise<Float32Array | null>
  private readonly customEmbedText?: (
    query: string,
    signal?: AbortSignal
  ) => Promise<Float32Array | null>

  private ortModule: typeof OrtType | null = null
  private visionSession: OrtType.InferenceSession | null = null
  private visionSessionPath: string | null = null

  public constructor(options: DocumentVisualSearchCoordinatorOptions) {
    this.catalog = options.catalog
    this.getModelInstallDir = options.getModelInstallDir
    this.onnxClient = options.onnxClient
    this.extractionLimits = options.extractionLimits ?? {}
    this.modelMeta = options.modelMeta ?? {
      modelId: SEMANTIC_MODEL_ID,
      modelCommit: SEMANTIC_MODEL_COMMIT,
      modelManifestSha256: computeManifestSha256(),
      preprocessingVersion: SEMANTIC_PREPROCESSING_VERSION,
      dimensions: SEMANTIC_EMBEDDING_DIMENSIONS
    }
    this.customEmbedImage = options.embedImage
    this.customEmbedText = options.embedText
  }

  public getModelMeta(): DocumentVisualModelMeta {
    return this.modelMeta
  }

  public getCoverage(): DocumentVisualCoverage {
    return getDocumentVisualCoverage(this.catalog.getRawDb(), this.modelMeta)
  }

  private async getVisionSession(): Promise<OrtType.InferenceSession | null> {
    const modelDir = this.getModelInstallDir()
    if (!modelDir) return null
    const visionPath = join(modelDir, 'onnx', 'vision_model_quantized.onnx')
    if (!existsSync(visionPath)) return null

    if (this.visionSession && this.visionSessionPath === visionPath) {
      return this.visionSession
    }
    if (this.visionSession) {
      try {
        await this.visionSession.release()
      } catch {
        // ignore release error
      }
      this.visionSession = null
      this.visionSessionPath = null
    }
    if (!this.ortModule) {
      this.ortModule = await import('onnxruntime-node')
    }
    this.visionSession = await this.ortModule.InferenceSession.create(visionPath, {
      executionProviders: ['cpu'],
      graphOptimizationLevel: 'all'
    })
    this.visionSessionPath = visionPath
    return this.visionSession
  }

  private async embedImageBytes(
    imageBytes: Buffer,
    signal?: AbortSignal
  ): Promise<Float32Array | null> {
    if (this.customEmbedImage) {
      return this.customEmbedImage(imageBytes)
    }
    if (this.onnxClient) {
      const modelDir = this.getModelInstallDir()
      if (!modelDir || !existsSync(join(modelDir, 'onnx', 'vision_model_quantized.onnx'))) {
        return null
      }
      const targetDims = this.modelMeta.dimensions ?? SEMANTIC_EMBEDDING_DIMENSIONS
      return this.onnxClient.embedClipImage(modelDir, imageBytes, targetDims, signal)
    }
    const session = await this.getVisionSession()
    if (!session || !this.ortModule) return null

    const { data, info } = await sharp(imageBytes, { failOn: 'none' })
      .rotate()
      .resize(CLIP_IMAGE_SIZE, CLIP_IMAGE_SIZE, { fit: 'cover', position: 'centre' })
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true })

    if (info.channels !== 3) return null
    const numPixels = CLIP_IMAGE_SIZE * CLIP_IMAGE_SIZE
    const tensorData = new Float32Array(3 * numPixels)
    for (let i = 0; i < numPixels; i++) {
      const r = (data[i * 3] ?? 0) / 255
      const g = (data[i * 3 + 1] ?? 0) / 255
      const b = (data[i * 3 + 2] ?? 0) / 255
      tensorData[i] = (r - CLIP_MEAN[0]) / CLIP_STD[0]
      tensorData[numPixels + i] = (g - CLIP_MEAN[1]) / CLIP_STD[1]
      tensorData[2 * numPixels + i] = (b - CLIP_MEAN[2]) / CLIP_STD[2]
    }

    const inputTensor = new this.ortModule.Tensor('float32', tensorData, [
      1,
      3,
      CLIP_IMAGE_SIZE,
      CLIP_IMAGE_SIZE
    ])
    let outputs: Record<string, OrtType.Tensor> | undefined
    try {
      outputs = await session.run({ pixel_values: inputTensor })
      const outputTensor = outputs.image_embeds ?? Object.values(outputs)[0]
      if (!outputTensor || !(outputTensor.data instanceof Float32Array)) {
        return null
      }
      const targetDims = this.modelMeta.dimensions ?? SEMANTIC_EMBEDDING_DIMENSIONS
      return normalizeEmbeddingVector(outputTensor.data, targetDims)
    } finally {
      inputTensor.dispose?.()
      if (outputs) {
        for (const t of Object.values(outputs)) {
          t?.dispose?.()
        }
      }
    }
  }

  private async embedQuery(query: string, signal?: AbortSignal): Promise<Float32Array | null> {
    if (signal?.aborted) {
      const err = new Error('Document visual search aborted')
      err.name = 'AbortError'
      throw err
    }
    if (this.customEmbedText) {
      return this.customEmbedText(query, signal)
    }
    const modelDir = this.getModelInstallDir()
    if (!modelDir) return null
    if (this.onnxClient) {
      return this.onnxClient.embedClipText(modelDir, query, signal)
    }
    const res = await embedQueryText({ modelDir, queryText: query })
    if (signal?.aborted) {
      const err = new Error('Document visual search aborted')
      err.name = 'AbortError'
      throw err
    }
    if (res.status !== 'ready') return null
    return res.vector
  }

  public async indexPendingDocuments(
    options: {
      readonly limit?: number
      readonly signal?: AbortSignal
    } = {}
  ): Promise<DocumentVisualIndexSummary> {
    const db = this.catalog.getRawDb()
    if (!this.customEmbedImage) {
      const modelDir = this.getModelInstallDir()
      if (!modelDir || !existsSync(join(modelDir, 'onnx', 'vision_model_quantized.onnx'))) {
        return {
          processedDocuments: 0,
          indexedDocuments: 0,
          skippedDocuments: 0,
          truncatedDocuments: 0,
          embeddingsStored: 0,
          modelReady: false,
          coverage: getDocumentVisualCoverage(db, this.modelMeta)
        }
      }
    }

    const candidates = listDocumentsNeedingVisualIndex(db, this.modelMeta, options.limit ?? 25)
    let processedDocuments = 0
    let indexedDocuments = 0
    let skippedDocuments = 0
    let truncatedDocuments = 0
    let embeddingsStored = 0

    for (const candidate of candidates) {
      if (options.signal?.aborted) break
      processedDocuments += 1

      const resolved = resolveReadableFileLocation(this.catalog, candidate.fileLocationId, {
        verifyPayloadHash: false,
        preferVaultCopy: true,
        allowVaultCopyFallbackForUnavailableSource: true
      })
      if (!resolved.ok || !existsSync(resolved.filePath)) {
        skippedDocuments += 1
        continue
      }

      let extracted
      try {
        extracted = await extractVisualsFromDocumentFile(resolved.filePath, this.extractionLimits)
      } catch {
        skippedDocuments += 1
        continue
      }
      if (extracted.truncated) {
        truncatedDocuments += 1
      }
      if (extracted.visuals.length === 0) {
        skippedDocuments += 1
        continue
      }

      const vectors: Array<{
        sourceKind: 'pdf_page' | 'docx_image'
        pageNumber: number | null
        imageRef: string
        vector: Float32Array
      }> = []

      for (const visual of extracted.visuals) {
        if (options.signal?.aborted) break
        try {
          const vec = await this.embedImageBytes(visual.bytes, options.signal)
          if (vec) {
            vectors.push({
              sourceKind: visual.sourceKind,
              pageNumber: visual.pageNumber,
              imageRef: visual.imageRef,
              vector: vec
            })
          }
        } catch {
          // Skip unreadable individual embedded image while keeping rest of document indexed
        }
      }

      if (options.signal?.aborted) {
        break
      }

      if (vectors.length === 0) {
        skippedDocuments += 1
        continue
      }

      embeddingsStored += replaceDocumentVisualEmbeddings(db, {
        fileLocationId: candidate.fileLocationId,
        discoveryObservationId: candidate.discoveryObservationId,
        contentSha256: candidate.contentSha256,
        contentRevision: candidate.contentRevision,
        modelMeta: this.modelMeta,
        embeddings: vectors
      })
      indexedDocuments += 1
    }

    return {
      processedDocuments,
      indexedDocuments,
      skippedDocuments,
      truncatedDocuments,
      embeddingsStored,
      modelReady: true,
      coverage: getDocumentVisualCoverage(db, this.modelMeta)
    }
  }

  public async searchByText(
    query: string,
    options: {
      readonly limit?: number
      readonly offset?: number
      readonly minScore?: number
      readonly signal?: AbortSignal
    } = {}
  ): Promise<{
    readonly modelReady: boolean
    readonly cancelled?: boolean
    readonly matches: readonly DocumentVisualSearchMatch[]
    readonly totalCount: number
    readonly offset: number
    readonly limit: number
    readonly hasMore: boolean
    readonly coverage: DocumentVisualCoverage
  }> {
    const db = this.catalog.getRawDb()
    const safeOffset = Math.max(0, Math.floor(options.offset ?? 0))
    const safeLimit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 25)))
    const cancelledResult = () => ({
      modelReady: true,
      cancelled: true,
      matches: [] as readonly DocumentVisualSearchMatch[],
      totalCount: 0,
      offset: safeOffset,
      limit: safeLimit,
      hasMore: false,
      coverage: getDocumentVisualCoverage(db, this.modelMeta)
    })

    if (options.signal?.aborted) {
      return cancelledResult()
    }

    const trimmed = query.trim()
    if (!trimmed) {
      const modelDir = this.getModelInstallDir()
      const hasVision = Boolean(
        this.customEmbedText ||
        (modelDir && existsSync(join(modelDir, 'onnx', 'vision_model_quantized.onnx')))
      )
      return {
        modelReady: hasVision,
        matches: [],
        totalCount: 0,
        offset: safeOffset,
        limit: safeLimit,
        hasMore: false,
        coverage: getDocumentVisualCoverage(db, this.modelMeta)
      }
    }

    let queryVec: Float32Array | null
    try {
      queryVec = await this.embedQuery(trimmed, options.signal)
    } catch (err) {
      if (options.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
        return cancelledResult()
      }
      throw err
    }

    if (options.signal?.aborted) {
      return cancelledResult()
    }

    if (!queryVec) {
      return {
        modelReady: false,
        matches: [],
        totalCount: 0,
        offset: safeOffset,
        limit: safeLimit,
        hasMore: false,
        coverage: getDocumentVisualCoverage(db, this.modelMeta)
      }
    }

    const paginated = searchDocumentVisualEmbeddingsPaginated(db, {
      queryVector: queryVec,
      modelMeta: this.modelMeta,
      limit: safeLimit,
      offset: safeOffset,
      minScore: options.minScore ?? 0.2,
      signal: options.signal
    })

    if (paginated.cancelled || options.signal?.aborted) {
      return cancelledResult()
    }

    return {
      modelReady: true,
      matches: paginated.matches,
      totalCount: paginated.totalCount,
      offset: paginated.offset,
      limit: paginated.limit,
      hasMore: paginated.hasMore,
      coverage: getDocumentVisualCoverage(db, this.modelMeta)
    }
  }

  public async dispose(): Promise<void> {
    if (this.visionSession) {
      try {
        await this.visionSession.release()
      } catch {
        // ignore
      }
      this.visionSession = null
      this.visionSessionPath = null
    }
  }
}
