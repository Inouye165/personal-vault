// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CatalogDatabase } from '../../src/main/services/catalog/database'
import {
  extractSubjectQueryParts,
  resolveSubjectSearch
} from '../../src/main/services/people/subject-search'
import { interpretPhotoQuery } from '../../src/main/services/search/photo-query-parser'
import { PhotoSearchCoordinator } from '../../src/main/services/search/photo-search-coordinator'
import { executeSearchDatabaseQuery } from '../../src/main/services/semantic/search-worker'
import { validateAndSerializeEmbeddingVector } from '../../src/main/services/semantic/vector'
import {
  SEMANTIC_MODEL_COMMIT,
  SEMANTIC_MODEL_ID,
  SEMANTIC_PREPROCESSING_VERSION,
  REQUIRED_MODEL_ARTIFACTS,
  computeManifestSha256
} from '../../src/main/services/semantic/manifest'
import type { UnifiedSearchCoordinator } from '../../src/main/services/unified-search/unified-search-coordinator'
import type { SemanticModelManager } from '../../src/main/services/semantic/model-manager'

const MANIFEST_SHA = computeManifestSha256(REQUIRED_MODEL_ARTIFACTS)

function unitVec(seed: number): Float32Array {
  const v = new Float32Array(512)
  v[seed % 512] = 1
  return v
}

function mixVec(a: number, b: number, wa: number, wb: number): Float32Array {
  const v = new Float32Array(512)
  v[a % 512] = wa
  v[b % 512] = wb
  let sum = 0
  for (let i = 0; i < v.length; i++) sum += v[i]! * v[i]!
  const norm = Math.sqrt(sum) || 1
  for (let i = 0; i < v.length; i++) v[i] = v[i]! / norm
  return v
}

