import type { BirthdaySpec, NormalizedBbox } from './types'

export const MS_PER_DAY = 86_400_000
export const MS_PER_YEAR = 365.2425 * MS_PER_DAY

export const ARCFACE_112_DST_POINTS: readonly [number, number][] = [
  [38.2946, 51.6963],
  [73.5318, 51.5014],
  [56.0252, 71.7366],
  [41.5493, 92.3655],
  [70.7299, 92.2041]
]

export function l2NormalizeFloat32(vec: Float32Array): Float32Array {
  if (vec.length === 0) {
    throw new TypeError('Vector must be non-empty')
  }
  let sumSq = 0
  for (let i = 0; i < vec.length; i++) {
    const v = vec[i]!
    if (!Number.isFinite(v)) {
      throw new RangeError(`Non-finite element at index ${i}`)
    }
    sumSq += v * v
  }
  if (sumSq === 0) {
    throw new RangeError('Zero-magnitude vector cannot be normalized')
  }
  const inv = 1 / Math.sqrt(sumSq)
  const out = new Float32Array(vec.length)
  for (let i = 0; i < vec.length; i++) {
    out[i] = vec[i]! * inv
  }
  return out
}

export function float32ToBuffer(vec: Float32Array): Buffer {
  return Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength)
}

export function bufferToFloat32(buf: Uint8Array): Float32Array {
  const copy = new Uint8Array(buf.byteLength)
  copy.set(buf)
  return new Float32Array(copy.buffer)
}

export function cosineSimilarityNormalized(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length || a.length === 0) {
    throw new RangeError(`Vector dimension mismatch: ${a.length} vs ${b.length}`)
  }
  let dot = 0
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!
  }
  return dot
}

function svd2x2(
  a00: number,
  a01: number,
  a10: number,
  a11: number
): {
  U: [[number, number], [number, number]]
  s: [number, number]
  Vt: [[number, number], [number, number]]
} {
  const e = (a00 + a11) * 0.5
  const f = (a00 - a11) * 0.5
  const g = (a10 + a01) * 0.5
  const h = (a10 - a01) * 0.5

  const q = Math.hypot(e, h)
  const r = Math.hypot(f, g)
  const s0 = q + r
  const s1 = Math.abs(q - r)

  const a1 = Math.atan2(g, f)
  const a2 = Math.atan2(h, e)
  const theta = (a1 - a2) * 0.5
  const phi = (a1 + a2) * 0.5

  const cu = Math.cos(phi)
  const su = Math.sin(phi)
  const cv = Math.cos(theta)
  const sv = Math.sin(theta)

  const U: [[number, number], [number, number]] = [
    [cu, -su],
    [su, cu]
  ]
  const Vt: [[number, number], [number, number]] = [
    [cv, sv],
    [-sv, cv]
  ]
  if (q - r < 0) {
    U[0][1] = -U[0][1]
    U[1][1] = -U[1][1]
  }
  return { U, s: [s0, s1], Vt }
}

export function computeSimilarityTransform2x3(
  srcPoints: readonly [number, number][],
  dstPoints: readonly [number, number][] = ARCFACE_112_DST_POINTS
): number[] {
  if (srcPoints.length !== 5 || dstPoints.length !== 5) {
    throw new RangeError('Expected exactly 5 landmark points')
  }
  let srcMeanX = 0
  let srcMeanY = 0
  let dstMeanX = 0
  let dstMeanY = 0
  for (let i = 0; i < 5; i++) {
    srcMeanX += srcPoints[i]![0]
    srcMeanY += srcPoints[i]![1]
    dstMeanX += dstPoints[i]![0]
    dstMeanY += dstPoints[i]![1]
  }
  srcMeanX /= 5
  srcMeanY /= 5
  dstMeanX /= 5
  dstMeanY /= 5

  let a00 = 0
  let a01 = 0
  let a10 = 0
  let a11 = 0
  let srcVar = 0
  for (let i = 0; i < 5; i++) {
    const sx = srcPoints[i]![0] - srcMeanX
    const sy = srcPoints[i]![1] - srcMeanY
    const dx = dstPoints[i]![0] - dstMeanX
    const dy = dstPoints[i]![1] - dstMeanY
    a00 += dx * sx
    a01 += dx * sy
    a10 += dy * sx
    a11 += dy * sy
    srcVar += sx * sx + sy * sy
  }
  a00 /= 5
  a01 /= 5
  a10 /= 5
  a11 /= 5
  srcVar /= 5

  if (srcVar < 1e-9) {
    return [1, 0, 0, 0, 1, 0]
  }

  const { U, s, Vt } = svd2x2(a00, a01, a10, a11)
  const detU = U[0][0] * U[1][1] - U[0][1] * U[1][0]
  const detVt = Vt[0][0] * Vt[1][1] - Vt[0][1] * Vt[1][0]
  const dSign: [number, number] = [1, detU * detVt < 0 ? -1 : 1]

  const r00 = U[0][0] * dSign[0] * Vt[0][0] + U[0][1] * dSign[1] * Vt[1][0]
  const r01 = U[0][0] * dSign[0] * Vt[0][1] + U[0][1] * dSign[1] * Vt[1][1]
  const r10 = U[1][0] * dSign[0] * Vt[0][0] + U[1][1] * dSign[1] * Vt[1][0]
  const r11 = U[1][0] * dSign[0] * Vt[0][1] + U[1][1] * dSign[1] * Vt[1][1]

  const scale = (s[0] * dSign[0] + s[1] * dSign[1]) / srcVar
  const m00 = scale * r00
  const m01 = scale * r01
  const m10 = scale * r10
  const m11 = scale * r11
  const tx = dstMeanX - (m00 * srcMeanX + m01 * srcMeanY)
  const ty = dstMeanY - (m10 * srcMeanX + m11 * srcMeanY)

  return [m00, m01, tx, m10, m11, ty]
}

