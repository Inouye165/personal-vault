// @vitest-environment node
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import sharp from 'sharp'
import { IPC_CHANNELS } from '../../src/shared/contracts/channels'
import { registerPeopleIpcHandlers } from '../../src/main/ipc/people-handlers'
import { CatalogDatabase } from '../../src/main/services/catalog/database'
import { PeopleRecognitionCoordinator } from '../../src/main/services/people/coordinator'
import { PortraitCropService } from '../../src/main/services/people/portrait-cache'
import type { WorkerAnalyzeResult } from '../../src/main/services/people/types'

function normalizeVec(values: number[], dims = 128): Float32Array {
  const arr = new Float32Array(dims)
  for (let i = 0; i < Math.min(values.length, dims); i++) arr[i] = values[i]!
  let sum = 0
  for (let i = 0; i < arr.length; i++) sum += arr[i]! * arr[i]!
  const norm = Math.sqrt(sum) || 1
  for (let i = 0; i < arr.length; i++) arr[i]! /= norm
  return arr
}

function makeBasisVector(index: number, dims = 128, jitter = 0): Float32Array {
  const vals = new Array<number>(dims).fill(0)
  vals[index % dims] = 1
  if (jitter !== 0) {
    vals[(index + 1) % dims] = jitter
  }
  return normalizeVec(vals, dims)
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

describe('People & Pets Naming & Identity Lifecycle', () => {
  let tempDir: string
  let photosDir: string
  let dbPath: string
  let portraitsDir: string
  let catalog: CatalogDatabase
  let photoSeq = 0

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'pv-people-naming-'))
    photosDir = join(tempDir, 'photos')
    dbPath = join(tempDir, 'catalog.db')
    portraitsDir = join(tempDir, 'portraits')
    mkdirSync(photosDir, { recursive: true })
    catalog = CatalogDatabase.open({ catalogPath: dbPath })
    photoSeq = 0
  })

  afterEach(() => {
    if (!catalog.isClosed()) {
      catalog.close()
    }
    rmSync(tempDir, { recursive: true, force: true })
  })

  async function addSamplePhoto(fileName: string, colorRgb: { r: number; g: number; b: number }) {
    photoSeq++
    const filePath = join(photosDir, fileName)
    const buf = await sharp({
      create: { width: 150 + photoSeq, height: 150, channels: 3, background: colorRgb }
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
      .queryFileLocations({ limit: 500 })
      .items.find((it) => it.fileName === fileName)!
    catalog.recordHashObservation({
      originalPath: filePath,
      sha256: sha,
      observedByteSize: buf.length,
      observedMtimeMs: st.mtimeMs,
      hashedAtMs: Date.now()
    })
    return { loc, sha, filePath }
  }

  function createReadyModelStub() {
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
          experimentalPetNote: 'Conservative pet matching'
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

  function createIpcHarness(
    analyzeImage: (req: { readonly filePath: string }) => Promise<WorkerAnalyzeResult>,
    targetCatalog: CatalogDatabase = catalog,
    batchSize = 8
  ) {
    const coordinator = new PeopleRecognitionCoordinator({
      catalog: targetCatalog,
      modelManager: createReadyModelStub(),
      analyzeImage,
      batchSize
    })
    coordinator.initialize()
    const portraitService = new PortraitCropService({
      cacheDir: portraitsDir,
      catalog: targetCatalog
    })
    const handlers = new Map<string, (...args: unknown[]) => unknown>()
    registerPeopleIpcHandlers({
      handle: (channel, fn) => {
        handlers.set(channel, fn as (...args: unknown[]) => unknown)
      },
      getCatalog: () => targetCatalog,
      getPortraitService: () => portraitService,
      getRecognitionCoordinator: () => coordinator
    })
    const invoke = async <T = unknown>(channel: string, payload?: unknown): Promise<T> => {
      const fn = handlers.get(channel)
      if (!fn) throw new Error(`Missing handler for ${channel}`)
      return (await fn(payload)) as T
    }
    return { coordinator, invoke }
  }

  it('preserves identity ID, 4 photos, observation IDs, portrait, and counts when naming an unnamed 4-photo person group', async () => {
    const sourceHashes = new Map<string, string>()
    const obamaFiles = ['obama_1.jpg', 'obama_2.jpg', 'obama_3.jpg', 'obama_4.jpg']
    for (let i = 0; i < obamaFiles.length; i++) {
      const p = await addSamplePhoto(obamaFiles[i]!, { r: 100 + i, g: 120, b: 140 })
      sourceHashes.set(p.filePath, p.sha)
    }
    for (let p = 0; p < 8; p++) {
      const ph = await addSamplePhoto(`person_${p}.jpg`, { r: 10 + p, g: 50, b: 90 })
      sourceHashes.set(ph.filePath, ph.sha)
    }
    for (let a = 0; a < 7; a++) {
      const pt = await addSamplePhoto(`pet_${a}.jpg`, { r: 200, g: 80 + a, b: 30 })
      sourceHashes.set(pt.filePath, pt.sha)
    }

    const analyzer = async (req: { readonly filePath: string }): Promise<WorkerAnalyzeResult> => {
      const name = req.filePath.split(/[/\\]/).pop()!
      if (name.startsWith('obama_')) {
        return {
          status: 'ok',
          executionProviderUsed: 'cpu',
          subjects: [
            {
              subjectKind: 'human_face',
              species: 'human',
              bbox: { x: 0.3, y: 0.2, w: 0.35, h: 0.4 },
              confidence: 0.96,
              qualityScore: 0.9,
              vector: makeBasisVector(0, 128, 0.02)
            }
          ]
        }
      }
      if (name.startsWith('person_')) {
        const idx = Number(name.replace('person_', '').replace('.jpg', ''))
        return {
          status: 'ok',
          executionProviderUsed: 'cpu',
          subjects: [
            {
              subjectKind: 'human_face',
              species: 'human',
              bbox: { x: 0.25, y: 0.2, w: 0.3, h: 0.35 },
              confidence: 0.95,
              qualityScore: 0.85,
              vector: makeBasisVector(10 + idx * 3, 128)
            }
          ]
        }
      }
      const petIdx = Number(name.replace('pet_', '').replace('.jpg', ''))
      return {
        status: 'ok',
        executionProviderUsed: 'cpu',
        subjects: [
          {
            subjectKind: 'pet',
            species: petIdx < 5 ? 'dog' : 'cat',
            bbox: { x: 0.2, y: 0.2, w: 0.5, h: 0.5 },
            confidence: 0.93,
            qualityScore: 0.85,
            vector: makeBasisVector(50 + petIdx * 5, 384)
          }
        ]
      }
    }

    const { coordinator, invoke } = createIpcHarness(analyzer)
    await coordinator.start({ scopeMode: 'all' })
    await coordinator.waitForIdle()

    const beforeList = await invoke<{
      items: Array<{
        id: string
        kind: string
        species: string
        isNamed: boolean
        photoCount: number
        confirmedCount: number
        preferredFileLocationId: number | null
      }>
      counts: {
        everyone: number
        people: number
        pets: number
        unnamed: number
        needsReview: number
      }
    }>(IPC_CHANNELS.PEOPLE_LIST_IDENTITIES, { limit: 200 })

    expect(beforeList.counts).toEqual({
      everyone: 16,
      people: 9,
      pets: 7,
      unnamed: 16,
      needsReview: 0
    })

    const obamaBefore = beforeList.items.find((it) => it.photoCount === 4)!
    expect(obamaBefore).toBeDefined()
    expect(obamaBefore.isNamed).toBe(false)
    expect(obamaBefore.confirmedCount).toBe(0)

    const photosBefore = await invoke<{
      datedPhotos: Array<{ observationId: string }>
      unknownDatePhotos: Array<{ observationId: string }>
    }>(IPC_CHANNELS.PEOPLE_GET_IDENTITY_PHOTOS, { identityId: obamaBefore.id })
    const obsIdsBefore = [...photosBefore.datedPhotos, ...photosBefore.unknownDatePhotos]
      .map((p) => p.observationId)
      .sort()
    expect(obsIdsBefore).toHaveLength(4)

    // 1. Name the 4-photo person group without confirmed refs (sending unchanged birthday)
    const updateRes = await invoke<{
      success: boolean
      identity: {
        id: string
        displayName: string | null
        isNamed: boolean
        photoCount: number
        confirmedCount: number
        preferredFileLocationId: number | null
      }
    }>(IPC_CHANNELS.PEOPLE_UPDATE_IDENTITY, {
      identityId: obamaBefore.id,
      kind: 'person',
      species: 'human',
      displayName: 'Barack Obama',
      aliases: [],
      birthday: { precision: 'unknown' },
      deathDateIso: null
    })

    expect(updateRes.success).toBe(true)
    expect(updateRes.identity.id).toBe(obamaBefore.id)
    expect(updateRes.identity.displayName).toBe('Barack Obama')
    expect(updateRes.identity.isNamed).toBe(true)
    expect(updateRes.identity.photoCount).toBe(4)
    expect(updateRes.identity.confirmedCount).toBe(1)
    expect(updateRes.identity.preferredFileLocationId).toBe(obamaBefore.preferredFileLocationId)

    // 2. Repeated save clicks must not create duplicate identities or lose photos
    await invoke(IPC_CHANNELS.PEOPLE_UPDATE_IDENTITY, {
      identityId: obamaBefore.id,
      displayName: 'Barack Obama'
    })

    // 3. Recompute suggestions explicitly after naming (still only 1 confirmed anchor)
    expect(coordinator.recomputeSuggestions()).toBe(0)

    // 4. Edit birthday, aliases, relationships, and rename after naming
    await invoke(IPC_CHANNELS.PEOPLE_UPDATE_IDENTITY, {
      identityId: obamaBefore.id,
      displayName: 'President Obama',
      aliases: ['Barry'],
      birthday: { precision: 'exact', isoDate: '1961-08-04' }
    })
    await invoke(IPC_CHANNELS.PEOPLE_ADD_RELATIONSHIP, {
      identityId: obamaBefore.id,
      label: 'Father'
    })

    const detailAfterMeta = await invoke<{
      identity: {
        id: string
        displayName: string | null
        photoCount: number
        confirmedCount: number
        aliases: Array<{ alias: string }>
        relationships: Array<{ label: string }>
      }
    }>(IPC_CHANNELS.PEOPLE_GET_IDENTITY_DETAIL, { identityId: obamaBefore.id })
    expect(detailAfterMeta.identity.displayName).toBe('President Obama')
    expect(detailAfterMeta.identity.photoCount).toBe(4)
    expect(detailAfterMeta.identity.confirmedCount).toBe(1)
    expect(detailAfterMeta.identity.aliases.map((a) => a.alias)).toEqual(['Barry'])
    expect(detailAfterMeta.identity.relationships.map((r) => r.label)).toEqual(['Father'])

    const afterList = await invoke<{
      items: Array<{ id: string; displayName: string | null; photoCount: number }>
      counts: {
        everyone: number
        people: number
        pets: number
        unnamed: number
        needsReview: number
      }
    }>(IPC_CHANNELS.PEOPLE_LIST_IDENTITIES, { limit: 200 })
    expect(afterList.counts).toEqual({
      everyone: 16,
      people: 9,
      pets: 7,
      unnamed: 15,
      needsReview: 0
    })

    const photosAfter = await invoke<{
      datedPhotos: Array<{ observationId: string }>
      unknownDatePhotos: Array<{ observationId: string }>
    }>(IPC_CHANNELS.PEOPLE_GET_IDENTITY_PHOTOS, { identityId: obamaBefore.id })
    const obsIdsAfter = [...photosAfter.datedPhotos, ...photosAfter.unknownDatePhotos]
      .map((p) => p.observationId)
      .sort()
    expect(obsIdsAfter).toEqual(obsIdsBefore)

    // Verify original SHA-256 hashes remain untouched
    for (const [filePath, expectedSha] of sourceHashes.entries()) {
      expect(sha256File(filePath)).toBe(expectedSha)
    }
  })

  it('supports naming single-photo person, dog, cat, undo, restart persistence, rescanning, and full reindexing', async () => {
    await addSamplePhoto('person_single.jpg', { r: 210, g: 50, b: 50 })
    await addSamplePhoto('dog_single.jpg', { r: 50, g: 210, b: 50 })
    await addSamplePhoto('cat_single.jpg', { r: 50, g: 50, b: 210 })

    const analyzer = async (req: { readonly filePath: string }): Promise<WorkerAnalyzeResult> => {
      const name = req.filePath.split(/[/\\]/).pop()!
      if (name === 'person_single.jpg') {
        return {
          status: 'ok',
          executionProviderUsed: 'cpu',
          subjects: [
            {
              subjectKind: 'human_face',
              species: 'human',
              bbox: { x: 0.25, y: 0.25, w: 0.4, h: 0.4 },
              confidence: 0.95,
              qualityScore: 0.9,
              vector: makeBasisVector(1, 128)
            }
          ]
        }
      }
      if (name === 'dog_single.jpg') {
        return {
          status: 'ok',
          executionProviderUsed: 'cpu',
          subjects: [
            {
              subjectKind: 'pet',
              species: 'dog',
              bbox: { x: 0.2, y: 0.2, w: 0.5, h: 0.5 },
              confidence: 0.92,
              qualityScore: 0.88,
              vector: makeBasisVector(20, 384)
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
            bbox: { x: 0.2, y: 0.2, w: 0.5, h: 0.5 },
            confidence: 0.91,
            qualityScore: 0.87,
            vector: makeBasisVector(80, 384)
          }
        ]
      }
    }

    const { coordinator, invoke } = createIpcHarness(analyzer)
    await coordinator.start({ scopeMode: 'all' })
    await coordinator.waitForIdle()

    const initialList = await invoke<{
      items: Array<{ id: string; kind: string; species: string; photoCount: number }>
      counts: { everyone: number; people: number; pets: number; unnamed: number }
    }>(IPC_CHANNELS.PEOPLE_LIST_IDENTITIES, {})
    expect(initialList.counts).toEqual({
      everyone: 3,
      people: 1,
      pets: 2,
      unnamed: 3,
      needsReview: 0
    })

    const personId = initialList.items.find((i) => i.kind === 'person')!.id
    const dogId = initialList.items.find((i) => i.species === 'dog')!.id
    const catId = initialList.items.find((i) => i.species === 'cat')!.id

    // Name person, dog, cat (each with 1 photo)
    const namedPerson = await invoke<{ identity: { id: string; photoCount: number } }>(
      IPC_CHANNELS.PEOPLE_UPDATE_IDENTITY,
      { identityId: personId, displayName: 'Alice' }
    )
    const namedDog = await invoke<{ identity: { id: string; photoCount: number } }>(
      IPC_CHANNELS.PEOPLE_UPDATE_IDENTITY,
      { identityId: dogId, displayName: 'Dobby' }
    )
    const namedCat = await invoke<{ identity: { id: string; photoCount: number } }>(
      IPC_CHANNELS.PEOPLE_UPDATE_IDENTITY,
      { identityId: catId, displayName: 'Socks' }
    )

    expect(namedPerson.identity.photoCount).toBe(1)
    expect(namedDog.identity.photoCount).toBe(1)
    expect(namedCat.identity.photoCount).toBe(1)

    // Undo naming Socks -> Socks returns to unnamed cat with 1 photo, unnamed count becomes 1
    const undoRes = await invoke<{ undone: boolean }>(IPC_CHANNELS.PEOPLE_UNDO_ACTION)
    expect(undoRes.undone).toBe(true)

    const afterUndo = await invoke<{
      items: Array<{ id: string; isNamed: boolean; displayName: string | null; photoCount: number }>
      counts: { everyone: number; people: number; pets: number; unnamed: number }
    }>(IPC_CHANNELS.PEOPLE_LIST_IDENTITIES, {})
    expect(afterUndo.counts).toEqual({
      everyone: 3,
      people: 1,
      pets: 2,
      unnamed: 1,
      needsReview: 0
    })
    const catAfterUndo = afterUndo.items.find((i) => i.id === catId)!
    expect(catAfterUndo.isNamed).toBe(false)
    expect(catAfterUndo.displayName).toBeNull()
    expect(catAfterUndo.photoCount).toBe(1)

    // Re-name cat to Socks before restart/rescan/reindex
    await invoke(IPC_CHANNELS.PEOPLE_UPDATE_IDENTITY, { identityId: catId, displayName: 'Socks' })

    // Rescan unchanged photographs
    const files = catalog.queryFileLocations({ limit: 50 }).items
    catalog.persistDiscoveryBatch(
      photosDir,
      files.map((f) => ({
        originalPath: f.originalPath,
        fileName: f.fileName,
        extension: f.extension,
        category: 'photo' as const,
        byteSize: f.byteSize,
        birthtimeMs: f.filesystemBirthtimeMs,
        mtimeMs: f.filesystemMtimeMs,
        discoveredAtMs: Date.now()
      }))
    )

    // Full reindex (scopeMode: 'all') must preserve named identities & their photos
    await coordinator.start({ scopeMode: 'all' })
    await coordinator.waitForIdle()

    // Restart persistence: close and reopen CatalogDatabase
    catalog.close()
    catalog = CatalogDatabase.open({ catalogPath: dbPath })
    const restarted = createIpcHarness(analyzer, catalog)
    const afterRestart = await restarted.invoke<{
      items: Array<{ id: string; displayName: string | null; photoCount: number; isNamed: boolean }>
      counts: { everyone: number; people: number; pets: number; unnamed: number }
    }>(IPC_CHANNELS.PEOPLE_LIST_IDENTITIES, {})

    expect(afterRestart.counts).toEqual({
      everyone: 3,
      people: 1,
      pets: 2,
      unnamed: 0,
      needsReview: 0
    })
    expect(afterRestart.items.find((i) => i.id === personId)?.displayName).toBe('Alice')
    expect(afterRestart.items.find((i) => i.id === personId)?.photoCount).toBe(1)
    expect(afterRestart.items.find((i) => i.id === dogId)?.displayName).toBe('Dobby')
    expect(afterRestart.items.find((i) => i.id === dogId)?.photoCount).toBe(1)
    expect(afterRestart.items.find((i) => i.id === catId)?.displayName).toBe('Socks')
    expect(afterRestart.items.find((i) => i.id === catId)?.photoCount).toBe(1)
  })

  it('keeps explicit recognition references trustworthy, preserves rejections, and supports correcting, merging, splitting, and duplicate names', async () => {
    await addSamplePhoto('alice_1.jpg', { r: 220, g: 40, b: 40 })
    await addSamplePhoto('alice_wrong.jpg', { r: 40, g: 220, b: 40 })
    await addSamplePhoto('bob_1.jpg', { r: 40, g: 40, b: 220 })

    const analyzer = async (req: { readonly filePath: string }): Promise<WorkerAnalyzeResult> => {
      const name = req.filePath.split(/[/\\]/).pop()!
      if (name === 'alice_1.jpg' || name === 'alice_new.jpg') {
        return {
          status: 'ok',
          executionProviderUsed: 'cpu',
          subjects: [
            {
              subjectKind: 'human_face',
              species: 'human',
              bbox: { x: 0.25, y: 0.2, w: 0.3, h: 0.35 },
              confidence: 0.96,
              qualityScore: 0.9,
              vector: makeBasisVector(5, 128)
            }
          ]
        }
      }
      if (name === 'alice_wrong.jpg') {
        // Similar enough to cluster initially with alice_1 (0.98 > 0.45)
        return {
          status: 'ok',
          executionProviderUsed: 'cpu',
          subjects: [
            {
              subjectKind: 'human_face',
              species: 'human',
              bbox: { x: 0.25, y: 0.2, w: 0.3, h: 0.35 },
              confidence: 0.95,
              qualityScore: 0.89,
              vector: makeBasisVector(5, 128, 0.05)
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
            bbox: { x: 0.25, y: 0.2, w: 0.3, h: 0.35 },
            confidence: 0.95,
            qualityScore: 0.89,
            vector: makeBasisVector(35, 128)
          }
        ]
      }
    }

    const { coordinator, invoke } = createIpcHarness(analyzer)
    await coordinator.start({ scopeMode: 'all' })
    await coordinator.waitForIdle()

    const list1 = await invoke<{
      items: Array<{ id: string; photoCount: number }>
    }>(IPC_CHANNELS.PEOPLE_LIST_IDENTITIES, {})
    const aliceId = list1.items.find((i) => i.photoCount === 2)!.id
    const bobId = list1.items.find((i) => i.photoCount === 1)!.id

    // Naming Alice and Bob promotes ONLY 1 safe representative anchor per newly named group
    // (leaving alice_wrong.jpg auto_matched so cluster outliers never silently become references).
    await invoke(IPC_CHANNELS.PEOPLE_UPDATE_IDENTITY, { identityId: aliceId, displayName: 'Alice' })
    await invoke(IPC_CHANNELS.PEOPLE_UPDATE_IDENTITY, { identityId: bobId, displayName: 'Bob' })
    const refsAfterNaming = catalog.getPeopleRepository().getConfirmedReferenceVectors()
    expect(refsAfterNaming).toHaveLength(2)
    expect(refsAfterNaming.filter((r) => r.identityId === aliceId)).toHaveLength(1)
    expect(refsAfterNaming.filter((r) => r.identityId === bobId)).toHaveLength(1)

    // Add new photo alice_new.jpg -> matches Alice immediately after naming via the single anchor!
    await addSamplePhoto('alice_new.jpg', { r: 230, g: 30, b: 30 })
    await coordinator.start({ scopeMode: 'incremental' })
    await coordinator.waitForIdle()

    const alicePhotosAfterNaming = await invoke<{
      datedPhotos: Array<{
        fileName: string
        observationId: string
        fileLocationId: number
        assignmentState: string
      }>
      unknownDatePhotos: Array<{
        fileName: string
        observationId: string
        fileLocationId: number
        assignmentState: string
      }>
    }>(IPC_CHANNELS.PEOPLE_GET_IDENTITY_PHOTOS, { identityId: aliceId })
    const aliceAllAfterNaming = [
      ...alicePhotosAfterNaming.datedPhotos,
      ...alicePhotosAfterNaming.unknownDatePhotos
    ]
    expect(aliceAllAfterNaming.some((p) => p.fileName === 'alice_new.jpg')).toBe(true)

    const alice1Obs = aliceAllAfterNaming.find((p) => p.fileName === 'alice_1.jpg')!
    const aliceWrongObs = aliceAllAfterNaming.find((p) => p.fileName === 'alice_wrong.jpg')!
    expect(alice1Obs.assignmentState).toBe('confirmed')
    expect(aliceWrongObs.assignmentState).toBe('auto_matched')

    // Re-confirming alice_1.jpg is idempotent (still 1 confirmed ref for Alice, 2 total)
    await invoke(IPC_CHANNELS.PEOPLE_ASSIGN_OBSERVATION, {
      observationId: alice1Obs.observationId,
      action: 'confirm',
      identityId: aliceId
    })
    expect(catalog.getPeopleRepository().getConfirmedReferenceVectors()).toHaveLength(2)

    // Reject alice_wrong.jpg from Alice -> survives recomputation AND reindexing,
    // and clears preferred_observation_id if it had been the preferred portrait.
    await invoke(IPC_CHANNELS.PEOPLE_UPDATE_IDENTITY, {
      identityId: aliceId,
      preferredObservationId: aliceWrongObs.observationId
    })
    await invoke(IPC_CHANNELS.PEOPLE_ASSIGN_OBSERVATION, {
      observationId: aliceWrongObs.observationId,
      action: 'reject',
      identityId: aliceId
    })
    const aliceAfterReject = await invoke<{
      identity: { preferredObservationId: string | null; preferredFileLocationId: number | null }
    }>(IPC_CHANNELS.PEOPLE_GET_IDENTITY_DETAIL, { identityId: aliceId })
    expect(aliceAfterReject.identity.preferredObservationId).toBeNull()
    expect(aliceAfterReject.identity.preferredFileLocationId).not.toBe(aliceWrongObs.fileLocationId)
    coordinator.recomputeSuggestions()
    await coordinator.start({ scopeMode: 'all' })
    await coordinator.waitForIdle()

    const wrongObsState = catalog
      .getPeopleRepository()
      .getObservationById(aliceWrongObs.observationId)!
    expect(wrongObsState.identityId).not.toBe(aliceId)
    expect(wrongObsState.suggestedIdentityId).not.toBe(aliceId)
    expect(
      catalog.getPeopleRepository().getRejectedIdentityIds(aliceWrongObs.observationId)
    ).toContain(aliceId)

    // Split alice_wrong.jpg into a separate named group (also named "Alice" -> duplicate names allowed)
    const splitRes = await invoke<{
      success: boolean
      identity: { id: string; photoCount: number }
    }>(IPC_CHANNELS.PEOPLE_SPLIT_OBSERVATIONS, {
      observationIds: [aliceWrongObs.observationId],
      kind: 'person',
      species: 'human',
      displayName: 'Alice'
    })
    expect(splitRes.success).toBe(true)
    expect(splitRes.identity.photoCount).toBe(1)

    // Undo split -> restores previous state cleanly
    const undoSplit = await invoke<{ undone: boolean }>(IPC_CHANNELS.PEOPLE_UNDO_ACTION)
    expect(undoSplit.undone).toBe(true)

    // Reassign alice_wrong.jpg to Bob, then merge Bob into Alice and undo
    await invoke(IPC_CHANNELS.PEOPLE_ASSIGN_OBSERVATION, {
      observationId: aliceWrongObs.observationId,
      action: 'reassign',
      identityId: bobId
    })
    const bobDetail = await invoke<{ identity: { photoCount: number } }>(
      IPC_CHANNELS.PEOPLE_GET_IDENTITY_DETAIL,
      { identityId: bobId }
    )
    expect(bobDetail.identity.photoCount).toBe(2)

    const merged = await invoke<{ success: boolean; identity: { id: string; photoCount: number } }>(
      IPC_CHANNELS.PEOPLE_MERGE_IDENTITIES,
      { sourceIdentityId: bobId, targetIdentityId: aliceId }
    )
    expect(merged.success).toBe(true)
    expect(merged.identity.photoCount).toBe(4)

    const undoMerge = await invoke<{ undone: boolean }>(IPC_CHANNELS.PEOPLE_UNDO_ACTION)
    expect(undoMerge.undone).toBe(true)
    const bobAfterUndo = await invoke<{ identity: { photoCount: number } }>(
      IPC_CHANNELS.PEOPLE_GET_IDENTITY_DETAIL,
      { identityId: bobId }
    )
    expect(bobAfterUndo.identity.photoCount).toBe(2)
  })

  it('prevents background recognition job loop from detaching photos when user names an identity mid-job', async () => {
    for (let i = 0; i < 4; i++) {
      await addSamplePhoto(`obama_${i}.jpg`, { r: 90 + i, g: 110, b: 130 })
    }
    for (let i = 0; i < 14; i++) {
      await addSamplePhoto(`other_${i}.jpg`, { r: 20 + i, g: 40, b: 60 })
    }

    let resolveGate!: () => void
    const gatePromise = new Promise<void>((resolve) => {
      resolveGate = resolve
    })
    let processedCount = 0

    const analyzer = async (req: { readonly filePath: string }): Promise<WorkerAnalyzeResult> => {
      const name = req.filePath.split(/[/\\]/).pop()!
      processedCount++
      // Pause mid-job after 12 items (after first clustering pass has created the 4-photo Obama group)
      if (processedCount === 13) {
        await gatePromise
      }
      if (name.startsWith('obama_')) {
        return {
          status: 'ok',
          executionProviderUsed: 'cpu',
          subjects: [
            {
              subjectKind: 'human_face',
              species: 'human',
              bbox: { x: 0.3, y: 0.2, w: 0.35, h: 0.4 },
              confidence: 0.96,
              qualityScore: 0.9,
              vector: makeBasisVector(0, 128)
            }
          ]
        }
      }
      const idx = Number(name.replace('other_', '').replace('.jpg', ''))
      return {
        status: 'ok',
        executionProviderUsed: 'cpu',
        subjects: [
          {
            subjectKind: 'human_face',
            species: 'human',
            bbox: { x: 0.25, y: 0.2, w: 0.3, h: 0.35 },
            confidence: 0.94,
            qualityScore: 0.85,
            vector: makeBasisVector(10 + idx * 3, 128)
          }
        ]
      }
    }

    const { coordinator, invoke } = createIpcHarness(analyzer, catalog, 4)
    await coordinator.start({ scopeMode: 'all' })

    // Wait until the first clustering pass (at 12 processed photos) creates the 4-photo group
    const deadline = Date.now() + 10_000
    let obamaId: string | null = null
    while (Date.now() < deadline) {
      const list = await invoke<{ items: Array<{ id: string; photoCount: number }> }>(
        IPC_CHANNELS.PEOPLE_LIST_IDENTITIES,
        {}
      )
      const four = list.items.find((i) => i.photoCount === 4)
      if (four && processedCount >= 13) {
        obamaId = four.id
        break
      }
      await new Promise((r) => setTimeout(r, 20))
    }
    expect(obamaId).toBeTruthy()

    // User names the 4-photo group while background job is mid-run
    const named = await invoke<{
      identity: { id: string; photoCount: number; displayName: string }
    }>(IPC_CHANNELS.PEOPLE_UPDATE_IDENTITY, { identityId: obamaId!, displayName: 'Barack Obama' })
    expect(named.identity.photoCount).toBe(4)

    // Let background job finish and run final recalculateMatchesAndClusters
    resolveGate()
    await coordinator.waitForIdle()

    const afterJob = await invoke<{
      identity: { id: string; displayName: string | null; photoCount: number; isNamed: boolean }
    }>(IPC_CHANNELS.PEOPLE_GET_IDENTITY_DETAIL, { identityId: obamaId! })

    expect(afterJob.identity.isNamed).toBe(true)
    expect(afterJob.identity.displayName).toBe('Barack Obama')
    expect(afterJob.identity.photoCount).toBe(4)
  })
})
