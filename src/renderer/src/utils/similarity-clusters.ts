import type { PhotoFlag } from '../../../shared/types/domain'
import type {
  SimilarityCandidatePair,
  SimilarityCandidatePhoto,
  SimilarityDecisionType
} from '../../../shared/validation/ipc-schemas'

export interface BurstPhotoCluster {
  readonly id: string
  readonly members: readonly SimilarityCandidatePhoto[]
  readonly pairs: readonly SimilarityCandidatePair[]
  readonly keeperIds: ReadonlySet<number>
  readonly extraIds: ReadonlySet<number>
  readonly status: 'unreviewed' | 'reviewed' | 'dismissed'
}

export interface ClusterPhotoFlagUpdate {
  readonly photo: SimilarityCandidatePhoto
  readonly flag: PhotoFlag
}

export interface ClusterPairDecisionUpdate {
  readonly pair: SimilarityCandidatePair
  readonly decision: SimilarityDecisionType
}

export interface ClusterReviewPlan {
  readonly photoFlags: readonly ClusterPhotoFlagUpdate[]
  readonly pairDecisions: readonly ClusterPairDecisionUpdate[]
}

function groupConnectedComponents(targetPairs: readonly SimilarityCandidatePair[]): {
  readonly photoIds: ReadonlySet<number>
  readonly components: ReadonlyArray<{
    readonly members: readonly SimilarityCandidatePhoto[]
    readonly pairs: readonly SimilarityCandidatePair[]
  }>
} {
  const photoById = new Map<number, SimilarityCandidatePhoto>()
  const parent = new Map<number, number>()

  const find = (x: number): number => {
    let root = parent.get(x) ?? x
    while (root !== (parent.get(root) ?? root)) {
      root = parent.get(root) ?? root
    }
    let cur = x
    while (cur !== root) {
      const next = parent.get(cur) ?? cur
      parent.set(cur, root)
      cur = next
    }
    return root
  }

  const union = (a: number, b: number): void => {
    const ra = find(a)
    const rb = find(b)
    if (ra !== rb) {
      if (ra < rb) parent.set(rb, ra)
      else parent.set(ra, rb)
    }
  }

  const registerPhoto = (photo: SimilarityCandidatePhoto) => {
    if (!photoById.has(photo.id)) {
      photoById.set(photo.id, photo)
    }
    if (!parent.has(photo.id)) {
      parent.set(photo.id, photo.id)
    }
  }

  for (const p of targetPairs) {
    registerPhoto(p.photoA)
    registerPhoto(p.photoB)
    union(p.locationIdA, p.locationIdB)
  }

  const byRoot = new Map<
    number,
    { photos: Map<number, SimilarityCandidatePhoto>; pairs: SimilarityCandidatePair[] }
  >()
  for (const p of targetPairs) {
    const root = find(p.locationIdA)
    let comp = byRoot.get(root)
    if (!comp) {
      comp = { photos: new Map(), pairs: [] }
      byRoot.set(root, comp)
    }
    comp.photos.set(p.photoA.id, p.photoA)
    comp.photos.set(p.photoB.id, p.photoB)
    comp.pairs.push(p)
  }

  const components = Array.from(byRoot.values()).map((comp) => ({
    members: Array.from(comp.photos.values()).sort((a, b) => a.id - b.id),
    pairs: comp.pairs
  }))

  return { photoIds: new Set(photoById.keys()), components }
}

/**
 * Groups near-identical photo pairs into connected burst clusters (for example,
 * 7 shots of the same group photo) while keeping dismissed ('unrelated') links
 * from merging otherwise separate bursts.
 */
export function buildBurstPhotoClusters(
  pairs: readonly SimilarityCandidatePair[]
): BurstPhotoCluster[] {
  const activePairs = pairs.filter((p) => p.decision !== 'unrelated')
  const dismissedPairs = pairs.filter((p) => p.decision === 'unrelated')

  const { photoIds: activePhotoIds, components: activeComponents } =
    groupConnectedComponents(activePairs)
  const clusters: BurstPhotoCluster[] = []

  for (const comp of activeComponents) {
    const keeperIds = new Set<number>()
    const extraIds = new Set<number>()
    for (const member of comp.members) {
      if (member.flag === 'pick') keeperIds.add(member.id)
      else if (member.flag === 'reject') extraIds.add(member.id)
    }
    const allReviewed = comp.pairs.every(
      (p) => p.decision === 'edited_version' || p.decision === 'similar_scene'
    )
    clusters.push({
      id: `cluster-${comp.members.map((m) => m.id).join('-')}`,
      members: comp.members,
      pairs: comp.pairs,
      keeperIds,
      extraIds,
      status: allReviewed ? 'reviewed' : 'unreviewed'
    })
  }

  // Group standalone dismissed pairs (neither photo active) so a dismissed burst stays one resettable card
  const standaloneDismissed = dismissedPairs.filter(
    (p) => !activePhotoIds.has(p.locationIdA) && !activePhotoIds.has(p.locationIdB)
  )
  const { components: dismissedComponents } = groupConnectedComponents(standaloneDismissed)
  for (const comp of dismissedComponents) {
    clusters.push({
      id: `cluster-${comp.members.map((m) => m.id).join('-')}`,
      members: comp.members,
      pairs: comp.pairs,
      keeperIds: new Set(),
      extraIds: new Set(),
      status: 'dismissed'
    })
  }

  return clusters.sort((a, b) => {
    const aFirst = a.members[0]?.id ?? 0
    const bFirst = b.members[0]?.id ?? 0
    return aFirst - bFirst
  })
}

export function buildKeeperPlan(cluster: BurstPhotoCluster, keeperId: number): ClusterReviewPlan {
  return {
    photoFlags: cluster.members.map((photo) => ({
      photo,
      flag: photo.id === keeperId ? 'pick' : 'reject'
    })),
    pairDecisions: cluster.pairs
      .filter((pair) => pair.decision !== 'similar_scene' && pair.decision !== 'edited_version')
      .map((pair) => ({
        pair,
        decision: 'similar_scene'
      }))
  }
}

export function buildClusterBatchPlan(
  cluster: BurstPhotoCluster,
  action: 'keep_all' | 'not_same' | 'reset'
): ClusterReviewPlan {
  if (action === 'keep_all') {
    return {
      photoFlags: cluster.members.map((photo) => ({ photo, flag: 'pick' })),
      pairDecisions: cluster.pairs
        .filter((pair) => pair.decision !== 'similar_scene')
        .map((pair) => ({ pair, decision: 'similar_scene' }))
    }
  }
  const decision: SimilarityDecisionType = action === 'not_same' ? 'unrelated' : 'unreviewed'
  return {
    photoFlags: cluster.members.map((photo) => ({ photo, flag: 'none' })),
    pairDecisions: cluster.pairs
      .filter((pair) => pair.decision !== decision)
      .map((pair) => ({ pair, decision }))
  }
}