export function warpRgbBilinear112(
  srcRgb: Uint8Array,
  srcWidth: number,
  srcHeight: number,
  matrix2x3: readonly number[]
): Uint8Array {
  const dstSize = 112
  const out = new Uint8Array(dstSize * dstSize * 3)
  const m00 = matrix2x3[0] ?? 1
  const m01 = matrix2x3[1] ?? 0
  const tx = matrix2x3[2] ?? 0
  const m10 = matrix2x3[3] ?? 0
  const m11 = matrix2x3[4] ?? 1
  const ty = matrix2x3[5] ?? 0
  const det = m00 * m11 - m01 * m10
  if (Math.abs(det) < 1e-12) {
    return out
  }
  const invDet = 1 / det
  const im00 = m11 * invDet
  const im01 = -m01 * invDet
  const im10 = -m10 * invDet
  const im11 = m00 * invDet

  for (let y = 0; y < dstSize; y++) {
    const dy = y - ty
    for (let x = 0; x < dstSize; x++) {
      const dx = x - tx
      const sx = im00 * dx + im01 * dy
      const sy = im10 * dx + im11 * dy
      if (sx < 0 || sy < 0 || sx > srcWidth - 1 || sy > srcHeight - 1) continue

      const x0 = Math.floor(sx)
      const y0 = Math.floor(sy)
      const x1 = Math.min(x0 + 1, srcWidth - 1)
      const y1 = Math.min(y0 + 1, srcHeight - 1)
      const fx = sx - x0
      const fy = sy - y0

      const w00 = (1 - fx) * (1 - fy)
      const w10 = fx * (1 - fy)
      const w01 = (1 - fx) * fy
      const w11 = fx * fy

      const i00 = (y0 * srcWidth + x0) * 3
      const i10 = (y0 * srcWidth + x1) * 3
      const i01 = (y1 * srcWidth + x0) * 3
      const i11 = (y1 * srcWidth + x1) * 3
      const outIdx = (y * dstSize + x) * 3

      out[outIdx] = Math.round(
        srcRgb[i00]! * w00 + srcRgb[i10]! * w10 + srcRgb[i01]! * w01 + srcRgb[i11]! * w11
      )
      out[outIdx + 1] = Math.round(
        srcRgb[i00 + 1]! * w00 +
          srcRgb[i10 + 1]! * w10 +
          srcRgb[i01 + 1]! * w01 +
          srcRgb[i11 + 1]! * w11
      )
      out[outIdx + 2] = Math.round(
        srcRgb[i00 + 2]! * w00 +
          srcRgb[i10 + 2]! * w10 +
          srcRgb[i01 + 2]! * w01 +
          srcRgb[i11 + 2]! * w11
      )
    }
  }
  return out
}

export function computeRgbSharpnessScore(rgb: Uint8Array, width: number, height: number): number {
  if (!Number.isFinite(width) || !Number.isFinite(height)) {
    return 0
  }
  const w = Math.floor(width)
  const h = Math.floor(height)
  if (w < 3 || h < 3 || rgb.length < w * h * 3) {
    return 0
  }
  const interiorCount = (w - 2) * (h - 2)
  let sum = 0
  let sumSq = 0
  for (let y = 1; y < h - 1; y++) {
    const row = y * w
    for (let x = 1; x < w - 1; x++) {
      const c = (row + x) * 3
      const l = (row + x - 1) * 3
      const r = (row + x + 1) * 3
      const u = (row - w + x) * 3
      const d = (row + w + x) * 3
      const grayC = 0.299 * rgb[c]! + 0.587 * rgb[c + 1]! + 0.114 * rgb[c + 2]!
      const grayL = 0.299 * rgb[l]! + 0.587 * rgb[l + 1]! + 0.114 * rgb[l + 2]!
      const grayR = 0.299 * rgb[r]! + 0.587 * rgb[r + 1]! + 0.114 * rgb[r + 2]!
      const grayU = 0.299 * rgb[u]! + 0.587 * rgb[u + 1]! + 0.114 * rgb[u + 2]!
      const grayD = 0.299 * rgb[d]! + 0.587 * rgb[d + 1]! + 0.114 * rgb[d + 2]!
      const lap = 4 * grayC - grayL - grayR - grayU - grayD
      sum += lap
      sumSq += lap * lap
    }
  }
  const mean = sum / interiorCount
  const variance = Math.max(0, sumSq / interiorCount - mean * mean)
  // Smooth saturating normalization: blurry (<25) maps near 0..0.15, sharp (>=250) maps near 0.7..1.0
  return Math.max(0, Math.min(1, variance / (variance + 140)))
}

