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

sharp.cache(false)
sharp.concurrency(1)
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
  fastDotProduct,
  isValidUnitEmbeddingVector,
  normalizeEmbeddingVector,
  tryViewAlignedEmbeddingVector,
  validateAndSerializeEmbeddingVector
} from '../semantic/vector'
import { VideoKeyframeVectorCache, type KeyframeCacheStats } from './keyframe-vector-cache'
import { HUMAN_RECOGNITION_VERSION, PET_RECOGNITION_VERSION } from '../people/manifest'
import { addCalendarMonthsLocal } from '../../../shared/date-utils'
import { removeMatchSpan } from '../search/photo-query-parser'
import { probeVideoWithFfprobe, resolveLocalFfmpeg } from './ffmpeg-manager'
import { cleanupKeyframeJobDir, extractVideoKeyframes } from './keyframe-extractor'
import type {
  VideoFrameIdentityDetectResult,
  VideoIdentityModalityAvailability
} from './video-frame-identity-detector'
import { VideoIdentityService, type VideoFrameIdentityDetection } from './video-identity-service'
import {
  chunkIds,
  classifyVideoInspectionState,
  CURRENT_VIR_JOIN_SQL,
  CURRENT_VMM_JOIN_SQL,
  EFFECTIVE_DURATION_MS_SQL,
  EFFECTIVE_DURATION_SOURCE_SQL,
  normalizeVideoContainerFormat,
  VIDEO_MATCH_SQL,
  type VideoDurationSource,
  type VideoInspectionState
} from './video-metadata-policy'

const NEAR_DUPLICATE_COSINE_THRESHOLD = 0.96

export interface VideoVisualIndexServiceOptions {
  readonly catalog: CatalogDatabase
  readonly userDataDir: string
  readonly resourcesPath?: string | null
  readonly isPackaged?: boolean
  readonly getModelInstallDir: () => string | null
  readonly onnxClient?: OnnxMediaWorkerClient
  readonly embedImage?: (imageBytes: Buffer) => Promise<Float32Array | null>
  readonly embedText?: (query: string, signal?: AbortSignal) => Promise<Float32Array | null>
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
  readonly unhashedVideoCount?: number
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

export interface VideoAmbiguousIdentityCandidate {
  readonly identityId: string
  readonly displayName: string
  readonly species: string
  readonly videoCount: number
  readonly distinguishingHint: string
}

export interface VideoAmbiguousIdentityGroup {
  readonly term: string
  readonly candidates: readonly VideoAmbiguousIdentityCandidate[]
}

export interface VideoSearchMatch {
  readonly fileLocationId: number
  readonly originalFilename: string
  readonly originalPath: string
  readonly durationMs: number | null
  readonly durationSource?: VideoDurationSource
  readonly bestTimestampMs: number | null
  readonly matchReason: string
  readonly score: number
  readonly dateSource?: 'capture_date' | 'filesystem_mtime_fallback' | null
  readonly inspectionState?: VideoInspectionState
}

export interface ParsedVideoQuery {
  readonly visualText: string
  readonly minDurationMs: number | null
  readonly minDurationOp?: '>' | '>='
  readonly maxDurationMs: number | null
  readonly maxDurationOp?: '<' | '<='
  readonly year: number | null
  readonly dateFromIso?: string | null
  readonly dateToIso?: string | null
  readonly requireCaptureDateOnly?: boolean
  readonly invalidDate?: boolean
  readonly needsAttention: boolean
  readonly filenameQuery?: string | null
  readonly formatExtensions?: readonly string[] | null
  readonly formatContainers?: readonly string[] | null
}

const NUMBER_WORDS: Record<string, number> = {
  a: 1,
  an: 1,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
  fifteen: 15,
  twenty: 20,
  thirty: 30,
  'forty-five': 45,
  fortyfive: 45,
  sixty: 60
}

function parseDurationTokenMs(rawNum: string, rawUnit: string): number | null {
  const mmss = /^(\d+):(\d{2})$/.exec(rawNum.trim())
  if (mmss) {
    const mins = Number(mmss[1])
    const secs = Number(mmss[2])
    if (Number.isFinite(mins) && Number.isFinite(secs) && secs < 60) {
      return (mins * 60 + secs) * 1000
    }
    return null
  }
  const lower = rawNum.trim().toLowerCase()
  const val = lower in NUMBER_WORDS ? NUMBER_WORDS[lower]! : Number(lower)
  if (!Number.isFinite(val) || val < 0) return null
  const u = rawUnit.trim().toLowerCase()
  if (u.startsWith('h')) return Math.round(val * 3_600_000)
  if (u.startsWith('s')) return Math.round(val * 1_000)
  return Math.round(val * 60_000)
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1) return false
  const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
  const maxDays = [31, isLeap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1] ?? 31
  return day <= maxDays
}

function dot(a: Float32Array, b: Float32Array): number {
  return fastDotProduct(a, b)
}

function normalizeQueryText(raw: string): string {
  return raw
    .normalize('NFKC')
    .replace(/[\u2018\u2019\u2032]/g, "'")
    .trim()
}

