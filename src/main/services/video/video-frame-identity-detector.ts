/**
 * Personal Vault — Operational Video Frame Identity Detector
 *
 * Bridges the existing on-device People & Pets ONNX adapters
 * (`HumanFaceAdapter`: YuNet + SFace; `PetRecognitionAdapter`: RT-DETR + DINOv2)
 * into `VideoVisualIndexService` so extracted video keyframes are analyzed
 * through the exact same pinned models as photographs.
 *
 * - Lazy initialization: zero startup cost when models are missing or idle.
 * - Graceful degradation: returns empty detections without crashing when
 *   recognition models are not yet installed.
 * - Explicit disposal on shutdown to release ONNX sessions cleanly.
 */

import { existsSync } from 'node:fs'
import sharp from 'sharp'
import { HumanFaceAdapter } from '../people/human-adapter'
import type { PeopleModelProvider } from '../people/coordinator'
import { PetRecognitionAdapter } from '../people/pet-adapter'
import type { VideoFrameIdentityDetection } from './video-identity-service'

export interface VideoFrameIdentityDetectorOptions {
  readonly modelManager: PeopleModelProvider
  readonly log?: (message: string) => void
}

export class VideoFrameIdentityDetector {
  private readonly modelManager: PeopleModelProvider
  private readonly log?: (message: string) => void
  private humanAdapter: HumanFaceAdapter | null = null
  private petAdapter: PetRecognitionAdapter | null = null
  private disposed = false

  public constructor(options: VideoFrameIdentityDetectorOptions) {
    this.modelManager = options.modelManager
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

  public isAnyModelAvailable(): boolean {
    if (this.disposed) return false
    const { hasHuman, hasPet } = this.getAvailableModels()
    return hasHuman || hasPet
  }

  public async detect(
    imageBytes: Buffer,
    timestampMs: number
  ): Promise<readonly VideoFrameIdentityDetection[]> {
    if (this.disposed) return []
    const { hasHuman, hasPet, paths } = this.getAvailableModels()
    const pref = this.modelManager.getExecutionProviderPreference()
    if (!hasHuman && !hasPet) return []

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
      this.log?.(
        `[VideoFrameIdentityDetector] frame decode failed: ${err instanceof Error ? err.message : String(err)}`
      )
      return []
    }
    if (this.disposed || info.channels !== 3 || info.width <= 0 || info.height <= 0) return []

    const detections: VideoFrameIdentityDetection[] = []

    if (hasHuman && paths.yunetPath && paths.sfacePath && !this.disposed) {
      try {
        if (!this.humanAdapter) this.humanAdapter = new HumanFaceAdapter()
        await this.humanAdapter.ensureInitialized(paths.yunetPath, paths.sfacePath, pref)
        if (this.disposed || !this.humanAdapter) return detections
        const subjects = await this.humanAdapter.detectAndEmbed(rgb, info.width, info.height)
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
      } catch (err) {
        this.log?.(
          `[VideoFrameIdentityDetector] human detection failed: ${err instanceof Error ? err.message : String(err)}`
        )
      }
    }

    if (hasPet && paths.rtdetrPath && paths.dinov2Path && !this.disposed) {
      try {
        if (!this.petAdapter) this.petAdapter = new PetRecognitionAdapter()
        await this.petAdapter.ensureInitialized(paths.rtdetrPath, paths.dinov2Path, pref)
        if (this.disposed || !this.petAdapter) return detections
        const subjects = await this.petAdapter.detectAndEmbed(rgb, info.width, info.height)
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
      } catch (err) {
        this.log?.(
          `[VideoFrameIdentityDetector] pet detection failed: ${err instanceof Error ? err.message : String(err)}`
        )
      }
    }

    return detections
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
