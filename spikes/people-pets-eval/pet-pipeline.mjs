/**
 * Personal Vault — Stage 1 People & Pets Feasibility Spike: Animal Detection & Pet Re-ID Pipeline
 *
 * Uses RT-DETR R50vd (Apache-2.0, COCO classes) for multi-animal bounding-box detection
 * and DINOv2 ViT-S/14 (Apache-2.0, 384-d) for per-animal visual re-identification embeddings.
 */

import { performance } from 'node:perf_hooks'
import { l2NormalizeFloat32, normalizeBboxToUnit } from './age-aware-core.mjs'

const RTDETR_SIZE = 640
const DINOV2_SIZE = 224
const IMAGENET_MEAN = [0.485, 0.456, 0.406]
const IMAGENET_STD = [0.229, 0.224, 0.225]

// COCO 80-class indices from onnx-community/rtdetr_r50vd config.json
export const COCO_ANIMAL_CLASSES = new Map([
  [14, 'bird'],
  [15, 'cat'],
  [16, 'dog'],
  [17, 'horse'],
  [18, 'sheep'],
  [19, 'cow'],
  [21, 'bear']
])

function sigmoid(x) {
  return 1 / (1 + Math.exp(-x))
}

function iouNorm(a, b) {
  const x0 = Math.max(a.x, b.x)
  const y0 = Math.max(a.y, b.y)
  const x1 = Math.min(a.x + a.w, b.x + b.w)
  const y1 = Math.min(a.y + a.h, b.y + b.h)
  const inter = Math.max(0, x1 - x0) * Math.max(0, y1 - y0)
  const union = a.w * a.h + b.w * b.h - inter
  return union > 0 ? inter / union : 0
}

function nmsPerClass(detections, iouThreshold = 0.5) {
  const sorted = detections.slice().sort((a, b) => b.confidence - a.confidence)
  const kept = []
  for (const det of sorted) {
    let suppressed = false
    for (const k of kept) {
      if (k.species === det.species && iouNorm(det.bbox, k.bbox) > iouThreshold) {
        suppressed = true
        break
      }
    }
    if (!suppressed) kept.push(det)
  }
  return kept
}

export class PetRecognitionPipeline {
  constructor({ ort, sharp, rtdetrPath, dinov2Path, executionProvider = 'cpu' }) {
    this.ort = ort
    this.sharp = sharp
    this.rtdetrPath = rtdetrPath
    this.dinov2Path = dinov2Path
    this.executionProvider = executionProvider
    this.rtdetrSession = null
    this.dinov2Session = null
  }

  async init() {
    const t0 = performance.now()
    const opts = {
      executionProviders: [this.executionProvider],
      intraOpNumThreads: 2,
      interOpNumThreads: 1
    }
    this.rtdetrSession = await this.ort.InferenceSession.create(this.rtdetrPath, opts)
    this.dinov2Session = await this.ort.InferenceSession.create(this.dinov2Path, opts)
    return { loadMs: performance.now() - t0 }
  }

  async dispose() {
    if (this.rtdetrSession) {
      await this.rtdetrSession.release()
      this.rtdetrSession = null
    }
    if (this.dinov2Session) {
      await this.dinov2Session.release()
      this.dinov2Session = null
    }
  }

