// @vitest-environment node
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as ort from 'onnxruntime-node'
import sharp from 'sharp'
import { CatalogDatabase } from '../../src/main/services/catalog/database'
import { PeopleRecognitionCoordinator } from '../../src/main/services/people/coordinator'
import {
  COCO_ANIMAL_CLASSES,
  PetRecognitionAdapter,
  extractDinoCenterPatchCls,
  nmsAnimalDetections
} from '../../src/main/services/people/pet-adapter'
import type { WorkerAnalyzeResult } from '../../src/main/services/people/types'

function normalize384(head: number[]): Float32Array {
  const arr = new Float32Array(384)
  for (let i = 0; i < Math.min(head.length, 384); i++) arr[i] = head[i]!
  let sum = 0
  for (let i = 0; i < arr.length; i++) sum += arr[i]! * arr[i]!
  const norm = Math.sqrt(sum) || 1
  for (let i = 0; i < arr.length; i++) arr[i]! /= norm
  return arr
}

const VEC_DOBBY = normalize384([1, 0, 0, 0])
// High similarity (>=0.78) and clear margin over Molly
const VEC_DOBBY_CLEAR = normalize384([0.9, 0.435, 0, 0])
// Mid similarity (~0.68) falling in conservative review band (0.56..0.77)
const VEC_DOBBY_UNCERTAIN = normalize384([0.68, 0, 0, 0, 0.733])
// Competing second dog (Molly) creating narrow margin (<0.08)
const VEC_MOLLY = normalize384([0, 1, 0, 0])
const VEC_BETWEEN_DOBBY_MOLLY = normalize384([0.74, 0.672, 0, 0])
const VEC_CAT_LUNA = normalize384([0, 0, 1, 0])
const VEC_CAT_MILO = normalize384([0, 0, 0, 1])
const VEC_RABBIT_CLOVER = normalize384([0.2, 0.2, 0.2, 0.938])
const VEC_ALICE_FACE = (() => {
  const v = new Float32Array(128)
  v[0] = 1
  return v
})()

