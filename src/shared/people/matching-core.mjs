/**
 * Shared People & Pets matching, reference selection, and clustering core.
 *
 * Used identically by the Electron catalog matching service
 * (`src/main/services/people/clustering.ts`) and the primary evaluation paths
 * in `spikes/people-pets-eval/run-electron-spike.mjs`.
 */

/**
 * L2-normalizes a non-empty finite Float32Array embedding.
 *
 * @param {Float32Array} vec
 * @returns {Float32Array}
 */
export function l2NormalizeFloat32(vec) {
  if (vec.length === 0) {
    throw new TypeError('Vector must be non-empty')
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
    throw new RangeError('Zero-magnitude vector cannot be normalized')
  }
  const inv = 1 / Math.sqrt(sumSq)
  const out = new Float32Array(vec.length)
  for (let i = 0; i < vec.length; i++) {
    out[i] = vec[i] * inv
  }
  return out
}

/**
 * Cosine similarity between two equal-length L2-normalized Float32Array vectors.
 *
 * @param {Float32Array} a
 * @param {Float32Array} b
 * @returns {number}
 */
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
 * Computes the L2-normalized centroid of one or more vectors.
 *
 * @param {readonly Float32Array[]} vectors
 * @returns {Float32Array}
 */
export function computeMeanNormalized(vectors) {
  const first = vectors[0]
  if (!first) return new Float32Array(0)
  if (vectors.length === 1) return first
  const sum = new Float32Array(first.length)
  for (const v of vectors) {
    if (v.length !== sum.length) continue
    for (let i = 0; i < sum.length; i++) {
      sum[i] += v[i]
    }
  }
  return l2NormalizeFloat32(sum)
}

/**
 * Selects the strongest reference/portrait candidate by qualityScore then confidence.
 *
 * @template T
 * @param {readonly T[]} observations
 * @returns {T | null}
 */
export function selectBestReferenceObservation(observations) {
  if (!observations || observations.length === 0) return null
  let best = null
  let bestQuality = -Infinity
  let bestConfidence = -Infinity
  for (const obs of observations) {
    const quality = Number.isFinite(obs.qualityScore) ? Number(obs.qualityScore) : 0
    const conf = Number.isFinite(obs.detectionConfidence)
      ? Number(obs.detectionConfidence)
      : Number.isFinite(obs.confidence)
        ? Number(obs.confidence)
        : 0
    if (quality > bestQuality || (quality === bestQuality && conf > bestConfidence)) {
      best = obs
      bestQuality = quality
      bestConfidence = conf
    }
  }
  return best
}

/**
 * Returns whether two observations/references are species-compatible for matching.
 *
 * @param {'human_face' | 'pet'} subjectKind
 * @param {string} obsSpecies
 * @param {string} otherSpecies
 * @returns {boolean}
 */
export function isSpeciesCompatible(subjectKind, obsSpecies, otherSpecies) {
  if (
    subjectKind === 'pet' &&
    obsSpecies !== 'animal' &&
    otherSpecies !== 'animal' &&
    obsSpecies !== otherSpecies
  ) {
    return false
  }
  return true
}

/**
 * Evaluates an observation against confirmed reference vectors using app thresholds
 * and exact pre-birth date guards.
 *
 * @param {{
 *   subjectKind: 'human_face' | 'pet',
 *   obs: {
 *     species: string,
 *     vector: Float32Array,
 *     dateReliable: boolean,
 *     captureDateIso: string | null,
 *     rejectedIdentityIds: readonly string[]
 *   },
 *   refsByIdentity: ReadonlyMap<string, readonly { identityId?: string, species: string, vector: Float32Array }[]>,
 *   thresholds: { autoSimilarity: number, autoMargin: number, reviewSimilarity: number, clusterSimilarity: number },
 *   birthdayByIdentity: ReadonlyMap<string, { precision?: string, isoDate?: string | null } | null | undefined>
 * }} params
 */
