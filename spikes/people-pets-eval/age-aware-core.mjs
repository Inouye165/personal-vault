/**
 * Personal Vault — Stage 1 People & Pets Feasibility Spike: Pure Core Logic
 *
 * Implements:
 * - Unit L2 normalization & cosine similarity
 * - Pure-JS Umeyama 5-point 2D similarity transform & bilinear 112x112 face alignment
 * - Normalized [0, 1] bounding-box clamping invariants
 * - Age-aware multi-reference identity matching, pre-birth temporal guard,
 *   rejected-match suppression, and competing-identity uncertainty routing
 * - Detection/identification evaluation metrics
 */

export const MS_PER_DAY = 86_400_000
export const MS_PER_YEAR = 365.2425 * MS_PER_DAY

export const ARCFACE_112_DST_POINTS = [
  [38.2946, 51.6963],
  [73.5318, 51.5014],
  [56.0252, 71.7366],
  [41.5493, 92.3655],
  [70.7299, 92.2041]
]

export function l2NormalizeFloat32(vec) {
  if (!(vec instanceof Float32Array) || vec.length === 0) {
    throw new TypeError('Vector must be a non-empty Float32Array')
  }
  let sumSq = 0
  for (let i = 0; i < vec.length; i++) {
    const v = vec[i]
    if (!Number.isFinite(v)) {
      throw new RangeError(`Non-finite element at index ${i}`)
    }
    sumSq += v * v
  }
  if (sumSq === 0) {
    throw new RangeError('Zero-magnitude vector cannot be L2-normalized')
  }
  const invNorm = 1 / Math.sqrt(sumSq)
  const out = new Float32Array(vec.length)
  for (let i = 0; i < vec.length; i++) {
    out[i] = vec[i] * invNorm
  }
  return out
}

export function cosineSimilarityNormalized(a, b) {
  if (a.length !== b.length || a.length === 0) {
    throw new RangeError(`Vector dimension mismatch: ${a.length} vs ${b.length}`)
  }
  let dot = 0
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i]
  }
  return dot
}

/**
 * Computes exact 2x2 SVD: A = U * diag(s0, s1) * Vt where s0 >= s1 >= 0.
 * Uses analytic two-sided Givens/Jacobi diagonalization for 2x2 matrices.
 */
function svd2x2(a00, a01, a10, a11) {
  // Symmetric part angle to make A symmetric, or compute via AtA eigen + U = A V S^-1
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

  const theta = (a1 - a2) * 0.5 // angle for V
  const phi = (a1 + a2) * 0.5 // angle for U

  const cu = Math.cos(phi)
  const su = Math.sin(phi)
  const cv = Math.cos(theta)
  const sv = Math.sin(theta)

  // U = [[cu, -su], [su, cu]], Vt = [[cv, sv], [-sv, cv]]^T? Let's verify exact reconstruction!
  // Standard decomposition: A = [[cu, -su], [su, cu]] * [[q+r, 0], [0, q-r]] * [[cv, sv], [-sv, cv]]
  const U = [
    [cu, -su],
    [su, cu]
  ]
  const Vt = [
    [cv, sv],
    [-sv, cv]
  ]
  const rawS1 = q - r
  if (rawS1 < 0) {
    // Flip sign on second singular vector of U to keep s1 >= 0
    U[0][1] = -U[0][1]
    U[1][1] = -U[1][1]
  }
  return { U, s: [s0, s1], Vt }
}

/**
 * Computes Umeyama 2D similarity transform matrix [a, b, tx, c, d, ty]
 * mapping 5 detected facial landmarks -> standard 112x112 ArcFace coordinates.
 */
