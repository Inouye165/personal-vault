import * as ort from 'onnxruntime-node'
import sharp from 'sharp'

sharp.cache(false)
sharp.concurrency(1)
import {
  PEOPLE_MODEL_ARTIFACTS,
  PET_DETECTOR_MODEL_ID,
  PET_EMBEDDER_MODEL_ID,
  PET_PREPROCESSING_VERSION
} from './manifest'
import {
  computeBboxIoU,
  computeRgbSharpnessScore,
  l2NormalizeFloat32,
  normalizeBboxToUnit
} from './math'
import type { NormalizedBbox, WorkerDetectedSubject } from './types'

const RTDETR_SIZE = 640
const DINOV2_SIZE = 224
const IMAGENET_MEAN = [0.485, 0.456, 0.406] as const
const IMAGENET_STD = [0.229, 0.224, 0.225] as const

// COCO 80-class indices from onnx-community/rtdetr_r50vd config.json
export const COCO_ANIMAL_CLASSES: ReadonlyMap<number, string> = new Map<number, string>([
  [14, 'bird'],
  [15, 'cat'],
  [16, 'dog'],
  [17, 'horse'],
  [18, 'sheep'],
  [19, 'cow'],
  [21, 'bear']
])

export interface RawAnimalDetection {
  readonly species: string
  readonly confidence: number
  readonly bbox: NormalizedBbox
}

function sigmoid(x: number): number {
  return 1 / (1 + Math.exp(-x))
}

function priorityScoreForSpecies(species: string): number {
  if (species === 'dog' || species === 'cat') return 1
  return 0
}

/**
 * Per-species non-maximum suppression prioritizing dogs and cats when capping max detections.
 */
export function nmsAnimalDetections(
  detections: readonly RawAnimalDetection[],
  iouThreshold = 0.5,
  topK = 24
): RawAnimalDetection[] {
  const sorted = detections.slice().sort((a, b) => {
    const prioDiff = priorityScoreForSpecies(b.species) - priorityScoreForSpecies(a.species)
    if (prioDiff !== 0 && Math.abs(b.confidence - a.confidence) < 0.05) {
      return prioDiff
    }
    return b.confidence - a.confidence
  })

  const kept: RawAnimalDetection[] = []
  for (const det of sorted) {
    let suppressed = false
    for (const k of kept) {
      if (k.species === det.species && computeBboxIoU(det.bbox, k.bbox) > iouThreshold) {
        suppressed = true
        break
      }
    }
    if (!suppressed) {
      kept.push(det)
      if (kept.length >= topK) break
    }
  }
  return kept
}

/**
 * Extracts L2-normalized DINOv2 ViT-S/14 embedding combining CLS (50%) and
 * the center 8x8 patch grid mean (50%) to emphasize body markings while down-weighting background.
 */
export function extractDinoCenterPatchCls(
  hiddenData: Float32Array | ArrayLike<number>,
  numTokens: number,
  dim: number
): Float32Array {
  if (dim <= 0 || numTokens <= 0) {
    throw new RangeError('Invalid DINOv2 output dimensions')
  }
  const rawVec = new Float32Array(dim)
  if (numTokens >= 257) {
    const patchGrid = 16
    const centerSum = new Float32Array(dim)
    let patchCount = 0
    for (let py = 4; py < 12; py++) {
      for (let px = 4; px < 12; px++) {
        const tokenOffset = (1 + py * patchGrid + px) * dim
        for (let d = 0; d < dim; d++) {
          centerSum[d] = (centerSum[d] ?? 0) + Number(hiddenData[tokenOffset + d] ?? 0)
        }
        patchCount++
      }
    }
    for (let d = 0; d < dim; d++) {
      rawVec[d] =
        0.5 * Number(hiddenData[d] ?? 0) + 0.5 * ((centerSum[d] ?? 0) / Math.max(1, patchCount))
    }
  } else {
    for (let d = 0; d < dim; d++) {
      rawVec[d] = Number(hiddenData[d] ?? 0)
    }
  }
  return l2NormalizeFloat32(rawVec)
}

