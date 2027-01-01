/**
 * Personal Vault — Shared ONNX Media Inference Worker (Batch D)
 *
 * Isolates all remaining main-process ONNX `InferenceSession.create()` and
 * `sharp` decode/inference calls off the Electron main event loop:
 * - CLIP ViT-B/32 vision encoder (shared across video keyframes & document visuals)
 * - CLIP ViT-B/32 text encoder (shared across video & document visual search queries)
 * - People & Pets video keyframe adapters (YuNet + SFace, RT-DETR + DINOv2)
 *
 * Single-flight initialization prevents duplicate model loads and bounds peak RSS.
 */

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { parentPort } from 'node:worker_threads'
import type * as OrtType from 'onnxruntime-node'
import sharp from 'sharp'

sharp.cache(false)
sharp.concurrency(1)
import { HumanFaceAdapter } from '../people/human-adapter'
import { PetRecognitionAdapter } from '../people/pet-adapter'
import { hasValidSharpRasterHeader } from '../thumbnails/file-content'
import {
  CLIP_IMAGE_SIZE,
  CLIP_MEAN,
  CLIP_STD,
  SEMANTIC_EMBEDDING_DIMENSIONS
} from '../semantic/manifest'
import { embedQueryText, releaseTextSession } from '../semantic/text-embedder'
import { normalizeEmbeddingVector } from '../semantic/vector'
import type {
  VideoFrameIdentityDetectResult,
  VideoFrameModalityOutcome
} from '../video/video-frame-identity-detector'
import type { VideoFrameIdentityDetection } from '../video/video-identity-service'

export type OnnxMediaWorkerRequest =
  | {
      readonly id: number
      readonly type: 'embed_clip_image'
      readonly modelDir: string
      readonly imageBytes: Uint8Array
      readonly dimensions: number
    }
  | {
      readonly id: number
      readonly type: 'embed_clip_text'
      readonly modelDir: string
      readonly queryText: string
    }
  | {
      readonly id: number
      readonly type: 'detect_video_frame_identities'
      readonly imageBytes: Uint8Array
      readonly timestampMs: number
      readonly executionProviderPreference: 'auto' | 'dml' | 'cpu'
      readonly yunetPath: string | null
      readonly sfacePath: string | null
      readonly rtdetrPath: string | null
      readonly dinov2Path: string | null
      readonly runHuman: boolean
      readonly runPet: boolean
    }
  | {
      readonly id: number
      readonly type: 'release'
      readonly closePort?: boolean
    }

export type OnnxMediaWorkerResponse =
  | {
      readonly id: number
      readonly ok: true
      readonly result: Float32Array | null | VideoFrameIdentityDetectResult
    }
  | {
      readonly id: number
      readonly ok: false
      readonly error: string
    }

let ortModule: typeof OrtType | null = null
let visionSession: OrtType.InferenceSession | null = null
let visionSessionPath: string | null = null
let visionSessionPromise: Promise<OrtType.InferenceSession | null> | null = null

let humanAdapter: HumanFaceAdapter | null = null
let petAdapter: PetRecognitionAdapter | null = null
let humanInitPromise: Promise<void> | null = null
let petInitPromise: Promise<void> | null = null
let releasing = false
let releasePromise: Promise<void> | null = null

// Serialize native ONNX runs per session group to avoid concurrent session contention and RSS spikes.
let visionQueue: Promise<unknown> = Promise.resolve()
let textQueue: Promise<unknown> = Promise.resolve()
let identityQueue: Promise<unknown> = Promise.resolve()

function enqueue<T>(
  current: Promise<unknown>,
  fn: () => Promise<T>
): { next: Promise<unknown>; result: Promise<T> } {
  const result = current.then(fn, fn)
  const next = result.then(
    () => undefined,
    () => undefined
  )
  return { next, result }
}

async function getVisionSession(modelDir: string): Promise<OrtType.InferenceSession | null> {
  if (releasing) return null
  const visionPath = join(modelDir, 'onnx', 'vision_model_quantized.onnx')
  if (!existsSync(visionPath)) return null

  if (visionSession && visionSessionPath === visionPath) {
    return visionSession
  }
  if (visionSessionPromise) {
    const existing = await visionSessionPromise
    if (existing && visionSessionPath === visionPath) {
      return existing
    }
    if (releasing) return null
  }

  visionSessionPromise = (async () => {
    try {
      if (visionSession) {
        try {
          await visionSession.release()
        } catch {
          // ignore release error
        }
        visionSession = null
        visionSessionPath = null
      }
      if (releasing) return null
      if (!ortModule) {
        ortModule = await import('onnxruntime-node')
      }
      const session = await ortModule.InferenceSession.create(visionPath, {
        executionProviders: ['cpu'],
        graphOptimizationLevel: 'all',
        intraOpNumThreads: 2,
        interOpNumThreads: 1
      })
      if (releasing) {
        await session.release().catch(() => undefined)
        return null
      }
      visionSession = session
      visionSessionPath = visionPath
      return session
    } finally {
      visionSessionPromise = null
    }
  })()

  return visionSessionPromise
}

