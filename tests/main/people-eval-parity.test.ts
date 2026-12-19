// @vitest-environment node
import { mkdtempSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import recognitionThresholds from '../../src/shared/people/recognition-thresholds.json'
import {
  clusterObservationsIncremental,
  decideObservationMatch,
  l2NormalizeFloat32,
  selectBestReferenceObservation
} from '../../src/shared/people/matching-core.mjs'
import { CatalogDatabase } from '../../src/main/services/catalog/database'
import { recalculateMatchesAndClusters } from '../../src/main/services/people/clustering'

function unitVec(a: number, b: number, c = 0): Float32Array {
  return l2NormalizeFloat32(new Float32Array([a, b, c, 0]))
}

describe('Recognition Evaluation Parity with Shared App Matching Core', () => {
  let rootDir: string
  let photosDir: string
  let catalog: CatalogDatabase

  beforeEach(async () => {
    rootDir = mkdtempSync(join(tmpdir(), 'pv-eval-parity-'))
    photosDir = join(rootDir, 'photos')
    mkdirSync(photosDir, { recursive: true })
    catalog = CatalogDatabase.open({ catalogPath: join(rootDir, 'catalog.db') })
  })

  afterEach(() => {
    if (!catalog.isClosed()) catalog.close()
    rmSync(rootDir, { recursive: true, force: true })
  })

  async function addSamplePhoto(fileName: string) {
    const p = join(photosDir, fileName)
    const buf = await sharp({
      create: { width: 80, height: 80, channels: 3, background: { r: 120, g: 120, b: 120 } }
    })
      .jpeg()
      .toBuffer()
    writeFileSync(p, buf)
    const st = statSync(p)
    catalog.persistDiscoveryBatch(photosDir, [
      {
        originalPath: p,
        fileName,
        extension: '.jpg',
        category: 'photo',
        byteSize: buf.length,
        birthtimeMs: st.birthtimeMs,
        mtimeMs: st.mtimeMs,
        discoveredAtMs: Date.now()
      }
    ])
    return catalog.getFileLocationByPath(p)!
  }

  it('produces identical matching decisions and automatic clusters using the shared recognition-thresholds.json core', async () => {
    const repo = catalog.getPeopleRepository()
    const f1 = await addSamplePhoto('ref.jpg')
    const f2 = await addSamplePhoto('query_match.jpg')
    const f3 = await addSamplePhoto('query_cluster_a.jpg')
    const f4 = await addSamplePhoto('query_cluster_b.jpg')

    const refIdentity = repo.createIdentity({
      kind: 'pet',
      species: 'dog',
      displayName: 'Dobby',
      birthday: { precision: 'exact', isoDate: '2020-05-01' }
    })

    const refVec = unitVec(1, 0)
    const matchVec = unitVec(0.99, 0.05)
    const novelVecA = unitVec(0, 1)
    const novelVecB = unitVec(0.05, 0.99)

    const [refObsId] = repo.saveAutoObservationsForPhoto({
      fileLocationId: f1.id,
      discoveryObservationId: f1.discoveryObservationId,
      contentSha256: null,
      contentRevision: 'r1',
      humanModelVersion: null,
      petModelVersion: '1',
      status: 'analyzed',
      observations: [
        {
          fileLocationId: f1.id,
          discoveryObservationId: f1.discoveryObservationId,
          contentSha256: null,
          contentRevision: 'r1',
          subjectKind: 'pet',
          species: 'dog',
          bbox: { x: 0.1, y: 0.1, w: 0.4, h: 0.4 },
          detectorModelId: 'rtdetr',
          detectorVersion: '1',
          detectionConfidence: 0.95,
          qualityScore: 0.9,
          embedding: {
            modelId: 'dinov2',
            modelCommit: 'c1',
            modelManifestSha256: 'm1',
            preprocessingVersion: 'v1',
            vector: refVec
          }
        }
      ]
    })
    repo.assignObservation({
      observationId: refObsId!,
      action: 'confirm',
      identityId: refIdentity.id
    })

    const [qMatchId] = repo.saveAutoObservationsForPhoto({
      fileLocationId: f2.id,
      discoveryObservationId: f2.discoveryObservationId,
      contentSha256: null,
      contentRevision: 'r2',
      humanModelVersion: null,
      petModelVersion: '1',
      status: 'analyzed',
      observations: [
        {
          fileLocationId: f2.id,
          discoveryObservationId: f2.discoveryObservationId,
          contentSha256: null,
          contentRevision: 'r2',
          subjectKind: 'pet',
          species: 'dog',
          bbox: { x: 0.1, y: 0.1, w: 0.4, h: 0.4 },
          detectorModelId: 'rtdetr',
          detectorVersion: '1',
          detectionConfidence: 0.9,
          qualityScore: 0.85,
          embedding: {
            modelId: 'dinov2',
            modelCommit: 'c1',
            modelManifestSha256: 'm1',
            preprocessingVersion: 'v1',
            vector: matchVec
          }
        }
      ]
    })

    repo.saveAutoObservationsForPhoto({
      fileLocationId: f3.id,
      discoveryObservationId: f3.discoveryObservationId,
      contentSha256: null,
      contentRevision: 'r3',
      humanModelVersion: null,
      petModelVersion: '1',
      status: 'analyzed',
      observations: [
        {
          fileLocationId: f3.id,
          discoveryObservationId: f3.discoveryObservationId,
          contentSha256: null,
          contentRevision: 'r3',
          subjectKind: 'pet',
          species: 'dog',
          bbox: { x: 0.1, y: 0.1, w: 0.4, h: 0.4 },
          detectorModelId: 'rtdetr',
          detectorVersion: '1',
          detectionConfidence: 0.9,
          qualityScore: 0.85,
          embedding: {
            modelId: 'dinov2',
            modelCommit: 'c1',
            modelManifestSha256: 'm1',
            preprocessingVersion: 'v1',
            vector: novelVecA
          }
        }
      ]
    })
    repo.saveAutoObservationsForPhoto({
      fileLocationId: f4.id,
      discoveryObservationId: f4.discoveryObservationId,
      contentSha256: null,
      contentRevision: 'r4',
      humanModelVersion: null,
      petModelVersion: '1',
      status: 'analyzed',
      observations: [
        {
          fileLocationId: f4.id,
          discoveryObservationId: f4.discoveryObservationId,
          contentSha256: null,
          contentRevision: 'r4',
          subjectKind: 'pet',
          species: 'dog',
          bbox: { x: 0.1, y: 0.1, w: 0.4, h: 0.4 },
          detectorModelId: 'rtdetr',
          detectorVersion: '1',
          detectionConfidence: 0.9,
          qualityScore: 0.85,
          embedding: {
            modelId: 'dinov2',
            modelCommit: 'c1',
            modelManifestSha256: 'm1',
            preprocessingVersion: 'v1',
            vector: novelVecB
          }
        }
      ]
    })

    // Run real app clustering & matching
    recalculateMatchesAndClusters(catalog.getPeopleRepository())

    // Run shared matching-core directly with exact same inputs & thresholds
    const coreDecision = decideObservationMatch({
      subjectKind: 'pet',
      obs: {
        species: 'dog',
        vector: matchVec,
        dateReliable: false,
        captureDateIso: null,
        rejectedIdentityIds: []
      },
      refsByIdentity: new Map([
        [refIdentity.id, [{ identityId: refIdentity.id, species: 'dog', vector: refVec }]]
      ]),
      thresholds: recognitionThresholds.pet,
      birthdayByIdentity: new Map([[refIdentity.id, { precision: 'exact', isoDate: '2020-05-01' }]])
    })

    const obsMatchAfter = repo.getPhotoObservations(f2.id)[0]!
    expect(obsMatchAfter.assignmentState).toBe(coreDecision.assignmentState)
    expect(obsMatchAfter.identityId).toBe(coreDecision.identityId)
    expect(obsMatchAfter.id).toBe(qMatchId)

    // Pre-birth conflict blocks auto-match cleanly
    const preBirth = decideObservationMatch({
      subjectKind: 'pet',
      obs: {
        species: 'dog',
        vector: matchVec,
        dateReliable: true,
        captureDateIso: '2018-01-01',
        rejectedIdentityIds: []
      },
      refsByIdentity: new Map([
        [refIdentity.id, [{ identityId: refIdentity.id, species: 'dog', vector: refVec }]]
      ]),
      thresholds: recognitionThresholds.pet,
      birthdayByIdentity: new Map([[refIdentity.id, { precision: 'exact', isoDate: '2020-05-01' }]])
    })
    expect(preBirth.assignmentState).toBe('needs_review')

    // Reference selection chooses highest qualityScore / confidence candidate
    const bestRef = selectBestReferenceObservation([
      { qualityScore: 0.4, detectionConfidence: 0.9, id: 'low' },
      { qualityScore: 0.92, detectionConfidence: 0.85, id: 'high' }
    ])
    expect(bestRef?.id).toBe('high')

    // Shared incremental clustering groups novelVecA + novelVecB identically to DB clustering
    const { clusters } = clusterObservationsIncremental({
      subjectKind: 'pet',
      existingClusters: [],
      observations: [
        { observationId: 'a', species: 'dog', vector: novelVecA, rejectedIdentityIds: [] },
        { observationId: 'b', species: 'dog', vector: novelVecB, rejectedIdentityIds: [] }
      ],
      clusterSimilarity: recognitionThresholds.pet.clusterSimilarity,
      createClusterId: () => 'cluster-parity'
    })
    expect(clusters).toHaveLength(1)
    expect(repo.getPhotoObservations(f3.id)[0]?.identityId).toBe(
      repo.getPhotoObservations(f4.id)[0]?.identityId
    )
  })
})