function computePetQualityScore(
  bbox: NormalizedBbox,
  detConfidence: number,
  sharpnessScore: number,
  minSidePx: number
): number {
  const area = Math.min(1, bbox.w * bbox.h)
  const sizeFactor = Math.min(1, Math.sqrt(area) * 2.5)
  const tinyCropPenalty = minSidePx < 48 ? Math.max(0.35, minSidePx / 48) : 1
  const raw = detConfidence * 0.5 + sizeFactor * 0.25 + sharpnessScore * 0.25
  return Math.max(0, Math.min(1, raw * tinyCropPenalty))
}

/**
 * Automatic pet detection (RT-DETR R50vd) and individual feature extraction (DINOv2 ViT-S/14).
 */
export class PetRecognitionAdapter {
  private rtdetrSession: ort.InferenceSession | null = null
  private dinov2Session: ort.InferenceSession | null = null
  private activeProvider: 'dml' | 'cpu' = 'cpu'
  private loadedPathsKey: string | null = null

  private readonly rtdetrMeta = PEOPLE_MODEL_ARTIFACTS.find((a) => a.key === 'rtdetr_q')!
  private readonly dinov2Meta = PEOPLE_MODEL_ARTIFACTS.find((a) => a.key === 'dinov2_small')!

  public getExecutionProviderUsed(): string | null {
    return this.dinov2Session ? this.activeProvider : null
  }

  public async ensureInitialized(
    rtdetrPath: string | null,
    dinov2Path: string,
    preference: 'auto' | 'dml' | 'cpu'
  ): Promise<'dml' | 'cpu'> {
    const key = `${rtdetrPath ?? 'none'}|${dinov2Path}|${preference}`
    if (
      this.dinov2Session &&
      (rtdetrPath === null || this.rtdetrSession !== null) &&
      this.loadedPathsKey === key
    ) {
      return this.activeProvider
    }
    await this.dispose()

    const tryProviders: ('dml' | 'cpu')[] = preference === 'cpu' ? ['cpu'] : ['dml', 'cpu']

    let lastErr: unknown = null
    for (const ep of tryProviders) {
      let dinov2: ort.InferenceSession | null = null
      let rtdetr: ort.InferenceSession | null = null
      try {
        const opts: ort.InferenceSession.SessionOptions = {
          executionProviders: [ep],
          intraOpNumThreads: 2,
          interOpNumThreads: 1
        }
        dinov2 = await ort.InferenceSession.create(dinov2Path, opts)
        if (rtdetrPath) {
          rtdetr = await ort.InferenceSession.create(rtdetrPath, opts)
        }
        this.dinov2Session = dinov2
        this.rtdetrSession = rtdetr
        this.activeProvider = ep
        this.loadedPathsKey = key
        return ep
      } catch (err) {
        lastErr = err
        await rtdetr?.release().catch(() => {})
        await dinov2?.release().catch(() => {})
      }
    }

    throw lastErr instanceof Error
      ? lastErr
      : new Error('Failed to initialize pet recognition models')
  }

  public async dispose(): Promise<void> {
    const rtdetr = this.rtdetrSession
    const dinov2 = this.dinov2Session
    this.rtdetrSession = null
    this.dinov2Session = null
    this.loadedPathsKey = null
    if (rtdetr) {
      await rtdetr.release().catch(() => {})
    }
    if (dinov2) {
      await dinov2.release().catch(() => {})
    }
  }

