// @vitest-environment node
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { PhotoSearchCoordinator } from '../../src/main/services/search/photo-search-coordinator'
import { MetadataAwarePhotoSearchRequestSchema } from '../../src/shared/validation/ipc-schemas'
import { CatalogDatabase } from '../../src/main/services/catalog/database'
import { recalculateMatchesAndClusters } from '../../src/main/services/people/clustering'

function makeBasisVector(
  index: number,
  dim: number,
  bleedIndex?: number,
  bleedWeight = 0
): Float32Array {
  const vec = new Float32Array(dim)
  vec[index] = 1
  if (bleedIndex !== undefined && bleedWeight > 0) {
    vec[bleedIndex] = bleedWeight
  }
  let sumSq = 0
  for (let i = 0; i < dim; i++) sumSq += vec[i]! * vec[i]!
  const norm = Math.sqrt(sumSq) || 1
  for (let i = 0; i < dim; i++) vec[i] = vec[i]! / norm
  return vec
}

let tmpRoot = ''
let photosDir = ''
let dbPath = ''
let catalog: CatalogDatabase
let seq = 0

function seedObservation(params: {
  fileName: string
  subjectKind: 'human_face' | 'pet'
  species: string
  vector: Float32Array
  qualityScore: number
  confidence: number
  captureCalendarDate?: string | null
}): { obsId: string; fileLocationId: number } {
  seq++
  const filePath = join(photosDir, params.fileName)
  const content = Buffer.from(`fixture-photo-${seq}-${params.fileName}`)
  writeFileSync(filePath, content)
  const st = statSync(filePath)
  const sha = createHash('sha256').update(content).digest('hex')
  const now = Date.now()

  catalog.persistDiscoveryBatch(photosDir, [
    {
      originalPath: filePath,
      fileName: params.fileName,
      extension: '.jpg',
      category: 'photo',
      byteSize: content.length,
      birthtimeMs: st.birthtimeMs,
      mtimeMs: st.mtimeMs,
      discoveredAtMs: now
    }
  ])
  catalog.recordHashObservation({
    originalPath: filePath,
    sha256: sha,
    observedByteSize: content.length,
    observedMtimeMs: st.mtimeMs,
    hashedAtMs: now
  })

  const rawDb = new DatabaseSync(dbPath)
  let locId: number
  let discId: number
  try {
    const locRow = rawDb
      .prepare('SELECT id FROM file_locations WHERE original_path = ?;')
      .get(filePath) as { id: number }
    const discRow = rawDb
      .prepare('SELECT id FROM discovery_observations WHERE file_location_id = ? LIMIT 1;')
      .get(locRow.id) as { id: number }
    locId = Number(locRow.id)
    discId = Number(discRow.id)

    if (params.captureCalendarDate) {
      rawDb
        .prepare(
          `INSERT INTO photo_technical_metadata (
             file_location_id, discovery_observation_id, parser_recipe_version,
             extraction_status, content_sha256, content_revision, recorded_extension,
             capture_calendar_date, created_at_ms, is_current
           ) VALUES (?, ?, 'v1', 'extracted', ?, ?, '.jpg', ?, ?, 1);`
        )
        .run(locId, discId, sha, `rev-${seq}`, params.captureCalendarDate, now)
    }
  } finally {
    rawDb.close()
  }

  const repo = catalog.getPeopleRepository()
  const modelId = params.subjectKind === 'human_face' ? 'insightface-arcface' : 'dinov2-small'
  const ids = repo.saveAutoObservationsForPhoto({
    fileLocationId: locId,
    discoveryObservationId: discId,
    contentSha256: sha,
    contentRevision: `rev-${seq}`,
    humanModelVersion: params.subjectKind === 'human_face' ? '1' : null,
    petModelVersion: params.subjectKind === 'pet' ? '1' : null,
    status: 'analyzed',
    observations: [
      {
        fileLocationId: locId,
        discoveryObservationId: discId,
        contentSha256: sha,
        contentRevision: `rev-${seq}`,
        subjectKind: params.subjectKind,
        species: params.species,
        bbox: { x: 0.2, y: 0.2, w: 0.4, h: 0.4 },
        detectorModelId: 'yolo-test',
        detectorVersion: '1',
        detectionConfidence: params.confidence,
        qualityScore: params.qualityScore,
        embedding: {
          modelId,
          modelCommit: 'test-commit',
          modelManifestSha256: 'a'.repeat(64),
          preprocessingVersion: '1',
          vector: params.vector
        }
      }
    ]
  })
  return { obsId: ids[0]!, fileLocationId: locId }
}