export function parseVideoSearchQuery(rawQuery: string): ParsedVideoQuery {
  let remaining = normalizeQueryText(rawQuery)
  let minDurationMs: number | null = null
  let minDurationOp: '>' | '>=' = '>='
  let maxDurationMs: number | null = null
  let maxDurationOp: '<' | '<=' = '<='
  let year: number | null = null
  let dateFromIso: string | null = null
  let dateToIso: string | null = null
  let requireCaptureDateOnly = false
  let invalidDate = false
  let needsAttention = false

  if (/\b(needing attention|needs attention|damaged|broken|unplayable)\b/i.test(remaining)) {
    needsAttention = true
    remaining = remaining
      .replace(/\b(needing attention|needs attention|damaged|broken|unplayable)\b/gi, ' ')
      .trim()
  }

  const numPattern = `(?:\\d+:\\d{2}|\\d+(?:\\.\\d+)?|${Object.keys(NUMBER_WORDS).join('|')})`
  const unitPattern = `(?:hours?|hrs?|h|minutes?|mins?|min|m|seconds?|secs?|sec|s)`

  // Range: "between 2 and 5 minutes" / "between 30 seconds and 2 minutes"
  const betweenRe = new RegExp(
    `\\bbetween\\s+(${numPattern})\\s*(${unitPattern})?\\s+and\\s+(${numPattern})\\s*(${unitPattern})\\b`,
    'i'
  )
  const betweenMatch = betweenRe.exec(remaining)
  if (betweenMatch) {
    const unit2 = betweenMatch[4] ?? 'min'
    const unit1 = betweenMatch[2] ?? unit2
    const d1 = parseDurationTokenMs(betweenMatch[1]!, unit1)
    const d2 = parseDurationTokenMs(betweenMatch[3]!, unit2)
    if (d1 !== null && d2 !== null) {
      minDurationMs = Math.min(d1, d2)
      minDurationOp = '>='
      maxDurationMs = Math.max(d1, d2)
      maxDurationOp = '<='
      remaining = removeMatchSpan(remaining, betweenMatch).replace(/\s+/g, ' ').trim()
    }
  }

  const exactRe = new RegExp(`\\bexactly\\s+(${numPattern})\\s*(${unitPattern})?\\b`, 'i')
  const exactMatch = exactRe.exec(remaining)
  if (exactMatch && minDurationMs === null && maxDurationMs === null) {
    const ms = parseDurationTokenMs(exactMatch[1]!, exactMatch[2] ?? 'min')
    if (ms !== null) {
      minDurationMs = ms
      minDurationOp = '>='
      maxDurationMs = ms
      maxDurationOp = '<='
      remaining = removeMatchSpan(remaining, exactMatch).replace(/\s+/g, ' ').trim()
    }
  }

  const atLeastRe = new RegExp(
    `(?:\\bat\\s+least\\s+|>\\s*=\\s*)(${numPattern})\\s*(${unitPattern})?\\b`,
    'i'
  )
  const atLeastMatch = atLeastRe.exec(remaining)
  if (atLeastMatch && minDurationMs === null) {
    const ms = parseDurationTokenMs(atLeastMatch[1]!, atLeastMatch[2] ?? 'min')
    if (ms !== null) {
      minDurationMs = ms
      minDurationOp = '>='
      remaining = removeMatchSpan(remaining, atLeastMatch).replace(/\s+/g, ' ').trim()
    }
  }

  const longerRe = new RegExp(
    `(?:\\b(?:longer than|over|more than)\\s+|(?<!\\S)>\\s*)(${numPattern})\\s*(${unitPattern})?\\b`,
    'i'
  )
  const longerMatch = longerRe.exec(remaining)
  if (longerMatch && minDurationMs === null) {
    const ms = parseDurationTokenMs(longerMatch[1]!, longerMatch[2] ?? 'min')
    if (ms !== null) {
      minDurationMs = ms
      minDurationOp = '>'
      remaining = removeMatchSpan(remaining, longerMatch).replace(/\s+/g, ' ').trim()
    }
  }

  const atMostRe = new RegExp(
    `(?:\\b(?:at\\s+most|up\\s+to)\\s+|<\\s*=\\s*)(${numPattern})\\s*(${unitPattern})?\\b`,
    'i'
  )
  const atMostMatch = atMostRe.exec(remaining)
  if (atMostMatch && maxDurationMs === null) {
    const ms = parseDurationTokenMs(atMostMatch[1]!, atMostMatch[2] ?? 'min')
    if (ms !== null) {
      maxDurationMs = ms
      maxDurationOp = '<='
      remaining = removeMatchSpan(remaining, atMostMatch).replace(/\s+/g, ' ').trim()
    }
  }

  const shorterRe = new RegExp(
    `(?:\\b(?:shorter than|under|less than)\\s+|(?<!\\S)<\\s*)(${numPattern})\\s*(${unitPattern})?\\b`,
    'i'
  )
  const shorterMatch = shorterRe.exec(remaining)
  if (shorterMatch && maxDurationMs === null) {
    const ms = parseDurationTokenMs(shorterMatch[1]!, shorterMatch[2] ?? 'min')
    if (ms !== null) {
      maxDurationMs = ms
      maxDurationOp = '<'
      remaining = removeMatchSpan(remaining, shorterMatch).replace(/\s+/g, ' ').trim()
    }
  }

  if (
    /\b(?:taken|recorded|shot|filmed|captured)\s+(?:in|on|from|before|after|since|between)\b/i.test(
      remaining
    )
  ) {
    requireCaptureDateOnly = true
    remaining = remaining
      .replace(
        /\b(?:taken|recorded|shot|filmed|captured)(?=\s+(?:in|on|from|before|after|since|between)\b)/gi,
        ' '
      )
      .replace(/\s+/g, ' ')
      .trim()
  }

  // Mask genuine media/document filename tokens with equal-length spaces so match indices
  // on `dateParseText` map 1:1 back to `remaining`.
  const maskMediaFilenames = (text: string): string =>
    text.replace(
      /\S+\.(?:mp4|mov|m4v|avi|mkv|webm|wmv|flv|mpg|mpeg|3gp|jpg|jpeg|png|heic|heif|webp|gif|bmp|tif|tiff|pdf|docx|doc|txt|md|csv|xlsx)\b/gi,
      (tok) => ' '.repeat(tok.length)
    )
  let dateParseText = maskMediaFilenames(remaining)
  {
    const isoRangeMatch =
      /\b(\d{4}-\d{2}-\d{2})\s*(?:to|through|-|–)\s*(\d{4}-\d{2}-\d{2})\b/i.exec(dateParseText)
    if (isoRangeMatch) {
      const a = isoRangeMatch[1]!
      const b = isoRangeMatch[2]!
      const [y1, m1, d1] = a.split('-').map(Number)
      const [y2, m2, d2] = b.split('-').map(Number)
      if (isValidCalendarDate(y1!, m1!, d1!) && isValidCalendarDate(y2!, m2!, d2!)) {
        dateFromIso = a <= b ? a : b
        dateToIso = a <= b ? b : a
      } else {
        invalidDate = true
      }
      remaining = removeMatchSpan(remaining, isoRangeMatch).replace(/\s+/g, ' ').trim()
      dateParseText = maskMediaFilenames(remaining)
    } else {
      const isoMatch = /\b(before|after|since|on|in|from)?\s*(\d{4})-(\d{2})-(\d{2})\b/i.exec(
        dateParseText
      )
      if (isoMatch) {
        const kw = isoMatch[1]?.toLowerCase() ?? ''
        const y = Number(isoMatch[2])
        const m = Number(isoMatch[3])
        const d = Number(isoMatch[4])
        if (isValidCalendarDate(y, m, d)) {
          const iso = `${isoMatch[2]}-${isoMatch[3]}-${isoMatch[4]}`
          if (kw === 'before') {
            const dt = new Date(Date.UTC(y, m - 1, d - 1))
            dateToIso = `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`
          } else if (kw === 'after') {
            const dt = new Date(Date.UTC(y, m - 1, d + 1))
            dateFromIso = `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`
          } else if (kw === 'since') {
            dateFromIso = iso
          } else {
            dateFromIso = iso
            dateToIso = iso
          }
        } else {
          invalidDate = true
        }
        remaining = removeMatchSpan(remaining, isoMatch).replace(/\s+/g, ' ').trim()
        dateParseText = maskMediaFilenames(remaining)
      }
    }

    if (!invalidDate && !dateFromIso && !dateToIso) {
      const yearRangeMatch =
        /\b(?:between\s+|from\s+)?((?:19|20)\d{2})\s*(?:to|through|and|-|–)\s*((?:19|20)\d{2})\b/i.exec(
          dateParseText
        )
      if (yearRangeMatch) {
        const y1 = Number(yearRangeMatch[1])
        const y2 = Number(yearRangeMatch[2])
        const lo = Math.min(y1, y2)
        const hi = Math.max(y1, y2)
        dateFromIso = `${lo}-01-01`
        dateToIso = `${hi}-12-31`
        remaining = removeMatchSpan(remaining, yearRangeMatch).replace(/\s+/g, ' ').trim()
      } else {
        const beforeMatch = /\bbefore\s+((?:19|20)\d{2})\b/i.exec(dateParseText)
        const afterMatch = /\b(?:after|since)\s+((?:19|20)\d{2})\b/i.exec(dateParseText)
        const yearMatch =
          /\b(?:from|in)\s+((?:19|20)\d{2})\b/i.exec(dateParseText) ??
          /\b((?:19|20)\d{2})\b/.exec(dateParseText)
        if (beforeMatch) {
          dateToIso = `${Number(beforeMatch[1]) - 1}-12-31`
          remaining = removeMatchSpan(remaining, beforeMatch).replace(/\s+/g, ' ').trim()
        } else if (afterMatch) {
          const y = Number(afterMatch[1])
          dateFromIso = `${/^since/i.test(afterMatch[0]) ? y : y + 1}-01-01`
          remaining = removeMatchSpan(remaining, afterMatch).replace(/\s+/g, ' ').trim()
        } else if (yearMatch) {
          year = Number(yearMatch[1])
          dateFromIso = `${year}-01-01`
          dateToIso = `${year}-12-31`
          remaining = removeMatchSpan(remaining, yearMatch).replace(/\s+/g, ' ').trim()
        }
      }
    }
  }

  // Extract explicit video filename tokens (e.g., "family_beach.mkv") and standalone
  // format/extension tokens (e.g., ".mp4", "mov", "webm") so structured searches work
  // cleanly for both hashed and unhashed videos without hitting CLIP.
  let filenameQuery: string | null = null
  const formatExtSet = new Set<string>()
  const formatContainerSet = new Set<string>()
  const FORMAT_MAP: Readonly<Record<string, { ext: string[]; container: string[] }>> = {
    mp4: { ext: ['.mp4', '.m4v'], container: ['mp4'] },
    m4v: { ext: ['.m4v'], container: ['mp4'] },
    mov: { ext: ['.mov'], container: ['quicktime'] },
    quicktime: { ext: ['.mov'], container: ['quicktime'] },
    webm: { ext: ['.webm'], container: ['webm'] },
    mkv: { ext: ['.mkv'], container: ['mkv'] },
    avi: { ext: ['.avi'], container: ['avi'] },
    mpg: { ext: ['.mpg', '.mpeg'], container: ['mpeg'] },
    mpeg: { ext: ['.mpg', '.mpeg'], container: ['mpeg'] }
  }

  const filenameTokenMatch = /([^\s"']+\.(?:mp4|mov|m4v|avi|mkv|webm|mpg|mpeg))\b/i.exec(remaining)
  if (filenameTokenMatch && filenameTokenMatch[1] && !filenameTokenMatch[1].startsWith('.')) {
    filenameQuery = filenameTokenMatch[1]
    remaining = removeMatchSpan(remaining, filenameTokenMatch).replace(/\s+/g, ' ').trim()
  }

  const dotExtRe = /(?<!\S)\.?(mp4|m4v|mov|quicktime|webm|mkv|avi|mpg|mpeg)(?!\S)/gi
  const formatMatches = remaining.match(dotExtRe)
  if (formatMatches) {
    for (const rawFmt of formatMatches) {
      const key = rawFmt.replace(/^\./, '').toLowerCase()
      const spec = FORMAT_MAP[key]
      if (!spec) continue
      for (const e of spec.ext) formatExtSet.add(e)
      for (const c of spec.container) formatContainerSet.add(c)
    }
    remaining = remaining.replace(dotExtRe, ' ').replace(/\s+/g, ' ').trim()
  }

  // Strip leading filler like "videos of", "video of", "videos at the", "videos"
  const visualText = remaining
    .replace(/^\s*(?:videos?|clips?)\s*(?:of|at|with|in|from|containing)?\s*/i, '')
    .replace(/[?!,;]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()

  return {
    visualText,
    minDurationMs,
    minDurationOp,
    maxDurationMs,
    maxDurationOp,
    year,
    dateFromIso,
    dateToIso,
    requireCaptureDateOnly,
    invalidDate,
    needsAttention,
    filenameQuery,
    formatExtensions: formatExtSet.size > 0 ? Array.from(formatExtSet) : null,
    formatContainers: formatContainerSet.size > 0 ? Array.from(formatContainerSet) : null
  }
}

export class VideoVisualIndexService {
  private readonly catalog: CatalogDatabase
  private readonly userDataDir: string
  private readonly resourcesPath: string | null
  private readonly isPackaged: boolean
  private readonly getModelInstallDir: () => string | null
  private readonly onnxClient?: OnnxMediaWorkerClient
  private readonly customEmbedImage?: (bytes: Buffer) => Promise<Float32Array | null>
  private readonly customEmbedText?: (
    query: string,
    signal?: AbortSignal
  ) => Promise<Float32Array | null>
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
  private readonly keyframeCache: VideoKeyframeVectorCache

  private ortModule: typeof OrtType | null = null
  private visionSession: OrtType.InferenceSession | null = null
  private visionSessionPath: string | null = null
  private visionSessionPromise: Promise<OrtType.InferenceSession | null> | null = null
  private activeIndexRun: Promise<VideoVisualIndexSummary> | null = null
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
    this.keyframeCache = new VideoKeyframeVectorCache({ dimensions: SEMANTIC_EMBEDDING_DIMENSIONS })
  }

  public invalidateKeyframeCache(): void {
    this.keyframeCache.invalidate()
  }

  public getKeyframeCacheStats(): KeyframeCacheStats {
    return this.keyframeCache.getStats()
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

    const unhashedRow = db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM file_locations fl
         INNER JOIN discovery_observations obs
           ON obs.file_location_id = fl.id AND obs.is_current = 1
         LEFT JOIN hash_observations ho
           ON ho.discovery_observation_id = obs.id AND ho.is_active = 1
         WHERE ${VIDEO_MATCH_SQL}
           AND ho.sha256 IS NULL`
      )
      .get() as { cnt: number }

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
      pendingPetVideos,
      unhashedVideoCount: unhashedRow?.cnt ?? 0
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

  private async embedQuery(text: string, signal?: AbortSignal): Promise<Float32Array | null> {
    if (signal?.aborted) return null
    if (this.customEmbedText) {
      const vec = await this.customEmbedText(text, signal)
      return signal?.aborted ? null : vec
    }
    const modelDir = this.getModelInstallDir()
    if (!modelDir) return null
    if (this.onnxClient) {
      try {
        const vec = await this.onnxClient.embedClipText(modelDir, text, signal)
        return signal?.aborted ? null : vec
      } catch (err) {
        if (signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
          return null
        }
        throw err
      }
    }
    const res = await embedQueryText({ modelDir, queryText: text })
    if (signal?.aborted) return null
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

    if (this.activeIndexRun !== null) {
      if (options.signal?.aborted) {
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
      return await this.activeIndexRun
    }
    const run = (async (): Promise<VideoVisualIndexSummary> => {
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

        // Persist valid FFprobe metadata (duration, dimensions, codec, container, genuine capture date)
        // bound to the current observation + active SHA-256 so WebM/MKV/AVI/MPG videos do not require
        // a separate manual integrity check for duration searches (B1).
        if (probe?.containerReadable && probe.hasVideoStream) {
          try {
            const obsIdRow = db
              .prepare(
                `SELECT id FROM discovery_observations WHERE file_location_id = ? AND is_current = 1 LIMIT 1`
              )
              .get(cand.file_location_id) as { id: number } | undefined
            if (obsIdRow) {
              db.prepare(
                `INSERT INTO video_media_metadata (
                   file_location_id, discovery_observation_id, content_sha256, container_format,
                   video_codec, audio_codec, duration_ms, width_px, height_px,
                   capture_date_ms, capture_calendar_date, capture_date_source,
                   is_playable_structure, structure_error, inspected_at_ms
                 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, NULL, ?)
                 ON CONFLICT(file_location_id) DO UPDATE SET
                   discovery_observation_id = excluded.discovery_observation_id,
                   content_sha256 = excluded.content_sha256,
                   container_format = excluded.container_format,
                   video_codec = CASE
                     WHEN video_media_metadata.content_sha256 = excluded.content_sha256
                       AND video_media_metadata.discovery_observation_id = excluded.discovery_observation_id
                       THEN COALESCE(excluded.video_codec, video_media_metadata.video_codec)
                     ELSE excluded.video_codec
                   END,
                   audio_codec = CASE
                     WHEN video_media_metadata.content_sha256 = excluded.content_sha256
                       AND video_media_metadata.discovery_observation_id = excluded.discovery_observation_id
                       THEN COALESCE(excluded.audio_codec, video_media_metadata.audio_codec)
                     ELSE excluded.audio_codec
                   END,
                   duration_ms = CASE
                     WHEN video_media_metadata.content_sha256 = excluded.content_sha256
                       AND video_media_metadata.discovery_observation_id = excluded.discovery_observation_id
                       THEN CASE WHEN excluded.duration_ms > 0 THEN excluded.duration_ms ELSE video_media_metadata.duration_ms END
                     ELSE excluded.duration_ms
                   END,
                   width_px = CASE
                     WHEN video_media_metadata.content_sha256 = excluded.content_sha256
                       AND video_media_metadata.discovery_observation_id = excluded.discovery_observation_id
                       THEN COALESCE(excluded.width_px, video_media_metadata.width_px)
                     ELSE excluded.width_px
                   END,
                   height_px = CASE
                     WHEN video_media_metadata.content_sha256 = excluded.content_sha256
                       AND video_media_metadata.discovery_observation_id = excluded.discovery_observation_id
                       THEN COALESCE(excluded.height_px, video_media_metadata.height_px)
                     ELSE excluded.height_px
                   END,
                   capture_date_ms = CASE
                     WHEN video_media_metadata.content_sha256 = excluded.content_sha256
                       AND video_media_metadata.discovery_observation_id = excluded.discovery_observation_id
                       THEN COALESCE(excluded.capture_date_ms, video_media_metadata.capture_date_ms)
                     ELSE excluded.capture_date_ms
                   END,
                   capture_calendar_date = CASE
                     WHEN video_media_metadata.content_sha256 = excluded.content_sha256
                       AND video_media_metadata.discovery_observation_id = excluded.discovery_observation_id
                       THEN COALESCE(excluded.capture_calendar_date, video_media_metadata.capture_calendar_date)
                     ELSE excluded.capture_calendar_date
                   END,
                   capture_date_source = CASE
                     WHEN video_media_metadata.content_sha256 = excluded.content_sha256
                       AND video_media_metadata.discovery_observation_id = excluded.discovery_observation_id
                       THEN COALESCE(excluded.capture_date_source, video_media_metadata.capture_date_source)
                     ELSE excluded.capture_date_source
                   END,
                   inspected_at_ms = excluded.inspected_at_ms`
              ).run(
                cand.file_location_id,
                obsIdRow.id,
                cand.content_sha256,
                normalizeVideoContainerFormat(probe.formatName),
                probe.videoCodec,
                probe.audioCodec,
                probe.durationMs,
                probe.widthPx,
                probe.heightPx,
                probe.captureDateMs ?? null,
                probe.captureCalendarDate ?? null,
                probe.captureDateSource ?? null,
                Date.now()
              )
            }
          } catch {
            // Non-fatal metadata persistence failure; indexing proceeds
          }
        }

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
            this.keyframeCache.invalidate(SEMANTIC_MODEL_ID)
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
    })()
    this.activeIndexRun = run
    try {
      return await run
    } finally {
      if (this.activeIndexRun === run) {
        this.activeIndexRun = null
      }
    }
  }

  public async searchVideos(
    rawQuery: string,
    options: {
      readonly limit?: number
      readonly offset?: number
      readonly minScore?: number
      readonly signal?: AbortSignal
      readonly selectedIdentityIds?: readonly string[]
    } = {}
  ): Promise<{
    readonly parsed: ParsedVideoQuery
    readonly matches: readonly VideoSearchMatch[]
    readonly totalCount: number
    readonly offset: number
    readonly limit: number
    readonly hasMore: boolean
    readonly cancelled?: boolean
    readonly dateBasisNotice?: string | null
    readonly pendingHashNotice?: string | null
    readonly ambiguousIdentities?: readonly VideoAmbiguousIdentityGroup[]
    readonly modelReady: boolean
  }> {
    const db = this.catalog.getRawDb()
    const parsed = parseVideoSearchQuery(rawQuery)
    const limit = Math.max(1, Math.min(100, Math.floor(options.limit ?? 20)))
    const offset = Math.max(0, Math.floor(options.offset ?? 0))
    const minScore = options.minScore ?? 0.26

    const getPendingHashNotice = (): string | null => {
      const cnt =
        (
          db
            .prepare(
              `SELECT COUNT(*) AS cnt
             FROM file_locations fl
             INNER JOIN discovery_observations obs
               ON obs.file_location_id = fl.id AND obs.is_current = 1
             LEFT JOIN hash_observations ho
               ON ho.discovery_observation_id = obs.id AND ho.is_active = 1
             WHERE ${VIDEO_MATCH_SQL}
               AND ho.sha256 IS NULL`
            )
            .get() as { cnt: number }
        )?.cnt ?? 0
      if (cnt <= 0) return null
      return cnt === 1
        ? '1 video is still being checked, so scene and people search will include it once finishing.'
        : `${cnt} videos are still being checked, so scene and people search will include them once finishing.`
    }

    if (options.signal?.aborted) {
      return {
        parsed,
        modelReady: true,
        matches: [],
        totalCount: 0,
        offset,
        limit,
        hasMore: false,
        cancelled: true
      }
    }

    if (parsed.invalidDate) {
      return {
        parsed,
        modelReady: true,
        matches: [],
        totalCount: 0,
        offset,
        limit,
        hasMore: false
      }
    }

    const whereClauses: string[] = [VIDEO_MATCH_SQL]
    const params: (string | number)[] = []

    if (parsed.needsAttention) {
      whereClauses.push(
        `vir.review_category IN ('needs_attention', 'possibly_damaged', 'unsupported_format', 'recovery_available')`
      )
    }
    if (parsed.filenameQuery) {
      const escaped = parsed.filenameQuery.toLowerCase().replace(/[\\%_]/g, '\\$&')
      whereClauses.push(`LOWER(fl.file_name) LIKE ? ESCAPE '\\'`)
      params.push(`%${escaped}%`)
    }
    if (parsed.formatExtensions && parsed.formatExtensions.length > 0) {
      const extPh = parsed.formatExtensions.map(() => '?').join(', ')
      const formatParts = [`LOWER(fl.extension) IN (${extPh})`]
      params.push(...parsed.formatExtensions)
      if (parsed.formatContainers && parsed.formatContainers.length > 0) {
        const contPh = parsed.formatContainers.map(() => '?').join(', ')
        formatParts.push(`LOWER(vmm.container_format) IN (${contPh})`)
        formatParts.push(`LOWER(vir.detected_format) IN (${contPh})`)
        params.push(...parsed.formatContainers, ...parsed.formatContainers)
      }
      whereClauses.push(`(${formatParts.join(' OR ')})`)
    }
    if (parsed.minDurationMs !== null) {
      const op = parsed.minDurationOp ?? '>='
      whereClauses.push(`${EFFECTIVE_DURATION_MS_SQL} ${op} ?`)
      params.push(parsed.minDurationMs)
    }
    if (parsed.maxDurationMs !== null) {
      const op = parsed.maxDurationOp ?? '<='
      whereClauses.push(`${EFFECTIVE_DURATION_MS_SQL} ${op} ?`)
      params.push(parsed.maxDurationMs)
    }

    // Local-timezone calendar date boundaries (never UTC-shifted Date.UTC for local year/date queries).
    let localStartMs: number | null = null
    let localEndMs: number | null = null
    if (parsed.dateFromIso) {
      const [y, m, d] = parsed.dateFromIso.split('-').map(Number)
      localStartMs = new Date(y!, m! - 1, d!, 0, 0, 0, 0).getTime()
    }
    if (parsed.dateToIso) {
      const [y, m, d] = parsed.dateToIso.split('-').map(Number)
      localEndMs = new Date(y!, m! - 1, d! + 1, 0, 0, 0, 0).getTime()
    }
    if (localStartMs !== null || localEndMs !== null) {
      if (parsed.requireCaptureDateOnly) {
        if (parsed.dateFromIso) {
          whereClauses.push(
            `vmm.capture_calendar_date IS NOT NULL AND vmm.capture_calendar_date >= ?`
          )
          params.push(parsed.dateFromIso)
        }
        if (parsed.dateToIso) {
          whereClauses.push(
            `vmm.capture_calendar_date IS NOT NULL AND vmm.capture_calendar_date <= ?`
          )
          params.push(parsed.dateToIso)
        }
      } else {
        const capMatchParts: string[] = []
        const mtimeMatchParts: string[] = []
        const capParams: (string | number)[] = []
        const mtimeParams: (string | number)[] = []
        if (parsed.dateFromIso && localStartMs !== null) {
          capMatchParts.push(`vmm.capture_calendar_date >= ?`)
          capParams.push(parsed.dateFromIso)
          mtimeMatchParts.push(`obs.filesystem_mtime_ms >= ?`)
          mtimeParams.push(localStartMs)
        }
        if (parsed.dateToIso && localEndMs !== null) {
          capMatchParts.push(`vmm.capture_calendar_date <= ?`)
          capParams.push(parsed.dateToIso)
          mtimeMatchParts.push(`obs.filesystem_mtime_ms < ?`)
          mtimeParams.push(localEndMs)
        }
        whereClauses.push(
          `((vmm.capture_calendar_date IS NOT NULL AND ${capMatchParts.join(' AND ')}) OR (vmm.capture_calendar_date IS NULL AND obs.filesystem_mtime_ms IS NOT NULL AND ${mtimeMatchParts.join(' AND ')}))`
        )
        params.push(...capParams, ...mtimeParams)
      }
    }

    const fromAndWhereSql = `
      FROM file_locations fl
      INNER JOIN discovery_observations obs
        ON obs.file_location_id = fl.id AND obs.is_current = 1
      LEFT JOIN hash_observations ho
        ON ho.discovery_observation_id = obs.id AND ho.is_active = 1
      ${CURRENT_VIR_JOIN_SQL}
      ${CURRENT_VMM_JOIN_SQL}
      WHERE ${whereClauses.join(' AND ')}
    `

    const formatDurationReason = (): string => {
      if (parsed.needsAttention) return 'Needs attention'
      if (parsed.filenameQuery) return 'Matches filename'
      if (parsed.formatExtensions && parsed.formatExtensions.length > 0) return 'Matches format'
      if (parsed.minDurationMs !== null && parsed.maxDurationMs !== null) {
        if (parsed.minDurationMs === parsed.maxDurationMs) {
          return `Exactly ${Math.round(parsed.minDurationMs / 60_000)} minutes`
        }
        return 'Matches duration range'
      }
      if (parsed.minDurationMs !== null) {
        const mins = parsed.minDurationMs / 60_000
        const label = Number.isInteger(mins)
          ? `${mins} ${mins === 1 ? 'minute' : 'minutes'}`
          : `${Math.round(parsed.minDurationMs / 1000)} seconds`
        return parsed.minDurationOp === '>' ? `Longer than ${label}` : `At least ${label}`
      }
      if (parsed.maxDurationMs !== null) {
        const mins = parsed.maxDurationMs / 60_000
        const label = Number.isInteger(mins)
          ? `${mins} ${mins === 1 ? 'minute' : 'minutes'}`
          : `${Math.round(parsed.maxDurationMs / 1000)} seconds`
        return parsed.maxDurationOp === '<' ? `Shorter than ${label}` : `At most ${label}`
      }
      if (parsed.year !== null) return `From ${parsed.year}`
      if (parsed.dateFromIso || parsed.dateToIso) return 'Matches date'
      return 'Matching video'
    }

    // Fast SQL pagination for pure metadata queries:
    // Single pass with COUNT(*) OVER() + deferred hydration of file_name/path/duration ONLY for returned page rows.
    if (!parsed.visualText) {
      const pageRows = db
        .prepare(
          `WITH page_ids AS (
             SELECT fl.id AS file_location_id,
                    COUNT(*) OVER() AS total_cnt
             ${fromAndWhereSql}
             ORDER BY fl.id ASC
             LIMIT ? OFFSET ?
           )
           SELECT
             fl.id AS file_location_id,
             p.total_cnt,
             fl.file_name,
             fl.original_path,
             ${EFFECTIVE_DURATION_MS_SQL} AS duration_ms,
             ${EFFECTIVE_DURATION_SOURCE_SQL} AS duration_source,
             vir.review_category,
             vmm.capture_calendar_date,
             obs.filesystem_mtime_ms
           FROM page_ids p
           INNER JOIN file_locations fl ON fl.id = p.file_location_id
           INNER JOIN discovery_observations obs
             ON obs.file_location_id = fl.id AND obs.is_current = 1
           LEFT JOIN hash_observations ho
             ON ho.discovery_observation_id = obs.id AND ho.is_active = 1
           ${CURRENT_VIR_JOIN_SQL}
           ${CURRENT_VMM_JOIN_SQL}
           ORDER BY fl.id ASC`
        )
        .all(...params, limit, offset) as Array<{
        file_location_id: number
        total_cnt: number
        file_name: string
        original_path: string
        duration_ms: number | null
        duration_source: VideoDurationSource
        review_category: string | null
        capture_calendar_date: string | null
        filesystem_mtime_ms: number | null
      }>

      let totalCount = pageRows.length > 0 ? Number(pageRows[0]!.total_cnt) : 0
      if (pageRows.length === 0 && offset > 0) {
        const countRow = db.prepare(`SELECT COUNT(*) AS cnt ${fromAndWhereSql}`).get(...params) as {
          cnt: number
        }
        totalCount = Number(countRow?.cnt ?? 0)
      }

      const hasDateQuery = localStartMs !== null || localEndMs !== null
      const usedMtimeFallback = hasDateQuery && pageRows.some((r) => !r.capture_calendar_date)
      const baseReason = formatDurationReason()
      const matches: VideoSearchMatch[] = pageRows.map((r) => {
        const dateSource: 'capture_date' | 'filesystem_mtime_fallback' | null = hasDateQuery
          ? r.capture_calendar_date
            ? 'capture_date'
            : 'filesystem_mtime_fallback'
          : null
        return {
          fileLocationId: r.file_location_id,
          originalFilename: r.file_name,
          originalPath: r.original_path,
          durationMs: r.duration_ms,
          durationSource: r.duration_source ?? 'unknown',
          bestTimestampMs: null,
          matchReason:
            dateSource === 'filesystem_mtime_fallback'
              ? `${baseReason} (file date; capture date unknown)`
              : baseReason,
          score: 1,
          dateSource,
          inspectionState: classifyVideoInspectionState(r.review_category)
        }
      })

      return {
        parsed,
        modelReady: true,
        matches,
        totalCount,
        offset,
        limit,
        hasMore: offset + matches.length < totalCount,
        dateBasisNotice: usedMtimeFallback
          ? 'Some videos do not have an embedded capture date, so their file date was used.'
          : null
      }
    }

    const pendingHashNotice = getPendingHashNotice()

    // Fetch lightweight metadata for matching candidates; defer expensive hydration
    // (file_name, original_path, duration_ms, duration_source, review_category) strictly to returned page rows.
    const baseRows = db
      .prepare(
        `SELECT
           fl.id AS file_location_id,
           ho.sha256 AS content_sha256,
           vmm.capture_date_ms,
           vmm.capture_calendar_date,
           obs.filesystem_mtime_ms
         ${fromAndWhereSql}
         ORDER BY fl.id ASC`
      )
      .all(...params) as Array<{
      file_location_id: number
      content_sha256: string | null
      capture_date_ms: number | null
      capture_calendar_date: string | null
      filesystem_mtime_ms: number | null
    }>

    if (baseRows.length === 0) {
      return {
        parsed,
        modelReady: true,
        matches: [],
        totalCount: 0,
        offset,
        limit,
        hasMore: false,
        pendingHashNotice
      }
    }

    const allowedIds = new Map<
      number,
      {
        file_location_id: number
        content_sha256: string | null
        capture_date_ms: number | null
        capture_calendar_date: string | null
        filesystem_mtime_ms: number | null
      }
    >()
    const allowedIdList = new Array<number>(baseRows.length)
    for (let i = 0; i < baseRows.length; i++) {
      const r = baseRows[i]!
      allowedIds.set(r.file_location_id, r)
      allowedIdList[i] = r.file_location_id
    }
    const hasDateQuery = localStartMs !== null || localEndMs !== null

    const hydratePageDetails = (
      pageIds: readonly number[]
    ): Map<
      number,
      {
        file_name: string
        original_path: string
        duration_ms: number | null
        duration_source: VideoDurationSource
        review_category: string | null
      }
    > => {
      const details = new Map<
        number,
        {
          file_name: string
          original_path: string
          duration_ms: number | null
          duration_source: VideoDurationSource
          review_category: string | null
        }
      >()
      for (const chunk of chunkIds(pageIds)) {
        const ph = chunk.map(() => '?').join(', ')
        const rows = db
          .prepare(
            `SELECT
               fl.id AS file_location_id,
               fl.file_name,
               fl.original_path,
               ${EFFECTIVE_DURATION_MS_SQL} AS duration_ms,
               ${EFFECTIVE_DURATION_SOURCE_SQL} AS duration_source,
               vir.review_category
             FROM file_locations fl
             INNER JOIN discovery_observations obs
               ON obs.file_location_id = fl.id AND obs.is_current = 1
             LEFT JOIN hash_observations ho
               ON ho.discovery_observation_id = obs.id AND ho.is_active = 1
             ${CURRENT_VIR_JOIN_SQL}
             ${CURRENT_VMM_JOIN_SQL}
             WHERE fl.id IN (${ph})`
          )
          .all(...chunk) as Array<{
          file_location_id: number
          file_name: string
          original_path: string
          duration_ms: number | null
          duration_source: VideoDurationSource
          review_category: string | null
        }>
        for (const r of rows) {
          details.set(r.file_location_id, r)
        }
      }
      return details
    }

    // Helper: prefer the packed contiguous Float32Array VideoKeyframeVectorCache for
    // sub-25ms warm scans; transparently fall back to bounded `.all()` SQLite batches
    // when the cache cap is exceeded.
    const scanKeyframesForCandidates = async (
      queryVec: Float32Array,
      candIds: readonly number[]
    ): Promise<{
      cancelled: boolean
      bestByVideo: Map<number, { score: number; timestampMs: number }>
    }> => {
      const cachedRes = await this.keyframeCache.scanCandidates(
        db,
        SEMANTIC_MODEL_ID,
        queryVec,
        candIds,
        allowedIds,
        minScore,
        options.signal
      )
      if (cachedRes !== null) {
        return { cancelled: cachedRes.cancelled, bestByVideo: cachedRes.bestByVideo }
      }

      const best = new Map<number, { score: number; timestampMs: number }>()
      let scanned = 0
      const batchSize = 100
      for (const chunk of chunkIds(candIds, batchSize)) {
        if (options.signal?.aborted) {
          return { cancelled: true, bestByVideo: best }
        }
        const placeholders = chunk.map(() => '?').join(', ')
        const rows = db
          .prepare(
            `SELECT vk.file_location_id, vk.content_sha256, vk.timestamp_ms, vk.embedding_blob
             FROM video_keyframes vk
             WHERE vk.is_current = 1 AND vk.model_id = ? AND vk.file_location_id IN (${placeholders})`
          )
          .all(SEMANTIC_MODEL_ID, ...chunk) as Array<{
          file_location_id: number
          content_sha256: string
          timestamp_ms: number
          embedding_blob: Uint8Array
        }>
        for (const row of rows) {
          scanned += 1
          const meta = allowedIds.get(row.file_location_id)
          if (!meta || !meta.content_sha256 || meta.content_sha256 !== row.content_sha256) continue
          const vec = tryViewAlignedEmbeddingVector(
            row.embedding_blob,
            SEMANTIC_EMBEDDING_DIMENSIONS
          )
          if (!vec || !isValidUnitEmbeddingVector(vec, SEMANTIC_EMBEDDING_DIMENSIONS)) continue
          const score = fastDotProduct(queryVec, vec)
          if (!Number.isFinite(score) || score < minScore) continue
          const prev = best.get(row.file_location_id)
          if (!prev || score > prev.score) {
            best.set(row.file_location_id, { score, timestampMs: row.timestamp_ms })
          }
        }
        // Yield strictly AFTER the SQLite statement finishes & closes
        if (scanned >= 512) {
          scanned = 0
          await new Promise<void>((resolve) => setImmediate(resolve))
          if (options.signal?.aborted) {
            return { cancelled: true, bestByVideo: best }
          }
        }
      }
      if (options.signal?.aborted) {
        return { cancelled: true, bestByVideo: best }
      }
      return { cancelled: false, bestByVideo: best }
    }

    // Check shared People & Pets identity graph first with ALL structured filters pre-applied
    // and NO premature limit truncation (B3!).
    const identityEval = this.searchIdentityClauses(
      parsed,
      allowedIdList,
      allowedIds,
      options.selectedIdentityIds
    )

    if (identityEval.isIdentityQuery) {
      const filteredIdentity = identityEval.matches.filter((m) => allowedIds.has(m.fileLocationId))
      const candidateIdList = filteredIdentity.map((m) => m.fileLocationId)
      const rankedEntries: Array<{
        fileLocationId: number
        originalFilename: string
        originalPath: string
        bestTimestampMs: number | null
        matchReason: string
        score: number
        dateSource: 'capture_date' | 'filesystem_mtime_fallback' | null
      }> = []

      if (identityEval.sceneActivityText && candidateIdList.length > 0) {
        const sceneVec = await this.embedQuery(identityEval.sceneActivityText, options.signal)
        if (options.signal?.aborted) {
          return {
            parsed,
            modelReady: true,
            matches: [],
            totalCount: 0,
            offset,
            limit,
            hasMore: false,
            cancelled: true
          }
        }
        if (!sceneVec) {
          return {
            parsed,
            modelReady: false,
            matches: [],
            totalCount: 0,
            offset,
            limit,
            hasMore: false,
            pendingHashNotice,
            ambiguousIdentities: identityEval.ambiguousIdentities
          }
        }
        const scanRes = await scanKeyframesForCandidates(sceneVec, candidateIdList)
        if (scanRes.cancelled) {
          return {
            parsed,
            modelReady: true,
            matches: [],
            totalCount: 0,
            offset,
            limit,
            hasMore: false,
            cancelled: true
          }
        }

        for (const m of filteredIdentity) {
          const scene = scanRes.bestByVideo.get(m.fileLocationId)
          if (!scene) continue
          const meta = allowedIds.get(m.fileLocationId)!
          const dateSource: 'capture_date' | 'filesystem_mtime_fallback' | null = hasDateQuery
            ? meta.capture_calendar_date
              ? 'capture_date'
              : 'filesystem_mtime_fallback'
            : null
          rankedEntries.push({
            fileLocationId: m.fileLocationId,
            originalFilename: m.originalFilename,
            originalPath: m.originalPath,
            bestTimestampMs: m.bestTimestampMs,
            matchReason:
              dateSource === 'filesystem_mtime_fallback'
                ? `${m.matchReason} (${identityEval.sceneActivityText}; file date)`
                : `${m.matchReason} (${identityEval.sceneActivityText})`,
            score: Math.min(1, m.score * 0.5 + scene.score * 0.5),
            dateSource
          })
        }
      } else {
        for (const m of filteredIdentity) {
          const meta = allowedIds.get(m.fileLocationId)!
          const dateSource: 'capture_date' | 'filesystem_mtime_fallback' | null = hasDateQuery
            ? meta.capture_calendar_date
              ? 'capture_date'
              : 'filesystem_mtime_fallback'
            : null
          rankedEntries.push({
            fileLocationId: m.fileLocationId,
            originalFilename: m.originalFilename,
            originalPath: m.originalPath,
            bestTimestampMs: m.bestTimestampMs,
            matchReason:
              dateSource === 'filesystem_mtime_fallback'
                ? `${m.matchReason} (file date; capture date unknown)`
                : m.matchReason,
            score: m.score,
            dateSource
          })
        }
      }

      rankedEntries.sort((a, b) => b.score - a.score || a.fileLocationId - b.fileLocationId)
      const pageEntries = rankedEntries.slice(offset, offset + limit)
      const pageDetails = hydratePageDetails(pageEntries.map((e) => e.fileLocationId))
      const page: VideoSearchMatch[] = pageEntries.map((e) => {
        const d = pageDetails.get(e.fileLocationId)
        return {
          fileLocationId: e.fileLocationId,
          originalFilename: e.originalFilename,
          originalPath: e.originalPath,
          durationMs: d?.duration_ms ?? null,
          durationSource: d?.duration_source ?? 'unknown',
          bestTimestampMs: e.bestTimestampMs,
          matchReason: e.matchReason,
          score: e.score,
          dateSource: e.dateSource,
          inspectionState: classifyVideoInspectionState(d?.review_category ?? null)
        }
      })
      const usedMtimeFallback =
        hasDateQuery && page.some((r) => r.dateSource === 'filesystem_mtime_fallback')
      return {
        parsed,
        modelReady: true,
        matches: page,
        totalCount: rankedEntries.length,
        offset,
        limit,
        hasMore: offset + page.length < rankedEntries.length,
        dateBasisNotice: usedMtimeFallback
          ? 'Some videos do not have an embedded capture date, so their file date was used.'
          : null,
        pendingHashNotice,
        ambiguousIdentities: identityEval.ambiguousIdentities
      }
    }

    const queryVec = await this.embedQuery(parsed.visualText, options.signal)
    if (options.signal?.aborted) {
      return {
        parsed,
        modelReady: true,
        matches: [],
        totalCount: 0,
        offset,
        limit,
        hasMore: false,
        cancelled: true
      }
    }
    if (!queryVec) {
      return {
        parsed,
        modelReady: false,
        matches: [],
        totalCount: 0,
        offset,
        limit,
        hasMore: false,
        pendingHashNotice
      }
    }

    const scanRes = await scanKeyframesForCandidates(queryVec, allowedIdList)
    if (scanRes.cancelled) {
      return {
        parsed,
        modelReady: true,
        matches: [],
        totalCount: 0,
        offset,
        limit,
        hasMore: false,
        cancelled: true
      }
    }

    const scoredHits: Array<{ fileLocationId: number; score: number; timestampMs: number }> = []
    for (const [fileLocationId, hit] of scanRes.bestByVideo.entries()) {
      scoredHits.push({ fileLocationId, score: hit.score, timestampMs: hit.timestampMs })
    }
    scoredHits.sort((a, b) => b.score - a.score || a.fileLocationId - b.fileLocationId)

    const pageHits = scoredHits.slice(offset, offset + limit)
    const pageDetails = hydratePageDetails(pageHits.map((h) => h.fileLocationId))
    const page: VideoSearchMatch[] = pageHits.map((hit) => {
      const meta = allowedIds.get(hit.fileLocationId)!
      const d = pageDetails.get(hit.fileLocationId)
      const secs = Math.floor(hit.timestampMs / 1000)
      const mm = Math.floor(secs / 60)
      const ss = String(secs % 60).padStart(2, '0')
      const dateSource: 'capture_date' | 'filesystem_mtime_fallback' | null = hasDateQuery
        ? meta.capture_calendar_date
          ? 'capture_date'
          : 'filesystem_mtime_fallback'
        : null
      return {
        fileLocationId: hit.fileLocationId,
        originalFilename: d?.file_name ?? '',
        originalPath: d?.original_path ?? '',
        durationMs: d?.duration_ms ?? null,
        durationSource: d?.duration_source ?? 'unknown',
        bestTimestampMs: hit.timestampMs,
        matchReason:
          dateSource === 'filesystem_mtime_fallback'
            ? `Matched scene around ${mm}:${ss} (file date; capture date unknown)`
            : `Matched scene around ${mm}:${ss}`,
        score: hit.score,
        dateSource,
        inspectionState: classifyVideoInspectionState(d?.review_category ?? null)
      }
    })
    const usedMtimeFallback =
      hasDateQuery && page.some((r) => r.dateSource === 'filesystem_mtime_fallback')
    return {
      parsed,
      modelReady: true,
      matches: page,
      totalCount: scoredHits.length,
      offset,
      limit,
      hasMore: offset + page.length < scoredHits.length,
      dateBasisNotice: usedMtimeFallback
        ? 'Some videos do not have an embedded capture date, so their file date was used.'
        : null,
      pendingHashNotice
    }
  }

  private searchIdentityClauses(
    parsed: ParsedVideoQuery,
    allowedFileLocationIds: readonly number[],
    allowedMetaByLocId: ReadonlyMap<
      number,
      {
        capture_date_ms: number | null
        filesystem_mtime_ms: number | null
      }
    >,
    selectedIdentityIds?: readonly string[]
  ): {
    readonly isIdentityQuery: boolean
    readonly matches: ReturnType<VideoIdentityService['searchVideosByIdentity']>
    readonly sceneActivityText: string
    readonly ambiguousIdentities?: readonly VideoAmbiguousIdentityGroup[]
  } {
    const text = parsed.visualText.trim()
    if (!text) return { isIdentityQuery: false, matches: [], sceneActivityText: '' }

    const together = /\btogether\b/i.test(text)
    const withoutDogs = /\bwithout\s+other\s+dogs?\b/i.test(text)
    const requirePuppy = /\bas\s+a\s+puppy\b/i.test(text)

    // Preload visible identities ONCE (zero N+1) for longest-match extraction & age checks.
    // Fast short-circuit when no visible identities exist avoids loading aliases/relationships.
    const hasVisibleIdentity = Boolean(
      this.catalog
        .getRawDb()
        .prepare(
          `SELECT 1 FROM identities WHERE is_hidden = 0 AND is_ignored_unknown = 0 AND merged_into_identity_id IS NULL LIMIT 1`
        )
        .get()
    )
    const visibleIdentities = hasVisibleIdentity ? this.identityService.loadVisibleIdentities() : []

    let working = text
      .replace(/\btogether\b/gi, ' ')
      .replace(/\bwithout\s+other\s+dogs?\b/gi, ' ')
      .replace(/\bas\s+a\s+puppy\b/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim()

    // Extract "without <Name>" exclusions before positive identity matching (Unicode boundaries)
    const excludedIds: string[] = []
    const excludedIdSet = new Set<string>()
    const termEntries = visibleIdentities
      .flatMap((entry) => entry.terms.map((term) => ({ term, entry })))
      .sort((a, b) => b.term.length - a.term.length)

    const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

    for (const { term, entry } of termEntries) {
      const re = new RegExp(
        `(?<![\\p{L}\\p{N}])without\\s+(${escapeRe(term)})(?![\\p{L}\\p{N}])`,
        'giu'
      )
      if (re.test(working)) {
        if (!excludedIdSet.has(entry.id)) {
          excludedIdSet.add(entry.id)
          excludedIds.push(entry.id)
        }
        working = working.replace(re, ' ').replace(/\s+/g, ' ').trim()
      }
    }

    // Fail closed on unresolved "without <unknown>" exclusions rather than sending them to CLIP
    const unresolvedWithoutMatch =
      /(?<![\p{L}\p{N}])without\s+(?!other\s+dogs?(?![\p{L}\p{N}]))(?!other\s+rabbits?(?![\p{L}\p{N}]))(?!rabbits?(?![\p{L}\p{N}]))[\p{L}\p{N}'-]+/iu.exec(
        working
      )
    if (unresolvedWithoutMatch) {
      return { isIdentityQuery: true, matches: [], sceneActivityText: '' }
    }

    // Preserve explicit activity/scene phrases
    const activityMatches = working.match(
      /\b(?:playing\s+outside|outside|indoors?|playing|resting|sleeping|running|swimming|at\s+the\s+beach|on\s+the\s+beach|at\s+the\s+park|in\s+the\s+park)\b/gi
    )
    const sceneActivityParts: string[] = []
    if (activityMatches) {
      for (const s of activityMatches) {
        const lower = s.trim().toLowerCase()
        if (!sceneActivityParts.includes(lower)) sceneActivityParts.push(lower)
      }
    }
    working = working
      .replace(
        /\b(?:playing\s+outside|outside|indoors?|playing|resting|sleeping|running|swimming|at\s+the\s+beach|on\s+the\s+beach|at\s+the\s+park|in\s+the\s+park)\b/gi,
        ' '
      )
      .replace(/\s+/g, ' ')
      .trim()

    // Group visible identities by normalized term BEFORE consuming from `remainder`
    // so duplicate display names (e.g. two dogs named "Bella", or a person & pet both named "Max")
    // match ANY candidate in that group instead of silently picking one or requiring both together,
    // and surface structured disambiguation metadata.
    const entriesByTerm = new Map<string, typeof visibleIdentities>()
    for (const entry of visibleIdentities) {
      for (const term of entry.terms) {
        const key = term.toLowerCase()
        const list = entriesByTerm.get(key)
        if (list) {
          if (!list.some((e) => e.id === entry.id)) list.push(entry)
        } else {
          entriesByTerm.set(key, [entry])
        }
      }
    }
    const uniqueTerms = Array.from(entriesByTerm.keys()).sort((a, b) => b.length - a.length)
    const selectedIdFilter =
      selectedIdentityIds && selectedIdentityIds.length > 0 ? new Set(selectedIdentityIds) : null

    const includedGroups: Array<{ label: string; ids: string[] }> = []
    const matchedIds = new Set<string>()
    const ambiguousIdentities: VideoAmbiguousIdentityGroup[] = []
    let remainder = working
    for (const term of uniqueTerms) {
      const re = new RegExp(`(?<![\\p{L}\\p{N}])(${escapeRe(term)})(?![\\p{L}\\p{N}])`, 'giu')
      if (!re.test(remainder)) continue
      const groupEntries = entriesByTerm.get(term) ?? []
      if (groupEntries.length === 0) continue

      const narrowed = selectedIdFilter
        ? groupEntries.filter((e) => selectedIdFilter.has(e.id))
        : []
      const effectiveEntries = narrowed.length > 0 ? narrowed : groupEntries

      const newEntries = effectiveEntries.filter((e) => !matchedIds.has(e.id))
      if (newEntries.length > 0) {
        const groupIds = newEntries.map((e) => e.id)
        for (const id of groupIds) matchedIds.add(id)
        includedGroups.push({
          label: newEntries[0]!.displayName,
          ids: groupIds
        })
      }

      if (groupEntries.length > 1 && narrowed.length === 0) {
        const db = this.catalog.getRawDb()
        const candidates: VideoAmbiguousIdentityCandidate[] = groupEntries.map((e) => {
          let videoCount = 0
          for (const chunk of chunkIds(allowedFileLocationIds)) {
            const ph = chunk.map(() => '?').join(', ')
            const r = db
              .prepare(
                `SELECT COUNT(DISTINCT io.file_location_id) AS cnt
                 FROM identity_observations io
                 INNER JOIN discovery_observations obs ON obs.file_location_id = io.file_location_id AND obs.is_current = 1
                 INNER JOIN hash_observations ho ON ho.discovery_observation_id = obs.id AND ho.is_active = 1
                 WHERE io.media_kind = 'video'
                   AND io.is_active = 1
                   AND io.content_sha256 IS NOT NULL
                   AND ho.sha256 IS NOT NULL
                   AND io.content_sha256 = ho.sha256
                   AND io.assignment_state IN ('confirmed', 'auto_matched')
                   AND io.identity_id = ?
                   AND io.file_location_id IN (${ph})`
              )
              .get(e.id, ...chunk) as { cnt: number } | undefined
            videoCount += r?.cnt ?? 0
          }
          const speciesLabel = e.species.charAt(0).toUpperCase() + e.species.slice(1).toLowerCase()
          const birthLabel = e.birthDateIso
            ? `born ${e.birthDateIso.slice(0, 4)}`
            : e.birthYear
              ? `born ${e.birthYear}`
              : null
          const hintParts = [
            speciesLabel,
            `${videoCount} ${videoCount === 1 ? 'video' : 'videos'}`,
            ...(birthLabel ? [birthLabel] : [])
          ]
          return {
            identityId: e.id,
            displayName: e.displayName,
            species: e.species,
            videoCount,
            distinguishingHint: hintParts.join(' · ')
          }
        })
        ambiguousIdentities.push({
          term: groupEntries[0]!.displayName,
          candidates
        })
      }

      // Remove ALL occurrences of the matched term so repeated names ("Dobby and Dobby")
      // cleanly deduplicate instead of leaving leftover text for CLIP.
      remainder = remainder.replace(re, ' ').replace(/\s+/g, ' ').trim()
    }
    const includedIds = Array.from(matchedIds)

    // Guard against "without rabbits" / "without other rabbits" reversing negation
    const withoutOtherRabbits =
      /(?<![\p{L}\p{N}])without\s+other\s+rabbits?(?![\p{L}\p{N}])/iu.test(remainder)
    const withoutAnyRabbits =
      !withoutOtherRabbits &&
      /(?<![\p{L}\p{N}])without\s+rabbits?(?![\p{L}\p{N}])/iu.test(remainder)
    const excludeRabbits = withoutOtherRabbits || withoutAnyRabbits
    if (excludeRabbits) {
      remainder = remainder
        .replace(/(?<![\p{L}\p{N}])without\s+(?:other\s+)?rabbits?(?![\p{L}\p{N}])/giu, ' ')
        .replace(/\s+/g, ' ')
        .trim()
    }

    // Species-only query ONLY when no positive identity matched (e.g., "Videos containing rabbits")
    if (includedIds.length === 0 && !excludeRabbits && /\brabbits?\b/i.test(remainder)) {
      const rabbitExtra = remainder
        .replace(/\brabbits?\b/gi, ' ')
        .replace(/\b(?:and|with|videos?|clips?|of|the|containing)\b|&/gi, ' ')
        .replace(/\s+/g, ' ')
        .trim()
      const combinedScene = [...sceneActivityParts, rabbitExtra].filter(Boolean).join(' ')
      return {
        isIdentityQuery: true,
        matches: this.identityService.searchVideosByIdentity({
          species: 'rabbit',
          excludeIdentityIds: excludedIds,
          allowedFileLocationIds,
          applyLimit: false
        }),
        sceneActivityText: combinedScene
      }
    }

    // Negative-only identity / species-exclusion query (e.g., "beach without Alice", "without other dogs", "without rabbits")
    const isNegativeOnly =
      includedIds.length === 0 && (excludedIds.length > 0 || withoutDogs || excludeRabbits)
    if (includedIds.length === 0 && !isNegativeOnly) {
      return { isIdentityQuery: false, matches: [], sceneActivityText: '' }
    }

    // Strip leftover conjunctions/punctuation between names
    const trailingScene = remainder
      .replace(/\b(?:and|with|videos?|clips?|of|the)\b|&/gi, ' ')
      .replace(/[?!.,;:]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
    const combinedSceneActivityText = [...sceneActivityParts, trailingScene]
      .filter(Boolean)
      .join(' ')

    let matches: ReturnType<VideoIdentityService['searchVideosByIdentity']>
    if (isNegativeOnly) {
      // Negative-only query: start from all allowed videos and remove excluded identities / extra dogs
      const db = this.catalog.getRawDb()
      const excludedVideos = new Set<number>()
      if (excludedIds.length > 0) {
        for (const chunk of chunkIds(allowedFileLocationIds)) {
          const locPh = chunk.map(() => '?').join(', ')
          const exPh = excludedIds.map(() => '?').join(', ')
          const exRows = db
            .prepare(
              `SELECT DISTINCT io.file_location_id
               FROM identity_observations io
               INNER JOIN discovery_observations obs ON obs.file_location_id = io.file_location_id AND obs.is_current = 1
               INNER JOIN hash_observations ho ON ho.discovery_observation_id = obs.id AND ho.is_active = 1
               WHERE io.media_kind = 'video'
                 AND io.is_active = 1
                 AND io.content_sha256 IS NOT NULL
                 AND ho.sha256 IS NOT NULL
                 AND io.content_sha256 = ho.sha256
                 AND io.assignment_state IN ('confirmed', 'auto_matched')
                 AND io.identity_id IN (${exPh})
                 AND io.file_location_id IN (${locPh})`
            )
            .all(...excludedIds, ...chunk) as Array<{ file_location_id: number }>
          for (const r of exRows) excludedVideos.add(r.file_location_id)
        }
      }
      if (withoutDogs) {
        for (const chunk of chunkIds(allowedFileLocationIds)) {
          const locPh = chunk.map(() => '?').join(', ')
          const dogRows = db
            .prepare(
              `SELECT DISTINCT io.file_location_id
               FROM identity_observations io
               INNER JOIN discovery_observations obs ON obs.file_location_id = io.file_location_id AND obs.is_current = 1
               INNER JOIN hash_observations ho ON ho.discovery_observation_id = obs.id AND ho.is_active = 1
               WHERE io.media_kind = 'video'
                 AND io.is_active = 1
                 AND io.content_sha256 IS NOT NULL
                 AND ho.sha256 IS NOT NULL
                 AND io.content_sha256 = ho.sha256
                 AND LOWER(io.species) = 'dog'
                 AND io.file_location_id IN (${locPh})`
            )
            .all(...chunk) as Array<{ file_location_id: number }>
          for (const r of dogRows) excludedVideos.add(r.file_location_id)
        }
      }
      const allowedMeta = new Map<number, { file_name: string; original_path: string }>()
      for (const chunk of chunkIds(allowedFileLocationIds)) {
        const ph = chunk.map(() => '?').join(', ')
        const rows = db
          .prepare(`SELECT id, file_name, original_path FROM file_locations WHERE id IN (${ph})`)
          .all(...chunk) as Array<{ id: number; file_name: string; original_path: string }>
        for (const r of rows) allowedMeta.set(r.id, r)
      }
      matches = allowedFileLocationIds
        .filter((id) => !excludedVideos.has(id) && allowedMeta.has(id))
        .map((id) => {
          const info = allowedMeta.get(id)!
          return {
            fileLocationId: id,
            originalFilename: info.file_name,
            originalPath: info.original_path,
            bestTimestampMs: 0,
            matchedIdentityNames: [],
            assignmentState: 'confirmed' as const,
            score: 0.5,
            matchReason: 'Excluded subjects absent'
          }
        })
    } else {
      matches = this.identityService.searchVideosByIdentity({
        identityIdGroups: includedGroups,
        excludeIdentityIds: excludedIds,
        requireTogetherInSameFrame: together && includedGroups.length >= 2,
        excludeOtherSpecies: withoutDogs ? 'dog' : null,
        allowedFileLocationIds,
        applyLimit: false
      })
    }

    if (excludeRabbits && matches.length > 0) {
      const db = this.catalog.getRawDb()
      const rabbitVideos = new Set<number>()
      const matchLocIds = matches.map((m) => m.fileLocationId)
      const excludeSelfOther = withoutOtherRabbits && includedIds.length > 0
      const selfClause = excludeSelfOther
        ? `AND (io.identity_id IS NULL OR io.assignment_state NOT IN ('confirmed', 'auto_matched') OR io.identity_id NOT IN (${includedIds.map(() => '?').join(', ')}))`
        : ''
      const selfParams = excludeSelfOther ? includedIds : []
      for (const chunk of chunkIds(matchLocIds)) {
        const locPh = chunk.map(() => '?').join(', ')
        const rows = db
          .prepare(
            `SELECT DISTINCT io.file_location_id
             FROM identity_observations io
             LEFT JOIN identities i ON i.id = io.identity_id
             INNER JOIN discovery_observations obs ON obs.file_location_id = io.file_location_id AND obs.is_current = 1
             INNER JOIN hash_observations ho ON ho.discovery_observation_id = obs.id AND ho.is_active = 1
             WHERE io.media_kind = 'video'
               AND io.is_active = 1
               AND io.content_sha256 IS NOT NULL
               AND ho.sha256 IS NOT NULL
               AND io.content_sha256 = ho.sha256
               AND LOWER(COALESCE(
                 CASE WHEN io.assignment_state IN ('confirmed', 'auto_matched') THEN i.species ELSE NULL END,
                 io.species
               )) = 'rabbit'
               ${selfClause}
               AND io.file_location_id IN (${locPh})`
          )
          .all(...selfParams, ...chunk) as Array<{ file_location_id: number }>
        for (const r of rows) rabbitVideos.add(r.file_location_id)
      }
      if (rabbitVideos.size > 0) {
        matches = matches.filter((m) => !rabbitVideos.has(m.fileLocationId))
      }
    }

    if (requirePuppy) {
      // Strictly aligned with Photo Search: < 12 months, local calendar parsing, species === 'dog',
      // genuine embedded capture_date_ms required (never silent filesystem_mtime_ms fabrication),
      // and every matched dog identity must satisfy the puppy age window.
      const dogBirthBounds: Array<{ fromMs: number; untilMs: number }> = []
      for (const id of matchedIds) {
        const entry = visibleIdentities.find((e) => e.id === id)
        if (!entry || entry.species.toLowerCase() !== 'dog' || entry.birthPrecision === 'unknown') {
          continue
        }
        if (entry.birthDateIso) {
          const bm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(entry.birthDateIso)
          if (bm) {
            const by = Number(bm[1])
            const bmo = Number(bm[2])
            const bd = Number(bm[3])
            const oneYearLater = addCalendarMonthsLocal(by, bmo, bd, 12)
            dogBirthBounds.push({
              fromMs: new Date(by, bmo - 1, bd, 0, 0, 0, 0).getTime(),
              untilMs: new Date(
                oneYearLater.year,
                oneYearLater.month1 - 1,
                oneYearLater.day,
                0,
                0,
                0,
                0
              ).getTime()
            })
          }
        } else if (entry.birthYear) {
          dogBirthBounds.push({
            fromMs: new Date(entry.birthYear, 0, 1, 0, 0, 0, 0).getTime(),
            untilMs: new Date(entry.birthYear + 1, 0, 1, 0, 0, 0, 0).getTime()
          })
        }
      }
      matches = matches.filter((m) => {
        if (dogBirthBounds.length === 0) return false
        const meta = allowedMetaByLocId.get(m.fileLocationId)
        const captureMs = meta?.capture_date_ms ?? null
        if (captureMs === null) return false
        return dogBirthBounds.every((b) => captureMs >= b.fromMs && captureMs < b.untilMs)
      })
    }

    return {
      isIdentityQuery: true,
      matches,
      sceneActivityText: combinedSceneActivityText,
      ...(ambiguousIdentities.length > 0 ? { ambiguousIdentities } : {})
    }
  }

  public async dispose(): Promise<void> {
    if (this.activeIndexRun) {
      await this.activeIndexRun.catch(() => null)
    }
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