  private async runDinov2TightCrop(
    origRgb: Uint8Array,
    origW: number,
    origH: number,
    bbox: NormalizedBbox
  ): Promise<{
    readonly vector: Float32Array
    readonly sharpness: number
    readonly minSidePx: number
  }> {
    if (!this.dinov2Session) {
      throw new Error('DINOv2 session not initialized')
    }
    if (
      !Number.isFinite(bbox.x) ||
      !Number.isFinite(bbox.y) ||
      !Number.isFinite(bbox.w) ||
      !Number.isFinite(bbox.h)
    ) {
      throw new RangeError('Bounding box coordinates must be finite numbers')
    }
    const left = Math.max(0, Math.min(origW - 2, Math.floor(bbox.x * origW)))
    const top = Math.max(0, Math.min(origH - 2, Math.floor(bbox.y * origH)))
    const right = Math.min(origW, Math.max(left + 2, Math.ceil((bbox.x + bbox.w) * origW)))
    const bottom = Math.min(origH, Math.max(top + 2, Math.ceil((bbox.y + bbox.h) * origH)))
    const cropW = Math.min(origW - left, Math.max(2, right - left))
    const cropH = Math.min(origH - top, Math.max(2, bottom - top))

    // Measure sharpness on the unpadded tight crop BEFORE fit:'contain' letterboxing
    // so synthetic padding borders never distort Laplacian variance.
    const rawCropSharpness = await sharp(
      Buffer.from(origRgb.buffer, origRgb.byteOffset, origRgb.byteLength),
      { raw: { width: origW, height: origH, channels: 3 } }
    )
      .extract({ left, top, width: cropW, height: cropH })
      .raw()
      .toBuffer({ resolveWithObject: true })
    const sharpness = computeRgbSharpnessScore(
      rawCropSharpness.data,
      rawCropSharpness.info.width,
      rawCropSharpness.info.height
    )
    const minSidePx = Math.min(cropW, cropH)

    const { data: cropRgb } = await sharp(
      Buffer.from(origRgb.buffer, origRgb.byteOffset, origRgb.byteLength),
      { raw: { width: origW, height: origH, channels: 3 } }
    )
      .extract({ left, top, width: cropW, height: cropH })
      .resize(DINOV2_SIZE, DINOV2_SIZE, {
        fit: 'contain',
        background: { r: 124, g: 116, b: 104 },
        kernel: 'cubic'
      })
      .raw()
      .toBuffer({ resolveWithObject: true })

    const dinoPlane = DINOV2_SIZE * DINOV2_SIZE
    const inv255 = 1 / 255
    const dinoInput = new Float32Array(3 * dinoPlane)
    for (let i = 0; i < dinoPlane; i++) {
      dinoInput[i] = ((cropRgb[i * 3] ?? 0) * inv255 - IMAGENET_MEAN[0]) / IMAGENET_STD[0]
      dinoInput[dinoPlane + i] =
        ((cropRgb[i * 3 + 1] ?? 0) * inv255 - IMAGENET_MEAN[1]) / IMAGENET_STD[1]
      dinoInput[2 * dinoPlane + i] =
        ((cropRgb[i * 3 + 2] ?? 0) * inv255 - IMAGENET_MEAN[2]) / IMAGENET_STD[2]
    }

    const dinoTensor = new ort.Tensor('float32', dinoInput, [1, 3, DINOV2_SIZE, DINOV2_SIZE])
    let dinoOut: Record<string, ort.Tensor> | null = null
    try {
      dinoOut = await this.dinov2Session.run({ pixel_values: dinoTensor })
      const hidden = dinoOut['last_hidden_state']
      if (!hidden) {
        throw new Error('DINOv2 output missing last_hidden_state tensor')
      }
      const numTokens = Number(hidden.dims[1] ?? 0)
      const dim = Number(hidden.dims[2] ?? 0)
      return {
        vector: extractDinoCenterPatchCls(hidden.data as Float32Array, numTokens, dim),
        sharpness,
        minSidePx
      }
    } finally {
      dinoTensor.dispose()
      if (dinoOut) {
        for (const t of Object.values(dinoOut)) {
          t?.dispose()
        }
      }
    }
  }