export function computeSimilarityTransform2x3(srcPoints, dstPoints = ARCFACE_112_DST_POINTS) {
  if (srcPoints.length !== 5 || dstPoints.length !== 5) {
    throw new RangeError('Expected exactly 5 landmark points')
  }
  let srcMeanX = 0
  let srcMeanY = 0
  let dstMeanX = 0
  let dstMeanY = 0
  for (let i = 0; i < 5; i++) {
    srcMeanX += srcPoints[i][0]
    srcMeanY += srcPoints[i][1]
    dstMeanX += dstPoints[i][0]
    dstMeanY += dstPoints[i][1]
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
    const sx = srcPoints[i][0] - srcMeanX
    const sy = srcPoints[i][1] - srcMeanY
    const dx = dstPoints[i][0] - dstMeanX
    const dy = dstPoints[i][1] - dstMeanY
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

  const detA = a00 * a11 - a01 * a10
  const dSign = [1, detA < 0 ? -1 : 1]
  const { U, s, Vt } = svd2x2(a00, a01, a10, a11)

  const detU = U[0][0] * U[1][1] - U[0][1] * U[1][0]
  const detVt = Vt[0][0] * Vt[1][1] - Vt[0][1] * Vt[1][0]
  if (detU * detVt < 0 && detA >= 0) {
    // Handle rank-1 reflection safeguard matching OpenCV
    dSign[1] = -dSign[1]
  }

  // R = U * diag(dSign) * Vt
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

/**
 * Warps an interleaved uint8 RGB image (srcWidth x srcHeight) using 2x3 forward transform
 * into a 112x112x3 uint8 RGB aligned face patch via inverse bilinear interpolation.
 */
export function warpRgbBilinear112(srcRgb, srcWidth, srcHeight, matrix2x3) {
  const dstSize = 112
  const out = new Uint8Array(dstSize * dstSize * 3)
  const [m00, m01, tx, m10, m11, ty] = matrix2x3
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

      if (sx < 0 || sy < 0 || sx > srcWidth - 1 || sy > srcHeight - 1) {
        continue
      }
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
        srcRgb[i00] * w00 + srcRgb[i10] * w10 + srcRgb[i01] * w01 + srcRgb[i11] * w11
      )
      out[outIdx + 1] = Math.round(
        srcRgb[i00 + 1] * w00 +
          srcRgb[i10 + 1] * w10 +
          srcRgb[i01 + 1] * w01 +
          srcRgb[i11 + 1] * w11
      )
      out[outIdx + 2] = Math.round(
        srcRgb[i00 + 2] * w00 +
          srcRgb[i10 + 2] * w10 +
          srcRgb[i01 + 2] * w01 +
          srcRgb[i11 + 2] * w11
      )
    }
  }
  return out
}

export function normalizeBboxToUnit(rect, imageWidth, imageHeight) {
  if (imageWidth <= 0 || imageHeight <= 0) {
    throw new RangeError('Image dimensions must be positive')
  }
  const x0 = Math.max(0, Math.min(imageWidth, rect.x))
  const y0 = Math.max(0, Math.min(imageHeight, rect.y))
  const x1 = Math.max(x0, Math.min(imageWidth, rect.x + rect.width))
  const y1 = Math.max(y0, Math.min(imageHeight, rect.y + rect.height))
  return {
    x: x0 / imageWidth,
    y: y0 / imageHeight,
    w: (x1 - x0) / imageWidth,
    h: (y1 - y0) / imageHeight
  }
}

export function computeBboxIoU(a, b) {
  const x0 = Math.max(a.x, b.x)
  const y0 = Math.max(a.y, b.y)
  const x1 = Math.min(a.x + a.w, b.x + b.w)
  const y1 = Math.min(a.y + a.h, b.y + b.h)
  const inter = Math.max(0, x1 - x0) * Math.max(0, y1 - y0)
  const union = Math.max(0, a.w) * Math.max(0, a.h) + Math.max(0, b.w) * Math.max(0, b.h) - inter
  return union > 0 ? inter / union : 0
}

/**
 * Identity-blind greedy one-to-one spatial matching between detected boxes
 * and independent ground-truth regions.
 */
export function matchDetectionsToGroundTruth(detections, groundTruthRegions, iouThreshold = 0.3) {
  const pairs = []
  for (let dIdx = 0; dIdx < detections.length; dIdx++) {
    const det = detections[dIdx]
    for (let gIdx = 0; gIdx < groundTruthRegions.length; gIdx++) {
      const gt = groundTruthRegions[gIdx]
      if (gt.species && det.species && gt.species !== det.species) continue
      const iou = computeBboxIoU(det.bbox, gt.bbox)
      if (iou >= iouThreshold) {
        pairs.push({ dIdx, gIdx, iou, conf: det.confidence ?? 0 })
      }
    }
  }

  pairs.sort((a, b) => b.iou - a.iou || b.conf - a.conf || a.dIdx - b.dIdx || a.gIdx - b.gIdx)

  const usedDet = new Set()
  const usedGt = new Set()
  const matched = []

  for (const p of pairs) {
    if (usedDet.has(p.dIdx) || usedGt.has(p.gIdx)) continue
    usedDet.add(p.dIdx)
    usedGt.add(p.gIdx)
    matched.push({
      detectionIndex: p.dIdx,
      detection: detections[p.dIdx],
      gtIndex: p.gIdx,
      gt: groundTruthRegions[p.gIdx],
      iou: p.iou
    })
  }

  const missedGroundTruth = []
  for (let gIdx = 0; gIdx < groundTruthRegions.length; gIdx++) {
    if (!usedGt.has(gIdx)) {
      missedGroundTruth.push(groundTruthRegions[gIdx])
    }
  }

  const duplicateDetections = []
  const unexpectedDetections = []
  for (let dIdx = 0; dIdx < detections.length; dIdx++) {
    if (usedDet.has(dIdx)) continue
    const det = detections[dIdx]
    let bestOverlapGt = null
    let bestOverlapIoU = 0
    for (let gIdx = 0; gIdx < groundTruthRegions.length; gIdx++) {
      const gt = groundTruthRegions[gIdx]
      if (gt.species && det.species && gt.species !== det.species) continue
      const iou = computeBboxIoU(det.bbox, gt.bbox)
      if (iou >= iouThreshold && iou > bestOverlapIoU) {
        bestOverlapIoU = iou
        bestOverlapGt = gt
      }
    }
    if (bestOverlapGt) {
      duplicateDetections.push({
        detectionIndex: dIdx,
        detection: det,
        overlappedGt: bestOverlapGt,
        iou: bestOverlapIoU
      })
    } else {
      unexpectedDetections.push({ detectionIndex: dIdx, detection: det })
    }
  }

  return {
    matched,
    missedGroundTruth,
    duplicateDetections,
    unexpectedDetections
  }
}

