import * as ort from 'onnxruntime-node'
import sharp from 'sharp'

sharp.cache(false)
sharp.concurrency(1)
import {
  HUMAN_DETECTOR_MODEL_ID,
  HUMAN_EMBEDDER_MODEL_ID,
  HUMAN_PREPROCESSING_VERSION,
  PEOPLE_MODEL_ARTIFACTS
} from './manifest'
import {
  computeRgbSharpnessScore,
  computeSimilarityTransform2x3,
  l2NormalizeFloat32,
  normalizeBboxToUnit,
  warpRgbBilinear112
} from './math'
import type { NormalizedBbox, WorkerDetectedSubject } from './types'

const YUNET_SIZE = 640
const YUNET_STRIDES = [8, 16, 32] as const

interface RawFaceDetection {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly score: number
  readonly landmarks: readonly [number, number][]
}

function iouRect(a: RawFaceDetection, b: RawFaceDetection): number {
  const x0 = Math.max(a.x, b.x)
  const y0 = Math.max(a.y, b.y)
  const x1 = Math.min(a.x + a.width, b.x + b.width)
  const y1 = Math.min(a.y + a.height, b.y + b.height)
  const inter = Math.max(0, x1 - x0) * Math.max(0, y1 - y0)
  const union = a.width * a.height + b.width * b.height - inter
  return union > 0 ? inter / union : 0
}

