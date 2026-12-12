import { describe, expect, it } from 'vitest'
import {
  buildBurstPhotoClusters,
  buildClusterBatchPlan,
  buildKeeperPlan
} from '../../src/renderer/src/utils/similarity-clusters'
import type {
  SimilarityCandidatePair,
  SimilarityCandidatePhoto
} from '../../src/shared/validation/ipc-schemas'

function makePhoto(
  id: number,
  flag: 'none' | 'pick' | 'reject' = 'none'
): SimilarityCandidatePhoto {
  return {
    id,
    fileName: `group_${String(id).padStart(2, '0')}.jpg`,
    originalPath: `D:/photos/group_${String(id).padStart(2, '0')}.jpg`,
    byteSize: 2048 + id,
    filesystemBirthtimeMs: 1700000000000 + id * 1000,
    filesystemMtimeMs: 1700000000000 + id * 1000,
    activeHash: `a${id}`.padEnd(64, '0'),
    discoveryObservationId: id,
    width: 1200,
    height: 900,
    rating: null,
    flag
  }
}

function makePair(
  idA: number,
  idB: number,
  overrides: Partial<SimilarityCandidatePair> = {}
): SimilarityCandidatePair {
  const [lowId, highId] = idA < idB ? [idA, idB] : [idB, idA]
  return {
    id: lowId * 100 + highId,
    jobId: 'job-1',
    locationIdA: lowId,
    locationIdB: highId,
    photoA: makePhoto(lowId),
    photoB: makePhoto(highId),
    distance: 3,
    similarityScore: 0.95,
    algorithmVersion: 'dhash64_v1',
    decision: 'unreviewed',
    decisionVersion: null,
    decisionUpdatedAtMs: null,
    createdAtMs: 1700000000000,
    ...overrides
  }
}

describe('Burst photo connected-component clustering', () => {
  it('groups a 7-shot burst connected via pairwise similarity into one cluster without merging dismissed links', () => {
    const pairs: SimilarityCandidatePair[] = [
      makePair(1, 2),
      makePair(2, 3),
      makePair(3, 4),
      makePair(4, 5),
      makePair(5, 6),
      makePair(6, 7),
      makePair(10, 11),
      makePair(7, 10, { decision: 'unrelated' })
    ]

    const clusters = buildBurstPhotoClusters(pairs)
    expect(clusters).toHaveLength(2)
    expect(clusters[0]?.members.map((m) => m.id)).toEqual([1, 2, 3, 4, 5, 6, 7])
    expect(clusters[0]?.status).toBe('unreviewed')
    expect(clusters[1]?.members.map((m) => m.id)).toEqual([10, 11])
  })

  it('derives keeper vs extras when choosing one keeper in a 7-photo burst', () => {
    const pairs = [
      makePair(1, 2),
      makePair(2, 3),
      makePair(3, 4),
      makePair(1, 5),
      makePair(5, 6),
      makePair(6, 7)
    ]

    const [cluster] = buildBurstPhotoClusters(pairs)
    expect(cluster).toBeDefined()

    const plan = buildKeeperPlan(cluster!, 4)
    expect(plan.photoFlags).toHaveLength(7)
    expect(plan.photoFlags.find((f) => f.photo.id === 4)?.flag).toBe('pick')
    expect(plan.photoFlags.filter((f) => f.photo.id !== 4).every((f) => f.flag === 'reject')).toBe(
      true
    )
    expect(plan.pairDecisions.every((d) => d.decision === 'similar_scene')).toBe(true)

    const updatedPairs = pairs.map((p) => ({
      ...p,
      photoA: makePhoto(p.locationIdA, p.locationIdA === 4 ? 'pick' : 'reject'),
      photoB: makePhoto(p.locationIdB, p.locationIdB === 4 ? 'pick' : 'reject'),
      decision: 'similar_scene' as const
    }))
    const [reviewedCluster] = buildBurstPhotoClusters(updatedPairs)
    expect(reviewedCluster?.status).toBe('reviewed')
    expect(Array.from(reviewedCluster!.keeperIds)).toEqual([4])
    expect(Array.from(reviewedCluster!.extraIds)).toEqual([1, 2, 3, 5, 6, 7])
  })

  it('builds Keep all, Not the same, and Reset plans cleanly across a cluster', () => {
    const [cluster] = buildBurstPhotoClusters([makePair(1, 2), makePair(2, 3)])
    const keepAll = buildClusterBatchPlan(cluster!, 'keep_all')
    expect(keepAll.photoFlags.every((f) => f.flag === 'pick')).toBe(true)
    expect(keepAll.pairDecisions.every((d) => d.decision === 'similar_scene')).toBe(true)

    const notSame = buildClusterBatchPlan(cluster!, 'not_same')
    expect(notSame.photoFlags.every((f) => f.flag === 'none')).toBe(true)
    expect(notSame.pairDecisions.every((d) => d.decision === 'unrelated')).toBe(true)

    const reset = buildClusterBatchPlan(cluster!, 'reset')
    expect(reset.photoFlags.every((f) => f.flag === 'none')).toBe(true)
    expect(reset.pairDecisions.every((d) => d.decision === 'unreviewed')).toBe(true)
  })
})