describe('Stage 6 — Composable Natural-Language & Combined Identity Search', () => {
  let tempDir: string
  let catalogPath: string
  let catalog: CatalogDatabase
  let rootDir: string

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'pv-stage6-nl-'))
    catalogPath = join(tempDir, 'catalog.sqlite')
    rootDir = join(tempDir, 'photos')
    catalog = CatalogDatabase.open({ catalogPath })
  })

  afterEach(() => {
    if (!catalog.isClosed()) catalog.close()
    rmSync(tempDir, { recursive: true, force: true })
  })

  function seedPhoto(
    fileName: string,
    opts?: {
      captureDate?: string | null
      gps?: { lat: number; lon: number }
      userDate?: {
        precision: 'exact' | 'month' | 'year' | 'unreliable_exif'
        dateFrom: string | null
      }
      embedding?: Float32Array
    }
  ): number {
    const p = join(rootDir, fileName)
    const now = Date.now()
    const batch = catalog.persistDiscoveryBatch(rootDir, [
      {
        originalPath: p,
        fileName,
        extension: '.jpg',
        byteSize: 1000,
        birthtimeMs: now,
        mtimeMs: now,
        discoveredAtMs: now,
        category: 'photo'
      }
    ])
    const row = catalog.queryFileLocations({ filenameQuery: fileName, limit: 1 }).items[0]!
    expect(batch).toBeTruthy()
    const rawDb = catalog.getRawDb()

    if (opts?.captureDate !== undefined || opts?.gps) {
      rawDb
        .prepare(
          `INSERT INTO photo_technical_metadata (
            file_location_id, discovery_observation_id, parser_recipe_version,
            extraction_status, content_sha256, content_revision,
            recorded_extension, detected_format,
            capture_calendar_date, capture_year, capture_month, capture_day,
            gps_status, gps_latitude, gps_longitude, is_current, created_at_ms
          ) VALUES (?, ?, 'exif_tech_v2', 'extracted', ?, ?, '.jpg', 'jpeg', ?, ?, ?, ?, ?, ?, ?, 1, ?)`
        )
        .run(
          row.id,
          row.discoveryObservationId,
          'a'.repeat(64),
          `rev:${row.discoveryObservationId}:1000:${now}:none`,
          opts.captureDate ?? null,
          opts.captureDate ? Number(opts.captureDate.slice(0, 4)) : null,
          opts.captureDate ? Number(opts.captureDate.slice(5, 7)) : null,
          opts.captureDate ? Number(opts.captureDate.slice(8, 10)) : null,
          opts.gps ? 'present' : 'absent',
          opts.gps?.lat ?? null,
          opts.gps?.lon ?? null,
          now
        )
    }

    if (opts?.userDate) {
      rawDb
        .prepare(
          `INSERT INTO photo_user_date_annotations (
            file_location_id, date_precision, date_from, date_to, display_label, note, created_at_ms, updated_at_ms
          ) VALUES (?, ?, ?, ?, NULL, NULL, ?, ?)`
        )
        .run(
          row.id,
          opts.userDate.precision,
          opts.userDate.dateFrom,
          opts.userDate.dateFrom,
          now,
          now
        )
    }

    if (opts?.embedding) {
      const sha = `${row.id}`.padStart(64, '0')
      rawDb
        .prepare(
          `INSERT INTO hash_observations (
            file_location_id, discovery_observation_id, sha256, observed_byte_size, hashed_at_ms, is_active
          ) VALUES (?, ?, ?, 1000, ?, 1)`
        )
        .run(row.id, row.discoveryObservationId, sha, now)
      rawDb
        .prepare(
          `INSERT INTO photo_semantic_embeddings (
            file_location_id, discovery_observation_id, source_path, content_sha256, content_revision,
            observed_byte_size, observed_mtime_ms, model_id, model_commit, model_manifest_sha256,
            preprocessing_version, embedding_dimensions, embedding_blob, created_at_ms, is_current
          ) VALUES (?, ?, ?, ?, ?, 1000, ?, ?, ?, ?, ?, 512, ?, ?, 1)`
        )
        .run(
          row.id,
          row.discoveryObservationId,
          row.originalPath,
          sha,
          `rev:${row.discoveryObservationId}:1000:${now}:${sha}`,
          now,
          SEMANTIC_MODEL_ID,
          SEMANTIC_MODEL_COMMIT,
          MANIFEST_SHA,
          SEMANTIC_PREPROCESSING_VERSION,
          validateAndSerializeEmbeddingVector(opts.embedding),
          now
        )
    }

    return row.id
  }

  function tagSubject(
    fileLocationId: number,
    identityId: string,
    species = 'dog',
    subjectKind: 'human_face' | 'pet' = 'pet',
    state: 'confirmed' | 'auto_matched' | 'needs_review' = 'confirmed',
    idx = 0
  ) {
    const people = catalog.getPeopleRepository()
    const obs = people.createManualObservation({
      fileLocationId,
      subjectKind,
      species,
      bbox: { x: 0.05 + idx * 0.2, y: 0.1, w: 0.15, h: 0.2 },
      identityId
    })
    if (state !== 'confirmed') {
      catalog
        .getRawDb()
        .prepare('UPDATE identity_observations SET assignment_state = ? WHERE id = ?')
        .run(state, obs.id)
    }
    return obs
  }

  function seedStandardFamily() {
    const people = catalog.getPeopleRepository()
    const dobby = people.createIdentity({
      kind: 'pet',
      species: 'dog',
      displayName: 'Dobby',
      aliases: ['Dobbs'],
      birthday: { precision: 'exact', isoDate: '2024-01-15' }
    })
    const molly = people.createIdentity({
      kind: 'pet',
      species: 'dog',
      displayName: 'Molly',
      birthday: { precision: 'exact', isoDate: '2022-06-01' }
    })
    const pumpkin = people.createIdentity({
      kind: 'pet',
      species: 'cat',
      displayName: 'Pumpkin'
    })
    const maya = people.createIdentity({
      kind: 'person',
      species: 'human',
      displayName: 'Maya',
      birthday: { precision: 'exact', isoDate: '2018-02-28' }
    })
    people.addRelationship({ identityId: maya.id, label: 'daughter' })
    people.addRelationship({
      identityId: dobby.id,
      relatedToIdentityId: maya.id,
      label: 'dog'
    })
    return { dobby, molly, pumpkin, maya }
  }

  it('parses all representative A1 and A4 queries without dropping visual or metadata constraints', () => {
    const { dobby, molly, pumpkin, maya } = seedStandardFamily()
    const db = catalog.getRawDb()

    const q1 = extractSubjectQueryParts(db, 'Dobby at the beach')
    expect(q1.subjects.map((s) => s.identityId)).toEqual([dobby.id])
    expect(q1.remainingText).toBe('at the beach')
    const p1 = interpretPhotoQuery({
      queryText: q1.remainingText,
      savedEvents: [],
      savedPlaces: [],
      knownCameras: [],
      cameraLabels: []
    })
    expect(p1.clarification).toBeNull()
    expect(p1.interpretedFilters.visualTerms).toBe('beach')

    const nonPlaceQueries = [
      'Dobby sleeping on the couch',
      'Dobby playing outside',
      'Dobby in the snow',
      'Molly in the backyard',
      'Dobby and Molly together outside',
      'Dobby as a puppy on the grass',
      'Dobby near the Christmas tree',
      'My daughter at the beach',
      'Dobby without other dogs at the park',
      'Dobby between six months and one year old outside'
    ]
    for (const q of nonPlaceQueries) {
      const sp = extractSubjectQueryParts(db, q)
      expect(sp.ambiguousGroups).toEqual([])
      expect(sp.noSubjectResults).toBe(false)
      const meta = interpretPhotoQuery({
        queryText: sp.remainingText,
        savedEvents: [],
        savedPlaces: [],
        knownCameras: [],
        cameraLabels: []
      })
      expect(meta.clarification, `Unexpected clarification for "${q}"`).toBeNull()
      expect(meta.interpretedFilters.visualTerms, `Missing visualTerms for "${q}"`).toBeTruthy()
    }

    const together = extractSubjectQueryParts(db, 'Dobby and Pumpkin together')
    expect(together.subjects.map((s) => s.identityId).sort()).toEqual([dobby.id, pumpkin.id].sort())
    expect(together.together).toBe(true)

    const hawaii = extractSubjectQueryParts(db, 'Dobby in Hawaii in 2024')
    expect(hawaii.subjects.map((s) => s.identityId)).toEqual([dobby.id])
    const hawaiiMeta = interpretPhotoQuery({
      queryText: hawaii.remainingText,
      savedEvents: [],
      savedPlaces: [],
      knownCameras: [],
      cameraLabels: []
    })
    expect(hawaiiMeta.interpretedFilters.place?.label).toContain('Hawaii')
    expect(hawaiiMeta.interpretedFilters.date?.label).toBe('2024')

    const sorted = extractSubjectQueryParts(db, 'Dobby at the beach from earliest to latest')
    expect(sorted.subjects.map((s) => s.identityId)).toEqual([dobby.id])
    expect(sorted.sortOrder).toBe('asc')
    expect(sorted.remainingText).toBe('at the beach')

    // A4 phrasing variations
    expect(extractSubjectQueryParts(db, 'Show me pictures of Dobby').subjects[0]?.identityId).toBe(
      dobby.id
    )
    expect(extractSubjectQueryParts(db, 'Find photos of Molly').subjects[0]?.identityId).toBe(
      molly.id
    )
    expect(
      extractSubjectQueryParts(db, 'Photos that include Dobby and Molly').subjects
    ).toHaveLength(2)
    expect(extractSubjectQueryParts(db, 'When Dobby was a puppy').age?.kind).toBe('puppy')
    expect(extractSubjectQueryParts(db, 'Before Dobby turned one').age?.until).toBe('2025-01-15')
    expect(extractSubjectQueryParts(db, 'After Dobby turned two').age?.from).toBe('2026-01-15')
    expect(extractSubjectQueryParts(db, "Dobby's first year").age?.kind).toBe('first_year')
    expect(extractSubjectQueryParts(db, 'Dobby at six months old').age).toMatchObject({
      from: '2024-07-15',
      until: '2024-08-15'
    })
    expect(
      extractSubjectQueryParts(db, 'Dobby without Molly').excludedSubjects[0]?.identityId
    ).toBe(molly.id)
    expect(extractSubjectQueryParts(db, 'Dobby by himself').excludeOtherSubjects).toBe(true)
    expect(extractSubjectQueryParts(db, 'Photos of my daughter').subjects[0]?.identityId).toBe(
      maya.id
    )
    expect(extractSubjectQueryParts(db, "Maya's dog").subjects[0]?.identityId).toBe(dobby.id)
    expect(extractSubjectQueryParts(db, 'Dobby oldest first').sortOrder).toBe('asc')
    expect(extractSubjectQueryParts(db, 'Dobby newest first').sortOrder).toBe('desc')

    // Relative & between years
    const refDate = new Date('2026-12-20T12:00:00Z')
    expect(
      interpretPhotoQuery({
        queryText: 'last year',
        savedEvents: [],
        savedPlaces: [],
        knownCameras: [],
        cameraLabels: [],
        referenceDate: refDate
      }).interpretedFilters.date
    ).toMatchObject({ label: '2025', captureDateFrom: '2025-01-01', captureDateTo: '2025-12-31' })

    expect(
      interpretPhotoQuery({
        queryText: 'between 2022 and 2024',
        savedEvents: [],
        savedPlaces: [],
        knownCameras: [],
        cameraLabels: [],
        referenceDate: refDate
      }).interpretedFilters.date
    ).toMatchObject({
      label: '2022–2024',
      captureDateFrom: '2022-01-01',
      captureDateTo: '2024-12-31'
    })

    // Never invent missing relationships
    const missingRel = extractSubjectQueryParts(db, 'Photos of my uncle')
    expect(missingRel.noSubjectResults).toBe(true)
    expect(missingRel.unsupportedNotice).toContain('my uncle')
  })

  it('supports interactive disambiguation for single and multiple ambiguous names and hides hidden identities', () => {
    const people = catalog.getPeopleRepository()
    const alex1 = people.createIdentity({ kind: 'person', species: 'human', displayName: 'Alex' })
    const alex2 = people.createIdentity({ kind: 'person', species: 'human', displayName: 'Alex' })
    const hiddenAlex = people.createIdentity({
      kind: 'person',
      species: 'human',
      displayName: 'Alex'
    })
    people.updateIdentity({ identityId: hiddenAlex.id, isHidden: true })

    const sam1 = people.createIdentity({ kind: 'pet', species: 'dog', displayName: 'Sam' })
    const sam2 = people.createIdentity({ kind: 'pet', species: 'cat', displayName: 'Sam' })

    const db = catalog.getRawDb()
    const amb = extractSubjectQueryParts(db, 'Alex and Sam at the beach')
    expect(amb.ambiguousGroups).toHaveLength(2)
    expect(amb.remainingText).toBe('at the beach')
    const allCandidateIds = amb.ambiguousGroups.flatMap((g) =>
      g.candidates.map((c) => c.identityId)
    )
    expect(allCandidateIds).not.toContain(hiddenAlex.id)
    expect(allCandidateIds).toEqual(expect.arrayContaining([alex1.id, alex2.id, sam1.id, sam2.id]))

    // Resolving one ambiguous name preserves the other
    const partial = extractSubjectQueryParts(db, 'Alex and Sam at the beach', [
      { mentionId: 'm0', term: 'Alex', role: 'include', identityId: alex2.id }
    ])
    expect(partial.subjects.map((s) => s.identityId)).toEqual([alex2.id])
    expect(partial.ambiguousGroups).toHaveLength(1)
    expect(partial.ambiguousGroups[0]!.term).toBe('Sam')
    expect(partial.remainingText).toBe('at the beach')

    // Resolving both completes cleanly
    const resolved = extractSubjectQueryParts(db, 'Alex and Sam at the beach', [
      { mentionId: 'm0', term: 'Alex', role: 'include', identityId: alex2.id },
      { mentionId: 'm1', term: 'Sam', role: 'include', identityId: sam1.id }
    ])
    expect(resolved.ambiguousGroups).toEqual([])
    expect(resolved.subjects.map((s) => s.identityId)).toEqual([alex2.id, sam1.id])
    expect(resolved.remainingText).toBe('at the beach')
  })

  it('handles edge cases: approx/year/unknown birthdays, leap years, unreliable EXIF, user dates, merged/rejected', () => {
    const people = catalog.getPeopleRepository()
    const approxDog = people.createIdentity({
      kind: 'pet',
      species: 'dog',
      displayName: 'Buster',
      birthday: { precision: 'approximate', isoDate: '2023-05-01', windowDays: 30 }
    })
    const yearDog = people.createIdentity({
      kind: 'pet',
      species: 'dog',
      displayName: 'Rocky',
      birthday: { precision: 'year', year: 2022 }
    })
    const leapDog = people.createIdentity({
      kind: 'pet',
      species: 'dog',
      displayName: 'Leap',
      birthday: { precision: 'exact', isoDate: '2024-02-29' }
    })
    const db = catalog.getRawDb()

    expect(extractSubjectQueryParts(db, 'Buster as a puppy').noSubjectResults).toBe(true)
    expect(extractSubjectQueryParts(db, 'Buster as a puppy').subjectNotice).toContain(
      'exact birthday'
    )
    expect(extractSubjectQueryParts(db, 'Rocky as a puppy').noSubjectResults).toBe(true)

    // Leap year birthday +1 year clamps to 2025-02-28
    expect(extractSubjectQueryParts(db, 'Leap as a puppy').age).toMatchObject({
      from: '2024-02-29',
      until: '2025-02-28'
    })
    expect(approxDog.id).not.toBe(yearDog.id)

    // User-corrected date overrides unreliable EXIF in age & date filters
    const unreliableId = seedPhoto('unreliable.jpg', {
      captureDate: '2024-05-01',
      userDate: { precision: 'unreliable_exif', dateFrom: null }
    })
    const correctedId = seedPhoto('corrected.jpg', {
      captureDate: '2020-01-01',
      userDate: { precision: 'exact', dateFrom: '2024-06-15' }
    })
    tagSubject(unreliableId, leapDog.id)
    tagSubject(correctedId, leapDog.id)

    const agePage = catalog.queryFileLocations({
      category: 'photo',
      subjectIds: [leapDog.id],
      subjectAge: { from: '2024-02-29', until: '2025-02-28' }
    })
    expect(agePage.items.map((p) => p.id)).toEqual([correctedId])

    // Rejected/needs_review observations are never included as identity matches
    const reviewId = seedPhoto('needs_review.jpg')
    tagSubject(reviewId, leapDog.id, 'dog', 'pet', 'needs_review')
    expect(
      catalog.queryFileLocations({ category: 'photo', subjectIds: [leapDog.id] }).totalCount
    ).toBe(2)

    // Legacy resolveSubjectSearch returns null when visual text remains
    expect(resolveSubjectSearch(db, 'Leap at the beach')).toBeNull()
  })

  it('pre-filters identity constraints BEFORE semantic ranking and supports chronological visual ordering', () => {
    const { dobby, molly } = seedStandardFamily()
    const beachVec = unitVec(1)

    // Non-Dobby photo has PERFECT beach score (1.0)
    seedPhoto('other_beach.jpg', { captureDate: '2024-06-01', embedding: beachVec })

    // Dobby photos have lower beach scores, out of chronological order
    const dobbyEarly = seedPhoto('dobby_early.jpg', {
      captureDate: '2023-05-01',
      embedding: mixVec(1, 2, 0.7, 0.7)
    })
    const dobbyLate = seedPhoto('dobby_late.jpg', {
      captureDate: '2025-07-01',
      embedding: mixVec(1, 3, 0.9, 0.4)
    })
    const dobbyUndated = seedPhoto('dobby_undated.jpg', {
      captureDate: null,
      embedding: mixVec(1, 4, 0.85, 0.5)
    })
    const dobbyNonBeach = seedPhoto('dobby_couch.jpg', {
      captureDate: '2024-01-01',
      embedding: unitVec(10) // cosine 0.0 to beachVec
    })
    const dobbyWithMolly = seedPhoto('dobby_molly.jpg', {
      captureDate: '2024-08-01',
      embedding: mixVec(1, 5, 0.8, 0.6)
    })
    tagSubject(dobbyEarly, dobby.id)
    tagSubject(dobbyLate, dobby.id)
    tagSubject(dobbyUndated, dobby.id)
    tagSubject(dobbyNonBeach, dobby.id)
    tagSubject(dobbyWithMolly, dobby.id, 'dog', 'pet', 'confirmed', 0)
    tagSubject(dobbyWithMolly, molly.id, 'dog', 'pet', 'confirmed', 1)

    // Relevance order: strictly Dobby only, never broadened to other_beach.jpg
    const ranked = executeSearchDatabaseQuery({
      catalogPath,
      queryVector: beachVec,
      filters: { subjectIds: [dobby.id] },
      limit: 10,
      offset: 0,
      minScore: 0.0
    })
    expect(ranked.rankedItems.map((r) => r.fileLocationId)).toEqual([
      dobbyLate,
      dobbyUndated,
      dobbyWithMolly,
      dobbyEarly,
      dobbyNonBeach
    ])

    // Without Molly excludes dobbyWithMolly
    const noMolly = executeSearchDatabaseQuery({
      catalogPath,
      queryVector: beachVec,
      filters: { subjectIds: [dobby.id], excludeSubjectIds: [molly.id] },
      limit: 10,
      offset: 0,
      minScore: 0.0
    })
    expect(noMolly.rankedItems.map((r) => r.fileLocationId)).not.toContain(dobbyWithMolly)

    // Chronological ascending with visual threshold drops dobbyNonBeach and puts undated LAST
    const chrono = executeSearchDatabaseQuery({
      catalogPath,
      queryVector: beachVec,
      filters: { subjectIds: [dobby.id], subjectOrder: 'asc' },
      limit: 10,
      offset: 0,
      minScore: 0.0,
      minVisualScoreForChronological: 0.2
    })
    expect(chrono.rankedItems.map((r) => r.fileLocationId)).toEqual([
      dobbyEarly,
      dobbyWithMolly,
      dobbyLate,
      dobbyUndated
    ])
  })

  it('gracefully preserves identity results with honest visualFallback when visual model is unavailable', async () => {
    const { dobby } = seedStandardFamily()
    const dobbyId = seedPhoto('dobby_1.jpg', { captureDate: '2024-06-01' })
    seedPhoto('unrelated.jpg', { captureDate: '2024-06-02' })
    tagSubject(dobbyId, dobby.id)

    const coordinator = new PhotoSearchCoordinator({
      catalog,
      unifiedSearchCoordinator: null,
      semanticModelManager: {
        getStatus: () => ({ state: 'missing' })
      } as unknown as SemanticModelManager
    })

    const res = await coordinator.search({ queryText: 'Dobby at the beach' })
    expect(res.mode).toBe('metadata_only')
    expect(res.items.map((i) => i.photo.id)).toEqual([dobbyId])
    expect(res.totalMatched).toBe(1)
    expect(res.visualModelRequired).toBe(true)
    expect(res.interpretedFilters.visualFallback).toMatchObject({
      reason: 'model_unavailable',
      unevaluatedTerms: 'beach',
      indexedCount: 0,
      totalCandidateCount: 1
    })

    // Removing visualTerms via filterOverrides clears visualFallback cleanly
    const clearVisual = await coordinator.search({
      queryText: 'Dobby',
      filterOverrides: {
        ...res.interpretedFilters,
        visualTerms: null
      }
    })
    expect(clearVisual.items.map((i) => i.photo.id)).toEqual([dobbyId])
    expect(clearVisual.interpretedFilters.visualFallback).toBeUndefined()
  })

  it('routes combined identity + visual search through unifiedSearchCoordinator with subjectIds attached', async () => {
    const { dobby } = seedStandardFamily()
    const dobbyId = seedPhoto('dobby_beach.jpg', { captureDate: '2024-07-01' })
    tagSubject(dobbyId, dobby.id)
    const dobbyPhoto = catalog.getFileLocationById(dobbyId)!

    const searchPhotosFromTab = vi.fn(async () => ({
      items: [{ photo: dobbyPhoto, score: 0.78, rank: 1 }],
      totalMatched: 1,
      eligibleCount: 1,
      unindexedCount: 0,
      staleCount: 0,
      corruptCount: 0,
      offset: 0,
      limit: 50,
      hasMore: false,
      queryLatencyMs: 5,
      truncated: false,
      tokenCount: 3,
      modelStatus: 'ready' as const
    }))

    const coordinator = new PhotoSearchCoordinator({
      catalog,
      unifiedSearchCoordinator: { searchPhotosFromTab } as unknown as UnifiedSearchCoordinator,
      semanticModelManager: {
        getStatus: () => ({ state: 'ready' })
      } as unknown as SemanticModelManager
    })

    const res = await coordinator.search({ queryText: 'Dobby at the beach' })
    expect(res.mode).toBe('hybrid')
    expect(res.items).toHaveLength(1)
    expect(searchPhotosFromTab).toHaveBeenCalledWith(
      expect.objectContaining({
        queryText: 'beach',
        subjectIds: [dobby.id]
      }),
      'photos-tab'
    )
  })
})