export function normalizeBboxToUnit(
  rect: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
  imageWidth: number,
  imageHeight: number
): NormalizedBbox {
  if (imageWidth <= 0 || imageHeight <= 0) {
    throw new RangeError('Image dimensions must be positive')
  }
  const x0 = Math.max(0, Math.min(imageWidth, rect.x))
  const y0 = Math.max(0, Math.min(imageHeight, rect.y))
  const x1 = Math.max(x0, Math.min(imageWidth, rect.x + rect.width))
  const y1 = Math.max(y0, Math.min(imageHeight, rect.y + rect.height))
  const w = Math.max(1e-4, (x1 - x0) / imageWidth)
  const h = Math.max(1e-4, (y1 - y0) / imageHeight)
  return {
    x: Math.min(1 - w, x0 / imageWidth),
    y: Math.min(1 - h, y0 / imageHeight),
    w,
    h
  }
}

export function computeBboxIoU(a: NormalizedBbox, b: NormalizedBbox): number {
  const x1 = Math.max(a.x, b.x)
  const y1 = Math.max(a.y, b.y)
  const x2 = Math.min(a.x + a.w, b.x + b.w)
  const y2 = Math.min(a.y + a.h, b.y + b.h)
  const interW = Math.max(0, x2 - x1)
  const interH = Math.max(0, y2 - y1)
  const interArea = interW * interH
  if (interArea <= 0) return 0
  const unionArea = a.w * a.h + b.w * b.h - interArea
  return unionArea > 0 ? interArea / unionArea : 0
}

export function computeBirthdayWindow(
  birthday: BirthdaySpec | null | undefined
): { readonly minMs: number; readonly maxMs: number; readonly isApproximate: boolean } | null {
  if (!birthday || birthday.precision === 'unknown') return null
  if (birthday.precision === 'exact' && birthday.isoDate) {
    const ms = Date.parse(`${birthday.isoDate}T00:00:00.000Z`)
    if (!Number.isFinite(ms)) return null
    return { minMs: ms, maxMs: ms, isApproximate: false }
  }
  if (birthday.precision === 'approximate' && birthday.isoDate) {
    const center = Date.parse(`${birthday.isoDate}T00:00:00.000Z`)
    if (!Number.isFinite(center)) return null
    const windowDays = birthday.windowDays ?? 30
    return {
      minMs: center - windowDays * MS_PER_DAY,
      maxMs: center + windowDays * MS_PER_DAY,
      isApproximate: true
    }
  }
  if (birthday.precision === 'year' && typeof birthday.year === 'number') {
    return {
      minMs: Date.UTC(birthday.year, 0, 1, 0, 0, 0, 0),
      maxMs: Date.UTC(birthday.year, 11, 31, 23, 59, 59, 999),
      isApproximate: true
    }
  }
  return null
}

export function computeAgeBucket(
  kind: 'person' | 'pet',
  birthday: BirthdaySpec | null | undefined,
  captureDateIso: string | null | undefined
): { readonly bucket: string; readonly ageYears: number | null } {
  if (!captureDateIso) return { bucket: 'undated', ageYears: null }
  const captureMs = Date.parse(`${captureDateIso}T12:00:00.000Z`)
  const win = computeBirthdayWindow(birthday)
  if (!Number.isFinite(captureMs) || !win) return { bucket: 'undated', ageYears: null }
  const midBirth = (win.minMs + win.maxMs) * 0.5
  const ageYears = (captureMs - midBirth) / MS_PER_YEAR
  if (ageYears < 0) return { bucket: 'pre_birth', ageYears }

  if (kind === 'pet') {
    if (ageYears < 0.25) return { bucket: '0_3m', ageYears }
    if (ageYears < 0.5) return { bucket: '3_6m', ageYears }
    if (ageYears < 1.0) return { bucket: '6_12m', ageYears }
    if (ageYears < 2.0) return { bucket: '1_2y', ageYears }
    if (ageYears < 5.0) return { bucket: '2_5y', ageYears }
    if (ageYears < 9.0) return { bucket: '5_9y', ageYears }
    return { bucket: '9y_plus', ageYears }
  }

  if (ageYears < 1) return { bucket: '0_1y', ageYears }
  if (ageYears < 3) return { bucket: '1_3y', ageYears }
  if (ageYears < 7) return { bucket: '3_7y', ageYears }
  if (ageYears < 13) return { bucket: '7_13y', ageYears }
  if (ageYears < 20) return { bucket: '13_20y', ageYears }
  if (ageYears < 35) return { bucket: '20_35y', ageYears }
  if (ageYears < 55) return { bucket: '35_55y', ageYears }
  if (ageYears < 75) return { bucket: '55_75y', ageYears }
  return { bucket: '75y_plus', ageYears }
}