async function handleEmbedClipImage(
  modelDir: string,
  imageBytes: Uint8Array,
  dimensions: number
): Promise<Float32Array | null> {
  if (releasing) return null
  const session = await getVisionSession(modelDir)
  if (!session || !ortModule || releasing) return null
  if (!hasValidSharpRasterHeader(imageBytes)) {
    throw new Error('Unsupported or corrupt keyframe image buffer')
  }

  const { data, info } = await sharp(
    Buffer.from(imageBytes.buffer, imageBytes.byteOffset, imageBytes.byteLength),
    { failOn: 'none' }
  )
    .rotate()
    .resize(CLIP_IMAGE_SIZE, CLIP_IMAGE_SIZE, { fit: 'cover', position: 'centre' })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true })

  if (info.channels !== 3 || releasing) return null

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

  const inputTensor = new ortModule.Tensor('float32', tensorData, [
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
    const targetDims = dimensions > 0 ? dimensions : SEMANTIC_EMBEDDING_DIMENSIONS
    return normalizeEmbeddingVector(out.data, targetDims)
  } finally {
    inputTensor.dispose?.()
    if (outputs) {
      for (const t of Object.values(outputs)) {
        t?.dispose?.()
      }
    }
  }
}

async function handleEmbedClipText(
  modelDir: string,
  queryText: string
): Promise<Float32Array | null> {
  if (releasing) return null
  const res = await embedQueryText({ modelDir, queryText })
  return res.status === 'ready' ? res.vector : null
}

async function ensureHumanAdapter(
  yunetPath: string,
  sfacePath: string,
  pref: 'auto' | 'dml' | 'cpu'
): Promise<HumanFaceAdapter | null> {
  if (releasing) return null
  if (!humanAdapter) humanAdapter = new HumanFaceAdapter()
  if (humanInitPromise) {
    await humanInitPromise
    return releasing ? null : humanAdapter
  }
  humanInitPromise = humanAdapter
    .ensureInitialized(yunetPath, sfacePath, pref)
    .then(() => undefined)
    .finally(() => {
      humanInitPromise = null
    })
  await humanInitPromise
  return releasing ? null : humanAdapter
}

async function ensurePetAdapter(
  rtdetrPath: string,
  dinov2Path: string,
  pref: 'auto' | 'dml' | 'cpu'
): Promise<PetRecognitionAdapter | null> {
  if (releasing) return null
  if (!petAdapter) petAdapter = new PetRecognitionAdapter()
  if (petInitPromise) {
    await petInitPromise
    return releasing ? null : petAdapter
  }
  petInitPromise = petAdapter
    .ensureInitialized(rtdetrPath, dinov2Path, pref)
    .then(() => undefined)
    .finally(() => {
      petInitPromise = null
    })
  await petInitPromise
  return releasing ? null : petAdapter
}