function nmsFaces(
  detections: readonly RawFaceDetection[],
  iouThreshold: number,
  topK = 100
): RawFaceDetection[] {
  const sorted = detections.slice().sort((a, b) => b.score - a.score)
  const kept: RawFaceDetection[] = []
  for (const det of sorted) {
    let suppressed = false
    for (const k of kept) {
      if (iouRect(det, k) > iouThreshold) {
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

function computeQualityScore(
  bbox: NormalizedBbox,
  detConfidence: number,
  sharpnessScore: number,
  minSidePx: number
): number {
  const area = Math.min(1, bbox.w * bbox.h)
  const sizeFactor = Math.min(1, Math.sqrt(area) * 4)
  const tinyCropPenalty = minSidePx < 40 ? Math.max(0.35, minSidePx / 40) : 1
  const raw = detConfidence * 0.5 + sizeFactor * 0.25 + sharpnessScore * 0.25
  return Math.max(0, Math.min(1, raw * tinyCropPenalty))
}

export class HumanFaceAdapter {
  private yunetSession: ort.InferenceSession | null = null
  private sfaceSession: ort.InferenceSession | null = null
  private activeProvider: 'dml' | 'cpu' = 'cpu'
  private loadedPathsKey: string | null = null

  private readonly yunetMeta = PEOPLE_MODEL_ARTIFACTS.find((a) => a.key === 'yunet')!
  private readonly sfaceMeta = PEOPLE_MODEL_ARTIFACTS.find((a) => a.key === 'sface')!

  public getExecutionProviderUsed(): string | null {
    return this.yunetSession && this.sfaceSession ? this.activeProvider : null
  }

  public async ensureInitialized(
    yunetPath: string,
    sfacePath: string,
    preference: 'auto' | 'dml' | 'cpu'
  ): Promise<'dml' | 'cpu'> {
    const key = `${yunetPath}|${sfacePath}|${preference}`
    if (this.yunetSession && this.sfaceSession && this.loadedPathsKey === key) {
      return this.activeProvider
    }
    await this.dispose()

    const tryProviders: ('dml' | 'cpu')[] =
      preference === 'cpu' ? ['cpu'] : preference === 'dml' ? ['dml', 'cpu'] : ['dml', 'cpu']

    let lastErr: unknown = null
    for (const ep of tryProviders) {
      try {
        const opts: ort.InferenceSession.SessionOptions = {
          executionProviders: [ep],
          intraOpNumThreads: 2,
          interOpNumThreads: 1
        }
        const yunet = await ort.InferenceSession.create(yunetPath, opts)
        try {
          const sface = await ort.InferenceSession.create(sfacePath, opts)
          this.yunetSession = yunet
          this.sfaceSession = sface
          this.activeProvider = ep
          this.loadedPathsKey = key
          return ep
        } catch (err) {
          await yunet.release().catch(() => {})
          throw err
        }
      } catch (err) {
        lastErr = err
        if (preference === 'dml' && ep === 'dml') {
          // Allow CPU fallback even if requested explicitly on incompatible hardware
          continue
        }
      }
    }

    throw lastErr instanceof Error ? lastErr : new Error('Failed to initialize human face models')
  }

  public async dispose(): Promise<void> {
    const yunet = this.yunetSession
    const sface = this.sfaceSession
    this.yunetSession = null
    this.sfaceSession = null
    this.loadedPathsKey = null
    if (yunet) {
      await yunet.release().catch(() => {})
    }
    if (sface) {
      await sface.release().catch(() => {})
    }
  }

  private async runSfaceRgb112(alignedRgb112: Uint8Array): Promise<Float32Array> {
    if (!this.sfaceSession) {
      throw new Error('SFace session not initialized')
    }
    const patchPixels = 112 * 112
    const sfaceInput = new Float32Array(3 * patchPixels)
    for (let i = 0; i < patchPixels; i++) {
      sfaceInput[i] = alignedRgb112[i * 3] ?? 0
      sfaceInput[patchPixels + i] = alignedRgb112[i * 3 + 1] ?? 0
      sfaceInput[2 * patchPixels + i] = alignedRgb112[i * 3 + 2] ?? 0
    }
    const tensor = new ort.Tensor('float32', sfaceInput, [1, 3, 112, 112])
    let sfaceOut: Record<string, ort.Tensor> | null = null
    try {
      sfaceOut = await this.sfaceSession.run({ data: tensor })
      const fc1 = sfaceOut['fc1']
      if (!fc1) {
        throw new Error('SFace output missing fc1 tensor')
      }
      return l2NormalizeFloat32(new Float32Array(fc1.data as Float32Array))
    } finally {
      tensor.dispose()
      if (sfaceOut) {
        for (const t of Object.values(sfaceOut)) {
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
    if (!this.yunetSession || !this.sfaceSession) {
      throw new Error('HumanFaceAdapter not initialized')
    }
    const scoreThreshold = options?.scoreThreshold ?? 0.6
    const nmsThreshold = options?.nmsThreshold ?? 0.3

    const scale = Math.min(YUNET_SIZE / origW, YUNET_SIZE / origH)
    const resizedW = Math.max(1, Math.round(origW * scale))
    const resizedH = Math.max(1, Math.round(origH * scale))

    const { data: resizedRgb } = await sharp(
      Buffer.from(origRgb.buffer, origRgb.byteOffset, origRgb.byteLength),
      {
        raw: { width: origW, height: origH, channels: 3 }
      }
    )
      .resize(resizedW, resizedH, { fit: 'fill', kernel: sharp.kernel.cubic })
      .raw()
      .toBuffer({ resolveWithObject: true })

    // NCHW float32 BGR tensor [1, 3, 640, 640] in [0..255], top-left padded with 0
    const planeSize = YUNET_SIZE * YUNET_SIZE
    const inputData = new Float32Array(3 * planeSize)
    for (let y = 0; y < resizedH; y++) {
      for (let x = 0; x < resizedW; x++) {
        const srcIdx = (y * resizedW + x) * 3
        const dstPos = y * YUNET_SIZE + x
        inputData[dstPos] = resizedRgb[srcIdx + 2] ?? 0
        inputData[planeSize + dstPos] = resizedRgb[srcIdx + 1] ?? 0
        inputData[2 * planeSize + dstPos] = resizedRgb[srcIdx] ?? 0
      }
    }

    const inputTensor = new ort.Tensor('float32', inputData, [1, 3, YUNET_SIZE, YUNET_SIZE])
    const rawFaces: RawFaceDetection[] = []
    let outputs: Record<string, ort.Tensor> | null = null
    try {
      outputs = await this.yunetSession.run({ input: inputTensor })

      for (const stride of YUNET_STRIDES) {
        const cols = YUNET_SIZE / stride
        const rows = YUNET_SIZE / stride
        const clsData = outputs[`cls_${stride}`]?.data as Float32Array | undefined
        const objData = outputs[`obj_${stride}`]?.data as Float32Array | undefined
        const bboxData = outputs[`bbox_${stride}`]?.data as Float32Array | undefined
        const kpsData = outputs[`kps_${stride}`]?.data as Float32Array | undefined
        if (!clsData || !objData || !bboxData || !kpsData) continue

        for (let r = 0; r < rows; r++) {
          for (let c = 0; c < cols; c++) {
            const idx = r * cols + c
            const clsScore = Math.min(1, Math.max(0, clsData[idx] ?? 0))
            const objScore = Math.min(1, Math.max(0, objData[idx] ?? 0))
            const score = Math.sqrt(clsScore * objScore)
            if (score < scoreThreshold) continue

            const cx = (c + (bboxData[idx * 4 + 0] ?? 0)) * stride
            const cy = (r + (bboxData[idx * 4 + 1] ?? 0)) * stride
            const w = Math.exp(bboxData[idx * 4 + 2] ?? 0) * stride
            const h = Math.exp(bboxData[idx * 4 + 3] ?? 0) * stride
            const x = cx - w * 0.5
            const y = cy - h * 0.5

            const landmarks: [number, number][] = []
            for (let n = 0; n < 5; n++) {
              landmarks.push([
                (((kpsData[idx * 10 + 2 * n] ?? 0) + c) * stride) / scale,
                (((kpsData[idx * 10 + 2 * n + 1] ?? 0) + r) * stride) / scale
              ])
            }

            rawFaces.push({
              x: x / scale,
              y: y / scale,
              width: w / scale,
              height: h / scale,
              score,
              landmarks
            })
          }
        }
      }
    } finally {
      inputTensor.dispose()
      if (outputs) {
        for (const t of Object.values(outputs)) {
          t?.dispose()
        }
      }
    }

    const faces = nmsFaces(rawFaces, nmsThreshold, 100)
    const results: WorkerDetectedSubject[] = []
    for (const face of faces) {
      const matrix = computeSimilarityTransform2x3(face.landmarks)
      const alignedRgb = warpRgbBilinear112(origRgb, origW, origH, matrix)
      const sharpness = computeRgbSharpnessScore(alignedRgb, 112, 112)
      const vector = await this.runSfaceRgb112(alignedRgb)
      const bbox = normalizeBboxToUnit(face, origW, origH)
      const minSidePx = Math.min(face.width, face.height)
      results.push({
        subjectKind: 'human_face',
        species: 'human',
        bbox,
        landmarks: face.landmarks.map(([lx, ly]): [number, number] => [lx / origW, ly / origH]),
        detectorModelId: HUMAN_DETECTOR_MODEL_ID,
        detectorVersion: this.yunetMeta.modelCommit,
        modelId: HUMAN_EMBEDDER_MODEL_ID,
        modelCommit: this.sfaceMeta.modelCommit,
        modelManifestSha256: this.sfaceMeta.sha256,
        preprocessingVersion: HUMAN_PREPROCESSING_VERSION,
        confidence: face.score,
        qualityScore: computeQualityScore(bbox, face.score, sharpness, minSidePx),
        vector
      })
    }

    return results
  }

  public async embedManualBox(
    origRgb: Uint8Array,
    origW: number,
    origH: number,
    bbox: NormalizedBbox
  ): Promise<WorkerDetectedSubject> {
    if (!this.sfaceSession) {
      throw new Error('HumanFaceAdapter not initialized')
    }
    const left = Math.max(0, Math.floor(bbox.x * origW))
    const top = Math.max(0, Math.floor(bbox.y * origH))
    const right = Math.min(origW, Math.ceil((bbox.x + bbox.w) * origW))
    const bottom = Math.min(origH, Math.ceil((bbox.y + bbox.h) * origH))
    const cropW = Math.min(origW, Math.max(2, right - left))
    const cropH = Math.min(origH, Math.max(2, bottom - top))
    const safeLeft = Math.min(left, origW - cropW)
    const safeTop = Math.min(top, origH - cropH)

    const { data: crop112 } = await sharp(
      Buffer.from(origRgb.buffer, origRgb.byteOffset, origRgb.byteLength),
      { raw: { width: origW, height: origH, channels: 3 } }
    )
      .extract({ left: safeLeft, top: safeTop, width: cropW, height: cropH })
      .resize(112, 112, { fit: 'cover', position: 'centre' })
      .raw()
      .toBuffer({ resolveWithObject: true })

    const vector = await this.runSfaceRgb112(crop112)
    return {
      subjectKind: 'human_face',
      species: 'human',
      bbox,
      landmarks: null,
      detectorModelId: 'user_manual',
      detectorVersion: 'manual',
      modelId: HUMAN_EMBEDDER_MODEL_ID,
      modelCommit: this.sfaceMeta.modelCommit,
      modelManifestSha256: this.sfaceMeta.sha256,
      preprocessingVersion: HUMAN_PREPROCESSING_VERSION,
      confidence: 1.0,
      qualityScore: 1.0,
      vector
    }
  }
}