describe('Stage 4 — Automatic Pet Recognition & Conservative Matching', () => {
  let tempDir: string
  let photosDir: string
  let catalogPath: string
  let catalog: CatalogDatabase

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'pv-pet-rec-'))
    photosDir = join(tempDir, 'photos')
    catalogPath = join(tempDir, 'catalog.db')
    mkdirSync(photosDir, { recursive: true })
    catalog = CatalogDatabase.open({ catalogPath })
  })

  afterEach(() => {
    if (!catalog.isClosed()) catalog.close()
    rmSync(tempDir, { recursive: true, force: true })
  })

  async function addPhoto(name: string, rgb: { r: number; g: number; b: number }) {
    const filePath = join(photosDir, name)
    const buf = await sharp({
      create: { width: 160, height: 120, channels: 3, background: rgb }
    })
      .jpeg()
      .toBuffer()
    writeFileSync(filePath, buf)
    const st = statSync(filePath)
    const sha = createHash('sha256').update(buf).digest('hex')
    catalog.persistDiscoveryBatch(photosDir, [
      {
        originalPath: filePath,
        fileName: name,
        extension: '.jpg',
        category: 'photo',
        byteSize: buf.length,
        birthtimeMs: st.birthtimeMs,
        mtimeMs: st.mtimeMs,
        discoveredAtMs: Date.now()
      }
    ])
    const loc = catalog.queryFileLocations({ limit: 100 }).items.find((it) => it.fileName === name)!
    catalog.recordHashObservation({
      originalPath: filePath,
      sha256: sha,
      observedByteSize: buf.length,
      observedMtimeMs: st.mtimeMs,
      hashedAtMs: Date.now()
    })
    return { loc, sha }
  }

  function createPetReadyStub() {
    return {
      getStatus: () => ({
        state: 'ready' as const,
        humanReady: true,
        petReady: true,
        totalBytes: 100,
        downloadedBytes: 100,
        installDir: join(tempDir, 'models'),
        executionProvider: 'cpu' as const,
        activeProviderDescription: 'CPU',
        error: null,
        details: {
          humanModelLabel: 'YuNet + SFace',
          petModelLabel: 'RT-DETR + DINOv2',
          experimentalPetNote: 'Conservative pet matching routes borderline dogs/cats to review.'
        }
      }),
      getResolvedArtifactPaths: () => ({
        yunetPath: join(tempDir, 'models', 'yunet.onnx'),
        sfacePath: join(tempDir, 'models', 'sface.onnx'),
        rtdetrPath: join(tempDir, 'models', 'rtdetr.onnx'),
        dinov2Path: join(tempDir, 'models', 'dinov2.onnx')
      }),
      getExecutionProviderPreference: () => 'cpu' as const,
      hasOptedIn: () => true,
      markOptedIn: () => {},
      onStatus: () => () => {}
    }
  }

  it('extracts normalized center_patch_cls DINOv2 embeddings and runs class-aware NMS prioritizing dogs and cats', () => {
    expect(COCO_ANIMAL_CLASSES.get(15)).toBe('cat')
    expect(COCO_ANIMAL_CLASSES.get(16)).toBe('dog')

    const numTokens = 257
    const dim = 384
    const hidden = new Float32Array(numTokens * dim)
    // CLS token points along dim 0; center 8x8 patches point along dim 1
    hidden[0] = 2.0
    for (let py = 4; py < 12; py++) {
      for (let px = 4; px < 12; px++) {
        hidden[(1 + py * 16 + px) * dim + 1] = 2.0
      }
    }
    const vec = extractDinoCenterPatchCls(hidden, numTokens, dim)
    expect(vec.length).toBe(384)
    let normSq = 0
    for (let i = 0; i < vec.length; i++) normSq += vec[i]! * vec[i]!
    expect(Math.sqrt(normSq)).toBeCloseTo(1.0, 5)
    // Equal contribution from CLS (dim 0) and center patches (dim 1)
    expect(vec[0]).toBeCloseTo(Math.SQRT1_2, 4)
    expect(vec[1]).toBeCloseTo(Math.SQRT1_2, 4)

    // Overlapping same-species box is suppressed, different-species overlapping box is preserved
    const kept = nmsAnimalDetections(
      [
        { species: 'dog', confidence: 0.92, bbox: { x: 0.1, y: 0.1, w: 0.4, h: 0.4 } },
        { species: 'dog', confidence: 0.71, bbox: { x: 0.12, y: 0.11, w: 0.39, h: 0.4 } },
        { species: 'cat', confidence: 0.85, bbox: { x: 0.12, y: 0.11, w: 0.39, h: 0.4 } }
      ],
      0.5
    )
    expect(kept).toHaveLength(2)
    expect(kept.map((k) => k.species)).toEqual(['dog', 'cat'])
  })

  it('handles multi-dog, multi-cat, mixed human+pet photos and routes similar dogs conservatively to review', async () => {
    const dobbyRef = await addPhoto('dobby-ref.jpg', { r: 180, g: 120, b: 80 })
    const mollyRef = await addPhoto('molly-ref.jpg', { r: 200, g: 190, b: 140 })
    const clearDobby = await addPhoto('dobby-clear.jpg', { r: 175, g: 115, b: 75 })
    const uncertainDobby = await addPhoto('dobby-uncertain.jpg', { r: 165, g: 140, b: 100 })
    const closeMarginDogs = await addPhoto('dobby-vs-molly.jpg', { r: 190, g: 155, b: 110 })
    const multiDogs = await addPhoto('two-dogs.jpg', { r: 130, g: 110, b: 90 })
    const multiCats = await addPhoto('two-cats.jpg', { r: 90, g: 95, b: 110 })
    const mixedHumanPet = await addPhoto('alice-and-dobby.jpg', { r: 210, g: 160, b: 140 })

    const coordinator = new PeopleRecognitionCoordinator({
      catalog,
      modelManager: createPetReadyStub(),
      analyzeImage: async (req): Promise<WorkerAnalyzeResult> => {
        if (req.manualBox) {
          return {
            status: 'ok',
            executionProviderUsed: 'cpu',
            subjects: [
              {
                subjectKind: 'pet',
                species: req.manualBox.species,
                bbox: req.manualBox.bbox,
                confidence: 1,
                qualityScore: 1,
                vector: VEC_RABBIT_CLOVER
              }
            ]
          }
        }
        const f = req.filePath
        if (f.endsWith('dobby-ref.jpg')) {
          return {
            status: 'ok',
            executionProviderUsed: 'cpu',
            subjects: [
              {
                subjectKind: 'pet',
                species: 'dog',
                bbox: { x: 0.2, y: 0.2, w: 0.5, h: 0.6 },
                confidence: 0.94,
                qualityScore: 0.92,
                vector: VEC_DOBBY
              }
            ]
          }
        }
        if (f.endsWith('molly-ref.jpg')) {
          return {
            status: 'ok',
            executionProviderUsed: 'cpu',
            subjects: [
              {
                subjectKind: 'pet',
                species: 'dog',
                bbox: { x: 0.2, y: 0.2, w: 0.5, h: 0.6 },
                confidence: 0.93,
                qualityScore: 0.9,
                vector: VEC_MOLLY
              }
            ]
          }
        }
        if (f.endsWith('dobby-clear.jpg')) {
          return {
            status: 'ok',
            executionProviderUsed: 'cpu',
            subjects: [
              {
                subjectKind: 'pet',
                species: 'dog',
                bbox: { x: 0.2, y: 0.2, w: 0.5, h: 0.6 },
                confidence: 0.91,
                qualityScore: 0.89,
                vector: VEC_DOBBY_CLEAR
              }
            ]
          }
        }
        if (f.endsWith('dobby-uncertain.jpg')) {
          return {
            status: 'ok',
            executionProviderUsed: 'cpu',
            subjects: [
              {
                subjectKind: 'pet',
                species: 'dog',
                bbox: { x: 0.25, y: 0.25, w: 0.45, h: 0.55 },
                confidence: 0.86,
                qualityScore: 0.8,
                vector: VEC_DOBBY_UNCERTAIN
              }
            ]
          }
        }
        if (f.endsWith('dobby-vs-molly.jpg')) {
          return {
            status: 'ok',
            executionProviderUsed: 'cpu',
            subjects: [
              {
                subjectKind: 'pet',
                species: 'dog',
                bbox: { x: 0.2, y: 0.2, w: 0.5, h: 0.6 },
                confidence: 0.88,
                qualityScore: 0.82,
                vector: VEC_BETWEEN_DOBBY_MOLLY
              }
            ]
          }
        }
        if (f.endsWith('two-dogs.jpg')) {
          return {
            status: 'ok',
            executionProviderUsed: 'cpu',
            subjects: [
              {
                subjectKind: 'pet',
                species: 'dog',
                bbox: { x: 0.05, y: 0.2, w: 0.4, h: 0.6 },
                confidence: 0.9,
                qualityScore: 0.85,
                vector: VEC_DOBBY
              },
              {
                subjectKind: 'pet',
                species: 'dog',
                bbox: { x: 0.55, y: 0.2, w: 0.4, h: 0.6 },
                confidence: 0.89,
                qualityScore: 0.84,
                vector: VEC_MOLLY
              }
            ]
          }
        }
        if (f.endsWith('two-cats.jpg')) {
          return {
            status: 'ok',
            executionProviderUsed: 'cpu',
            subjects: [
              {
                subjectKind: 'pet',
                species: 'cat',
                bbox: { x: 0.08, y: 0.2, w: 0.35, h: 0.55 },
                confidence: 0.92,
                qualityScore: 0.88,
                vector: VEC_CAT_LUNA
              },
              {
                subjectKind: 'pet',
                species: 'cat',
                bbox: { x: 0.56, y: 0.2, w: 0.35, h: 0.55 },
                confidence: 0.91,
                qualityScore: 0.86,
                vector: VEC_CAT_MILO
              }
            ]
          }
        }
        return {
          status: 'ok',
          executionProviderUsed: 'cpu',
          subjects: [
            {
              subjectKind: 'human_face',
              species: 'human',
              bbox: { x: 0.1, y: 0.1, w: 0.25, h: 0.35 },
              confidence: 0.95,
              qualityScore: 0.92,
              vector: VEC_ALICE_FACE
            },
            {
              subjectKind: 'pet',
              species: 'dog',
              bbox: { x: 0.5, y: 0.3, w: 0.4, h: 0.5 },
              confidence: 0.92,
              qualityScore: 0.88,
              vector: VEC_DOBBY
            }
          ]
        }
      }
    })
    coordinator.initialize()
    await coordinator.start({ scopeMode: 'all' })
    await coordinator.waitForIdle()

    const repo = catalog.getPeopleRepository()
    const dobby = repo.createIdentity({ kind: 'pet', species: 'dog', displayName: 'Dobby' })
    const molly = repo.createIdentity({ kind: 'pet', species: 'dog', displayName: 'Molly' })

    const dobbyRefObs = repo.getPhotoObservations(dobbyRef.loc.id)[0]!
    const mollyRefObs = repo.getPhotoObservations(mollyRef.loc.id)[0]!
    repo.assignObservation({
      observationId: dobbyRefObs.id,
      action: 'confirm',
      identityId: dobby.id
    })
    repo.assignObservation({
      observationId: mollyRefObs.id,
      action: 'confirm',
      identityId: molly.id
    })

    coordinator.recomputeSuggestions()

    // Clear high-margin match is auto-identified
    const clearObs = repo.getPhotoObservations(clearDobby.loc.id)[0]!
    expect(clearObs.assignmentState).toBe('auto_matched')
    expect(clearObs.identityId).toBe(dobby.id)

    // Mid-similarity dog routes conservatively to needs_review (not auto-assigned!)
    const uncertainObs = repo.getPhotoObservations(uncertainDobby.loc.id)[0]!
    expect(uncertainObs.assignmentState).toBe('needs_review')
    expect(uncertainObs.identityId).toBeNull()
    expect(uncertainObs.suggestedIdentityId).toBe(dobby.id)

    // Similar-looking dog close to both Dobby & Molly routes to needs_review (not auto-assigned)
    const closeObs = repo.getPhotoObservations(closeMarginDogs.loc.id)[0]!
    expect(closeObs.assignmentState).toBe('needs_review')
    expect(closeObs.identityId).toBeNull()

    // Multi-dog & mixed human+pet photos preserve multiple independent observations
    expect(repo.getPhotoObservations(multiDogs.loc.id)).toHaveLength(2)
    expect(repo.getPhotoObservations(multiCats.loc.id)).toHaveLength(2)
    const mixedObs = repo.getPhotoObservations(mixedHumanPet.loc.id)
    expect(mixedObs).toHaveLength(2)
    expect(mixedObs.some((o) => o.subjectKind === 'human_face')).toBe(true)
    expect(mixedObs.some((o) => o.subjectKind === 'pet' && o.identityId === dobby.id)).toBe(true)

    // Rejecting Dobby on the close-margin dog persists across DB reopen and recomputeSuggestions
    repo.assignObservation({ observationId: closeObs.id, action: 'reject', identityId: dobby.id })
    await coordinator.shutdown()
    catalog.close()

    catalog = CatalogDatabase.open({ catalogPath })
    const coordinator2 = new PeopleRecognitionCoordinator({
      catalog,
      modelManager: createPetReadyStub(),
      analyzeImage: async () => ({
        status: 'ok',
        executionProviderUsed: 'cpu',
        subjects: []
      })
    })
    coordinator2.initialize()
    coordinator2.recomputeSuggestions()

    const persistedClose = catalog
      .getPeopleRepository()
      .getPhotoObservations(closeMarginDogs.loc.id)[0]!
    expect(persistedClose.identityId).not.toBe(dobby.id)
    expect(persistedClose.suggestedIdentityId).not.toBe(dobby.id)
    await coordinator2.shutdown()
  })

  it('supports manual bounding-box tagging and DINOv2 embedding for rabbits even without automatic rabbit detection', async () => {
    const p1 = await addPhoto('clover-rabbit-1.jpg', { r: 220, g: 215, b: 205 })
    const p2 = await addPhoto('clover-rabbit-2.jpg', { r: 215, g: 210, b: 200 })

    const coordinator = new PeopleRecognitionCoordinator({
      catalog,
      modelManager: createPetReadyStub(),
      analyzeImage: async (req): Promise<WorkerAnalyzeResult> => ({
        status: 'ok',
        executionProviderUsed: 'cpu',
        subjects: [
          {
            subjectKind: 'pet',
            species: req.manualBox?.species ?? 'rabbit',
            bbox: req.manualBox?.bbox ?? { x: 0.2, y: 0.2, w: 0.4, h: 0.4 },
            confidence: 1,
            qualityScore: 1,
            vector: VEC_RABBIT_CLOVER
          }
        ]
      })
    })
    coordinator.initialize()

    const repo = catalog.getPeopleRepository()
    const clover = repo.createIdentity({ kind: 'pet', species: 'rabbit', displayName: 'Clover' })
    const manual1 = repo.createManualObservation({
      fileLocationId: p1.loc.id,
      subjectKind: 'pet',
      species: 'rabbit',
      bbox: { x: 0.25, y: 0.3, w: 0.4, h: 0.4 },
      identityId: clover.id
    })
    await coordinator.embedManualObservationIfReady(manual1.id)

    const manual2 = repo.createManualObservation({
      fileLocationId: p2.loc.id,
      subjectKind: 'pet',
      species: 'rabbit',
      bbox: { x: 0.3, y: 0.25, w: 0.35, h: 0.45 }
    })
    await coordinator.embedManualObservationIfReady(manual2.id)

    coordinator.recomputeSuggestions()
    const obs2 = repo.getPhotoObservations(p2.loc.id)[0]!
    expect(obs2.species).toBe('rabbit')
    expect(obs2.identityId).toBe(clover.id)
    expect(obs2.assignmentState).toBe('auto_matched')

    await coordinator.shutdown()
  })

  it('continues indexing after single-photo worker failure, validates scopeMode readiness, and resolves confirmed misclassified pet species', async () => {
    const broken = await addPhoto('broken-timeout.jpg', { r: 50, g: 50, b: 50 })
    const catRef = await addPhoto('luna-misdetected-dog.jpg', { r: 210, g: 190, b: 170 })
    const catNext = await addPhoto('luna-clean-cat.jpg', { r: 205, g: 185, b: 165 })

    // Verify scopeMode: 'pet' rejects cleanly when only human models are ready
    const humanOnlyStub = {
      ...createPetReadyStub(),
      getStatus: () => ({
        ...createPetReadyStub().getStatus(),
        petReady: false
      })
    }
    const humanOnlyCoord = new PeopleRecognitionCoordinator({
      catalog,
      modelManager: humanOnlyStub
    })
    humanOnlyCoord.initialize()
    await expect(humanOnlyCoord.start({ scopeMode: 'pet' })).rejects.toThrow(
      /Pet recognition models are not installed/i
    )
    await humanOnlyCoord.shutdown()

    // Verify single-photo analyzer throw marks that item failed without aborting the job
    const coord = new PeopleRecognitionCoordinator({
      catalog,
      modelManager: createPetReadyStub(),
      analyzeImage: async (req): Promise<WorkerAnalyzeResult> => {
        if (req.filePath.endsWith('broken-timeout.jpg')) {
          throw new Error('Simulated worker timeout')
        }
        if (req.filePath.endsWith('luna-misdetected-dog.jpg')) {
          // Simulate detector misclassifying cat as dog
          return {
            status: 'ok',
            executionProviderUsed: 'cpu',
            subjects: [
              {
                subjectKind: 'pet',
                species: 'dog',
                bbox: { x: 0.2, y: 0.2, w: 0.5, h: 0.6 },
                confidence: 0.85,
                qualityScore: 0.8,
                vector: VEC_CAT_LUNA
              }
            ]
          }
        }
        return {
          status: 'ok',
          executionProviderUsed: 'cpu',
          subjects: [
            {
              subjectKind: 'pet',
              species: 'cat',
              bbox: { x: 0.25, y: 0.25, w: 0.45, h: 0.5 },
              confidence: 0.91,
              qualityScore: 0.88,
              vector: VEC_CAT_LUNA
            }
          ]
        }
      }
    })
    coord.initialize()
    await coord.start({ scopeMode: 'all' })
    await coord.waitForIdle()

    const prog = coord.getProgress()
    expect(prog.status).toBe('completed')
    expect(prog.processedPhotos).toBe(3)
    expect(prog.failedPhotos).toBe(1)

    // Confirming misclassified observation onto cat identity Luna must match future cat photos
    const repo = catalog.getPeopleRepository()
    const luna = repo.createIdentity({ kind: 'pet', species: 'cat', displayName: 'Luna' })
    const refObs = repo.getPhotoObservations(catRef.loc.id)[0]!
    repo.assignObservation({ observationId: refObs.id, action: 'confirm', identityId: luna.id })

    coord.recomputeSuggestions()
    const nextObs = repo.getPhotoObservations(catNext.loc.id)[0]!
    expect(nextObs.identityId).toBe(luna.id)
    expect(nextObs.assignmentState).toBe('auto_matched')
    expect(repo.getPhotoObservations(broken.loc.id)).toHaveLength(0)

    await coord.shutdown()
  })

  it('exercises PetRecognitionAdapter DML->CPU fallback, tensor disposal, manual tiny-image crop clamping, and NMS priority cap', async () => {
    const disposals: string[] = []
    const released: string[] = []
    const fakeDetOut = {
      logits: {
        dims: [1, 2, 80],
        data: (() => {
          const arr = new Float32Array(2 * 80).fill(-10)
          // Query 0: strong dog (class 16)
          arr[16] = 4.0
          // Query 1: tiny sliver < 0.02 width should be filtered out
          arr[80 + 15] = 4.0
          return arr
        })(),
        dispose: () => disposals.push('logits')
      },
      pred_boxes: {
        dims: [1, 2, 4],
        data: new Float32Array([0.5, 0.5, 0.4, 0.4, 0.99, 0.99, 0.005, 0.005]),
        dispose: () => disposals.push('pred_boxes')
      }
    }
    const fakeDinoOut = {
      last_hidden_state: {
        dims: [1, 257, 384],
        data: (() => {
          const d = new Float32Array(257 * 384)
          d[0] = 1
          return d
        })(),
        dispose: () => disposals.push('last_hidden_state')
      }
    }

    let calls = 0
    const spy = vi.spyOn(ort.InferenceSession, 'create').mockImplementation((async (
      _path: unknown,
      options?: { executionProviders?: string[] }
    ) => {
      calls++
      if (options?.executionProviders?.[0] === 'dml') {
        throw new Error('Simulated DirectML unavailable')
      }
      const label = String(_path)
      return {
        run: async () => (label.includes('rtdetr') ? fakeDetOut : fakeDinoOut),
        release: async () => {
          released.push(label)
        }
      } as unknown as ort.InferenceSession
    }) as unknown as typeof ort.InferenceSession.create)

    try {
      const adapter = new PetRecognitionAdapter()
      const ep = await adapter.ensureInitialized('rtdetr.onnx', 'dinov2.onnx', 'dml')
      expect(ep).toBe('cpu')
      expect(calls).toBeGreaterThanOrEqual(3)

      const rgb = new Uint8Array(64 * 64 * 3).fill(120)
      const autoSubjects = await adapter.detectAndEmbed(rgb, 64, 64)
      expect(autoSubjects).toHaveLength(1)
      expect(autoSubjects[0]!.species).toBe('dog')
      expect(disposals).toContain('logits')
      expect(disposals).toContain('pred_boxes')
      expect(disposals).toContain('last_hidden_state')

      // Fractional edge box on tiny 4x4 image must clamp safely
      const tinyRgb = new Uint8Array(4 * 4 * 3).fill(90)
      const manualRabbit = await adapter.embedManualBox(
        tinyRgb,
        4,
        4,
        { x: 0.95, y: 0.95, w: 0.2, h: 0.2 },
        'Rabbit'
      )
      expect(manualRabbit.species).toBe('rabbit')
      expect(manualRabbit.vector).toHaveLength(384)

      await adapter.dispose()
      expect(released).toHaveLength(2)
    } finally {
      spy.mockRestore()
    }

    // NMS prioritizes dog/cat over non-pet within 0.05 confidence gap and enforces topK
    const many = Array.from({ length: 30 }, (_, i) => ({
      species: i < 2 ? 'bear' : 'dog',
      confidence: i < 2 ? 0.89 : 0.86 - i * 0.001,
      bbox: { x: (i % 6) * 0.15, y: Math.floor(i / 6) * 0.18, w: 0.1, h: 0.1 }
    }))
    const nms = nmsAnimalDetections(many, 0.5, 24)
    expect(nms).toHaveLength(24)
    expect(nms[0]!.species).toBe('dog')
  })
})