export function decideObservationMatch({
  subjectKind,
  obs,
  refsByIdentity,
  thresholds,
  birthdayByIdentity
}) {
  const rejected = new Set(obs.rejectedIdentityIds ?? [])
  let bestId = null
  let bestScore = -1
  let secondScore = -1

  for (const [identityId, idRefs] of refsByIdentity.entries()) {
    if (rejected.has(identityId)) continue
    let idMax = -1
    for (const r of idRefs) {
      if (r.vector.length !== obs.vector.length) continue
      if (!isSpeciesCompatible(subjectKind, obs.species, r.species)) continue
      const sim = cosineSimilarityNormalized(obs.vector, r.vector)
      if (sim > idMax) idMax = sim
    }
    if (idMax > bestScore) {
      secondScore = bestScore
      bestScore = idMax
      bestId = identityId
    } else if (idMax > secondScore) {
      secondScore = idMax
    }
  }

  if (bestId) {
    const margin = secondScore > -1 ? bestScore - secondScore : 1.0
    const bday = birthdayByIdentity?.get(bestId)
    const hasPreBirthConflict = Boolean(
      obs.dateReliable &&
      obs.captureDateIso &&
      bday?.precision === 'exact' &&
      bday.isoDate &&
      obs.captureDateIso < bday.isoDate
    )

    if (
      !hasPreBirthConflict &&
      bestScore >= thresholds.autoSimilarity &&
      margin >= thresholds.autoMargin
    ) {
      return {
        identityId: bestId,
        assignmentState: 'auto_matched',
        suggestedIdentityId: null,
        suggestionScore: bestScore,
        suggestionMargin: margin,
        suggestionReason: 'Matched confirmed photos',
        preBirthConflict: false
      }
    }

    if (bestScore >= thresholds.reviewSimilarity) {
      const reason = hasPreBirthConflict
        ? 'Photo date appears earlier than saved birthday'
        : secondScore > -1 && margin < thresholds.autoMargin
          ? 'Similar match between two saved profiles'
          : 'Possible match requiring review'
      return {
        identityId: null,
        assignmentState: 'needs_review',
        suggestedIdentityId: bestId,
        suggestionScore: bestScore,
        suggestionMargin: margin,
        suggestionReason: reason,
        preBirthConflict: hasPreBirthConflict
      }
    }

    return {
      identityId: null,
      assignmentState: 'unknown',
      suggestedIdentityId: null,
      suggestionScore: bestScore,
      suggestionMargin: margin,
      suggestionReason: null,
      preBirthConflict: hasPreBirthConflict
    }
  }

  return {
    identityId: null,
    assignmentState: 'unknown',
    suggestedIdentityId: null,
    suggestionScore: null,
    suggestionMargin: null,
    suggestionReason: null,
    preBirthConflict: false
  }
}

/**
 * Incrementally groups unmatched observations into centroid clusters.
 *
 * @template T
 * @param {{
 *   subjectKind: 'human_face' | 'pet',
 *   existingClusters?: readonly {
 *     identityId: string | null,
 *     clusterId: string,
 *     species: string,
 *     vectors: Float32Array[],
 *     centroid?: Float32Array,
 *     memberObs?: T[]
 *   }[],
 *   observations: readonly (T & {
 *     clusterId?: string | null,
 *     species: string,
 *     vector: Float32Array,
 *     rejectedIdentityIds?: readonly string[]
 *   })[],
 *   clusterSimilarity: number,
 *   createClusterId: () => string
 * }} params
 */
export function clusterObservationsIncremental({
  subjectKind,
  existingClusters = [],
  observations,
  clusterSimilarity,
  createClusterId
}) {
  const clusters = existingClusters.map((c) => ({
    identityId: c.identityId ?? null,
    clusterId: c.clusterId,
    species: c.species,
    vectors: [...c.vectors],
    centroid: c.centroid ?? computeMeanNormalized(c.vectors),
    memberObs: [...(c.memberObs ?? [])]
  }))

  for (const obs of observations) {
    const rejected = new Set(obs.rejectedIdentityIds ?? [])
    let matchedCluster = null
    let bestSim = -1

    for (const c of clusters) {
      if (c.identityId && rejected.has(c.identityId)) continue
      if (!isSpeciesCompatible(subjectKind, obs.species, c.species)) continue
      if (c.centroid.length !== obs.vector.length) continue
      const sim = cosineSimilarityNormalized(obs.vector, c.centroid)
      if (sim >= clusterSimilarity && sim > bestSim) {
        bestSim = sim
        matchedCluster = c
      }
    }

    if (matchedCluster) {
      matchedCluster.vectors.push(obs.vector)
      matchedCluster.centroid = computeMeanNormalized(matchedCluster.vectors)
      matchedCluster.memberObs.push(obs)
    } else {
      clusters.push({
        identityId: null,
        clusterId: obs.clusterId ?? createClusterId(),
        species: obs.species,
        vectors: [obs.vector],
        centroid: obs.vector,
        memberObs: [obs]
      })
    }
  }

  return { clusters }
}