  public async detectAndEmbed(
    origRgb: Uint8Array,
    origW: number,
    origH: number,
    options?: { readonly scoreThreshold?: number; readonly nmsThreshold?: number }
  ): Promise<WorkerDetectedSubject[]> {
    if (!this.rtdetrSession || !this.dinov2Session) {
      throw new Error('PetRecognitionAdapter not initialized')
    }
    const scoreThreshold = options?.scoreThreshold ?? 0.45
    const nmsThreshold = options?.nmsThreshold ?? 0.5

    const { data: detRgb } = await sharp(
      Buffer.from(origRgb.buffer, origRgb.byteOffset, origRgb.byteLength),
      { raw: { width: origW, height: origH, channels: 3 } }
    )
      .resize(RTDETR_SIZE, RTDETR_SIZE, { fit: 'fill', kernel: 'cubic' })
      .raw()
      .toBuffer({ resolveWithObject: true })

    const detPlane = RTDETR_SIZE * RTDETR_SIZE
    const detInput = new Float32Array(3 * detPlane)
    const inv255 = 1 / 255
    for (let i = 0; i < detPlane; i++) {
      detInput[i] = (detRgb[i * 3] ?? 0) * inv255
      detInput[detPlane + i] = (detRgb[i * 3 + 1] ?? 0) * inv255
      detInput[2 * detPlane + i] = (detRgb[i * 3 + 2] ?? 0) * inv255
    }

    const detTensor = new ort.Tensor('float32', detInput, [1, 3, RTDETR_SIZE, RTDETR_SIZE])
    const rawAnimalDets: RawAnimalDetection[] = []
    let detOut: Record<string, ort.Tensor> | null = null
    try {
      detOut = await this.rtdetrSession.run({ pixel_values: detTensor })
      const logitsTensor = detOut['logits']
      const boxesTensor = detOut['pred_boxes']
      if (!logitsTensor || !boxesTensor) {
        throw new Error('RT-DETR output missing logits or pred_boxes tensor')
      }

      const logits = logitsTensor.data as Float32Array
      const boxes = boxesTensor.data as Float32Array
      const numQueries = Number(logitsTensor.dims[1] ?? 0)
      const numClasses = Number(logitsTensor.dims[2] ?? 0)

      for (let q = 0; q < numQueries; q++) {
        let bestClass = -1
        let bestScore = 0
        const base = q * numClasses
        for (const classId of COCO_ANIMAL_CLASSES.keys()) {
          if (classId >= numClasses) continue
          const prob = sigmoid(Number(logits[base + classId] ?? -100))
          if (prob > bestScore) {
            bestScore = prob
            bestClass = classId
          }
        }
        if (bestClass !== -1 && bestScore >= scoreThreshold) {
          const cx = Number(boxes[q * 4 + 0] ?? 0)
          const cy = Number(boxes[q * 4 + 1] ?? 0)
          const w = Number(boxes[q * 4 + 2] ?? 0)
          const h = Number(boxes[q * 4 + 3] ?? 0)
          const bbox = normalizeBboxToUnit(
            {
              x: (cx - w * 0.5) * origW,
              y: (cy - h * 0.5) * origH,
              width: w * origW,
              height: h * origH
            },
            origW,
            origH
          )
          if (bbox.w > 0.02 && bbox.h > 0.02) {
            rawAnimalDets.push({
              species: COCO_ANIMAL_CLASSES.get(bestClass) ?? 'animal',
              confidence: bestScore,
              bbox
            })
          }
        }
      }
    } finally {
      detTensor.dispose()
      if (detOut) {
        for (const t of Object.values(detOut)) {
          t?.dispose()
        }
      }
    }

    const kept = nmsAnimalDetections(rawAnimalDets, nmsThreshold)
    const results: WorkerDetectedSubject[] = []
    for (const det of kept) {
      const { vector, sharpness, minSidePx } = await this.runDinov2TightCrop(
        origRgb,
        origW,
        origH,
        det.bbox
      )
      results.push({
        subjectKind: 'pet',
        species: det.species,
        bbox: det.bbox,
        landmarks: null,
        detectorModelId: PET_DETECTOR_MODEL_ID,
        detectorVersion: this.rtdetrMeta.modelCommit,
        modelId: PET_EMBEDDER_MODEL_ID,
        modelCommit: this.dinov2Meta.modelCommit,
        modelManifestSha256: this.dinov2Meta.sha256,
        preprocessingVersion: PET_PREPROCESSING_VERSION,
        confidence: det.confidence,
        qualityScore: computePetQualityScore(det.bbox, det.confidence, sharpness, minSidePx),
        vector
      })
    }

    return results
  }

  public async embedManualBox(
    origRgb: Uint8Array,
    origW: number,
    origH: number,
    bbox: NormalizedBbox,
    species: string
  ): Promise<WorkerDetectedSubject> {
    if (!this.dinov2Session) {
      throw new Error('PetRecognitionAdapter DINOv2 session not initialized')
    }
    const { vector } = await this.runDinov2TightCrop(origRgb, origW, origH, bbox)
    return {
      subjectKind: 'pet',
      species: species.trim().toLowerCase() || 'pet',
      bbox,
      landmarks: null,
      detectorModelId: 'user_manual',
      detectorVersion: 'manual',
      modelId: PET_EMBEDDER_MODEL_ID,
      modelCommit: this.dinov2Meta.modelCommit,
      modelManifestSha256: this.dinov2Meta.sha256,
      preprocessingVersion: PET_PREPROCESSING_VERSION,
      confidence: 1.0,
      qualityScore: 1.0,
      vector
    }
  }
}
