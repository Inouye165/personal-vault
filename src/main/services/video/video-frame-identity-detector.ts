/**
 * Personal Vault — Operational Video Frame Identity Detector
 *
 * Bridges the existing on-device People & Pets ONNX adapters
 * (`HumanFaceAdapter`: YuNet + SFace; `PetRecognitionAdapter`: RT-DETR + DINOv2)
 * into `VideoVisualIndexService` so extracted video keyframes are analyzed
 * through the exact same pinned models as photographs.
 *
 * - Lazy initialization: zero startup cost when models are missing or idle.
 * - Independent modality tracking: human and pet models can be installed or
 *   fail independently without masking the other modality.
 * - Honest outcomes: distinguishes `ok`, `unavailable`, `decode_failed`,
 *   `model_failed`, and `skipped` so callers never mark failed runs complete.
 * - Explicit disposal guard preventing races against in-flight inference.
 */

import { existsSync } from 'node:fs'
import sharp from 'sharp'

sharp.cache(false)
sharp.concurrency(1)
import { HumanFaceAdapter } from '../people/human-adapter'
import type { PeopleModelProvider } from '../people/coordinator'
import { PetRecognitionAdapter } from '../people/pet-adapter'
import type { OnnxMediaWorkerClient } from '../onnx/media-inference-client'
import type { VideoFrameIdentityDetection } from './video-identity-service'

export type VideoFrameModalityOutcome =
  'ok' | 'unavailable' | 'decode_failed' | 'model_failed' | 'skipped'

export interface VideoIdentityModalityAvailability {
  readonly humanAvailable: boolean
  readonly petAvailable: boolean
}

export interface VideoFrameIdentityDetectResult {
  readonly detections: readonly VideoFrameIdentityDetection[]
  readonly humanOutcome: VideoFrameModalityOutcome
  readonly petOutcome: VideoFrameModalityOutcome
  readonly humanError: string | null
  readonly petError: string | null
}

export interface VideoFrameIdentityDetectorOptions {
  readonly modelManager: PeopleModelProvider
  readonly onnxClient?: OnnxMediaWorkerClient
  readonly log?: (message: string) => void
}

export class VideoFrameIdentityDetector {
  private readonly modelManager: PeopleModelProvider
  private readonly onnxClient?: OnnxMediaWorkerClient
  private readonly log?: (message: string) => void
  private humanAdapter: HumanFaceAdapter | null = null
  private petAdapter: PetRecognitionAdapter | null = null
  private disposed = false

  public constructor(options: VideoFrameIdentityDetectorOptions) {
    this.modelManager = options.modelManager
    this.onnxClient = options.onnxClient
    this.log = options.log
  }

  private getAvailableModels(): {
    readonly hasHuman: boolean
    readonly hasPet: boolean
    readonly paths: ReturnType<PeopleModelProvider['getResolvedArtifactPaths']>
  } {
    const paths = this.modelManager.getResolvedArtifactPaths()
    const hasHuman = Boolean(
      paths.yunetPath &&
      paths.sfacePath &&
      existsSync(paths.yunetPath) &&
      existsSync(paths.sfacePath)
    )
    const hasPet = Boolean(
      paths.rtdetrPath &&
      paths.dinov2Path &&
      existsSync(paths.rtdetrPath) &&
      existsSync(paths.dinov2Path)
    )
    return { hasHuman, hasPet, paths }
  }

  public getModalityAvailability(): VideoIdentityModalityAvailability {
    if (this.disposed) {
      return { humanAvailable: false, petAvailable: false }
    }
    const { hasHuman, hasPet } = this.getAvailableModels()
    return { humanAvailable: hasHuman, petAvailable: hasPet }
  }

  public isAnyModelAvailable(): boolean {
    const { humanAvailable, petAvailable } = this.getModalityAvailability()
    return humanAvailable || petAvailable
  }

