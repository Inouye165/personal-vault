import { randomUUID } from 'node:crypto'
import recognitionThresholds from '../../../shared/people/recognition-thresholds.json'
import { cosineSimilarityNormalized, l2NormalizeFloat32 } from './math'
import type { IdentityRepository } from './identity-repository'
import type { IdentityKind, MatchUpdateDecision, PendingMatchObservation } from './types'

export interface MatchingThresholds {
  readonly autoSimilarity: number
  readonly autoMargin: number
  readonly reviewSimilarity: number
  readonly clusterSimilarity: number
}

export const HUMAN_THRESHOLDS: MatchingThresholds = recognitionThresholds.human

export const PET_THRESHOLDS: MatchingThresholds = recognitionThresholds.pet

export function recalculateMatchesAndClusters(
  repo: IdentityRepository,
  options?: { readonly subjectKind?: 'human_face' | 'pet' }
): number {
  const subjectKinds: readonly ('human_face' | 'pet')[] = options?.subjectKind
    ? [options.subjectKind]
    : ['human_face', 'pet']

  let updatedTotal = 0

  // Load un-capped identity matching metadata once so >200 profiles work cleanly
  const allIdentities = repo.getAllIdentityMatchingMetadata()
  const birthdayByIdentity = new Map(allIdentities.map((id) => [id.id, id.birthday]))
  const namedIdentityIds = new Set(allIdentities.filter((id) => id.isNamed).map((id) => id.id))
  const activeUnnamedIds = new Set(
    allIdentities
      .filter((id) => !id.isNamed && !id.isHidden && !id.isIgnoredUnknown && id.recognitionEnabled)
      .map((id) => id.id)
  )
  const preservedUnnamedIds = new Set(
    allIdentities
      .filter((id) => !id.isNamed && (id.isHidden || id.isIgnoredUnknown || !id.recognitionEnabled))
      .map((id) => id.id)
  )

  for (const subjectKind of subjectKinds) {
    const thresholds = subjectKind === 'human_face' ? HUMAN_THRESHOLDS : PET_THRESHOLDS
    const refs = repo.getConfirmedReferenceVectors({ subjectKind })
    const pending = repo.getObservationsPendingMatching({ subjectKind })
    if (pending.length === 0) continue

    const decisions: MatchUpdateDecision[] = []
    const unmatchedForClustering: PendingMatchObservation[] = []

    // Group references by identityId so each identity competes cleanly on its strongest confirmed reference
    const refsByIdentity = new Map<string, (typeof refs)[number][]>()
    for (const ref of refs) {
      const list = refsByIdentity.get(ref.identityId)
      if (list) list.push(ref)
      else refsByIdentity.set(ref.identityId, [ref])
    }

    for (const obs of pending) {
      const rejected = new Set(obs.rejectedIdentityIds)
      // Preserve existing group membership for observations already belonging to a named identity,
      // or a hidden, ignored, or recognition-disabled unnamed group.
      if (obs.identityId && namedIdentityIds.has(obs.identityId) && !rejected.has(obs.identityId)) {
        continue
      }
      if (obs.identityId && preservedUnnamedIds.has(obs.identityId)) {
        continue
      }
      let bestId: string | null = null
      let bestScore = -1
      let secondScore = -1

      for (const [identityId, idRefs] of refsByIdentity.entries()) {
        if (rejected.has(identityId)) continue
        let idMax = -1
        for (const r of idRefs) {
          if (r.vector.length !== obs.vector.length) continue
          if (
            subjectKind === 'pet' &&
            obs.species !== 'animal' &&
            r.species !== 'animal' &&
            obs.species !== r.species
          ) {
            continue
          }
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
        const bday = birthdayByIdentity.get(bestId)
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
          decisions.push({
            observationId: obs.observationId,
            identityId: bestId,
            assignmentState: 'auto_matched',
            suggestedIdentityId: null,
            suggestionScore: bestScore,
            suggestionMargin: margin,
            suggestionReason: 'Matched confirmed photos'
          })
          continue
        }

        if (bestScore >= thresholds.reviewSimilarity) {
          const reason = hasPreBirthConflict
            ? 'Photo date appears earlier than saved birthday'
            : secondScore > -1 && margin < thresholds.autoMargin
              ? 'Similar match between two saved profiles'
              : 'Possible match requiring review'
          decisions.push({
            observationId: obs.observationId,
            identityId: null,
            assignmentState: 'needs_review',
            suggestedIdentityId: bestId,
            suggestionScore: bestScore,
            suggestionMargin: margin,
            suggestionReason: reason
          })
          continue
        }
      }

      unmatchedForClustering.push(obs)
    }

    interface ClusterState {
      identityId: string | null
      clusterId: string
      species: string
      vectors: Float32Array[]
      centroid: Float32Array
      memberObs: PendingMatchObservation[]
    }

    const clusters: ClusterState[] = []
    for (const obs of unmatchedForClustering) {
      if (obs.identityId && activeUnnamedIds.has(obs.identityId)) {
        const existingCluster = clusters.find((c) => c.identityId === obs.identityId)
        if (existingCluster) {
          existingCluster.vectors.push(obs.vector)
          existingCluster.memberObs.push(obs)
          continue
        }
        clusters.push({
          identityId: obs.identityId,
          clusterId: obs.clusterId ?? `cluster-${randomUUID().slice(0, 8)}`,
          species: obs.species,
          vectors: [obs.vector],
          centroid: obs.vector,
          memberObs: [obs]
        })
      }
    }

    for (const c of clusters) {
      c.centroid = computeMeanNormalized(c.vectors)
    }

    for (const obs of unmatchedForClustering) {
      if (obs.identityId && activeUnnamedIds.has(obs.identityId)) continue
      const rejected = new Set(obs.rejectedIdentityIds)
      let matchedCluster: ClusterState | null = null
      let bestSim = -1

      for (const c of clusters) {
        if (c.identityId && rejected.has(c.identityId)) continue
        if (
          subjectKind === 'pet' &&
          obs.species !== 'animal' &&
          c.species !== 'animal' &&
          obs.species !== c.species
        ) {
          continue
        }
        if (c.centroid.length !== obs.vector.length) continue
        const sim = cosineSimilarityNormalized(obs.vector, c.centroid)
        if (sim >= thresholds.clusterSimilarity && sim > bestSim) {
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
          clusterId: obs.clusterId ?? `cluster-${randomUUID().slice(0, 8)}`,
          species: obs.species,
          vectors: [obs.vector],
          centroid: obs.vector,
          memberObs: [obs]
        })
      }
    }

    const idKind: IdentityKind = subjectKind === 'human_face' ? 'person' : 'pet'
    for (const c of clusters) {
      let targetIdentityId = c.identityId
      if (!targetIdentityId) {
        const created = repo.createIdentity({
          kind: idKind,
          species: c.species,
          displayName: null,
          isNamed: false
        })
        targetIdentityId = created.id
      }
      for (const obs of c.memberObs) {
        if (obs.rejectedIdentityIds.includes(targetIdentityId)) {
          decisions.push({
            observationId: obs.observationId,
            identityId: null,
            assignmentState: 'unknown',
            suggestedIdentityId: null,
            suggestionScore: null,
            suggestionMargin: null,
            suggestionReason: null,
            clusterId: c.clusterId
          })
          continue
        }
        // Skip redundant write if already attached cleanly to this unnamed cluster
        if (obs.identityId === targetIdentityId && obs.assignmentState === 'auto_matched') {
          continue
        }
        decisions.push({
          observationId: obs.observationId,
          identityId: targetIdentityId,
          assignmentState: 'auto_matched',
          suggestedIdentityId: null,
          suggestionScore: 1,
          suggestionMargin: null,
          suggestionReason: 'Grouped similar appearance automatically',
          clusterId: c.clusterId
        })
      }
    }

    updatedTotal += repo.applyMatchDecisions(decisions)
  }

  return updatedTotal
}

function computeMeanNormalized(vectors: readonly Float32Array[]): Float32Array {
  const first = vectors[0]
  if (!first) return new Float32Array(0)
  if (vectors.length === 1) return first
  const sum = new Float32Array(first.length)
  for (const v of vectors) {
    if (v.length !== sum.length) continue
    for (let i = 0; i < sum.length; i++) {
      sum[i]! += v[i]!
    }
  }
  return l2NormalizeFloat32(sum)
}
