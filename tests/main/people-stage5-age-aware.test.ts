// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  computeAgeProximityBonus,
  computeLookalikePairs,
  decideObservationMatch,
  evaluatePreBirthConflict,
  isEmbeddingCompatible,
  l2NormalizeFloat32,
  resolveSamePhotoSiblingConflicts,
  selectStratifiedReferenceBank
} from '../../src/shared/people/matching-core.mjs'
import recognitionThresholds from '../../src/shared/people/recognition-thresholds.json'
import { CatalogDatabase } from '../../src/main/services/catalog/database'
import { recalculateMatchesAndClusters } from '../../src/main/services/people/clustering'

function basis(index: number, dims = 8, jitter = 0): Float32Array {
  const arr = new Float32Array(dims)
  arr[index % dims] = 1
  if (jitter !== 0) arr[(index + 1) % dims] = jitter
  return l2NormalizeFloat32(arr)
}

const tempDirs: string[] = []
const openDbs: CatalogDatabase[] = []

afterEach(() => {
  while (openDbs.length > 0) {
    const db = openDbs.pop()!
    if (!db.isClosed()) db.close()
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('Stage 5 — Age-Aware People & Pet Recognition', () => {
  it('retains puppy/infant and undated references when 300 adult references exist (stratified bank)', () => {
    const refs = []
    // 300 adult photos
    for (let i = 0; i < 300; i++) {
      refs.push({
        identityId: 'dobby',
        species: 'dog',
        ageBucket: '2_5y',
        qualityScore: 0.9,
        dateReliable: true,
        vector: basis(0, 16, i * 0.001)
      })
    }
    // 2 puppy photos
    refs.push(
      {
        identityId: 'dobby',
        species: 'dog',
        ageBucket: '0_3m',
        qualityScore: 0.85,
        dateReliable: true,
        vector: basis(3, 16)
      },
      {
        identityId: 'dobby',
        species: 'dog',
        ageBucket: '3_6m',
        qualityScore: 0.88,
        dateReliable: true,
        vector: basis(4, 16)
      }
    )
    // 1 undated photo
    refs.push({
      identityId: 'dobby',
      species: 'dog',
      ageBucket: 'undated',
      qualityScore: 0.7,
      dateReliable: false,
      vector: basis(5, 16)
    })

    const selected = selectStratifiedReferenceBank(refs, 6)
    const buckets = new Map<string, number>()
    for (const s of selected) {
      buckets.set(s.ageBucket!, (buckets.get(s.ageBucket!) ?? 0) + 1)
    }

    expect(buckets.get('2_5y')).toBe(6)
    expect(buckets.get('0_3m')).toBe(1)
    expect(buckets.get('3_6m')).toBe(1)
    expect(buckets.get('undated')).toBe(1)
    expect(selected.length).toBe(9)
  })

  it('never compares incompatible embedding models or preprocessing recipes', () => {
    const a = { vector: basis(0), modelId: 'dinov2-small', preprocessingVersion: 'v1' }
    const b = { vector: basis(0), modelId: 'dinov2-base', preprocessingVersion: 'v1' }
    const c = { vector: basis(0), modelId: 'dinov2-small', preprocessingVersion: 'v2' }
    const d = { vector: basis(0), modelId: 'dinov2-small', preprocessingVersion: 'v1' }
    expect(isEmbeddingCompatible(a, b)).toBe(false)
    expect(isEmbeddingCompatible(a, c)).toBe(false)
    expect(isEmbeddingCompatible(a, d)).toBe(true)
  })

  it('enforces multi-precision pre-birth guards with 2-day grace and skips when date is unreliable', () => {
    const exact = { precision: 'exact', isoDate: '2022-05-10' }
    expect(evaluatePreBirthConflict('2022-05-09', true, exact, 2)).toBe(false) // within 2-day grace
    expect(evaluatePreBirthConflict('2022-05-07', true, exact, 2)).toBe(true) // 3 days before
    expect(evaluatePreBirthConflict('2020-01-01', false, exact, 2)).toBe(false) // unreliable date!

    const approx = { precision: 'approximate', isoDate: '2022-05-10', windowDays: 14 }
    expect(evaluatePreBirthConflict('2022-04-28', true, approx, 2)).toBe(false)
    expect(evaluatePreBirthConflict('2022-04-20', true, approx, 2)).toBe(true)

    const yearOnly = { precision: 'year', year: 2022 }
    expect(evaluatePreBirthConflict('2021-12-31', true, yearOnly, 2)).toBe(false)
    expect(evaluatePreBirthConflict('2021-12-28', true, yearOnly, 2)).toBe(true)
  })

  it('gates age proximity bonus on rawVisualFloor so dates never assign identity alone', () => {
    const petCfg = recognitionThresholds.ageAware.pet
    expect(computeAgeProximityBonus('pet', 0.5, 0.5, 0.3, petCfg)).toBe(0)
    expect(computeAgeProximityBonus('pet', 0.5, 0.5, 0.75, petCfg)).toBeCloseTo(
      petCfg.maxAgeBoost,
      5
    )
    // Large age gap in puppyhood decays sharply
    const sameStage = computeAgeProximityBonus('pet', 0.3, 0.35, 0.75, petCfg)
    const crossStage = computeAgeProximityBonus('pet', 0.3, 3.0, 0.75, petCfg)
    expect(sameStage).toBeGreaterThan(crossStage)

    // Identical age cannot rescue a weak visual score
    const decision = decideObservationMatch({
      subjectKind: 'pet',
      obs: {
        species: 'dog',
        vector: basis(2, 8),
        dateReliable: true,
        captureDateIso: '2022-08-01',
        rejectedIdentityIds: []
      },
      refsByIdentity: new Map([
        [
          'dobby',
          [
            {
              identityId: 'dobby',
              species: 'dog',
              vector: basis(0, 8),
              ageAtPhotoYears: 0.25,
              dateReliable: true
            }
          ]
        ]
      ]),
      thresholds: recognitionThresholds.pet,
      birthdayByIdentity: new Map([['dobby', { precision: 'exact', isoDate: '2022-05-01' }]]),
      ageAwareConfig: recognitionThresholds.ageAware
    })
    expect(decision.assignmentState).toBe('unknown')
  })

  it('routes progressive intermediate life-stage bridge matches to needs_review', () => {
    // Dobby confirmed at 0.25y (puppy) and 2.5y (adult); query is 0.85y (10m) matching both above reviewSimilarity
    const puppyVec = l2NormalizeFloat32(new Float32Array([1, 0.3, 0, 0, 0, 0, 0, 0]))
    const adultVec = l2NormalizeFloat32(new Float32Array([0.3, 1, 0, 0, 0, 0, 0, 0]))
    const queryVec = l2NormalizeFloat32(new Float32Array([0.5, 0.5, 0.72, 0, 0, 0, 0, 0]))

    const decision = decideObservationMatch({
      subjectKind: 'pet',
      obs: {
        species: 'dog',
        vector: queryVec,
        dateReliable: true,
        captureDateIso: '2023-03-08',
        rejectedIdentityIds: []
      },
      refsByIdentity: new Map([
        [
          'dobby',
          [
            {
              identityId: 'dobby',
              species: 'dog',
              vector: puppyVec,
              ageAtPhotoYears: 0.25,
              dateReliable: true
            },
            {
              identityId: 'dobby',
              species: 'dog',
              vector: adultVec,
              ageAtPhotoYears: 2.5,
              dateReliable: true
            }
          ]
        ]
      ]),
      thresholds: recognitionThresholds.pet,
      birthdayByIdentity: new Map([['dobby', { precision: 'exact', isoDate: '2022-05-01' }]]),
      ageAwareConfig: recognitionThresholds.ageAware
    })
    expect(decision.assignmentState).toBe('needs_review')
    expect(decision.bridgeCandidate).toBe(true)
    expect(decision.suggestionReason).toMatch(/younger and older/i)
  })

  it('raises required margin for lookalike pairs (Dobby vs Molly) and resolves same-photo sibling conflicts', () => {
    const dobbyVec = l2NormalizeFloat32(new Float32Array([0.9, 0.43, 0, 0, 0, 0, 0, 0]))
    const mollyVec = l2NormalizeFloat32(new Float32Array([0.82, 0.57, 0, 0, 0, 0, 0, 0]))
    const refs = new Map([
      ['dobby', [{ identityId: 'dobby', species: 'dog', vector: dobbyVec }]],
      ['molly', [{ identityId: 'molly', species: 'dog', vector: mollyVec }]]
    ])
    const lookalikes = computeLookalikePairs(refs, 'pet', 0.64)
    expect(lookalikes.get('dobby')?.has('molly')).toBe(true)

    const resolved = resolveSamePhotoSiblingConflicts(
      [
        {
          observationId: 'obs-1',
          identityId: 'dobby',
          assignmentState: 'auto_matched',
          suggestedIdentityId: null,
          suggestionScore: 0.89,
          suggestionReason: 'Matched confirmed photos'
        },
        {
          observationId: 'obs-2',
          identityId: 'dobby',
          assignmentState: 'auto_matched',
          suggestedIdentityId: null,
          suggestionScore: 0.84,
          suggestionReason: 'Matched confirmed photos'
        }
      ],
      new Map([
        ['obs-1', { fileLocationId: 100 }],
        ['obs-2', { fileLocationId: 100 }]
      ]),
      0.08
    )
    // Margin is 0.05 < 0.08 -> both routed conservatively to needs_review!
    expect(resolved[0]!.assignmentState).toBe('needs_review')
    expect(resolved[1]!.assignmentState).toBe('needs_review')
    expect(resolved[0]!.suggestionReason).toMatch(/Two subjects/i)

    // When another subject in the same photo is already confirmed as 'dobby',
    // a new auto_matched candidate for 'dobby' in that photo is downgraded to needs_review.
    const againstConfirmed = resolveSamePhotoSiblingConflicts(
      [
        {
          observationId: 'obs-3',
          identityId: 'dobby',
          assignmentState: 'auto_matched',
          suggestedIdentityId: null,
          suggestionScore: 0.91,
          suggestionReason: 'Matched confirmed photos'
        }
      ],
      new Map([['obs-3', { fileLocationId: 202 }]]),
      0.08,
      new Set(['202::dobby'])
    )
    expect(againstConfirmed[0]!.assignmentState).toBe('needs_review')
    expect(againstConfirmed[0]!.suggestedIdentityId).toBe('dobby')
    expect(againstConfirmed[0]!.suggestionReason).toMatch(/already assigned this name/i)
  })

  it('records actual cosine similarity (not hardcoded 1) for unnamed clusters in recalculateMatchesAndClusters', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pv-stage5-cluster-'))
    tempDirs.push(dir)
    const db = CatalogDatabase.open({ catalogPath: join(dir, 'catalog.db') })
    openDbs.push(db)

    db.persistDiscoveryBatch(dir, [
      {
        originalPath: join(dir, 'a.jpg'),
        fileName: 'a.jpg',
        extension: '.jpg',
        category: 'photo',
        byteSize: 100,
        birthtimeMs: 1000,
        mtimeMs: 2000,
        discoveredAtMs: 3000
      },
      {
        originalPath: join(dir, 'b.jpg'),
        fileName: 'b.jpg',
        extension: '.jpg',
        category: 'photo',
        byteSize: 100,
        birthtimeMs: 1000,
        mtimeMs: 2000,
        discoveredAtMs: 3000
      }
    ])
    const items = db.queryFileLocations({ category: 'photo', offset: 0, limit: 10 }).items
    const repo = db.getPeopleRepository()

    const v1 = l2NormalizeFloat32(new Float32Array([1, 0, 0, 0, 0, 0, 0, 0]))
    const v2 = l2NormalizeFloat32(new Float32Array([0.85, 0.526, 0, 0, 0, 0, 0, 0]))
    for (const [idx, item] of items.entries()) {
      repo.saveAutoObservationsForPhoto({
        fileLocationId: item.id,
        discoveryObservationId: item.discoveryObservationId,
        contentSha256: null,
        contentRevision: `rev-${idx}`,
        humanModelVersion: 'sface-2021dec',
        petModelVersion: null,
        status: 'analyzed',
        observations: [
          {
            fileLocationId: item.id,
            discoveryObservationId: item.discoveryObservationId,
            contentSha256: null,
            contentRevision: `rev-${idx}`,
            subjectKind: 'human_face',
            species: 'human',
            bbox: { x: 0.1, y: 0.1, w: 0.3, h: 0.3 },
            detectorModelId: 'yunet',
            detectorVersion: '2023mar',
            detectionConfidence: 0.99,
            qualityScore: 0.9,
            embedding: {
              modelId: 'sface',
              modelCommit: '2021dec',
              modelManifestSha256: 'a'.repeat(64),
              preprocessingVersion: 'arcface-112-v1',
              vector: idx === 0 ? v1 : v2
            }
          }
        ]
      })
    }

    recalculateMatchesAndClusters(repo, { subjectKind: 'human_face' })
    const rows = db
      .getRawDb()
      .prepare('SELECT suggestion_score FROM identity_observations WHERE is_active = 1')
      .all() as Array<{ suggestion_score: number | null }>
    expect(rows).toHaveLength(2)
    // Actual cosine similarity to 2-vector centroid is < 1 (not hardcoded 1!)
    for (const r of rows) {
      expect(r.suggestion_score).not.toBeNull()
      expect(r.suggestion_score!).toBeGreaterThan(0.9)
      expect(r.suggestion_score!).toBeLessThan(1.0)
    }
  })
})
