/**
 * Personal Vault — Stage 1 People & Pets Feasibility Spike: Human Face Pipeline
 *
 * Uses YuNet (MIT) for face + 5-landmark detection and SFace (Apache-2.0) for
 * 128-d L2-normalized face identity embeddings via sharp + onnxruntime-node.
 */

import { performance } from 'node:perf_hooks'
import {
  computeSimilarityTransform2x3,
  l2NormalizeFloat32,
  normalizeBboxToUnit,
  warpRgbBilinear112
} from './age-aware-core.mjs'

const YUNET_SIZE = 640
const YUNET_STRIDES = [8, 16, 32]

function iouBox(a, b) {
  const x0 = Math.max(a.x, b.x)
  const y0 = Math.max(a.y, b.y)
  const x1 = Math.min(a.x + a.width, b.x + b.width)
  const y1 = Math.min(a.y + a.height, b.y + b.height)
  const inter = Math.max(0, x1 - x0) * Math.max(0, y1 - y0)
  const union = a.width * a.height + b.width * b.height - inter
  return union > 0 ? inter / union : 0
}

function nmsBoxes(detections, iouThreshold, topK = 100) {
  const sorted = detections.slice().sort((a, b) => b.score - a.score)
  const kept = []
  for (const det of sorted) {
    let suppressed = false
    for (const k of kept) {
      if (iouBox(det, k) > iouThreshold) {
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

export class HumanFacePipeline {
  constructor({ ort, sharp, yunetPath, sfacePath, executionProvider = 'cpu' }) {
    this.ort = ort
    this.sharp = sharp
    this.yunetPath = yunetPath
    this.sfacePath = sfacePath
    this.executionProvider = executionProvider
    this.yunetSession = null
    this.sfaceSession = null
  }

  async init() {
    const t0 = performance.now()
    const opts = {
      executionProviders: [this.executionProvider],
      intraOpNumThreads: 2,
      interOpNumThreads: 1
    }
    this.yunetSession = await this.ort.InferenceSession.create(this.yunetPath, opts)
    this.sfaceSession = await this.ort.InferenceSession.create(this.sfacePath, opts)
    return { loadMs: performance.now() - t0 }
  }

  async dispose() {
    if (this.yunetSession) {
      await this.yunetSession.release()
      this.yunetSession = null
    }
    if (this.sfaceSession) {
      await this.sfaceSession.release()
      this.sfaceSession = null
    }
  }

  async processImage(imagePath, options = {}) {
    if (!this.yunetSession || !this.sfaceSession) {
      throw new Error('HumanFacePipeline not initialized')
    }
    const scoreThreshold = options.scoreThreshold ?? 0.6
    const nmsThreshold = options.nmsThreshold ?? 0.3

    const tDecode0 = performance.now()
    // Decode EXIF-oriented RGB image
    const { data: origRgb, info: origInfo } = await this.sharp(imagePath)
      .rotate()
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true })

    const origW = origInfo.width
    const origH = origInfo.height

    // Scale to fit inside 640x640 preserving aspect ratio, top-left aligned with 0 padding
    const scale = Math.min(YUNET_SIZE / origW, YUNET_SIZE / origH)
    const resizedW = Math.max(1, Math.round(origW * scale))
    const resizedH = Math.max(1, Math.round(origH * scale))

    const { data: resizedRgb } = await this.sharp(origRgb, {
      raw: { width: origW, height: origH, channels: 3 }
    })
      .resize(resizedW, resizedH, { fit: 'fill', kernel: this.sharp.kernel.cubic })
      .raw()
      .toBuffer({ resolveWithObject: true })

    // Build NCHW float32 BGR tensor [1, 3, 640, 640] in [0..255]
    const planeSize = YUNET_SIZE * YUNET_SIZE
    const inputData = new Float32Array(3 * planeSize)
    for (let y = 0; y < resizedH; y++) {
      for (let x = 0; x < resizedW; x++) {
        const srcIdx = (y * resizedW + x) * 3
        const dstPos = y * YUNET_SIZE + x
        inputData[dstPos] = resizedRgb[srcIdx + 2] // B
        inputData[planeSize + dstPos] = resizedRgb[srcIdx + 1] // G
        inputData[2 * planeSize + dstPos] = resizedRgb[srcIdx] // R
      }
    }
    const decodeMs = performance.now() - tDecode0

    const tDet0 = performance.now()
    const inputTensor = new this.ort.Tensor('float32', inputData, [1, 3, YUNET_SIZE, YUNET_SIZE])
    const outputs = await this.yunetSession.run({ input: inputTensor })

    const rawFaces = []
    for (const stride of YUNET_STRIDES) {
      const cols = YUNET_SIZE / stride
      const rows = YUNET_SIZE / stride
      const clsData = outputs[`cls_${stride}`].data
      const objData = outputs[`obj_${stride}`].data
      const bboxData = outputs[`bbox_${stride}`].data
      const kpsData = outputs[`kps_${stride}`].data

      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          const idx = r * cols + c
          const clsScore = Math.min(1, Math.max(0, clsData[idx]))
          const objScore = Math.min(1, Math.max(0, objData[idx]))
          const score = Math.sqrt(clsScore * objScore)
          if (score < scoreThreshold) continue

          const cx = (c + bboxData[idx * 4 + 0]) * stride
          const cy = (r + bboxData[idx * 4 + 1]) * stride
          const w = Math.exp(bboxData[idx * 4 + 2]) * stride
          const h = Math.exp(bboxData[idx * 4 + 3]) * stride
          const x = cx - w * 0.5
          const y = cy - h * 0.5

          const landmarks = []
          for (let n = 0; n < 5; n++) {
            landmarks.push([
              ((kpsData[idx * 10 + 2 * n] + c) * stride) / scale,
              ((kpsData[idx * 10 + 2 * n + 1] + r) * stride) / scale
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

    const faces = nmsBoxes(rawFaces, nmsThreshold, 100)
    const detectMs = performance.now() - tDet0

    const tEmbed0 = performance.now()
    const observations = []
    for (const face of faces) {
      const matrix = computeSimilarityTransform2x3(face.landmarks)
      const alignedRgb = warpRgbBilinear112(origRgb, origW, origH, matrix)

      // SFace expects [1, 3, 112, 112] float32 RGB in [0..255]
      const patchPixels = 112 * 112
      const sfaceInput = new Float32Array(3 * patchPixels)
      for (let i = 0; i < patchPixels; i++) {
        sfaceInput[i] = alignedRgb[i * 3]
        sfaceInput[patchPixels + i] = alignedRgb[i * 3 + 1]
        sfaceInput[2 * patchPixels + i] = alignedRgb[i * 3 + 2]
      }
      const tensor = new this.ort.Tensor('float32', sfaceInput, [1, 3, 112, 112])
      const sfaceOut = await this.sfaceSession.run({ data: tensor })
      const rawVec = new Float32Array(sfaceOut.fc1.data)
      const embedding = l2NormalizeFloat32(rawVec)

      observations.push({
        kind: 'human_face',
        species: 'human',
        confidence: face.score,
        bbox: normalizeBboxToUnit(face, origW, origH),
        landmarksNormalized: face.landmarks.map(([lx, ly]) => [lx / origW, ly / origH]),
        embedding
      })
    }
    const embedMs = performance.now() - tEmbed0

    return {
      width: origW,
      height: origH,
      observations,
      timings: {
        decodeMs,
        detectMs,
        embedMs,
        totalMs: decodeMs + detectMs + embedMs
      }
    }
  }
}
