import { randomUUID } from 'node:crypto'
import {
  clusterObservationsIncremental,
  computeLookalikePairs,
  computeMeanNormalized,
  cosineSimilarityNormalized,
  decideObservationMatch,
  evaluatePreBirthConflict,
  resolveSamePhotoSiblingConflicts,
  selectStratifiedReferenceBank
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

    // Track (fileLocationId, identityId) pairs already occupied by confirmed references
    // or preserved named observations so a second subject in the same photo never gets
    // auto-assigned the same name.
    const occupiedPhotoIdentities = new Set<string>()
    const rawRefsByIdentity = new Map<string, (typeof refs)[number][]>()
    for (const ref of refs) {
      if (ref.fileLocationId !== undefined && ref.fileLocationId !== null) {
        occupiedPhotoIdentities.add(`${ref.fileLocationId}::${ref.identityId}`)
      }
      const list = rawRefsByIdentity.get(ref.identityId)
      if (list) list.push(ref)
      else rawRefsByIdentity.set(ref.identityId, [ref])
    }
    const maxRefsPerBucket = recognitionThresholds.ageAware.maxRefsPerBucket
    const refsByIdentity = new Map<string, (typeof refs)[number][]>()
    for (const [identityId, idRefs] of rawRefsByIdentity.entries()) {
      refsByIdentity.set(identityId, selectStratifiedReferenceBank(idRefs, maxRefsPerBucket))
    }
    const domainAgeCfg =
      subjectKind === 'human_face'
        ? recognitionThresholds.ageAware.human
        : recognitionThresholds.ageAware.pet
    const lookalikePairs = computeLookalikePairs(
      refsByIdentity,
      subjectKind,
      domainAgeCfg.lookalikeCentroidThreshold
    )
    const obsById = new Map(pending.map((o) => [o.observationId, o]))
    const matchDecisions: MatchUpdateDecision[] = []

    for (const obs of pending) {
      const rejected = new Set(obs.rejectedIdentityIds)
      // Preserve existing group membership for observations already belonging to a named identity,
      // or a hidden, ignored, or recognition-disabled unnamed group — unless a reliable photo date
      // now conflicts with the named identity's recorded birthday (auto_matched only; confirmed
      // user observations are never in `pending`).
      if (obs.identityId && namedIdentityIds.has(obs.identityId) && !rejected.has(obs.identityId)) {
        const birthday = birthdayByIdentity.get(obs.identityId)
        const graceDays = recognitionThresholds.ageAware.preBirthGraceDays ?? 2
        if (evaluatePreBirthConflict(obs.captureDateIso, obs.dateReliable, birthday, graceDays)) {
          decisions.push({
            observationId: obs.observationId,
            identityId: null,
            assignmentState: 'needs_review',
            suggestedIdentityId: obs.identityId,
            suggestionScore: null,
            suggestionMargin: null,
            suggestionReason: 'Photo date is earlier than the recorded birthday — please review.'
          })
          continue
        }
        occupiedPhotoIdentities.add(`${obs.fileLocationId}::${obs.identityId}`)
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
        birthdayByIdentity,
        ageAwareConfig: recognitionThresholds.ageAware,
        lookalikePairs
      })

      if (
        matchDecision.assignmentState === 'auto_matched' ||
        matchDecision.assignmentState === 'needs_review'
      ) {
        matchDecisions.push({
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

    // Prevent two distinct observations in the same photo from both auto-matching
    // the same identity (e.g., Dobby and Molly side by side).
    const siblingResolved = resolveSamePhotoSiblingConflicts(
      matchDecisions,
      obsById,
      thresholds.autoMargin,
      occupiedPhotoIdentities
    )
    decisions.push(...siblingResolved)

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
        const actualSim =
          c.centroid.length === obs.vector.length && c.centroid.length > 0
            ? cosineSimilarityNormalized(obs.vector, c.centroid)
            : null
        decisions.push({
          observationId: obs.observationId,
          identityId: targetIdentityId,
          assignmentState: 'auto_matched',
          suggestedIdentityId: null,
          suggestionScore: actualSim,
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
