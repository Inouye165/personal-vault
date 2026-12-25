/**
 * Personal Vault — Operational Video Visual Indexing & Search Service (Migration 31)
 *
 * Indexes representative timestamped video keyframes using the bundled FFmpeg
 * and local CLIP ViT-B/32 vision encoder:
 * - Bounded sampling (default 6 frames/video, max 512px) in exclusive temp dirs.
 * - Near-duplicate frame suppression (cosine > 0.96 vs prior kept frame).
 * - Incremental indexing & automatic stale-hash invalidation.
 * - Cancellation via AbortSignal; originals remain strictly read-only.
 * - Natural-language filtering for duration ("longer than 5 minutes"), year
 *   ("from 2024"), attention status ("needing attention"), and visual content
 *   with best-matching `timestampMs` for jump-to-moment playback.
 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type * as OrtType from 'onnxruntime-node'
import sharp from 'sharp'
import { resolveReadableFileLocation } from '../backup/recovered-file-resolver'
import type { CatalogDatabase } from '../catalog/database'
import {
  CLIP_IMAGE_SIZE,
  CLIP_MEAN,
  CLIP_STD,
  SEMANTIC_EMBEDDING_DIMENSIONS,
  SEMANTIC_MODEL_ID
} from '../semantic/manifest'
import type { OnnxMediaWorkerClient } from '../onnx/media-inference-client'
import { embedQueryText } from '../semantic/text-embedder'
import {
  normalizeEmbeddingVector,
  tryDeserializeEmbeddingVector,
  validateAndSerializeEmbeddingVector
} from '../semantic/vector'
import { HUMAN_RECOGNITION_VERSION, PET_RECOGNITION_VERSION } from '../people/manifest'
import { probeVideoWithFfprobe, resolveLocalFfmpeg } from './ffmpeg-manager'
import { cleanupKeyframeJobDir, extractVideoKeyframes } from './keyframe-extractor'
import type {
  VideoFrameIdentityDetectResult,
  VideoIdentityModalityAvailability
} from './video-frame-identity-detector'
import { VideoIdentityService, type VideoFrameIdentityDetection } from './video-identity-service'

const NEAR_DUPLICATE_COSINE_THRESHOLD = 0.96

export interface VideoVisualIndexServiceOptions {
  readonly catalog: CatalogDatabase
  readonly userDataDir: string
  readonly resourcesPath?: string | null
  readonly isPackaged?: boolean
  readonly getModelInstallDir: () => string | null
  readonly onnxClient?: OnnxMediaWorkerClient
  readonly embedImage?: (imageBytes: Buffer) => Promise<Float32Array | null>
  readonly embedText?: (query: string) => Promise<Float32Array | null>
  readonly detectFrameIdentities?: (
    imageBytes: Buffer,
    timestampMs: number
  ) => Promise<readonly VideoFrameIdentityDetection[]>
  readonly detectFrameIdentitiesDetailed?: (
    imageBytes: Buffer,
    timestampMs: number,
    options?: {
      readonly runHuman?: boolean
      readonly runPet?: boolean
      readonly signal?: AbortSignal
    }
  ) => Promise<VideoFrameIdentityDetectResult>
  readonly isIdentityDetectorReady?: () => boolean
  readonly getIdentityModalityAvailability?: () => VideoIdentityModalityAvailability
}

export interface VideoVisualCoverage {
  readonly totalVideos: number
  readonly indexedVideos: number
  readonly pendingVideos: number
  readonly totalKeyframes: number
  readonly pendingIdentityVideos: number
  readonly failedIdentityVideos: number
  readonly pendingHumanVideos: number
  readonly pendingPetVideos: number
}

export interface VideoVisualIndexSummary {
  readonly processedVideos: number
  readonly indexedVideos: number
  readonly skippedVideos: number
  readonly keyframesStored: number
  readonly duplicatesSuppressed: number
  readonly toolsAvailable: boolean
  readonly modelReady: boolean
  readonly coverage: VideoVisualCoverage
}

export interface VideoSearchMatch {
  readonly fileLocationId: number
  readonly originalFilename: string
  readonly originalPath: string
  readonly durationMs: number | null
  readonly bestTimestampMs: number | null
  readonly matchReason: string
  readonly score: number
}

export interface ParsedVideoQuery {
  readonly visualText: string
  readonly minDurationMs: number | null
  readonly maxDurationMs: number | null
  readonly year: number | null
  readonly needsAttention: boolean
}

function dot(a: Float32Array, b: Float32Array): number {
  let sum = 0
  const n = Math.min(a.length, b.length)
  for (let i = 0; i < n; i++) sum += (a[i] ?? 0) * (b[i] ?? 0)
  return sum
}

export function parseVideoSearchQuery(rawQuery: string): ParsedVideoQuery {
  let remaining = rawQuery.trim()
  let minDurationMs: number | null = null
  let maxDurationMs: number | null = null
  let year: number | null = null
  let needsAttention = false

  if (/\b(needing attention|needs attention|damaged|broken|unplayable)\b/i.test(remaining)) {
    needsAttention = true
    remaining = remaining
      .replace(/\b(needing attention|needs attention|damaged|broken|unplayable)\b/gi, ' ')
      .trim()
  }

  const longerMin = remaining.match(
    /\b(?:longer than|over|more than)\s+(five|\d+)\s*(?:min|mins|minute|minutes)\b/i
  )
  if (longerMin) {
    const val = longerMin[1]?.toLowerCase() === 'five' ? 5 : Number(longerMin[1])
    if (Number.isFinite(val) && val > 0) minDurationMs = val * 60_000
    remaining = remaining.replace(longerMin[0], ' ').trim()
  }

  const shorterMin = remaining.match(
    /\b(?:shorter than|under|less than)\s+(five|\d+)\s*(?:min|mins|minute|minutes)\b/i
  )
  if (shorterMin) {
    const val = shorterMin[1]?.toLowerCase() === 'five' ? 5 : Number(shorterMin[1])
    if (Number.isFinite(val) && val > 0) maxDurationMs = val * 60_000
    remaining = remaining.replace(shorterMin[0], ' ').trim()
  }

  const yearMatch = remaining.match(/\b(?:from|in)\s+((?:19|20)\d{2})\b/i)
  if (yearMatch) {
    year = Number(yearMatch[1])
    remaining = remaining.replace(yearMatch[0], ' ').trim()
  }

  // Strip leading filler like "videos of", "videos at the", "videos"
  const visualText = remaining
    .replace(/^\s*videos?\s*(?:of|at|with|in|from|containing)?\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim()

  return { visualText, minDurationMs, maxDurationMs, year, needsAttention }
}

const VIDEO_EXTENSIONS_SQL = "('.mp4', '.mov', '.m4v', '.webm', '.avi', '.mkv', '.mpg', '.mpeg')"
const VIDEO_MATCH_SQL = `(fl.media_kind = 'video' OR LOWER(fl.extension) IN ${VIDEO_EXTENSIONS_SQL})`

export class VideoVisualIndexService {
  private readonly catalog: CatalogDatabase
  private readonly userDataDir: string
  private readonly resourcesPath: string | null
  private readonly isPackaged: boolean
  private readonly getModelInstallDir: () => string | null
  private readonly onnxClient?: OnnxMediaWorkerClient
  private readonly customEmbedImage?: (bytes: Buffer) => Promise<Float32Array | null>
  private readonly customEmbedText?: (query: string) => Promise<Float32Array | null>
  private readonly detectFrameIdentities?: (
    bytes: Buffer,
    timestampMs: number
  ) => Promise<readonly VideoFrameIdentityDetection[]>
  private readonly detectFrameIdentitiesDetailed?: (
    bytes: Buffer,
    timestampMs: number,
    options?: {
      readonly runHuman?: boolean
      readonly runPet?: boolean
      readonly signal?: AbortSignal
    }
  ) => Promise<VideoFrameIdentityDetectResult>
  private readonly isIdentityDetectorReady?: () => boolean
  private readonly getIdentityModalityAvailability?: () => VideoIdentityModalityAvailability
  private readonly identityService: VideoIdentityService

  private ortModule: typeof OrtType | null = null
  private visionSession: OrtType.InferenceSession | null = null
  private visionSessionPath: string | null = null
  private visionSessionPromise: Promise<OrtType.InferenceSession | null> | null = null
  private isIndexing = false
  private readonly skippedVideoHashes = new Set<string>()
  private readonly sessionFailedIdentityKeys = new Set<string>()

  public constructor(options: VideoVisualIndexServiceOptions) {
    this.catalog = options.catalog
    this.userDataDir = options.userDataDir
    this.resourcesPath = options.resourcesPath ?? null
    this.isPackaged = options.isPackaged ?? false
    this.getModelInstallDir = options.getModelInstallDir
    this.onnxClient = options.onnxClient
    this.customEmbedImage = options.embedImage
    this.customEmbedText = options.embedText
    this.detectFrameIdentities = options.detectFrameIdentities
    this.detectFrameIdentitiesDetailed = options.detectFrameIdentitiesDetailed
    this.isIdentityDetectorReady = options.isIdentityDetectorReady
    this.getIdentityModalityAvailability = options.getIdentityModalityAvailability
    this.identityService = new VideoIdentityService(options.catalog)
  }

  public resetIdentityRetryState(): void {
    this.sessionFailedIdentityKeys.clear()
  }

  public resetIdentityBackfillTracking(): void {
    this.sessionFailedIdentityKeys.clear()
  }

  private getEffectiveModalityAvailability(): VideoIdentityModalityAvailability {
    if (this.getIdentityModalityAvailability) {
      return this.getIdentityModalityAvailability()
    }
    const ready = Boolean(this.isIdentityDetectorReady?.())
    return { humanAvailable: ready, petAvailable: ready }
  }

  private upsertIdentityProcessingStatus(
    fileLocationId: number,
    contentSha256: string,
    modality: 'human' | 'pet',
    modelVersion: string,
    status: 'completed_with_subjects' | 'completed_no_subjects' | 'failed' | 'interrupted',
    subjectsFound: number,
    errorMessage: string | null
  ): void {
    const db = this.catalog.getRawDb()
    db.prepare(
      `INSERT INTO video_identity_processing (
         file_location_id, content_sha256, modality, model_version, status, subjects_found, error_message, processed_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(file_location_id, modality) DO UPDATE SET
         content_sha256 = excluded.content_sha256,
         model_version = excluded.model_version,
         status = excluded.status,
         subjects_found = excluded.subjects_found,
         error_message = excluded.error_message,
         processed_at_ms = excluded.processed_at_ms`
    ).run(
      fileLocationId,
      contentSha256,
      modality,
      modelVersion,
      status,
      subjectsFound,
      errorMessage,
      Date.now()
    )
  }

  public getCoverage(): VideoVisualCoverage {
    const db = this.catalog.getRawDb()
    const totalRow = db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM file_locations fl
         INNER JOIN discovery_observations obs
           ON obs.file_location_id = fl.id AND obs.is_current = 1
         INNER JOIN hash_observations ho
           ON ho.discovery_observation_id = obs.id AND ho.is_active = 1
         WHERE ${VIDEO_MATCH_SQL}`
      )
      .get() as { cnt: number }

    const indexedRow = db
      .prepare(
        `SELECT COUNT(DISTINCT vk.file_location_id) AS vids, COUNT(*) AS frames
         FROM video_keyframes vk
         INNER JOIN discovery_observations obs
           ON obs.file_location_id = vk.file_location_id AND obs.is_current = 1
         INNER JOIN hash_observations ho
           ON ho.discovery_observation_id = obs.id AND ho.is_active = 1 AND ho.sha256 = vk.content_sha256
         WHERE vk.is_current = 1 AND vk.model_id = ?`
      )
      .get(SEMANTIC_MODEL_ID) as { vids: number; frames: number }

    const avail = this.getEffectiveModalityAvailability()
    let pendingHumanVideos = 0
    let pendingPetVideos = 0
    let pendingIdentityVideos = 0

    let failedIdentityVideos = 0
    if (avail.humanAvailable || avail.petAvailable) {
      const failClauses: string[] = []
      const failParams: string[] = []
      if (avail.humanAvailable) {
        failClauses.push(`(vip.modality = 'human' AND vip.model_version = ?)`)
        failParams.push(HUMAN_RECOGNITION_VERSION)
      }
      if (avail.petAvailable) {
        failClauses.push(`(vip.modality = 'pet' AND vip.model_version = ?)`)
        failParams.push(PET_RECOGNITION_VERSION)
      }
      const failedRow = db
        .prepare(
          `SELECT COUNT(DISTINCT vip.file_location_id) AS cnt
           FROM video_identity_processing vip
           INNER JOIN file_locations fl ON fl.id = vip.file_location_id
           INNER JOIN discovery_observations obs
             ON obs.file_location_id = vip.file_location_id AND obs.is_current = 1
           INNER JOIN hash_observations ho
             ON ho.discovery_observation_id = obs.id AND ho.is_active = 1 AND ho.sha256 = vip.content_sha256
           WHERE ${VIDEO_MATCH_SQL}
             AND vip.status IN ('failed', 'interrupted')
             AND (${failClauses.join(' OR ')})`
        )
        .get(...failParams) as { cnt: number }
      failedIdentityVideos = failedRow?.cnt ?? 0
    }

    if (avail.humanAvailable) {
      const r = db
        .prepare(
          `SELECT COUNT(*) AS cnt
           FROM file_locations fl
           INNER JOIN discovery_observations obs
             ON obs.file_location_id = fl.id AND obs.is_current = 1
           INNER JOIN hash_observations ho
             ON ho.discovery_observation_id = obs.id AND ho.is_active = 1
           WHERE ${VIDEO_MATCH_SQL}
             AND NOT EXISTS (
               SELECT 1 FROM video_identity_processing vip
               WHERE vip.file_location_id = fl.id
                 AND vip.content_sha256 = ho.sha256
                 AND vip.modality = 'human'
                 AND vip.model_version = ?
                 AND vip.status IN ('completed_with_subjects', 'completed_no_subjects')
             )`
        )
        .get(HUMAN_RECOGNITION_VERSION) as { cnt: number }
      pendingHumanVideos = r?.cnt ?? 0
    }

    if (avail.petAvailable) {
      const r = db
        .prepare(
          `SELECT COUNT(*) AS cnt
           FROM file_locations fl
           INNER JOIN discovery_observations obs
             ON obs.file_location_id = fl.id AND obs.is_current = 1
           INNER JOIN hash_observations ho
             ON ho.discovery_observation_id = obs.id AND ho.is_active = 1
           WHERE ${VIDEO_MATCH_SQL}
             AND NOT EXISTS (
               SELECT 1 FROM video_identity_processing vip
               WHERE vip.file_location_id = fl.id
                 AND vip.content_sha256 = ho.sha256
                 AND vip.modality = 'pet'
                 AND vip.model_version = ?
                 AND vip.status IN ('completed_with_subjects', 'completed_no_subjects')
             )`
        )
        .get(PET_RECOGNITION_VERSION) as { cnt: number }
      pendingPetVideos = r?.cnt ?? 0
    }

    if (avail.humanAvailable || avail.petAvailable) {
      const clauses: string[] = []
      const params: string[] = []
      if (avail.humanAvailable) {
        clauses.push(
          `NOT EXISTS (
             SELECT 1 FROM video_identity_processing vip
             WHERE vip.file_location_id = fl.id
               AND vip.content_sha256 = ho.sha256
               AND vip.modality = 'human'
               AND vip.model_version = ?
               AND vip.status IN ('completed_with_subjects', 'completed_no_subjects')
           )`
        )
        params.push(HUMAN_RECOGNITION_VERSION)
      }
      if (avail.petAvailable) {
        clauses.push(
          `NOT EXISTS (
             SELECT 1 FROM video_identity_processing vip
             WHERE vip.file_location_id = fl.id
               AND vip.content_sha256 = ho.sha256
               AND vip.modality = 'pet'
               AND vip.model_version = ?
               AND vip.status IN ('completed_with_subjects', 'completed_no_subjects')
           )`
        )
        params.push(PET_RECOGNITION_VERSION)
      }
      const r = db
        .prepare(
          `SELECT COUNT(*) AS cnt
           FROM file_locations fl
           INNER JOIN discovery_observations obs
             ON obs.file_location_id = fl.id AND obs.is_current = 1
           INNER JOIN hash_observations ho
             ON ho.discovery_observation_id = obs.id AND ho.is_active = 1
           WHERE ${VIDEO_MATCH_SQL}
             AND (${clauses.join(' OR ')})`
        )
        .get(...params) as { cnt: number }
      pendingIdentityVideos = r?.cnt ?? 0
    }

    const totalVideos = totalRow?.cnt ?? 0
    const indexedVideos = indexedRow?.vids ?? 0
    return {
      totalVideos,
      indexedVideos,
      pendingVideos: Math.max(0, totalVideos - indexedVideos),
      totalKeyframes: indexedRow?.frames ?? 0,
      pendingIdentityVideos,
      failedIdentityVideos,
      pendingHumanVideos,
      pendingPetVideos
    }
  }

  private async getVisionSession(): Promise<OrtType.InferenceSession | null> {
    const modelDir = this.getModelInstallDir()
    if (!modelDir) return null
    const visionPath = join(modelDir, 'onnx', 'vision_model_quantized.onnx')
    if (!existsSync(visionPath)) return null
    if (this.visionSession && this.visionSessionPath === visionPath) return this.visionSession
    if (this.visionSessionPromise) return this.visionSessionPromise
    this.visionSessionPromise = (async () => {
      try {
        if (this.visionSession) {
          try {
            await this.visionSession.release()
          } catch {
            // ignore
          }
          this.visionSession = null
        }
        if (!this.ortModule) this.ortModule = await import('onnxruntime-node')
        const session = await this.ortModule.InferenceSession.create(visionPath, {
          executionProviders: ['cpu'],
          graphOptimizationLevel: 'all',
          intraOpNumThreads: 2,
          interOpNumThreads: 1
        })
        this.visionSession = session
        this.visionSessionPath = visionPath
        return session
      } finally {
        this.visionSessionPromise = null
      }
    })()
    return this.visionSessionPromise
  }

  private async isUniformBlankFrame(bytes: Buffer): Promise<boolean> {
    if (this.customEmbedImage) return false
    try {
      const stats = await sharp(bytes).stats()
      const rgb = stats.channels.slice(0, 3)
      if (rgb.length < 3) return false
      return rgb.every((ch) => Number.isFinite(ch.stdev) && ch.stdev < 3.0)
    } catch {
      return false
    }
  }

  private async embedImageBytes(bytes: Buffer, signal?: AbortSignal): Promise<Float32Array | null> {
    if (this.customEmbedImage) return this.customEmbedImage(bytes)
    if (this.onnxClient) {
      const modelDir = this.getModelInstallDir()
      if (!modelDir || !existsSync(join(modelDir, 'onnx', 'vision_model_quantized.onnx'))) {
        return null
      }
      return this.onnxClient.embedClipImage(modelDir, bytes, SEMANTIC_EMBEDDING_DIMENSIONS, signal)
    }
    const session = await this.getVisionSession()
    if (!session || !this.ortModule) return null
    const { data, info } = await sharp(bytes, { failOn: 'none' })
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
      const out = outputs.image_embeds ?? Object.values(outputs)[0]
      if (!out || !(out.data instanceof Float32Array)) return null
      return normalizeEmbeddingVector(out.data, SEMANTIC_EMBEDDING_DIMENSIONS)
    } finally {
      inputTensor.dispose?.()
      if (outputs) {
        for (const t of Object.values(outputs)) {
          t?.dispose?.()
        }
      }
    }
  }

  private async embedQuery(text: string): Promise<Float32Array | null> {
    if (this.customEmbedText) return this.customEmbedText(text)
    const modelDir = this.getModelInstallDir()
    if (!modelDir) return null
    if (this.onnxClient) {
      return this.onnxClient.embedClipText(modelDir, text)
    }
    const res = await embedQueryText({ modelDir, queryText: text })
    return res.status === 'ready' ? res.vector : null
  }

  public async indexPendingVideos(
    options: {
      readonly limit?: number
      readonly maxFramesPerVideo?: number
      readonly signal?: AbortSignal
    } = {}
  ): Promise<VideoVisualIndexSummary> {
    const db = this.catalog.getRawDb()
    const tools = await resolveLocalFfmpeg({
      resourcesPath: this.resourcesPath,
      userDataDir: this.userDataDir,
      isPackaged: this.isPackaged,
      allowPathFallback: false
    })
    if (!tools.ffmpegPath) {
      return {
        processedVideos: 0,
        indexedVideos: 0,
        skippedVideos: 0,
        keyframesStored: 0,
        duplicatesSuppressed: 0,
        toolsAvailable: false,
        modelReady: Boolean(this.customEmbedImage || this.getModelInstallDir()),
        coverage: this.getCoverage()
      }
    }

    const modelReady = Boolean(
      this.customEmbedImage ||
      (this.getModelInstallDir() &&
        existsSync(join(this.getModelInstallDir()!, 'onnx', 'vision_model_quantized.onnx')))
    )
    if (!modelReady) {
      return {
        processedVideos: 0,
        indexedVideos: 0,
        skippedVideos: 0,
        keyframesStored: 0,
        duplicatesSuppressed: 0,
        toolsAvailable: true,
        modelReady: false,
        coverage: this.getCoverage()
      }
    }

    if (this.isIndexing) {
      return {
        processedVideos: 0,
        indexedVideos: 0,
        skippedVideos: 0,
        keyframesStored: 0,
        duplicatesSuppressed: 0,
        toolsAvailable: true,
        modelReady: true,
        coverage: this.getCoverage()
      }
    }
    this.isIndexing = true
    try {
      const safeLimit = Math.max(1, Math.min(100, Math.floor(options.limit ?? 10)))
      const avail = this.getEffectiveModalityAvailability()
      const hasIdentityCallback = Boolean(
        this.detectFrameIdentitiesDetailed || this.detectFrameIdentities
      )
      const identityReady = hasIdentityCallback && (avail.humanAvailable || avail.petAvailable)

      const candidates: Array<{
        file_location_id: number
        content_sha256: string
        identityBackfillOnly: boolean
        runHuman: boolean
        runPet: boolean
      }> = []
      let cursorId = 0
      const pageSize = Math.max(50, safeLimit * 5)
      const stmt = db.prepare(
        `SELECT fl.id AS file_location_id, obs.id AS discovery_observation_id, ho.sha256 AS content_sha256
         FROM file_locations fl
         INNER JOIN discovery_observations obs
           ON obs.file_location_id = fl.id AND obs.is_current = 1
         INNER JOIN hash_observations ho
           ON ho.discovery_observation_id = obs.id AND ho.is_active = 1
         WHERE ${VIDEO_MATCH_SQL}
           AND fl.id > ?
           AND NOT EXISTS (
             SELECT 1 FROM video_keyframes vk
             WHERE vk.file_location_id = fl.id
               AND vk.content_sha256 = ho.sha256
               AND vk.model_id = ?
               AND vk.is_current = 1
           )
         ORDER BY fl.id ASC
         LIMIT ?`
      )
      while (candidates.length < safeLimit) {
        const batch = stmt.all(cursorId, SEMANTIC_MODEL_ID, pageSize) as Array<{
          file_location_id: number
          discovery_observation_id: number
          content_sha256: string
        }>
        if (batch.length === 0) break
        for (const row of batch) {
          cursorId = row.file_location_id
          if (!this.skippedVideoHashes.has(`${row.file_location_id}:${row.content_sha256}`)) {
            candidates.push({
              file_location_id: row.file_location_id,
              content_sha256: row.content_sha256,
              identityBackfillOnly: false,
              runHuman: avail.humanAvailable,
              runPet: avail.petAvailable
            })
            if (candidates.length >= safeLimit) break
          }
        }
        if (batch.length < pageSize) break
      }

      if (identityReady && candidates.length < safeLimit) {
        const missingClauses: string[] = []
        const missingParams: string[] = []
        if (avail.humanAvailable) {
          missingClauses.push(
            `NOT EXISTS (
               SELECT 1 FROM video_identity_processing vip
               WHERE vip.file_location_id = fl.id
                 AND vip.content_sha256 = ho.sha256
                 AND vip.modality = 'human'
                 AND vip.model_version = ?
                 AND vip.status IN ('completed_with_subjects', 'completed_no_subjects')
             )`
          )
          missingParams.push(HUMAN_RECOGNITION_VERSION)
        }
        if (avail.petAvailable) {
          missingClauses.push(
            `NOT EXISTS (
               SELECT 1 FROM video_identity_processing vip
               WHERE vip.file_location_id = fl.id
                 AND vip.content_sha256 = ho.sha256
                 AND vip.modality = 'pet'
                 AND vip.model_version = ?
                 AND vip.status IN ('completed_with_subjects', 'completed_no_subjects')
             )`
          )
          missingParams.push(PET_RECOGNITION_VERSION)
        }

        const backfillStmt = db.prepare(
          `SELECT
             fl.id AS file_location_id,
             ho.sha256 AS content_sha256,
             (SELECT status FROM video_identity_processing vip
              WHERE vip.file_location_id = fl.id AND vip.content_sha256 = ho.sha256
                AND vip.modality = 'human' AND vip.model_version = ?) AS human_status,
             (SELECT status FROM video_identity_processing vip
              WHERE vip.file_location_id = fl.id AND vip.content_sha256 = ho.sha256
                AND vip.modality = 'pet' AND vip.model_version = ?) AS pet_status
           FROM file_locations fl
           INNER JOIN discovery_observations obs
             ON obs.file_location_id = fl.id AND obs.is_current = 1
           INNER JOIN hash_observations ho
             ON ho.discovery_observation_id = obs.id AND ho.is_active = 1
           WHERE ${VIDEO_MATCH_SQL}
             AND fl.id > ?
             AND EXISTS (
               SELECT 1 FROM video_keyframes vk
               WHERE vk.file_location_id = fl.id
                 AND vk.content_sha256 = ho.sha256
                 AND vk.model_id = ?
                 AND vk.is_current = 1
             )
             AND (${missingClauses.join(' OR ')})
           ORDER BY fl.id ASC
           LIMIT ?`
        )
        let bfCursorId = 0
        while (candidates.length < safeLimit) {
          const batch = backfillStmt.all(
            HUMAN_RECOGNITION_VERSION,
            PET_RECOGNITION_VERSION,
            bfCursorId,
            SEMANTIC_MODEL_ID,
            ...missingParams,
            pageSize
          ) as Array<{
            file_location_id: number
            content_sha256: string
            human_status: string | null
            pet_status: string | null
          }>
          if (batch.length === 0) break
          for (const row of batch) {
            bfCursorId = row.file_location_id
            const key = `${row.file_location_id}:${row.content_sha256}`
            const needHuman =
              avail.humanAvailable &&
              row.human_status !== 'completed_with_subjects' &&
              row.human_status !== 'completed_no_subjects'
            const needPet =
              avail.petAvailable &&
              row.pet_status !== 'completed_with_subjects' &&
              row.pet_status !== 'completed_no_subjects'
            if (
              (needHuman || needPet) &&
              !this.skippedVideoHashes.has(key) &&
              !this.sessionFailedIdentityKeys.has(key)
            ) {
              candidates.push({
                file_location_id: row.file_location_id,
                content_sha256: row.content_sha256,
                identityBackfillOnly: true,
                runHuman: needHuman,
                runPet: needPet
              })
              if (candidates.length >= safeLimit) break
            }
          }
          if (batch.length < pageSize) break
        }
      }

      const tempParent = join(this.userDataDir, 'temp-video-keyframes')
      let processedVideos = 0
      let indexedVideos = 0
      let skippedVideos = 0
      let keyframesStored = 0
      let duplicatesSuppressed = 0

      for (const cand of candidates) {
        if (options.signal?.aborted) break
        processedVideos += 1
        const candKey = `${cand.file_location_id}:${cand.content_sha256}`

        const resolved = resolveReadableFileLocation(this.catalog, cand.file_location_id, {
          verifyPayloadHash: false,
          preferVaultCopy: true,
          allowVaultCopyFallbackForUnavailableSource: true
        })
        if (!resolved.ok || !existsSync(resolved.filePath)) {
          this.skippedVideoHashes.add(candKey)
          if (cand.runHuman) {
            this.upsertIdentityProcessingStatus(
              cand.file_location_id,
              cand.content_sha256,
              'human',
              HUMAN_RECOGNITION_VERSION,
              'failed',
              0,
              'Video file is unavailable'
            )
          }
          if (cand.runPet) {
            this.upsertIdentityProcessingStatus(
              cand.file_location_id,
              cand.content_sha256,
              'pet',
              PET_RECOGNITION_VERSION,
              'failed',
              0,
              'Video file is unavailable'
            )
          }
          if (cand.runHuman || cand.runPet) {
            this.sessionFailedIdentityKeys.add(candKey)
          }
          skippedVideos += 1
          continue
        }

        const probe = tools.ffprobePath
          ? await probeVideoWithFfprobe(resolved.filePath, tools.ffprobePath)
          : null

        const adaptiveMaxFrames =
          options.maxFramesPerVideo ??
          (probe?.durationMs && probe.durationMs > 5 * 60_000
            ? 12
            : probe?.durationMs && probe.durationMs > 30_000
              ? 8
              : 6)

        const extracted = await extractVideoKeyframes({
          sourcePath: resolved.filePath,
          outputDir: tempParent,
          ffmpegPath: tools.ffmpegPath,
          maxFrames: adaptiveMaxFrames,
          durationMs: probe?.durationMs ?? null,
          signal: options.signal
        })

        try {
          if (extracted.status !== 'ok' || extracted.frames.length === 0) {
            if (options.signal?.aborted) {
              if (cand.runHuman) {
                this.upsertIdentityProcessingStatus(
                  cand.file_location_id,
                  cand.content_sha256,
                  'human',
                  HUMAN_RECOGNITION_VERSION,
                  'interrupted',
                  0,
                  'Cancelled before completion'
                )
              }
              if (cand.runPet) {
                this.upsertIdentityProcessingStatus(
                  cand.file_location_id,
                  cand.content_sha256,
                  'pet',
                  PET_RECOGNITION_VERSION,
                  'interrupted',
                  0,
                  'Cancelled before completion'
                )
              }
              continue
            }
            this.skippedVideoHashes.add(candKey)
            if (cand.runHuman) {
              this.upsertIdentityProcessingStatus(
                cand.file_location_id,
                cand.content_sha256,
                'human',
                HUMAN_RECOGNITION_VERSION,
                'failed',
                0,
                'Could not extract frames from video'
              )
            }
            if (cand.runPet) {
              this.upsertIdentityProcessingStatus(
                cand.file_location_id,
                cand.content_sha256,
                'pet',
                PET_RECOGNITION_VERSION,
                'failed',
                0,
                'Could not extract frames from video'
              )
            }
            if (cand.runHuman || cand.runPet) {
              this.sessionFailedIdentityKeys.add(candKey)
            }
            skippedVideos += 1
            continue
          }

          const kept: Array<{
            frameIndex: number
            timestampMs: number
            blob: Buffer
            isBlank: boolean
          }> = []
          const frameIdentities: VideoFrameIdentityDetection[] = []
          let humanFailedErr: string | null = null
          let petFailedErr: string | null = null
          let humanRanOk = false
          let petRanOk = false
          let humanFound = 0
          let petFound = 0
          let prevVec: Float32Array | null = null

          for (const frame of extracted.frames) {
            if (options.signal?.aborted) break
            try {
              const bytes = readFileSync(frame.filePath)
              if (this.detectFrameIdentitiesDetailed && (cand.runHuman || cand.runPet)) {
                try {
                  const res = await this.detectFrameIdentitiesDetailed(bytes, frame.timestampMs, {
                    runHuman: cand.runHuman,
                    runPet: cand.runPet,
                    signal: options.signal
                  })
                  if (options.signal?.aborted) break
                  if (res.detections.length > 0) {
                    frameIdentities.push(...res.detections)
                    for (const d of res.detections) {
                      if (d.subjectKind === 'human_face') humanFound += 1
                      else petFound += 1
                    }
                  }
                  if (cand.runHuman) {
                    if (res.humanOutcome === 'ok') humanRanOk = true
                    else if (
                      res.humanOutcome === 'decode_failed' ||
                      res.humanOutcome === 'model_failed'
                    ) {
                      humanFailedErr = res.humanError ?? res.humanOutcome
                    } else if (
                      res.humanOutcome === 'skipped' ||
                      res.humanOutcome === 'unavailable'
                    ) {
                      humanFailedErr = humanFailedErr ?? `Human check ${res.humanOutcome}`
                    }
                  }
                  if (cand.runPet) {
                    if (res.petOutcome === 'ok') petRanOk = true
                    else if (
                      res.petOutcome === 'decode_failed' ||
                      res.petOutcome === 'model_failed'
                    ) {
                      petFailedErr = res.petError ?? res.petOutcome
                    } else if (res.petOutcome === 'skipped' || res.petOutcome === 'unavailable') {
                      petFailedErr = petFailedErr ?? `Pet check ${res.petOutcome}`
                    }
                  }
                } catch (err) {
                  if (options.signal?.aborted) break
                  const msg = err instanceof Error ? err.message : String(err)
                  if (cand.runHuman) humanFailedErr = msg
                  if (cand.runPet) petFailedErr = msg
                }
              } else if (this.detectFrameIdentities && (cand.runHuman || cand.runPet)) {
                try {
                  const found = await this.detectFrameIdentities(bytes, frame.timestampMs)
                  if (found.length > 0) {
                    frameIdentities.push(...found)
                    for (const d of found) {
                      if (d.subjectKind === 'human_face') humanFound += 1
                      else petFound += 1
                    }
                  }
                  if (cand.runHuman) humanRanOk = true
                  if (cand.runPet) petRanOk = true
                } catch (err) {
                  if (options.signal?.aborted) break
                  const msg = err instanceof Error ? err.message : String(err)
                  if (cand.runHuman) humanFailedErr = msg
                  if (cand.runPet) petFailedErr = msg
                }
              }
              if (cand.identityBackfillOnly) continue
              const vec = await this.embedImageBytes(bytes, options.signal)
              if (options.signal?.aborted) break
              if (!vec) continue
              if (prevVec && dot(prevVec, vec) > NEAR_DUPLICATE_COSINE_THRESHOLD) {
                duplicatesSuppressed += 1
                continue
              }
              const isBlank = await this.isUniformBlankFrame(bytes)
              kept.push({
                frameIndex: frame.frameIndex,
                timestampMs: frame.timestampMs,
                blob: validateAndSerializeEmbeddingVector(vec, SEMANTIC_EMBEDDING_DIMENSIONS),
                isBlank
              })
              prevVec = vec
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err)
              if (cand.runHuman) humanFailedErr = msg
              if (cand.runPet) petFailedErr = msg
            }
          }

          if (options.signal?.aborted) {
            if (cand.runHuman) {
              this.upsertIdentityProcessingStatus(
                cand.file_location_id,
                cand.content_sha256,
                'human',
                HUMAN_RECOGNITION_VERSION,
                'interrupted',
                humanFound,
                'Cancelled before completion'
              )
            }
            if (cand.runPet) {
              this.upsertIdentityProcessingStatus(
                cand.file_location_id,
                cand.content_sha256,
                'pet',
                PET_RECOGNITION_VERSION,
                'interrupted',
                petFound,
                'Cancelled before completion'
              )
            }
            continue
          }

          const persistIdentityOutcomes = (): boolean => {
            const obsRow = db
              .prepare(
                `SELECT id FROM discovery_observations WHERE file_location_id = ? AND is_current = 1 LIMIT 1`
              )
              .get(cand.file_location_id) as { id: number } | undefined
            const completedModalities: ('human' | 'pet')[] = []
            let anyFailed = false

            if (cand.runHuman) {
              if (humanFailedErr) {
                anyFailed = true
                this.upsertIdentityProcessingStatus(
                  cand.file_location_id,
                  cand.content_sha256,
                  'human',
                  HUMAN_RECOGNITION_VERSION,
                  'failed',
                  humanFound,
                  humanFailedErr
                )
              } else if (humanRanOk) {
                completedModalities.push('human')
                this.upsertIdentityProcessingStatus(
                  cand.file_location_id,
                  cand.content_sha256,
                  'human',
                  HUMAN_RECOGNITION_VERSION,
                  humanFound > 0 ? 'completed_with_subjects' : 'completed_no_subjects',
                  humanFound,
                  null
                )
              }
            }

            if (cand.runPet) {
              if (petFailedErr) {
                anyFailed = true
                this.upsertIdentityProcessingStatus(
                  cand.file_location_id,
                  cand.content_sha256,
                  'pet',
                  PET_RECOGNITION_VERSION,
                  'failed',
                  petFound,
                  petFailedErr
                )
              } else if (petRanOk) {
                completedModalities.push('pet')
                this.upsertIdentityProcessingStatus(
                  cand.file_location_id,
                  cand.content_sha256,
                  'pet',
                  PET_RECOGNITION_VERSION,
                  petFound > 0 ? 'completed_with_subjects' : 'completed_no_subjects',
                  petFound,
                  null
                )
              }
            }

            if (obsRow && completedModalities.length > 0) {
              const filteredDetections = frameIdentities.filter((d) =>
                d.subjectKind === 'human_face'
                  ? completedModalities.includes('human')
                  : completedModalities.includes('pet')
              )
              this.identityService.recordFrameIdentities(
                cand.file_location_id,
                obsRow.id,
                cand.content_sha256,
                filteredDetections,
                { modalities: completedModalities }
              )
            }

            if (anyFailed) {
              this.sessionFailedIdentityKeys.add(candKey)
            }
            return anyFailed
          }

          if (cand.identityBackfillOnly) {
            const anyFailed = persistIdentityOutcomes()
            if (anyFailed) skippedVideos += 1
            else indexedVideos += 1
            continue
          }

          if (kept.length === 0) {
            if (cand.runHuman || cand.runPet) {
              persistIdentityOutcomes()
            }
            this.skippedVideoHashes.add(candKey)
            skippedVideos += 1
            continue
          }

          // Drop uniform/solid blank fade frames when real scene frames exist;
          // retain them only if every extracted frame in the video is solid-color.
          const framesToStore = kept.some((k) => !k.isBlank) ? kept.filter((k) => !k.isBlank) : kept

          const nowMs = Date.now()
          db.exec('BEGIN IMMEDIATE;')
          try {
            db.prepare(
              `UPDATE video_keyframes SET is_current = 0
             WHERE file_location_id = ? AND model_id = ? AND is_current = 1`
            ).run(cand.file_location_id, SEMANTIC_MODEL_ID)

            const insertStmt = db.prepare(
              `INSERT INTO video_keyframes (
              file_location_id, content_sha256, frame_index, timestamp_ms,
              embedding_dimensions, embedding_blob, model_id, created_at_ms, is_current
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)`
            )
            for (const k of framesToStore) {
              insertStmt.run(
                cand.file_location_id,
                cand.content_sha256,
                k.frameIndex,
                k.timestampMs,
                SEMANTIC_EMBEDDING_DIMENSIONS,
                k.blob,
                SEMANTIC_MODEL_ID,
                nowMs
              )
            }
            db.exec('COMMIT;')
            keyframesStored += framesToStore.length
            indexedVideos += 1
          } catch (err) {
            try {
              db.exec('ROLLBACK;')
            } catch {
              // preserve original error
            }
            throw err
          }

          if (cand.runHuman || cand.runPet) {
            persistIdentityOutcomes()
          }
        } finally {
          cleanupKeyframeJobDir(extracted.jobTempDir)
        }
      }

      return {
        processedVideos,
        indexedVideos,
        skippedVideos,
        keyframesStored,
        duplicatesSuppressed,
        toolsAvailable: true,
        modelReady: true,
        coverage: this.getCoverage()
      }
    } finally {
      this.isIndexing = false
    }
  }

  public async searchVideos(
    rawQuery: string,
    options: { readonly limit?: number; readonly minScore?: number } = {}
  ): Promise<{
    readonly parsed: ParsedVideoQuery
    readonly matches: readonly VideoSearchMatch[]
    readonly modelReady: boolean
  }> {
    const db = this.catalog.getRawDb()
    const parsed = parseVideoSearchQuery(rawQuery)
    const limit = Math.max(1, Math.min(100, Math.floor(options.limit ?? 20)))
    // Above real-scene negative/gibberish CLIP ViT-B/32 scores (~0.15-0.19)
    // Reject low-similarity/gibberish queries (e.g. "zzqxjnonexistent9999")
    // while preserving genuine semantic matches (~0.26-0.35+).
    const minScore = options.minScore ?? 0.26

    const whereClauses: string[] = [VIDEO_MATCH_SQL]
    const params: (string | number)[] = []

    if (parsed.needsAttention) {
      whereClauses.push(
        `vir.review_category IN ('needs_attention', 'possibly_damaged', 'unsupported_format', 'recovery_available')`
      )
    }
    if (parsed.minDurationMs !== null) {
      whereClauses.push(`vir.duration_ms >= ?`)
      params.push(parsed.minDurationMs)
    }
    if (parsed.maxDurationMs !== null) {
      whereClauses.push(`vir.duration_ms <= ?`)
      params.push(parsed.maxDurationMs)
    }
    if (parsed.year !== null) {
      const startMs = Date.UTC(parsed.year, 0, 1)
      const endMs = Date.UTC(parsed.year + 1, 0, 1)
      whereClauses.push(
        `COALESCE(obs.filesystem_mtime_ms, fl.created_at_ms) >= ? AND COALESCE(obs.filesystem_mtime_ms, fl.created_at_ms) < ?`
      )
      params.push(startMs, endMs)
    }

    const baseRows = db
      .prepare(
        `SELECT
           fl.id AS file_location_id,
           fl.file_name,
           fl.original_path,
           ho.sha256 AS content_sha256,
           vir.duration_ms,
           vir.review_category
         FROM file_locations fl
         INNER JOIN discovery_observations obs
           ON obs.file_location_id = fl.id AND obs.is_current = 1
         INNER JOIN hash_observations ho
           ON ho.discovery_observation_id = obs.id AND ho.is_active = 1
         LEFT JOIN video_integrity_reports vir
           ON vir.file_location_id = fl.id
         WHERE ${whereClauses.join(' AND ')}
         ORDER BY fl.id ASC`
      )
      .all(...params) as Array<{
      file_location_id: number
      file_name: string
      original_path: string
      content_sha256: string
      duration_ms: number | null
      review_category: string | null
    }>

    if (!parsed.visualText) {
      return {
        parsed,
        modelReady: true,
        matches: baseRows.slice(0, limit).map((r) => ({
          fileLocationId: r.file_location_id,
          originalFilename: r.file_name,
          originalPath: r.original_path,
          durationMs: r.duration_ms,
          bestTimestampMs: null,
          matchReason: parsed.needsAttention
            ? 'Needs attention'
            : parsed.minDurationMs !== null
              ? `Longer than ${Math.round(parsed.minDurationMs / 60_000)} minutes`
              : parsed.year !== null
                ? `From ${parsed.year}`
                : 'Matching video',
          score: 1
        }))
      }
    }

    const allowedIds = new Map(baseRows.map((r) => [r.file_location_id, r]))

    // Check shared People & Pets identity graph first for named identity / co-occurrence queries
    // and enforce baseRows filters (needsAttention, minDurationMs, maxDurationMs, year).
    const identityEval = this.searchIdentityClauses(parsed, limit)
    const bestByVideo = new Map<number, VideoSearchMatch>()

    if (identityEval.isIdentityQuery) {
      // Mandatory identity gate: generic CLIP matches can NEVER bypass identity,
      // co-occurrence, exclusion, age, date, or duration constraints.
      const filteredIdentity = identityEval.matches.filter((m) => allowedIds.has(m.fileLocationId))
      const candidateIds = new Set(filteredIdentity.map((m) => m.fileLocationId))

      if (identityEval.sceneActivityText && candidateIds.size > 0) {
        const sceneVec = await this.embedQuery(identityEval.sceneActivityText)
        if (!sceneVec) {
          return { parsed, modelReady: false, matches: [] }
        }
        const candIdList = Array.from(candidateIds)
        const placeholders = candIdList.map(() => '?').join(', ')
        const kfStmt = db.prepare(
          `SELECT vk.file_location_id, vk.content_sha256, vk.timestamp_ms, vk.embedding_blob
           FROM video_keyframes vk
           WHERE vk.is_current = 1 AND vk.model_id = ? AND vk.file_location_id IN (${placeholders})`
        )
        const sceneHitByVideo = new Map<number, { score: number; timestampMs: number }>()
        for (const row of kfStmt.iterate(SEMANTIC_MODEL_ID, ...candIdList) as Iterable<{
          file_location_id: number
          content_sha256: string
          timestamp_ms: number
          embedding_blob: Uint8Array
        }>) {
          if (!candidateIds.has(row.file_location_id)) continue
          const meta = allowedIds.get(row.file_location_id)
          if (!meta || meta.content_sha256 !== row.content_sha256) continue
          const vec = tryDeserializeEmbeddingVector(
            row.embedding_blob,
            SEMANTIC_EMBEDDING_DIMENSIONS
          )
          if (!vec) continue
          const score = dot(sceneVec, vec)
          if (!Number.isFinite(score) || score < minScore) continue
          const prev = sceneHitByVideo.get(row.file_location_id)
          if (!prev || score > prev.score) {
            sceneHitByVideo.set(row.file_location_id, { score, timestampMs: row.timestamp_ms })
          }
        }

        for (const m of filteredIdentity) {
          const scene = sceneHitByVideo.get(m.fileLocationId)
          if (!scene) continue
          const meta = allowedIds.get(m.fileLocationId)!
          bestByVideo.set(m.fileLocationId, {
            fileLocationId: m.fileLocationId,
            originalFilename: m.originalFilename,
            originalPath: m.originalPath,
            durationMs: meta.duration_ms,
            bestTimestampMs: m.bestTimestampMs,
            matchReason: `${m.matchReason} (${identityEval.sceneActivityText})`,
            score: Math.min(1, m.score * 0.5 + scene.score * 0.5)
          })
        }
      } else {
        for (const m of filteredIdentity) {
          const meta = allowedIds.get(m.fileLocationId)!
          bestByVideo.set(m.fileLocationId, {
            fileLocationId: m.fileLocationId,
            originalFilename: m.originalFilename,
            originalPath: m.originalPath,
            durationMs: meta.duration_ms,
            bestTimestampMs: m.bestTimestampMs,
            matchReason: m.matchReason,
            score: m.score
          })
        }
      }

      return {
        parsed,
        modelReady: true,
        matches: Array.from(bestByVideo.values())
          .sort((a, b) => b.score - a.score || a.fileLocationId - b.fileLocationId)
          .slice(0, limit)
      }
    }

    const queryVec = await this.embedQuery(parsed.visualText)
    if (!queryVec) {
      return { parsed, modelReady: false, matches: [] }
    }

    const kfStmt = db.prepare(
      `SELECT vk.file_location_id, vk.content_sha256, vk.timestamp_ms, vk.embedding_dimensions, vk.embedding_blob
       FROM video_keyframes vk
       WHERE vk.is_current = 1 AND vk.model_id = ?`
    )

    for (const row of kfStmt.iterate(SEMANTIC_MODEL_ID) as Iterable<{
      file_location_id: number
      content_sha256: string
      timestamp_ms: number
      embedding_dimensions: number
      embedding_blob: Uint8Array
    }>) {
      const meta = allowedIds.get(row.file_location_id)
      if (!meta || meta.content_sha256 !== row.content_sha256) continue
      const vec = tryDeserializeEmbeddingVector(row.embedding_blob, SEMANTIC_EMBEDDING_DIMENSIONS)
      if (!vec) continue
      const score = dot(queryVec, vec)
      if (!Number.isFinite(score) || score < minScore) continue

      const existing = bestByVideo.get(row.file_location_id)
      if (!existing || score > existing.score) {
        const secs = Math.floor(row.timestamp_ms / 1000)
        const mm = Math.floor(secs / 60)
        const ss = String(secs % 60).padStart(2, '0')
        bestByVideo.set(row.file_location_id, {
          fileLocationId: row.file_location_id,
          originalFilename: meta.file_name,
          originalPath: meta.original_path,
          durationMs: meta.duration_ms,
          bestTimestampMs: row.timestamp_ms,
          matchReason: `Matched scene around ${mm}:${ss}`,
          score
        })
      }
    }

    return {
      parsed,
      modelReady: true,
      matches: Array.from(bestByVideo.values())
        .sort((a, b) => b.score - a.score || a.fileLocationId - b.fileLocationId)
        .slice(0, limit)
    }
  }

  private matchesPuppyAgeEvidence(identityName: string, fileLocationId: number): boolean {
    const db = this.catalog.getRawDb()
    const idIds = this.identityService.resolveIdentityIdsByName(identityName)
    if (idIds.length === 0) return false

    const vidRow = db
      .prepare(
        `SELECT COALESCE(obs.filesystem_mtime_ms, fl.created_at_ms) AS media_ms
         FROM file_locations fl
         INNER JOIN discovery_observations obs
           ON obs.file_location_id = fl.id AND obs.is_current = 1
         WHERE fl.id = ? LIMIT 1`
      )
      .get(fileLocationId) as { media_ms: number } | undefined
    if (!vidRow?.media_ms) return false

    for (const id of idIds) {
      const row = db
        .prepare(
          `SELECT birth_precision, birth_date_iso, birth_year FROM identities WHERE id = ? LIMIT 1`
        )
        .get(id) as
        | { birth_precision: string; birth_date_iso: string | null; birth_year: number | null }
        | undefined
      if (!row || row.birth_precision === 'unknown') continue

      let birthMs: number | null = null
      if (row.birth_date_iso) {
        const parsed = Date.parse(row.birth_date_iso)
        if (Number.isFinite(parsed)) birthMs = parsed
      } else if (row.birth_year) {
        birthMs = Date.UTC(row.birth_year, 0, 1)
      }
      if (birthMs === null) continue

      const ageYears = (vidRow.media_ms - birthMs) / (365.2425 * 86_400_000)
      if (ageYears >= -0.05 && ageYears <= 1.25) return true
    }
    return false
  }

  private searchIdentityClauses(
    parsed: ParsedVideoQuery,
    limit: number
  ): {
    readonly isIdentityQuery: boolean
    readonly matches: ReturnType<VideoIdentityService['searchVideosByIdentity']>
    readonly sceneActivityText: string
  } {
    const text = parsed.visualText.trim()
    if (!text) return { isIdentityQuery: false, matches: [], sceneActivityText: '' }

    const together = /\btogether\b/i.test(text)
    const withoutDogs = /\bwithout\s+other\s+dogs?\b/i.test(text)
    const requirePuppy = /\bas\s+a\s+puppy\b/i.test(text)

    // Preserve visual/activity conditions instead of silently dropping them
    const activityMatches = text.match(
      /\b(?:playing\s+outside|outside|indoors?|playing|resting|sleeping|running|swimming|at\s+the\s+beach|on\s+the\s+beach)\b/gi
    )
    const sceneActivityText = activityMatches
      ? activityMatches
          .map((s) => s.trim().toLowerCase())
          .filter((v, i, arr) => arr.indexOf(v) === i)
          .join(' ')
      : ''

    const cleaned = text
      .replace(
        /\b(?:together|without\s+other\s+dogs?|as\s+a\s+puppy|playing\s+outside|outside|indoors?|playing|resting|sleeping|running|swimming|at\s+the\s+beach|on\s+the\s+beach)\b/gi,
        ' '
      )
      .replace(/\s+/g, ' ')
      .trim()

    if (/\brabbits?\b/i.test(cleaned)) {
      const rabbitExtra = cleaned
        .replace(/\brabbits?\b/gi, ' ')
        .replace(/\s+/g, ' ')
        .trim()
      const combinedScene = [sceneActivityText, rabbitExtra].filter(Boolean).join(' ')
      return {
        isIdentityQuery: true,
        matches: this.identityService.searchVideosByIdentity({
          species: 'rabbit',
          year: parsed.year,
          limit
        }),
        sceneActivityText: combinedScene
      }
    }

    const parts = cleaned
      .split(/\s+(?:and|&|with)\s+/i)
      .map((s) => s.trim())
      .filter((s) => s.length > 0 && s.length <= 40)
    if (parts.length === 0) {
      return { isIdentityQuery: false, matches: [], sceneActivityText: '' }
    }

    // Only treat as identity query if every part resolves to a known identity/alias.
    // Otherwise check for a leading known identity/alias followed by unlisted scene/activity
    // text (e.g. "Dobby at the park" or "Dobby eating") so generic CLIP never bypasses identity.
    let identityParts = parts
    let combinedSceneActivityText = sceneActivityText
    if (parts.some((p) => this.identityService.resolveIdentityIdsByName(p).length === 0)) {
      const tokens = cleaned.split(/\s+/).filter(Boolean)
      let matchedPrefix: string | null = null
      let trailingTokens: string[] = []
      if (tokens.length >= 2) {
        const twoWord = tokens.slice(0, 2).join(' ')
        if (this.identityService.resolveIdentityIdsByName(twoWord).length > 0) {
          matchedPrefix = twoWord
          trailingTokens = tokens.slice(2)
        }
      }
      if (!matchedPrefix && tokens.length >= 2) {
        const oneWord = tokens[0]!
        if (this.identityService.resolveIdentityIdsByName(oneWord).length > 0) {
          matchedPrefix = oneWord
          trailingTokens = tokens.slice(1)
        }
      }
      if (!matchedPrefix) {
        return { isIdentityQuery: false, matches: [], sceneActivityText: '' }
      }
      identityParts = [matchedPrefix]
      const trailingScene = trailingTokens.join(' ').trim()
      combinedSceneActivityText = [sceneActivityText, trailingScene].filter(Boolean).join(' ')
    }

    let matches = this.identityService.searchVideosByIdentity({
      identityNames: identityParts,
      requireTogetherInSameFrame: together && identityParts.length >= 2,
      excludeOtherSpecies: withoutDogs ? 'dog' : null,
      year: parsed.year,
      limit
    })

    if (requirePuppy) {
      matches = matches.filter((m) =>
        identityParts.some((name) => this.matchesPuppyAgeEvidence(name, m.fileLocationId))
      )
    }

    return {
      isIdentityQuery: true,
      matches,
      sceneActivityText: combinedSceneActivityText
    }
  }

  public async dispose(): Promise<void> {
    if (this.visionSessionPromise) {
      await this.visionSessionPromise.catch(() => null)
    }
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
