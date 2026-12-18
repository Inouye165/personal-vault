import { randomUUID } from 'node:crypto'
import {
  clusterObservationsIncremental,
  computeMeanNormalized,
  decideObservationMatch
} from '../../../shared/people/matching-core.mjs'
import recognitionThresholds from '../../../shared/people/recognition-thresholds.json'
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

      const matchDecision = decideObservationMatch({
        subjectKind,
        obs,
        refsByIdentity,
        thresholds,
        birthdayByIdentity
      })

      if (
        matchDecision.assignmentState === 'auto_matched' ||
        matchDecision.assignmentState === 'needs_review'
      ) {
        decisions.push({
          observationId: obs.observationId,
          identityId: matchDecision.identityId,
          assignmentState: matchDecision.assignmentState,
          suggestedIdentityId: matchDecision.suggestedIdentityId,
          suggestionScore: matchDecision.suggestionScore,
          suggestionMargin: matchDecision.suggestionMargin,
          suggestionReason: matchDecision.suggestionReason
        })
        continue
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

    const existingClusters: ClusterState[] = []
    const toCluster: PendingMatchObservation[] = []
    for (const obs of unmatchedForClustering) {
      if (obs.identityId && activeUnnamedIds.has(obs.identityId)) {
        const existingCluster = existingClusters.find((c) => c.identityId === obs.identityId)
        if (existingCluster) {
          existingCluster.vectors.push(obs.vector)
          existingCluster.memberObs.push(obs)
          continue
        }
        existingClusters.push({
          identityId: obs.identityId,
          clusterId: obs.clusterId ?? `cluster-${randomUUID().slice(0, 8)}`,
          species: obs.species,
          vectors: [obs.vector],
          centroid: obs.vector,
          memberObs: [obs]
        })
      } else {
        toCluster.push(obs)
      }
    }

    for (const c of existingClusters) {
      c.centroid = computeMeanNormalized(c.vectors)
    }

    const { clusters } = clusterObservationsIncremental({
      subjectKind,
      existingClusters,
      observations: toCluster,
      clusterSimilarity: thresholds.clusterSimilarity,
      createClusterId: () => `cluster-${randomUUID().slice(0, 8)}`
    })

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