  async processImage(imagePath, options = {}) {
    if (!this.rtdetrSession || !this.dinov2Session) {
      throw new Error('PetRecognitionPipeline not initialized')
    }
    const scoreThreshold = options.scoreThreshold ?? 0.45
    const nmsThreshold = options.nmsThreshold ?? 0.5
    const cropMargin = options.cropMargin ?? 0.05
    const featureMode = options.featureMode ?? 'cls' // 'cls' | 'center_patch_cls'

    const tDecode0 = performance.now()
    const { data: origRgb, info: origInfo } = await this.sharp(imagePath)
      .rotate()
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true })

    const origW = origInfo.width
    const origH = origInfo.height

    const { data: detRgb } = await this.sharp(origRgb, {
      raw: { width: origW, height: origH, channels: 3 }
    })
      .resize(RTDETR_SIZE, RTDETR_SIZE, { fit: 'fill', kernel: this.sharp.kernel.cubic })
      .raw()
      .toBuffer({ resolveWithObject: true })

    const detPlane = RTDETR_SIZE * RTDETR_SIZE
    const detInput = new Float32Array(3 * detPlane)
    const inv255 = 1 / 255
    for (let i = 0; i < detPlane; i++) {
      detInput[i] = detRgb[i * 3] * inv255
      detInput[detPlane + i] = detRgb[i * 3 + 1] * inv255
      detInput[2 * detPlane + i] = detRgb[i * 3 + 2] * inv255
    }
    const decodeMs = performance.now() - tDecode0

    const tDet0 = performance.now()
    const detTensor = new this.ort.Tensor('float32', detInput, [1, 3, RTDETR_SIZE, RTDETR_SIZE])
    const detOut = await this.rtdetrSession.run({ pixel_values: detTensor })
    const logits = detOut.logits.data // [1, 300, 80]
    const boxes = detOut.pred_boxes.data // [1, 300, 4] -> [cx, cy, w, h]
    const numQueries = detOut.logits.dims[1]
    const numClasses = detOut.logits.dims[2]

    const rawAnimalDets = []
    for (let q = 0; q < numQueries; q++) {
      let bestClass = -1
      let bestScore = 0
      const base = q * numClasses
      for (const classId of COCO_ANIMAL_CLASSES.keys()) {
        const prob = sigmoid(logits[base + classId])
        if (prob > bestScore) {
          bestScore = prob
          bestClass = classId
        }
      }
      if (bestClass !== -1 && bestScore >= scoreThreshold) {
        const cx = boxes[q * 4 + 0]
        const cy = boxes[q * 4 + 1]
        const w = boxes[q * 4 + 2]
        const h = boxes[q * 4 + 3]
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
            species: COCO_ANIMAL_CLASSES.get(bestClass),
            confidence: bestScore,
            bbox
          })
        }
      }
    }
    const detections = nmsPerClass(rawAnimalDets, nmsThreshold)
    const detectMs = performance.now() - tDet0

    const tEmbed0 = performance.now()
    const observations = []
    const dinoPlane = DINOV2_SIZE * DINOV2_SIZE
    for (const det of detections) {
      const padX = det.bbox.w * cropMargin
      const padY = det.bbox.h * cropMargin
      const left = Math.max(0, Math.floor((det.bbox.x - padX) * origW))
      const top = Math.max(0, Math.floor((det.bbox.y - padY) * origH))
      const right = Math.min(origW, Math.ceil((det.bbox.x + det.bbox.w + padX) * origW))
      const bottom = Math.min(origH, Math.ceil((det.bbox.y + det.bbox.h + padY) * origH))
      const cropW = Math.max(2, right - left)
      const cropH = Math.max(2, bottom - top)

      const { data: cropRgb } = await this.sharp(origRgb, {
        raw: { width: origW, height: origH, channels: 3 }
      })
        .extract({ left, top, width: cropW, height: cropH })
        .resize(DINOV2_SIZE, DINOV2_SIZE, {
          fit: 'contain',
          background: { r: 124, g: 116, b: 104 },
          kernel: this.sharp.kernel.cubic
        })
        .raw()
        .toBuffer({ resolveWithObject: true })

      const dinoInput = new Float32Array(3 * dinoPlane)
      for (let i = 0; i < dinoPlane; i++) {
        dinoInput[i] = (cropRgb[i * 3] * inv255 - IMAGENET_MEAN[0]) / IMAGENET_STD[0]
        dinoInput[dinoPlane + i] =
          (cropRgb[i * 3 + 1] * inv255 - IMAGENET_MEAN[1]) / IMAGENET_STD[1]
        dinoInput[2 * dinoPlane + i] =
          (cropRgb[i * 3 + 2] * inv255 - IMAGENET_MEAN[2]) / IMAGENET_STD[2]
      }

      const dinoTensor = new this.ort.Tensor('float32', dinoInput, [1, 3, DINOV2_SIZE, DINOV2_SIZE])
      const dinoOut = await this.dinov2Session.run({ pixel_values: dinoTensor })
      const hidden = dinoOut.last_hidden_state
      const numTokens = hidden.dims[1] // 257 = 1 CLS + 16x16 patches
      const dim = hidden.dims[2] // 384 for ViT-S/14
      const rawVec = new Float32Array(dim)
      if (featureMode === 'center_patch_cls' && numTokens >= 257) {
        const patchGrid = 16
        const centerSum = new Float32Array(dim)
        let patchCount = 0
        for (let py = 4; py < 12; py++) {
          for (let px = 4; px < 12; px++) {
            const tokenOffset = (1 + py * patchGrid + px) * dim
            for (let d = 0; d < dim; d++) {
              centerSum[d] += hidden.data[tokenOffset + d]
            }
            patchCount++
          }
        }
        for (let d = 0; d < dim; d++) {
          rawVec[d] = 0.5 * hidden.data[d] + 0.5 * (centerSum[d] / patchCount)
        }
      } else {
        for (let d = 0; d < dim; d++) {
          rawVec[d] = hidden.data[d] // token 0 = CLS token
        }
      }
      const embedding = l2NormalizeFloat32(rawVec)

      observations.push({
        kind: 'pet',
        species: det.species,
        confidence: det.confidence,
        bbox: det.bbox,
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
