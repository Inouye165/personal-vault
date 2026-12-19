// @vitest-environment node
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import sharp from 'sharp'
import { CatalogDatabase } from '../../src/main/services/catalog/database'
import { recalculateMatchesAndClusters } from '../../src/main/services/people/clustering'
import { PeopleRecognitionCoordinator } from '../../src/main/services/people/coordinator'
import type { WorkerAnalyzeResult } from '../../src/main/services/people/types'
import { AppWorkerBudget } from '../../src/main/services/worker-budget'

function normalizeVec(values: number[]): Float32Array {
  const arr = new Float32Array(128)
  for (let i = 0; i < Math.min(values.length, 128); i++) arr[i] = values[i]!
  let sum = 0
  for (let i = 0; i < arr.length; i++) sum += arr[i]! * arr[i]!
  const norm = Math.sqrt(sum) || 1
  for (let i = 0; i < arr.length; i++) arr[i]! /= norm
  return arr
}

const VEC_ALICE = normalizeVec([1, 0.2, 0.1, 0])
const VEC_ALICE_2 = normalizeVec([0.96, 0.22, 0.12, 0])
const VEC_BOB = normalizeVec([0, 0.1, 1, 0.2])

describe('PeopleRecognitionCoordinator & Clustering (Stage 3)', () => {
  let tempDir: string
  let photosDir: string
  let catalog: CatalogDatabase
  let inferenceCalls = 0

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'pv-people-coord-'))
    photosDir = join(tempDir, 'photos')
    mkdirSync(photosDir, { recursive: true })
    catalog = CatalogDatabase.open({ catalogPath: join(tempDir, 'catalog.db') })
    inferenceCalls = 0
  })

  afterEach(() => {
    catalog.close()
    rmSync(tempDir, { recursive: true, force: true })
  })

  async function addSamplePhoto(fileName: string, colorRgb: { r: number; g: number; b: number }) {
    const filePath = join(photosDir, fileName)
    const buf = await sharp({
      create: { width: 200, height: 150, channels: 3, background: colorRgb }
    })
      .jpeg()
      .toBuffer()
    writeFileSync(filePath, buf)
    const st = statSync(filePath)
    const sha = createHash('sha256').update(buf).digest('hex')
    catalog.persistDiscoveryBatch(photosDir, [
      {
        originalPath: filePath,
        fileName,
        extension: '.jpg',
        category: 'photo',
        byteSize: buf.length,
        birthtimeMs: st.birthtimeMs,
        mtimeMs: st.mtimeMs,
        discoveredAtMs: Date.now()
      }
    ])
    const loc = catalog
      .queryFileLocations({ limit: 100 })
      .items.find((it) => it.fileName === fileName)!
    catalog.recordHashObservation({
      originalPath: filePath,
      sha256: sha,
      observedByteSize: buf.length,
      observedMtimeMs: st.mtimeMs,
      hashedAtMs: Date.now()
    })
    return { loc, sha }
  }

  function createReadyModelStub() {
    return {
      getStatus: () => ({
        state: 'ready' as const,
        humanReady: true,
        petReady: false,
        totalBytes: 100,
        downloadedBytes: 100,
        installDir: join(tempDir, 'models'),
        executionProvider: 'cpu' as const,
        activeProviderDescription: 'CPU',
        error: null,
        details: {
          humanModelLabel: 'YuNet + SFace',
          petModelLabel: 'RT-DETR + DINOv2',
          experimentalPetNote: 'Conservative pet matching'
        }
      }),
      getResolvedArtifactPaths: () => ({
        yunetPath: join(tempDir, 'models', 'yunet.onnx'),
        sfacePath: join(tempDir, 'models', 'sface.onnx'),
        rtdetrPath: null,
        dinov2Path: null
      }),
      getExecutionProviderPreference: () => 'cpu' as const,
      hasOptedIn: () => true,
      markOptedIn: () => {},
      onStatus: () => () => {}
    }
  }

  it('groups faces, handles multi-face photos, reuses SHA-256 duplicates, and respects persistent rejections', async () => {
    const p1 = await addSamplePhoto('alice1.jpg', { r: 200, g: 50, b: 50 })
    const p2 = await addSamplePhoto('alice_bob.jpg', { r: 50, g: 200, b: 50 })
    // Exact binary duplicate of alice1.jpg
    const p3 = await addSamplePhoto('alice1_copy.jpg', { r: 200, g: 50, b: 50 })
    // Scenery photo with no subjects
    await addSamplePhoto('landscape.jpg', { r: 30, g: 80, b: 220 })

    const fakeAnalyzer = async (req: {
      readonly filePath: string
    }): Promise<WorkerAnalyzeResult> => {
      inferenceCalls++
      if (req.filePath.endsWith('alice1.jpg') || req.filePath.endsWith('alice1_copy.jpg')) {
        return {
          status: 'ok',
          executionProviderUsed: 'cpu',
          subjects: [
            {
              subjectKind: 'human_face',
              species: 'human',
              bbox: { x: 0.2, y: 0.15, w: 0.3, h: 0.4 },
              confidence: 0.96,
              qualityScore: 0.9,
              vector: VEC_ALICE
            }
          ]
        }
      }
      if (req.filePath.endsWith('alice_bob.jpg')) {
        return {
          status: 'ok',
          executionProviderUsed: 'cpu',
          subjects: [
            {
              subjectKind: 'human_face',
              species: 'human',
              bbox: { x: 0.1, y: 0.1, w: 0.25, h: 0.35 },
              confidence: 0.94,
              qualityScore: 0.88,
              vector: VEC_ALICE_2
            },
            {
              subjectKind: 'human_face',
              species: 'human',
              bbox: { x: 0.6, y: 0.1, w: 0.25, h: 0.35 },
              confidence: 0.93,
              qualityScore: 0.87,
              vector: VEC_BOB
            }
          ]
        }
      }
      return { status: 'ok', executionProviderUsed: 'cpu', subjects: [] }
    }

    const coordinator = new PeopleRecognitionCoordinator({
      catalog,
      modelManager: createReadyModelStub(),
      analyzeImage: fakeAnalyzer
    })
    coordinator.initialize()

    const started = await coordinator.start({ scopeMode: 'all' })
    expect(started.jobId).toBeTruthy()
    await coordinator.waitForIdle()

    const prog = coordinator.getProgress()
    expect(prog.status).toBe('completed')
    expect(prog.totalPhotos).toBe(4)
    expect(prog.reusedPhotos).toBe(1) // Duplicate SHA-256 copy reused without running inference
    expect(inferenceCalls).toBe(3)

    const repo = catalog.getPeopleRepository()
    const obsP2 = repo.getPhotoObservations(p2.loc.id)
    expect(obsP2).toHaveLength(2)

    // Unnamed groups should include separate Alice and Bob clusters
    const allGroups = repo.listIdentities({ filter: 'everyone' })
    expect(allGroups.items.length).toBeGreaterThanOrEqual(2)

    // Confirm Alice on p1, then reject Alice on Bob's face in p2; recomputeSuggestions must not re-suggest Alice there
    const aliceObs1 = repo.getPhotoObservations(p1.loc.id)[0]!
    const namedAlice = repo.createIdentity({ kind: 'person', displayName: 'Alice' })
    repo.assignObservation({
      observationId: aliceObs1.id,
      action: 'confirm',
      identityId: namedAlice.id
    })

    const bobObs2 = obsP2.find((o) => o.bbox.x > 0.5)!
    repo.assignObservation({
      observationId: bobObs2.id,
      action: 'reject',
      identityId: namedAlice.id
    })

    coordinator.recomputeSuggestions()
    const updatedAliceObs2 = repo.getPhotoObservations(p2.loc.id).find((o) => o.bbox.x < 0.5)!
    const updatedBobObs2 = repo.getPhotoObservations(p2.loc.id).find((o) => o.bbox.x > 0.5)!
    expect(updatedAliceObs2.identityId ?? updatedAliceObs2.suggestedIdentityId).toBe(namedAlice.id)
    expect(updatedBobObs2.identityId).not.toBe(namedAlice.id)
    expect(updatedBobObs2.suggestedIdentityId).not.toBe(namedAlice.id)
    expect(p3.sha).toBe(p1.sha)

    await coordinator.shutdown()
  })

  it('supports crash recovery from interrupted jobs and resume', async () => {
    await addSamplePhoto('one.jpg', { r: 100, g: 100, b: 100 })
    await addSamplePhoto('two.jpg', { r: 150, g: 150, b: 150 })

    const repo = catalog.getPeopleRepository()
    const job = repo.createRecognitionJob({
      scopeMode: 'all',
      humanModelVersion: 'v1',
      petModelVersion: null
    })
    expect(job.status).toBe('running')
    expect(job.totalPhotos).toBe(2)

    // Simulate process crash + clean restart
    const coordinator = new PeopleRecognitionCoordinator({
      catalog,
      modelManager: createReadyModelStub(),
      analyzeImage: async () => ({
        status: 'ok',
        executionProviderUsed: 'cpu',
        subjects: [
          {
            subjectKind: 'human_face',
            species: 'human',
            bbox: { x: 0.25, y: 0.25, w: 0.3, h: 0.3 },
            confidence: 0.9,
            qualityScore: 0.85,
            vector: VEC_ALICE
          }
        ]
      })
    })
    coordinator.initialize()
    expect(coordinator.getProgress().status).toBe('interrupted')

    await coordinator.resume()
    await coordinator.waitForIdle()
    expect(coordinator.getProgress().status).toBe('completed')
    expect(coordinator.getProgress().processedPhotos).toBe(2)

    await coordinator.shutdown()
  })

  it('scopes re-analysis cleanup by modality, skips auto duplicates over confirmed boxes, and clusters >205 identities without truncation', async () => {
    const p1 = await addSamplePhoto('mixed.jpg', { r: 220, g: 180, b: 140 })
    const repo = catalog.getPeopleRepository()

    const alice = repo.createIdentity({ kind: 'person', displayName: 'Alice' })
    const confirmedHuman = repo.createManualObservation({
      fileLocationId: p1.loc.id,
      subjectKind: 'human_face',
      species: 'human',
      bbox: { x: 0.1, y: 0.1, w: 0.2, h: 0.2 },
      identityId: alice.id
    })

    // First pet auto-analysis creates a pet observation while human confirmed observation exists
    repo.saveAutoObservationsForPhoto({
      fileLocationId: p1.loc.id,
      discoveryObservationId: p1.loc.discoveryObservationId,
      contentSha256: p1.sha,
      contentRevision: 'rev-pet-1',
      humanModelVersion: null,
      petModelVersion: 'pet-v1',
      status: 'analyzed',
      observations: [
        {
          fileLocationId: p1.loc.id,
          discoveryObservationId: p1.loc.discoveryObservationId,
          contentSha256: p1.sha,
          contentRevision: 'rev-pet-1',
          subjectKind: 'pet',
          species: 'dog',
          bbox: { x: 0.6, y: 0.4, w: 0.3, h: 0.4 },
          landmarks: null,
          detectorModelId: 'rtdetr',
          detectorVersion: 'pet-v1',
          detectionConfidence: 0.92,
          qualityScore: 0.85,
          embedding: null
        }
      ]
    })

    // Human-only re-analysis with overlapping face over confirmedHuman AND new second face must:
    // 1. Keep the pet observation intact (humanModelVersion != null, petModelVersion == null)
    // 2. Skip inserting a duplicate overlapping face over confirmedHuman
    // 3. Keep the non-overlapping second face
    const insertedHumanIds = repo.saveAutoObservationsForPhoto({
      fileLocationId: p1.loc.id,
      discoveryObservationId: p1.loc.discoveryObservationId,
      contentSha256: p1.sha,
      contentRevision: 'rev-human-1',
      humanModelVersion: 'human-v1',
      petModelVersion: null,
      status: 'analyzed',
      observations: [
        {
          fileLocationId: p1.loc.id,
          discoveryObservationId: p1.loc.discoveryObservationId,
          contentSha256: p1.sha,
          contentRevision: 'rev-human-1',
          subjectKind: 'human_face',
          species: 'human',
          bbox: { x: 0.11, y: 0.11, w: 0.19, h: 0.19 },
          landmarks: null,
          detectorModelId: 'yunet',
          detectorVersion: 'human-v1',
          detectionConfidence: 0.95,
          qualityScore: 0.9,
          embedding: null
        },
        {
          fileLocationId: p1.loc.id,
          discoveryObservationId: p1.loc.discoveryObservationId,
          contentSha256: p1.sha,
          contentRevision: 'rev-human-1',
          subjectKind: 'human_face',
          species: 'human',
          bbox: { x: 0.4, y: 0.1, w: 0.15, h: 0.18 },
          landmarks: null,
          detectorModelId: 'yunet',
          detectorVersion: 'human-v1',
          detectionConfidence: 0.88,
          qualityScore: 0.8,
          embedding: null
        }
      ]
    })

    expect(insertedHumanIds.length).toBe(1)
    const allObs = repo.getPhotoObservations(p1.loc.id)
    expect(allObs.some((o) => o.id === confirmedHuman.id)).toBe(true)
    expect(allObs.filter((o) => o.subjectKind === 'human_face').length).toBe(2)
    expect(allObs.filter((o) => o.subjectKind === 'pet').length).toBe(1)

    // Verify un-capped matching metadata preserves hidden/ignored unnamed clusters beyond 205 profiles
    const hiddenUnnamed = repo.createIdentity({ kind: 'person', displayName: null })
    repo.updateIdentity({ identityId: hiddenUnnamed.id, isHidden: true })
    for (let i = 0; i < 208; i++) {
      repo.createIdentity({ kind: 'person', displayName: `Filler ${i}` })
    }
    const meta = repo.getAllIdentityMatchingMetadata()
    expect(meta.length).toBeGreaterThanOrEqual(210)

    const p2 = await addSamplePhoto('extra-cluster.jpg', { r: 80, g: 90, b: 100 })
    repo.saveAutoObservationsForPhoto({
      fileLocationId: p2.loc.id,
      discoveryObservationId: p2.loc.discoveryObservationId,
      contentSha256: p2.sha,
      contentRevision: 'rev-c',
      humanModelVersion: 'human-v1',
      petModelVersion: null,
      status: 'analyzed',
      observations: [
        {
          fileLocationId: p2.loc.id,
          discoveryObservationId: p2.loc.discoveryObservationId,
          contentSha256: p2.sha,
          contentRevision: 'rev-c',
          subjectKind: 'human_face',
          species: 'human',
          bbox: { x: 0.3, y: 0.3, w: 0.2, h: 0.2 },
          landmarks: null,
          detectorModelId: 'yunet',
          detectorVersion: 'human-v1',
          detectionConfidence: 0.9,
          qualityScore: 0.9,
          embedding: {
            modelId: 'sface',
            modelCommit: 'c1',
            modelManifestSha256: 'm1',
            preprocessingVersion: 'p1',
            vector: VEC_BOB
          }
        }
      ]
    })
    recalculateMatchesAndClusters(repo, { subjectKind: 'human_face' })
    expect(repo.getIdentityDetail(hiddenUnnamed.id)?.isHidden).toBe(true)
    const p2Obs = repo.getPhotoObservations(p2.loc.id)[0]!
    expect(p2Obs.identityId).not.toBeNull()
    expect(p2Obs.identityId).not.toBe(hiddenUnnamed.id)
  })

  it('evicts external idle worker via tryReleaseExternalIdleWorker when AppWorkerBudget is full', async () => {
    await addSamplePhoto('budget.jpg', { r: 60, g: 70, b: 80 })
    const budget = new AppWorkerBudget(1)
    const held = budget.tryReserve()!
    expect(held).not.toBeNull()

    // Create a minimal Worker script that handles analyze requests
    const dummyWorkerPath = join(tempDir, 'dummy-worker.cjs')
    writeFileSync(
      dummyWorkerPath,
      `const { parentPort } = require('node:worker_threads');
       parentPort.on('message', (msg) => {
         if (msg.type === 'analyze') {
           parentPort.postMessage({
             type: 'result',
             requestId: msg.requestId,
             result: { status: 'no_subjects', executionProviderUsed: 'cpu', subjects: [] }
           });
         } else if (msg.type === 'release') {
           parentPort.postMessage({ type: 'released', requestId: msg.requestId, result: true });
         }
       });`,
      'utf8'
    )

    let releaseCalled = false
    const coordinator = new PeopleRecognitionCoordinator({
      catalog,
      modelManager: createReadyModelStub(),
      workerBudget: budget,
      workerPath: dummyWorkerPath,
      tryReleaseExternalIdleWorker: async () => {
        releaseCalled = true
        budget.releaseReservation(held)
        return true
      }
    })
    coordinator.initialize()
    await coordinator.start({ scopeMode: 'all' })
    await coordinator.waitForIdle()
    expect(releaseCalled).toBe(true)
    expect(coordinator.getProgress().status).toBe('completed')
    await coordinator.shutdown()
  })
})