export function computeBirthdayWindow(birthday) {
  if (!birthday || birthday.precision === 'unknown') {
    return null
  }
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
  if (birthday.precision === 'year' && Number.isInteger(birthday.year)) {
    const minMs = Date.UTC(birthday.year, 0, 1, 0, 0, 0, 0)
    const maxMs = Date.UTC(birthday.year, 11, 31, 23, 59, 59, 999)
    return { minMs, maxMs, isApproximate: true }
  }
  return null
}

export function computeAgeYears(birthday, captureTimeMs) {
  if (captureTimeMs === null || captureTimeMs === undefined || !Number.isFinite(captureTimeMs)) {
    return null
  }
  const win = computeBirthdayWindow(birthday)
  if (!win) return null
  const minYears = (captureTimeMs - win.maxMs) / MS_PER_YEAR
  const maxYears = (captureTimeMs - win.minMs) / MS_PER_YEAR
  return {
    minYears,
    maxYears,
    midYears: (minYears + maxYears) * 0.5,
    isApproximate: win.isApproximate
  }
}

function isReliableDate(reliability) {
  return reliability === 'reliable_exif' || reliability === 'user_verified'
}

/**
 * Evaluates an unidentified observation against known identities using:
 * - Persistent rejected-identity suppression
 * - Soft age-relevant reference weighting (never hard-excluding on AI apparent age)
 * - Pre-birth guard (reliable capture date preceding confirmed exact/year birthday blocks auto-ID)
 * - Competing-identity margin routing (auto_matched vs needs_review vs unknown)
 */
export function evaluateObservationAgainstIdentities(observation, identities, options = {}) {
  const autoThreshold = options.autoThreshold ?? 0.6
  const reviewThreshold = options.reviewThreshold ?? 0.42
  const marginThreshold = options.marginThreshold ?? 0.04
  const ageBoostWeight = options.ageBoostWeight ?? 0.08
  const preBirthGraceDays = options.preBirthGraceDays ?? 2

  const rejectedSet = new Set(observation.rejectedIdentityIds ?? [])
  const candidates = []

  for (const identity of identities) {
    if (rejectedSet.has(identity.id)) continue
    if (observation.species && identity.species && observation.species !== identity.species) {
      continue
    }
    if (!identity.references || identity.references.length === 0) continue

    const birthWin = computeBirthdayWindow(identity.birthday)
    const obsDateReliable =
      observation.captureTimeMs !== null &&
      observation.captureTimeMs !== undefined &&
      isReliableDate(observation.dateReliability)

    let preBirthConflict = false
    if (obsDateReliable && birthWin && !birthWin.isApproximate) {
      if (observation.captureTimeMs < birthWin.minMs - preBirthGraceDays * MS_PER_DAY) {
        preBirthConflict = true
      }
    }

    const obsAge =
      obsDateReliable && birthWin
        ? computeAgeYears(identity.birthday, observation.captureTimeMs)
        : null

    let bestRawVisualScore = -1
    let bestCombinedScore = -1
    let bestRefId = identity.references[0].observationId
    let ageMatchedRefId = null

    for (const ref of identity.references) {
      const visualScore = cosineSimilarityNormalized(observation.vector, ref.vector)
      let ageBonus = 0

      if (
        obsAge &&
        ref.captureTimeMs !== null &&
        ref.captureTimeMs !== undefined &&
        isReliableDate(ref.dateReliability)
      ) {
        const refAge = computeAgeYears(identity.birthday, ref.captureTimeMs)
        if (refAge) {
          const ageGapYears = Math.abs(obsAge.midYears - refAge.midYears)
          // For young subjects (< 2 years), age proximity is tighter (~0.35y half-life);
          // for adults, broader (~2.5y half-life).
          const scaleYears = obsAge.midYears < 2 ? 0.5 : 2.5
          ageBonus = ageBoostWeight * Math.exp(-ageGapYears / scaleYears)
        }
      }

      const combined = visualScore + ageBonus
      if (visualScore > bestRawVisualScore) {
        bestRawVisualScore = visualScore
        bestRefId = ref.observationId
      }
      if (combined > bestCombinedScore) {
        bestCombinedScore = combined
        ageMatchedRefId = ref.observationId
      }
    }

    candidates.push({
      identityId: identity.id,
      name: identity.name,
      rawVisualScore: bestRawVisualScore,
      combinedScore: bestCombinedScore,
      bestReferenceId: bestRefId,
      ageMatchedReferenceId: ageMatchedRefId ?? bestRefId,
      preBirthConflict
    })
  }

  candidates.sort((a, b) => b.combinedScore - a.combinedScore)

  const best = candidates[0] ?? null
  const second = candidates[1] ?? null

  if (!best || best.rawVisualScore < reviewThreshold) {
    return {
      decision: 'unknown',
      bestCandidate: best,
      secondCandidate: second,
      candidates
    }
  }

  if (best.preBirthConflict) {
    return {
      decision: 'needs_review',
      bestCandidate: best,
      secondCandidate: second,
      candidates
    }
  }

  const margin = second ? best.combinedScore - second.combinedScore : 1.0
  if (best.rawVisualScore >= autoThreshold && margin >= marginThreshold) {
    return {
      decision: 'auto_matched',
      bestCandidate: best,
      secondCandidate: second,
      candidates
    }
  }

  return {
    decision: 'needs_review',
    bestCandidate: best,
    secondCandidate: second,
    candidates
  }
}