async function handleDetectVideoFrameIdentities(
  req: Extract<OnnxMediaWorkerRequest, { type: 'detect_video_frame_identities' }>
): Promise<VideoFrameIdentityDetectResult> {
  if (releasing) {
    return {
      detections: [],
      humanOutcome: 'skipped',
      petOutcome: 'skipped',
      humanError: null,
      petError: null
    }
  }

  const hasHuman = Boolean(
    req.yunetPath && req.sfacePath && existsSync(req.yunetPath) && existsSync(req.sfacePath)
  )
  const hasPet = Boolean(
    req.rtdetrPath && req.dinov2Path && existsSync(req.rtdetrPath) && existsSync(req.dinov2Path)
  )

  let humanOutcome: VideoFrameModalityOutcome = !req.runHuman
    ? 'skipped'
    : hasHuman
      ? 'ok'
      : 'unavailable'
  let petOutcome: VideoFrameModalityOutcome = !req.runPet
    ? 'skipped'
    : hasPet
      ? 'ok'
      : 'unavailable'
  let humanError: string | null = null
  let petError: string | null = null

  const shouldRunHuman = req.runHuman && hasHuman
  const shouldRunPet = req.runPet && hasPet
  if (!shouldRunHuman && !shouldRunPet) {
    return { detections: [], humanOutcome, petOutcome, humanError, petError }
  }

  let rgb: Buffer
  let info: { width: number; height: number; channels: number }
  try {
    if (!hasValidSharpRasterHeader(req.imageBytes)) {
      throw new Error('Unsupported or corrupt keyframe image buffer')
    }
    const decoded = await sharp(
      Buffer.from(req.imageBytes.buffer, req.imageBytes.byteOffset, req.imageBytes.byteLength),
      { failOn: 'none' }
    )
      .rotate()
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true })
    rgb = decoded.data
    info = decoded.info
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return {
      detections: [],
      humanOutcome: shouldRunHuman ? 'decode_failed' : humanOutcome,
      petOutcome: shouldRunPet ? 'decode_failed' : petOutcome,
      humanError: shouldRunHuman ? msg : null,
      petError: shouldRunPet ? msg : null
    }
  }

  if (releasing) {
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

  if (shouldRunHuman && req.yunetPath && req.sfacePath) {
    if (releasing) {
      humanOutcome = 'skipped'
    } else {
      try {
        const adapter = await ensureHumanAdapter(
          req.yunetPath,
          req.sfacePath,
          req.executionProviderPreference
        )
        if (!adapter || releasing) {
          humanOutcome = 'skipped'
        } else {
          const subjects = await adapter.detectAndEmbed(rgb, info.width, info.height)
          if (releasing) {
            humanOutcome = 'skipped'
          } else {
            for (const s of subjects) {
              detections.push({
                timestampMs: req.timestampMs,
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
        if (releasing) {
          humanOutcome = 'skipped'
        } else {
          humanOutcome = 'model_failed'
          humanError = err instanceof Error ? err.message : String(err)
        }
      }
    }
  }

  if (shouldRunPet && req.rtdetrPath && req.dinov2Path) {
    if (releasing) {
      petOutcome = 'skipped'
    } else {
      try {
        const adapter = await ensurePetAdapter(
          req.rtdetrPath,
          req.dinov2Path,
          req.executionProviderPreference
        )
        if (!adapter || releasing) {
          petOutcome = 'skipped'
        } else {
          const subjects = await adapter.detectAndEmbed(rgb, info.width, info.height)
          if (releasing) {
            petOutcome = 'skipped'
          } else {
            for (const s of subjects) {
              detections.push({
                timestampMs: req.timestampMs,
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
        if (releasing) {
          petOutcome = 'skipped'
        } else {
          petOutcome = 'model_failed'
          petError = err instanceof Error ? err.message : String(err)
        }
      }
    }
  }

  return { detections, humanOutcome, petOutcome, humanError, petError }
}

async function releaseAll(): Promise<void> {
  if (releasePromise) return releasePromise
  releasing = true
  releasePromise = (async () => {
    // Drain in-flight work before tearing down native ONNX sessions.
    // `releasing` stays true permanently because the client terminates this worker after release.
    await Promise.allSettled([visionQueue, textQueue, identityQueue])
    if (visionSessionPromise) {
      await visionSessionPromise.catch(() => null)
    }
    if (humanInitPromise) {
      await humanInitPromise.catch(() => undefined)
    }
    if (petInitPromise) {
      await petInitPromise.catch(() => undefined)
    }
    if (visionSession) {
      try {
        await visionSession.release()
      } catch {
        // ignore
      }
      visionSession = null
      visionSessionPath = null
    }
    if (humanAdapter) {
      try {
        await humanAdapter.dispose()
      } catch {
        // ignore
      }
      humanAdapter = null
    }
    if (petAdapter) {
      try {
        await petAdapter.dispose()
      } catch {
        // ignore
      }
      petAdapter = null
    }
    try {
      await releaseTextSession()
    } catch {
      // ignore
    }
  })()
  return releasePromise
}

const port = parentPort
if (port) {
  port.on('message', (req: OnnxMediaWorkerRequest) => {
    const reply = (msg: OnnxMediaWorkerResponse): void => {
      port.postMessage(msg)
    }

    if (req.type === 'release') {
      void releaseAll()
        .then(() => {
          reply({ id: req.id, ok: true, result: null })
          if (req.closePort) port.close()
        })
        .catch((err: unknown) => {
          reply({
            id: req.id,
            ok: false,
            error: err instanceof Error ? err.message : String(err)
          })
          if (req.closePort) port.close()
        })
      return
    }

    if (releasing) {
      reply({ id: req.id, ok: false, error: 'ONNX media worker is releasing' })
      return
    }

    if (req.type === 'embed_clip_image') {
      const q = enqueue(visionQueue, () =>
        handleEmbedClipImage(req.modelDir, req.imageBytes, req.dimensions)
      )
      visionQueue = q.next
      void q.result
        .then((result) => reply({ id: req.id, ok: true, result }))
        .catch((err: unknown) =>
          reply({
            id: req.id,
            ok: false,
            error: err instanceof Error ? err.message : String(err)
          })
        )
      return
    }

    if (req.type === 'embed_clip_text') {
      const q = enqueue(textQueue, () => handleEmbedClipText(req.modelDir, req.queryText))
      textQueue = q.next
      void q.result
        .then((result) => reply({ id: req.id, ok: true, result }))
        .catch((err: unknown) =>
          reply({
            id: req.id,
            ok: false,
            error: err instanceof Error ? err.message : String(err)
          })
        )
      return
    }

    if (req.type === 'detect_video_frame_identities') {
      const q = enqueue(identityQueue, () => handleDetectVideoFrameIdentities(req))
      identityQueue = q.next
      void q.result
        .then((result) => reply({ id: req.id, ok: true, result }))
        .catch((err: unknown) =>
          reply({
            id: req.id,
            ok: false,
            error: err instanceof Error ? err.message : String(err)
          })
        )
    }
  })
}