beforeEach(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), 'pv-people-learn-'))
  photosDir = join(tmpRoot, 'photos')
  mkdirSync(photosDir, { recursive: true })
  dbPath = join(tmpRoot, 'catalog.db')
  catalog = CatalogDatabase.open({ catalogPath: dbPath })
  seq = 0
})

afterEach(() => {
  if (!catalog.isClosed()) {
    catalog.close()
  }
  rmSync(tmpRoot, { recursive: true, force: true })
})

describe('People & Pets naming -> safe single-anchor recognition learning', () => {
  it('filters ages by calendar date, orders before paging, and excludes other detected dogs', async () => {
    const repo = catalog.getPeopleRepository()
    const dog = repo.createIdentity({
      kind: 'pet',
      species: 'dog',
      displayName: 'Dobby',
      birthday: { precision: 'exact', isoDate: '2020-02-29' },
      relationships: [{ label: 'my dog' }]
    })
    const other = repo.createIdentity({ kind: 'pet', species: 'dog', displayName: 'Molly' })
    const search = new PhotoSearchCoordinator({
      catalog,
      semanticModelManager: null,
      unifiedSearchCoordinator: null
    })
    const run = (queryText: string, limit = 30, offset = 0) =>
      search.search(MetadataAwarePhotoSearchRequestSchema.parse({ queryText, limit, offset }))
    const dates = ['2021-02-28', '2020-08-29', '2020-02-29', null, '2020-02-28']
    for (const [idx, captureCalendarDate] of dates.entries()) {
      const photo = seedObservation({
        fileName: idx + '.jpg',
        subjectKind: 'pet',
        species: 'dog',
        vector: makeBasisVector(idx, 128),
        qualityScore: 0.9,
        confidence: 0.99,
        captureCalendarDate
      })
      repo.assignObservation({ observationId: photo.obsId, action: 'confirm', identityId: dog.id })
      if (idx === 1)
        repo.createManualObservation({
          fileLocationId: photo.fileLocationId,
          subjectKind: 'pet',
          species: 'dog',
          bbox: { x: 0.7, y: 0.2, w: 0.2, h: 0.2 },
          identityId: other.id
        })
    }
    const names = async (q: string, limit = 30, offset = 0) =>
      (await run(q, limit, offset)).items.map((item) => item.photo.fileName)
    expect(await names('Show me Dobby as a puppy')).toEqual(['1.jpg', '2.jpg'])
    expect(await names('Dobby between six months and one year old')).toEqual(['1.jpg'])
    expect(await names('Dobby 6 months to 1 year')).toEqual(['1.jpg'])
    expect(await names('Dobby without other dogs')).toEqual(['0.jpg', '2.jpg', '3.jpg', '4.jpg'])
    expect(await names('Dobby and Molly together')).toEqual(['1.jpg'])
    expect(await names('Dobby from earliest to latest', 2, 1)).toEqual(['2.jpg', '1.jpg'])
    expect(await names('Photos of my dog latest to earliest')).toEqual([
      '0.jpg',
      '1.jpg',
      '2.jpg',
      '4.jpg',
      '3.jpg'
    ])
    expect((await run('Molly as a puppy')).interpretedFilters.subjectNotice).toMatch(/birthday/i)
    repo.createIdentity({ kind: 'person', displayName: 'Other', aliases: ['Dobby'] })
    const ambRes = await run('Dobby')
    expect(ambRes.mode).toBe('needs_clarification')
    expect(ambRes.clarification?.kind).toBe('disambiguate_subjects')
    expect(ambRes.clarification?.subjectGroups?.[0]?.candidates).toHaveLength(2)
    expect(ambRes.interpretedFilters.subjectNotice).toMatch(/choose who you mean/i)
    expect(await names('Dobby')).toEqual([])
  })

  it('reports recognition coverage warnings honestly without leaking them into blocked prompts', async () => {
    const repo = catalog.getPeopleRepository()
    const dobby = repo.createIdentity({
      kind: 'pet',
      species: 'dog',
      displayName: 'Dobby',
      birthday: { precision: 'year', year: 2020 }
    })
    const search = new PhotoSearchCoordinator({
      catalog,
      semanticModelManager: null,
      unifiedSearchCoordinator: null
    })
    const run = (queryText: string) =>
      search.search(MetadataAwarePhotoSearchRequestSchema.parse({ queryText, limit: 30 }))

    // Add 2 photos, then mark both unanalyzed to simulate 0% recognition coverage
    const p1 = seedObservation({
      fileName: 'cov1.jpg',
      subjectKind: 'pet',
      species: 'dog',
      vector: makeBasisVector(0, 128),
      qualityScore: 0.9,
      confidence: 0.95
    })
    const p2 = seedObservation({
      fileName: 'cov2.jpg',
      subjectKind: 'pet',
      species: 'dog',
      vector: makeBasisVector(1, 128),
      qualityScore: 0.9,
      confidence: 0.95
    })
    repo.assignObservation({ observationId: p1.obsId, action: 'confirm', identityId: dobby.id })

    // 100% analyzed -> no coverage warning
    expect((await run('Dobby')).interpretedFilters.subjectNotice).toBeUndefined()

    // Drop coverage for p2 -> 1 photo still needs recognition
    const rawDb = new DatabaseSync(dbPath)
    try {
      rawDb
        .prepare('DELETE FROM identity_photo_coverage WHERE file_location_id = ?;')
        .run(p2.fileLocationId)
    } finally {
      rawDb.close()
    }
    const partialRes = await run('Dobby')
    expect(partialRes.items.map((i) => i.photo.fileName)).toEqual(['cov1.jpg'])
    expect(partialRes.interpretedFilters.subjectNotice).toMatch(/1 photo still needs/i)

    // Blocked prompt (approximate birthday cannot run age filter) should NOT append coverage warning
    const blockedRes = await run('Dobby as a puppy')
    expect(blockedRes.items).toEqual([])
    expect(blockedRes.interpretedFilters.subjectNotice).toMatch(/exact birthday/i)
    expect(blockedRes.interpretedFilters.subjectNotice).not.toMatch(/still needs/i)

    // Drop coverage for p1 too -> 0 analyzed
    const rawDb2 = new DatabaseSync(dbPath)
    try {
      rawDb2.prepare('DELETE FROM identity_photo_coverage;').run()
    } finally {
      rawDb2.close()
    }
    const zeroRes = await run('Show me photos of Dobby')
    expect(zeroRes.interpretedFilters.subjectNotice).toMatch(/has not scanned your photos yet/i)
  })

  it('checks recognition coverage per required modality and rejects impossible calendar birthdays', async () => {
    const repo = catalog.getPeopleRepository()
    const dobby = repo.createIdentity({
      kind: 'pet',
      species: 'dog',
      displayName: 'Dobby',
      birthday: { precision: 'exact', isoDate: '2020-02-29' }
    })
    const maya = repo.createIdentity({
      kind: 'person',
      displayName: 'Maya'
    })
    const search = new PhotoSearchCoordinator({
      catalog,
      semanticModelManager: null,
      unifiedSearchCoordinator: null
    })
    const run = (queryText: string) =>
      search.search(MetadataAwarePhotoSearchRequestSchema.parse({ queryText, limit: 30 }))

    // Photo analyzed ONLY for human_face (pet_model_version IS NULL)
    const humanOnly = seedObservation({
      fileName: 'human_only.jpg',
      subjectKind: 'human_face',
      species: 'human',
      vector: makeBasisVector(0, 128),
      qualityScore: 0.9,
      confidence: 0.95,
      captureCalendarDate: '2020-08-01'
    })
    repo.assignObservation({
      observationId: humanOnly.obsId,
      action: 'confirm',
      identityId: maya.id
    })
    repo.createManualObservation({
      fileLocationId: humanOnly.fileLocationId,
      subjectKind: 'pet',
      species: 'dog',
      bbox: { x: 0.6, y: 0.2, w: 0.2, h: 0.2 },
      identityId: dobby.id
    })

    // Human search sees 100% human coverage -> no coverage warning
    expect((await run('Maya')).interpretedFilters.subjectNotice).toBeUndefined()
    // Pet search / dog exclusion must warn because pet_model_version is NULL
    expect((await run('Dobby')).interpretedFilters.subjectNotice).toMatch(
      /has not scanned your photos yet/i
    )
    expect((await run('Dobby without other dogs')).interpretedFilters.subjectNotice).toMatch(
      /has not scanned your photos yet/i
    )

    // Add a photo analyzed ONLY for pet (human_model_version IS NULL)
    const petOnly = seedObservation({
      fileName: 'pet_only.jpg',
      subjectKind: 'pet',
      species: 'dog',
      vector: makeBasisVector(1, 128),
      qualityScore: 0.9,
      confidence: 0.95,
      captureCalendarDate: '2020-08-02'
    })
    repo.assignObservation({
      observationId: petOnly.obsId,
      action: 'confirm',
      identityId: dobby.id
    })

    // Human search misses petOnly (1 photo); pet search misses humanOnly (1 photo)
    expect((await run('Maya')).interpretedFilters.subjectNotice).toMatch(/1 photo still needs/i)
    expect((await run('Dobby')).interpretedFilters.subjectNotice).toMatch(/1 photo still needs/i)

    // Mark both photos as covered for both modalities -> no warning for either or combined
    const rawDb = new DatabaseSync(dbPath)
    try {
      rawDb
        .prepare(
          "UPDATE identity_photo_coverage SET human_model_version = '1', pet_model_version = '1';"
        )
        .run()
      // Corrupt birthday directly to impossible non-leap date 2021-02-29
      rawDb
        .prepare("UPDATE identities SET birth_date_iso = '2021-02-29' WHERE id = ?;")
        .run(dobby.id)
    } finally {
      rawDb.close()
    }

    expect((await run('Maya')).interpretedFilters.subjectNotice).toBeUndefined()
    expect((await run('Dobby')).interpretedFilters.subjectNotice).toBeUndefined()
    expect((await run('Maya and Dobby together')).interpretedFilters.subjectNotice).toBeUndefined()

    const badBdayRes = await run('Dobby as a puppy')
    expect(badBdayRes.items).toEqual([])
    expect(badBdayRes.interpretedFilters.subjectNotice).toMatch(/exact birthday/i)
  })

  it('normalizes species in excludeOtherDogs, supports flexible modifier orders, and enforces exact ISO dates', async () => {
    const repo = catalog.getPeopleRepository()
    const dobby = repo.createIdentity({
      kind: 'pet',
      species: 'dog',
      displayName: 'Dobby',
      birthday: { precision: 'exact', isoDate: '2020-02-29' }
    })
    const pumpkin = repo.createIdentity({
      kind: 'pet',
      species: 'rabbit',
      displayName: 'Pumpkin'
    })
    const charlotte = repo.createIdentity({
      kind: 'pet',
      species: 'dog',
      displayName: 'Charlotte'
    })
    const search = new PhotoSearchCoordinator({
      catalog,
      semanticModelManager: null,
      unifiedSearchCoordinator: null
    })
    const run = (queryText: string) =>
      search.search(MetadataAwarePhotoSearchRequestSchema.parse({ queryText, limit: 30 }))
    const names = async (q: string) => (await run(q)).items.map((i) => i.photo.fileName)

    // p0: Dobby + confirmed rabbit misdetected as 'dog' -> MUST be kept in "without other dogs"
    const p0 = seedObservation({
      fileName: 'dobby_with_rabbit.jpg',
      subjectKind: 'pet',
      species: 'dog',
      vector: makeBasisVector(1, 128),
      qualityScore: 0.9,
      confidence: 0.99,
      captureCalendarDate: '2020-06-15'
    })
    repo.assignObservation({ observationId: p0.obsId, action: 'confirm', identityId: dobby.id })
    repo.createManualObservation({
      fileLocationId: p0.fileLocationId,
      subjectKind: 'pet',
      species: 'dog',
      bbox: { x: 0.6, y: 0.2, w: 0.2, h: 0.2 },
      identityId: pumpkin.id
    })

    // p1: Dobby + confirmed dog misdetected as 'cat' -> MUST be excluded in "without other dogs"
    const p1 = seedObservation({
      fileName: 'dobby_with_misdetected_dog.jpg',
      subjectKind: 'pet',
      species: 'dog',
      vector: makeBasisVector(2, 128),
      qualityScore: 0.9,
      confidence: 0.99,
      captureCalendarDate: '2021-06-15'
    })
    repo.assignObservation({ observationId: p1.obsId, action: 'confirm', identityId: dobby.id })
    repo.createManualObservation({
      fileLocationId: p1.fileLocationId,
      subjectKind: 'pet',
      species: 'cat',
      bbox: { x: 0.6, y: 0.2, w: 0.2, h: 0.2 },
      identityId: charlotte.id
    })

    // p2: Dobby + unknown/unnamed dog -> MUST be excluded in "without other dogs"
    const p2 = seedObservation({
      fileName: 'dobby_with_unknown_dog.jpg',
      subjectKind: 'pet',
      species: 'dog',
      vector: makeBasisVector(3, 128),
      qualityScore: 0.9,
      confidence: 0.99,
      captureCalendarDate: '2024-02-29'
    })
    repo.assignObservation({ observationId: p2.obsId, action: 'confirm', identityId: dobby.id })
    repo.createManualObservation({
      fileLocationId: p2.fileLocationId,
      subjectKind: 'pet',
      species: 'dog',
      bbox: { x: 0.6, y: 0.2, w: 0.2, h: 0.2 }
    })

    // p3: Dobby with unreliable_exif user annotation -> excluded from age filter and sorted last
    const p3 = seedObservation({
      fileName: 'dobby_unreliable.jpg',
      subjectKind: 'pet',
      species: 'dog',
      vector: makeBasisVector(4, 128),
      qualityScore: 0.9,
      confidence: 0.99,
      captureCalendarDate: '2020-05-01'
    })
    repo.assignObservation({ observationId: p3.obsId, action: 'confirm', identityId: dobby.id })
    repo.setPhotoUserDateAnnotation({
      fileLocationId: p3.fileLocationId,
      datePrecision: 'unreliable_exif',
      dateFrom: null,
      dateTo: null,
      displayLabel: null,
      note: 'Camera clock wrong'
    })

    // p4: Dobby with partial year-only capture date -> MUST NOT match age filter
    const p4 = seedObservation({
      fileName: 'dobby_year_only.jpg',
      subjectKind: 'pet',
      species: 'dog',
      vector: makeBasisVector(5, 128),
      qualityScore: 0.9,
      confidence: 0.99,
      captureCalendarDate: '2021'
    })
    repo.assignObservation({ observationId: p4.obsId, action: 'confirm', identityId: dobby.id })

    // p5: Dobby at 15 months (2021-05-29) for extended word "eighteen months"
    const p5 = seedObservation({
      fileName: 'dobby_15m.jpg',
      subjectKind: 'pet',
      species: 'dog',
      vector: makeBasisVector(6, 128),
      qualityScore: 0.9,
      confidence: 0.99,
      captureCalendarDate: '2021-05-29'
    })
    repo.assignObservation({ observationId: p5.obsId, action: 'confirm', identityId: dobby.id })

    // Species normalization in excludeOtherDogs
    expect(await names('Dobby without other dogs')).toEqual([
      'dobby_with_rabbit.jpg',
      'dobby_unreliable.jpg',
      'dobby_year_only.jpg',
      'dobby_15m.jpg'
    ])

    // Flexible modifier ordering
    expect(await names('Dobby without other dogs as a puppy')).toEqual(['dobby_with_rabbit.jpg'])
    expect(await names('Dobby from earliest to latest without other dogs')).toEqual([
      'dobby_with_rabbit.jpg',
      'dobby_year_only.jpg',
      'dobby_15m.jpg',
      'dobby_unreliable.jpg'
    ])

    // Extended number word ("eighteen months") and excluding partial/unreliable dates
    expect(await names('Dobby between twelve months and eighteen months old')).toEqual([
      'dobby_with_misdetected_dog.jpg',
      'dobby_15m.jpg'
    ])

    // Leap-day 4th birthday (2020-02-29 + 48m = 2024-02-29)
    expect(await names('Dobby between 4 years and 5 years old')).toEqual([
      'dobby_with_unknown_dog.jpg'
    ])

    // Non-dog puppy refusal & reversed range refusal
    expect((await run('Pumpkin as a puppy')).interpretedFilters.subjectNotice).toMatch(/dog/i)
    expect((await run('Dobby 2 years to 6 months')).interpretedFilters.subjectNotice).toMatch(
      /younger/i
    )
  })

  it('names unnamed dog group Dobby, persists across DB reopen, recognizes unseen Dobby, and rejects lookalike contamination', async () => {
    const dobby1 = seedObservation({
      fileName: 'dobby_1.jpg',
      subjectKind: 'pet',
      species: 'dog',
      vector: makeBasisVector(10, 128),
      qualityScore: 0.95,
      confidence: 0.97
    })
    const dobby2 = seedObservation({
      fileName: 'dobby_2.jpg',
      subjectKind: 'pet',
      species: 'dog',
      vector: makeBasisVector(10, 128, 11, 0.2),
      qualityScore: 0.85,
      confidence: 0.91
    })

    const repo1 = catalog.getPeopleRepository()
    recalculateMatchesAndClusters(repo1, { subjectKind: 'pet' })

    const unnamedPets = repo1.listIdentities({ filter: 'pets' }).items
    expect(unnamedPets).toHaveLength(1)
    expect(unnamedPets[0]!.isNamed).toBe(false)
    expect(unnamedPets[0]!.photoCount).toBe(2)
    expect(unnamedPets[0]!.confirmedCount).toBe(0)

    const dobbyId = unnamedPets[0]!.id
    const named = repo1.updateIdentity({ identityId: dobbyId, displayName: 'Dobby' })
    expect(named.isNamed).toBe(true)
    expect(named.displayName).toBe('Dobby')
    // Only ONE safe representative anchor is promoted (dobby_1.jpg); dobby_2.jpg stays auto_matched
    expect(named.confirmedCount).toBe(1)
    expect(repo1.getObservationById(dobby1.obsId)!.assignmentState).toBe('confirmed')
    expect(repo1.getObservationById(dobby2.obsId)!.assignmentState).toBe('auto_matched')
    expect(repo1.getConfirmedReferenceVectors({ subjectKind: 'pet' })).toHaveLength(1)

    const ids = repo1.resolvePhotoSubjects('Show me photos of DOBBY')
    expect(ids).toEqual([dobbyId])
    expect(repo1.resolvePhotoSubjects('Dob')).toEqual([])
    expect(repo1.resolvePhotoSubjects('Dobby and missing together')).toEqual([])
    expect(catalog.queryFileLocations({ subjectIds: ids, offset: 0, limit: 1 }).totalCount).toBe(2)
    expect(
      catalog.queryFileLocations({ subjectIds: [dobbyId, 'missing'], offset: 0, limit: 1 })
        .totalCount
    ).toBe(0)

    const molly = repo1.createIdentity({
      kind: 'pet',
      species: 'dog',
      displayName: 'Molly',
      aliases: ['Molls']
    })
    expect(repo1.resolvePhotoSubjects('Dobby and Molls together')).toEqual([dobbyId, molly.id])
    const search = new PhotoSearchCoordinator({
      catalog,
      semanticModelManager: null,
      unifiedSearchCoordinator: null
    })
    const result = await search.search(
      MetadataAwarePhotoSearchRequestSchema.parse({ queryText: 'Photos of Dobby', limit: 1 })
    )
    expect(result).toMatchObject({
      mode: 'metadata_only',
      totalMatched: 2,
      hasMore: true,
      visualModelRequired: false
    })
    repo1.createIdentity({ kind: 'person', displayName: 'Other', aliases: ['Molls'] })
    expect(repo1.resolvePhotoSubjects('Molls')).toEqual([])

    // Close and reopen the catalog database to simulate app restart
    catalog.close()
    catalog = CatalogDatabase.open({ catalogPath: dbPath })
    const repo2 = catalog.getPeopleRepository()

    // Add unseen photo of Dobby + a distinct lookalike dog photo
    const dobbyNew = seedObservation({
      fileName: 'dobby_unseen.jpg',
      subjectKind: 'pet',
      species: 'dog',
      vector: makeBasisVector(10, 128, 12, 0.08),
      qualityScore: 0.9,
      confidence: 0.94
    })
    const lookalikeDog = seedObservation({
      fileName: 'lookalike_dog.jpg',
      subjectKind: 'pet',
      species: 'dog',
      vector: makeBasisVector(42, 128),
      qualityScore: 0.92,
      confidence: 0.95
    })

    recalculateMatchesAndClusters(repo2, { subjectKind: 'pet' })

    const newObs = repo2.getObservationById(dobbyNew.obsId)!
    const lookalikeObs = repo2.getObservationById(lookalikeDog.obsId)!
    expect(newObs.identityId === dobbyId || newObs.suggestedIdentityId === dobbyId).toBe(true)
    expect(lookalikeObs.identityId).not.toBe(dobbyId)
    expect(lookalikeObs.suggestedIdentityId).not.toBe(dobbyId)
  })

  it('names unnamed human group, learns after restart, and reverts cleanly on undo', () => {
    const maya1 = seedObservation({
      fileName: 'maya_1.jpg',
      subjectKind: 'human_face',
      species: 'human',
      vector: makeBasisVector(20, 128),
      qualityScore: 0.94,
      confidence: 0.98
    })
    const maya2 = seedObservation({
      fileName: 'maya_2.jpg',
      subjectKind: 'human_face',
      species: 'human',
      vector: makeBasisVector(20, 128, 21, 0.15),
      qualityScore: 0.84,
      confidence: 0.92
    })

    const repo = catalog.getPeopleRepository()
    recalculateMatchesAndClusters(repo, { subjectKind: 'human_face' })

    const unnamed = repo.listIdentities({ filter: 'people' }).items[0]!
    const mayaId = unnamed.id
    const named = repo.updateIdentity({ identityId: mayaId, displayName: 'Maya' })
    expect(named.confirmedCount).toBe(1)
    expect(repo.getObservationById(maya1.obsId)!.assignmentState).toBe('confirmed')
    expect(repo.getObservationById(maya2.obsId)!.assignmentState).toBe('auto_matched')

    // Undo naming cleanly reverts the single seeded reference
    const undone = repo.undoLastAction()
    expect(undone.undone).toBe(true)
    const afterUndo = repo.getIdentityDetail(mayaId)!
    expect(afterUndo.isNamed).toBe(false)
    expect(afterUndo.confirmedCount).toBe(0)
    expect(repo.getObservationById(maya1.obsId)!.assignmentState).toBe('auto_matched')

    // Name again, reopen DB, add unseen Maya + different person
    repo.updateIdentity({ identityId: mayaId, displayName: 'Maya' })
    catalog.close()
    catalog = CatalogDatabase.open({ catalogPath: dbPath })
    const repo2 = catalog.getPeopleRepository()

    const mayaNew = seedObservation({
      fileName: 'maya_unseen.jpg',
      subjectKind: 'human_face',
      species: 'human',
      vector: makeBasisVector(20, 128, 22, 0.05),
      qualityScore: 0.91,
      confidence: 0.95
    })
    const stranger = seedObservation({
      fileName: 'stranger.jpg',
      subjectKind: 'human_face',
      species: 'human',
      vector: makeBasisVector(60, 128),
      qualityScore: 0.93,
      confidence: 0.96
    })

    recalculateMatchesAndClusters(repo2, { subjectKind: 'human_face' })
    const mayaNewObs = repo2.getObservationById(mayaNew.obsId)!
    const strangerObs = repo2.getObservationById(stranger.obsId)!
    expect(mayaNewObs.identityId === mayaId || mayaNewObs.suggestedIdentityId === mayaId).toBe(true)
    expect(strangerObs.identityId).not.toBe(mayaId)
  })

  it('flags reliably-dated auto_matched observations on birthday change while preserving confirmed and undated photos', () => {
    const confirmedObs = seedObservation({
      fileName: 'child_confirmed.jpg',
      subjectKind: 'human_face',
      species: 'human',
      vector: makeBasisVector(3, 128),
      qualityScore: 0.96,
      confidence: 0.98,
      captureCalendarDate: '2018-01-10'
    })
    const autoPreBirth = seedObservation({
      fileName: 'child_auto_prebirth.jpg',
      subjectKind: 'human_face',
      species: 'human',
      vector: makeBasisVector(3, 128, 4, 0.05),
      qualityScore: 0.85,
      confidence: 0.9,
      captureCalendarDate: '2017-05-01'
    })
    const autoUndated = seedObservation({
      fileName: 'child_auto_undated.jpg',
      subjectKind: 'human_face',
      species: 'human',
      vector: makeBasisVector(3, 128, 5, 0.05),
      qualityScore: 0.82,
      confidence: 0.88,
      captureCalendarDate: null
    })

    const repo = catalog.getPeopleRepository()
    recalculateMatchesAndClusters(repo, { subjectKind: 'human_face' })
    const group = repo.listIdentities({ filter: 'people' }).items[0]!
    repo.updateIdentity({
      identityId: group.id,
      displayName: 'Sam',
      seedReferenceObservationId: confirmedObs.obsId
    })

    expect(repo.getObservationById(confirmedObs.obsId)!.assignmentState).toBe('confirmed')
    expect(repo.getObservationById(autoPreBirth.obsId)!.assignmentState).toBe('auto_matched')
    expect(repo.getObservationById(autoUndated.obsId)!.assignmentState).toBe('auto_matched')

    // Record Sam's birthday as 2020-06-15 (after both 2017 and 2018 photos!)
    repo.updateIdentity({
      identityId: group.id,
      birthday: { precision: 'exact', isoDate: '2020-06-15' }
    })
    recalculateMatchesAndClusters(repo, { subjectKind: 'human_face' })

    // Explicit user confirmation stays untouched
    const confAfter = repo.getObservationById(confirmedObs.obsId)!
    expect(confAfter.assignmentState).toBe('confirmed')
    expect(confAfter.identityId).toBe(group.id)

    // Reliably-dated pre-birth auto_matched photo is moved to needs_review with a clear reason
    const preAfter = repo.getObservationById(autoPreBirth.obsId)!
    expect(preAfter.assignmentState).toBe('needs_review')
    expect(preAfter.identityId).toBeNull()
    expect(preAfter.suggestedIdentityId).toBe(group.id)
    expect(preAfter.suggestionReason).toMatch(/earlier than the recorded birthday/i)

    // Undated photo stays safely attached (no false conflict)
    const undatedAfter = repo.getObservationById(autoUndated.obsId)!
    expect(undatedAfter.assignmentState).toBe('auto_matched')
    expect(undatedAfter.identityId).toBe(group.id)
  })
})