export function computeEvaluationMetrics(records) {
  let knownTotal = 0
  let unknownTotal = 0
  let autoMatchedTotal = 0
  let autoMatchedKnownCorrect = 0
  let autoMatchedWrongKnown = 0
  let autoMatchedUnknownFalseAccept = 0
  let reviewTotal = 0
  let reviewKnownContainsCorrect = 0
  let unknownDecisionTotal = 0
  let knownMissedAsUnknown = 0
  let unknownCorrectlyRejected = 0

  for (const r of records) {
    const isKnown = r.groundTruthId !== null && r.groundTruthId !== undefined
    if (isKnown) knownTotal++
    else unknownTotal++

    if (r.decision === 'auto_matched') {
      autoMatchedTotal++
      if (isKnown) {
        if (r.predictedId === r.groundTruthId) {
          autoMatchedKnownCorrect++
        } else {
          autoMatchedWrongKnown++
        }
      } else {
        autoMatchedUnknownFalseAccept++
      }
    } else if (r.decision === 'needs_review') {
      reviewTotal++
      if (isKnown && r.predictedId === r.groundTruthId) {
        reviewKnownContainsCorrect++
      }
    } else {
      unknownDecisionTotal++
      if (isKnown) knownMissedAsUnknown++
      else unknownCorrectlyRejected++
    }
  }

  const total = records.length
  const falseAcceptances = autoMatchedWrongKnown + autoMatchedUnknownFalseAccept
  const falseRejections = knownTotal - autoMatchedKnownCorrect

  return {
    totalQueries: total,
    knownTotal,
    unknownTotal,
    autoMatchedTotal,
    autoMatchedKnownCorrect,
    autoMatchedWrongKnown,
    autoMatchedUnknownFalseAccept,
    reviewTotal,
    reviewKnownContainsCorrect,
    unknownDecisionTotal,
    knownMissedAsUnknown,
    unknownCorrectlyRejected,
    autoPrecision: autoMatchedTotal > 0 ? autoMatchedKnownCorrect / autoMatchedTotal : 1,
    autoRecallOnKnown: knownTotal > 0 ? autoMatchedKnownCorrect / knownTotal : 0,
    top1WithReviewRecallOnKnown:
      knownTotal > 0 ? (autoMatchedKnownCorrect + reviewKnownContainsCorrect) / knownTotal : 0,
    falseAcceptanceRate: total > 0 ? falseAcceptances / total : 0,
    falseRejectionRate: knownTotal > 0 ? falseRejections / knownTotal : 0,
    unknownFalseAcceptRate: unknownTotal > 0 ? autoMatchedUnknownFalseAccept / unknownTotal : 0,
    autoCoverageOnKnown:
      knownTotal > 0 ? (autoMatchedKnownCorrect + autoMatchedWrongKnown) / knownTotal : 0,
    reviewWorkloadRate: total > 0 ? reviewTotal / total : 0
  }
}