  public async detectDetailed(
    imageBytes: Buffer,
    timestampMs: number,
    options: {
      readonly runHuman?: boolean
      readonly runPet?: boolean
      readonly signal?: AbortSignal
    } = {}
  ): Promise<VideoFrameIdentityDetectResult> {
    if (this.disposed) {
      return {
        detections: [],
        humanOutcome: 'skipped',
        petOutcome: 'skipped',
        humanError: null,
        petError: null
      }
    }

    const { hasHuman, hasPet, paths } = this.getAvailableModels()
    const wantHuman = options.runHuman !== false
    const wantPet = options.runPet !== false

    let humanOutcome: VideoFrameModalityOutcome = !wantHuman
      ? 'skipped'
      : hasHuman
        ? 'ok'
        : 'unavailable'
    let petOutcome: VideoFrameModalityOutcome = !wantPet ? 'skipped' : hasPet ? 'ok' : 'unavailable'
    let humanError: string | null = null
    let petError: string | null = null

    const shouldRunHuman = wantHuman && hasHuman
    const shouldRunPet = wantPet && hasPet
    if (!shouldRunHuman && !shouldRunPet) {
      return { detections: [], humanOutcome, petOutcome, humanError, petError }
    }

    const pref = this.modelManager.getExecutionProviderPreference()
    if (this.onnxClient) {
      try {
        return await this.onnxClient.detectVideoFrameIdentities({
          imageBytes,
          timestampMs,
          executionProviderPreference: pref,
          yunetPath: paths.yunetPath ?? null,
          sfacePath: paths.sfacePath ?? null,
          rtdetrPath: paths.rtdetrPath ?? null,
          dinov2Path: paths.dinov2Path ?? null,
          runHuman: wantHuman,
          runPet: wantPet,
          signal: options.signal
        })
      } catch (err) {
        if (this.disposed || options.signal?.aborted) {
          return {
            detections: [],
            humanOutcome: shouldRunHuman ? 'skipped' : humanOutcome,
            petOutcome: shouldRunPet ? 'skipped' : petOutcome,
            humanError: null,
            petError: null
          }
        }
        const msg = err instanceof Error ? err.message : String(err)
        this.log?.(`[VideoFrameIdentityDetector] worker detection failed: ${msg}`)
        return {
          detections: [],
          humanOutcome: shouldRunHuman ? 'model_failed' : humanOutcome,
          petOutcome: shouldRunPet ? 'model_failed' : petOutcome,
          humanError: shouldRunHuman ? msg : null,
          petError: shouldRunPet ? msg : null
        }
      }
    }
    let rgb: Buffer
    let info: { width: number; height: number; channels: number }
    try {
      const decoded = await sharp(imageBytes, { failOn: 'none' })
        .rotate()
        .removeAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true })
      rgb = decoded.data
      info = decoded.info
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.log?.(`[VideoFrameIdentityDetector] frame decode failed: ${msg}`)
      return {
        detections: [],
        humanOutcome: shouldRunHuman ? 'decode_failed' : humanOutcome,
        petOutcome: shouldRunPet ? 'decode_failed' : petOutcome,
        humanError: shouldRunHuman ? msg : null,
        petError: shouldRunPet ? msg : null
      }
    }

    if (this.disposed) {
      return {
        detections: [],
        humanOutcome: shouldRunHuman ? 'skipped' : humanOutcome,
        petOutcome: shouldRunPet ? 'skipped' : petOutcome,
        humanError: null,
        petError: null
      }
    }
    if (info.channels !== 3 || info.width <= 0 || info.height <= 0) {
      const msg = `Unexpected decoded frame shape: ${info.width}x${info.height}x${info.channels}`
      return {
        detections: [],
        humanOutcome: shouldRunHuman ? 'decode_failed' : humanOutcome,
        petOutcome: shouldRunPet ? 'decode_failed' : petOutcome,
        humanError: shouldRunHuman ? msg : null,
        petError: shouldRunPet ? msg : null
      }
    }

    const detections: VideoFrameIdentityDetection[] = []

    if (shouldRunHuman && paths.yunetPath && paths.sfacePath) {
      if (this.disposed) {
        humanOutcome = 'skipped'
      } else {
        try {
          if (!this.humanAdapter) this.humanAdapter = new HumanFaceAdapter()
          await this.humanAdapter.ensureInitialized(paths.yunetPath, paths.sfacePath, pref)
          if (this.disposed || !this.humanAdapter) {
            humanOutcome = 'skipped'
          } else {
            const subjects = await this.humanAdapter.detectAndEmbed(rgb, info.width, info.height)
            if (this.disposed) {
              humanOutcome = 'skipped'
            } else {
              for (const s of subjects) {
                detections.push({
                  timestampMs,
                  subjectKind: s.subjectKind,
                  species: s.species,
                  bbox: s.bbox,
                  detectionConfidence: s.confidence,
                  qualityScore: s.qualityScore,
                  embedding: s.vector,
                  detectorModelId: s.detectorModelId,
                  detectorVersion: s.detectorVersion,
                  embedderModelId: s.modelId,
                  modelCommit: s.modelCommit,
                  modelManifestSha256: s.modelManifestSha256,
                  preprocessingVersion: s.preprocessingVersion
                })
              }
            }
          }
        } catch (err) {
          if (this.disposed) {
            humanOutcome = 'skipped'
          } else {
            humanOutcome = 'model_failed'
            humanError = err instanceof Error ? err.message : String(err)
            this.log?.(`[VideoFrameIdentityDetector] human detection failed: ${humanError}`)
          }
        }
      }
    }

    if (shouldRunPet && paths.rtdetrPath && paths.dinov2Path) {
      if (this.disposed) {
        petOutcome = 'skipped'
      } else {
        try {
          if (!this.petAdapter) this.petAdapter = new PetRecognitionAdapter()
          await this.petAdapter.ensureInitialized(paths.rtdetrPath, paths.dinov2Path, pref)
          if (this.disposed || !this.petAdapter) {
            petOutcome = 'skipped'
          } else {
            const subjects = await this.petAdapter.detectAndEmbed(rgb, info.width, info.height)
            if (this.disposed) {
              petOutcome = 'skipped'
            } else {
              for (const s of subjects) {
                detections.push({
                  timestampMs,
                  subjectKind: s.subjectKind,
                  species: s.species,
                  bbox: s.bbox,
                  detectionConfidence: s.confidence,
                  qualityScore: s.qualityScore,
                  embedding: s.vector,
                  detectorModelId: s.detectorModelId,
                  detectorVersion: s.detectorVersion,
                  embedderModelId: s.modelId,
                  modelCommit: s.modelCommit,
                  modelManifestSha256: s.modelManifestSha256,
                  preprocessingVersion: s.preprocessingVersion
                })
              }
            }
          }
        } catch (err) {
          if (this.disposed) {
            petOutcome = 'skipped'
          } else {
            petOutcome = 'model_failed'
            petError = err instanceof Error ? err.message : String(err)
            this.log?.(`[VideoFrameIdentityDetector] pet detection failed: ${petError}`)
          }
        }
      }
    }

    return { detections, humanOutcome, petOutcome, humanError, petError }
  }

  public async detect(
    imageBytes: Buffer,
    timestampMs: number
  ): Promise<readonly VideoFrameIdentityDetection[]> {
    const res = await this.detectDetailed(imageBytes, timestampMs)
    return res.detections
  }

  public async dispose(): Promise<void> {
    this.disposed = true
    if (this.humanAdapter) {
      await this.humanAdapter.dispose().catch(() => {})
      this.humanAdapter = null
    }
    if (this.petAdapter) {
      await this.petAdapter.dispose().catch(() => {})
      this.petAdapter = null
    }
  }
}
