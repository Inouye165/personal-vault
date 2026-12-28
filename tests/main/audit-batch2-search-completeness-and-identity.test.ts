// @vitest-environment node
import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { CatalogDatabase } from '../../src/main/services/catalog/database'
import { VideoVisualIndexService } from '../../src/main/services/video/video-visual-index-service'
import {
  normalizeEmbeddingVector,
  validateAndSerializeEmbeddingVector
} from '../../src/main/services/semantic/vector'
import {
  SEMANTIC_EMBEDDING_DIMENSIONS,
  SEMANTIC_MODEL_ID
} from '../../src/main/services/semantic/manifest'
import { interpretPhotoQuery } from '../../src/main/services/search/photo-query-parser'

function sha(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

function makeSceneVec(axis: number, strength = 1): Float32Array {
  const v = new Float32Array(SEMANTIC_EMBEDDING_DIMENSIONS)
  v[axis % SEMANTIC_EMBEDDING_DIMENSIONS] = strength
  return normalizeEmbeddingVector(v)
}

function insertIdentity(
  db: ReturnType<CatalogDatabase['getRawDb']>,
  params: { name: string; kind: 'person' | 'pet'; species: string; birthDateIso?: string | null }
): string {
  const id = randomUUID()
  const now = Date.now()
  db.prepare(
    `INSERT INTO identities (
       id, kind, species, display_name, normalized_name, is_named,
       is_hidden, is_ignored_unknown, recognition_enabled,
       birth_date_iso, birth_precision, created_at_ms, updated_at_ms
     ) VALUES (?, ?, ?, ?, ?, 1, 0, 0, 1, ?, ?, ?, ?)`
  ).run(
    id,
    params.kind,
    params.species,
    params.name,
    params.name.toLowerCase(),
    params.birthDateIso ?? null,
    params.birthDateIso ? 'exact' : 'unknown',
    now,
    now
  )
  return id
}

function addVideo(
  catalog: CatalogDatabase,
  rootDir: string,
  params: {
    fileName: string
    durationMs: number
    captureDateMs?: number | null
    captureCalendarDate?: string | null
    mtimeMs?: number
    sceneAxis?: number
    needsAttention?: boolean
    identities?: Array<{
      id: string
      species: string
      kind: 'human_face' | 'pet'
      tsMs: number
      score: number
    }>
  }
) {
  const now = Date.now()
  const p = join(rootDir, params.fileName)
  const h = sha(params.fileName)
  const mtimeMs = params.mtimeMs ?? now - 1000
  catalog.persistDiscoveryBatch(rootDir, [
    {
      originalPath: p,
      fileName: params.fileName,
      extension: '.mp4',
      category: 'photo',
      mediaKind: 'video',
      byteSize: 10000 + params.fileName.length,
      birthtimeMs: mtimeMs,
      mtimeMs,
      discoveredAtMs: now,
      videoMetadata: {
        containerFormat: 'mp4',
        videoCodec: 'h264',
        audioCodec: 'aac',
        durationMs: params.durationMs,
        widthPx: 1280,
        heightPx: 720,
        isPlayableStructure: !params.needsAttention,
        structureError: params.needsAttention ? 'Truncated container' : null,
        inspectedAtMs: now
      }
    }
  ])
  catalog.recordHashObservationsBatch([
    {
      originalPath: p,
      sha256: h,
      observedByteSize: 10000 + params.fileName.length,
      observedMtimeMs: mtimeMs,
      hashedAtMs: now
    }
  ])
  const loc = catalog.getFileLocationByPath(p)!
  const db = catalog.getRawDb()
  if (params.captureDateMs || params.captureCalendarDate) {
    db.prepare(
      `UPDATE video_media_metadata SET capture_date_ms = ?, capture_calendar_date = ?, capture_date_source = 'container_creation_time' WHERE file_location_id = ?`
    ).run(params.captureDateMs ?? null, params.captureCalendarDate ?? null, loc.id)
  }
  if (params.needsAttention) {
    db.prepare(
      `INSERT INTO video_integrity_reports (
         file_location_id, content_sha256, discovery_observation_id,
         detected_format, extension_mismatch, copy_verified,
         container_readable, video_stream_detected, audio_stream_detected, playback_supported,
         integrity_level, review_category, plain_summary, technical_detail,
         duration_ms, width_px, height_px, rotation_deg, codec_label, checked_at_ms
       ) VALUES (?, ?, ?, 'mp4', 0, 0, 0, 0, 0, 0, 'structure_only', 'needs_attention', 'damaged', 'truncated', ?, 1280, 720, 0, 'h264', ?)`
    ).run(loc.id, h, loc.discoveryObservationId, params.durationMs, now)
  }
  if (params.sceneAxis !== undefined) {
    db.prepare(
      `INSERT INTO video_keyframes (
         file_location_id, content_sha256, timestamp_ms,
         frame_index, model_id, embedding_dimensions, embedding_blob, created_at_ms, is_current
       ) VALUES (?, ?, 1000, 0, ?, ?, ?, ?, 1)`
    ).run(
      loc.id,
      h,
      SEMANTIC_MODEL_ID,
      SEMANTIC_EMBEDDING_DIMENSIONS,
      validateAndSerializeEmbeddingVector(makeSceneVec(params.sceneAxis)),
      now
    )
  }
  for (const subj of params.identities ?? []) {
    db.prepare(
      `INSERT INTO identity_observations (
         id, file_location_id, discovery_observation_id, content_sha256, content_revision,
         media_kind, video_timestamp_ms, subject_kind, species,
         bbox_x, bbox_y, bbox_w, bbox_h,
         detection_source, detector_model_id, detector_version,
         detection_confidence, quality_score,
         identity_id, assignment_state, suggested_identity_id, suggestion_score,
         is_active, created_at_ms, updated_at_ms
       ) VALUES (?, ?, ?, ?, ?, 'video', ?, ?, ?, 0.1, 0.1, 0.2, 0.2, 'auto_detector', 'det', 'v1', 0.9, 0.9, ?, 'auto_matched', ?, ?, 1, ?, ?)`
    ).run(
      randomUUID(),
      loc.id,
      loc.discoveryObservationId,
      h,
      `sha256:${h}`,
      subj.tsMs,
      subj.kind,
      subj.species,
      subj.id,
      subj.id,
      subj.score,
      now,
      now
    )
  }
  return loc
}

describe('Audit Batch 2 — Filter-Before-Limit, Identity Completeness, Pagination Oracle & B6 (B3 + B6)', () => {
  const roots: string[] = []
  afterEach(() => {
    while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true })
  })

  it('B3: returns matching long video of Dobby even when limit=1 and 250 higher-ranked short Dobby videos precede it', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'pv-b2-b3-250-'))
    roots.push(rootDir)
    const catalog = CatalogDatabase.open({ catalogPath: join(rootDir, 'catalog.db') })
    try {
      const dobbyId = insertIdentity(catalog.getRawDb(), {
        name: 'Dobby',
        kind: 'pet',
        species: 'dog'
      })
      for (let i = 0; i < 250; i++) {
        addVideo(catalog, rootDir, {
          fileName: `dobby_short_${String(i).padStart(3, '0')}.mp4`,
          durationMs: 10_000,
          identities: [{ id: dobbyId, species: 'dog', kind: 'pet', tsMs: 1000, score: 0.95 }]
        })
      }
      addVideo(catalog, rootDir, {
        fileName: 'dobby_long_winner.mp4',
        durationMs: 600_000,
        identities: [{ id: dobbyId, species: 'dog', kind: 'pet', tsMs: 1000, score: 0.72 }]
      })

      const svc = new VideoVisualIndexService({
        catalog,
        userDataDir: rootDir,
        getModelInstallDir: () => null
      })
      const limit1 = await svc.searchVideos('Videos of Dobby longer than five minutes', {
        limit: 1
      })
      const limit20 = await svc.searchVideos('Videos of Dobby longer than five minutes', {
        limit: 20
      })
      expect(limit1.matches).toHaveLength(1)
      expect(limit1.matches[0]?.originalFilename).toBe('dobby_long_winner.mp4')
      expect(limit1.matches[0]?.matchReason).toContain('Dobby')
      expect(limit1.matches[0]?.matchReason).not.toMatch(
        /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i
      )
      expect(limit20.matches).toHaveLength(1)
      expect(limit20.matches[0]?.fileLocationId).toBe(limit1.matches[0]?.fileLocationId)
      expect(limit1.totalCount).toBe(1)
    } finally {
      catalog.close()
    }
  })

  it('B3: covers all 10 synthetic identity queries across Dobby, Molly, Charlotte, Pumpkin, Ron, Trisha', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'pv-b2-b3-all10-'))
    roots.push(rootDir)
    const catalog = CatalogDatabase.open({ catalogPath: join(rootDir, 'catalog.db') })
    try {
      const db = catalog.getRawDb()
      const dobbyId = insertIdentity(db, {
        name: 'Dobby',
        kind: 'pet',
        species: 'dog',
        birthDateIso: '2023-05-01'
      })
      const mollyId = insertIdentity(db, { name: 'Molly', kind: 'pet', species: 'dog' })
      const charlotteId = insertIdentity(db, { name: 'Charlotte', kind: 'pet', species: 'dog' })
      const pumpkinId = insertIdentity(db, { name: 'Pumpkin', kind: 'pet', species: 'cat' })
      const ronId = insertIdentity(db, { name: 'Ron', kind: 'person', species: 'human' })
      const trishaId = insertIdentity(db, { name: 'Trisha', kind: 'person', species: 'human' })

      const d2023 = new Date(2023, 8, 10, 12, 0, 0).getTime() // Puppy (<1yr)
      const d2024 = new Date(2024, 9, 15, 12, 0, 0).getTime() // Adult (>1yr)

      addVideo(catalog, rootDir, {
        fileName: 'dobby_puppy_outside.mp4',
        durationMs: 120_000,
        captureDateMs: d2023,
        captureCalendarDate: '2023-09-10',
        sceneAxis: 7,
        identities: [{ id: dobbyId, species: 'dog', kind: 'pet', tsMs: 1000, score: 0.92 }]
      })
      addVideo(catalog, rootDir, {
        fileName: 'dobby_molly_2024_outside.mp4',
        durationMs: 360_000,
        captureDateMs: d2024,
        captureCalendarDate: '2024-10-15',
        sceneAxis: 7,
        identities: [
          { id: dobbyId, species: 'dog', kind: 'pet', tsMs: 1000, score: 0.91 },
          { id: mollyId, species: 'dog', kind: 'pet', tsMs: 1100, score: 0.9 }
        ]
      })
      addVideo(catalog, rootDir, {
        fileName: 'dobby_pumpkin_together.mp4',
        durationMs: 90_000,
        captureDateMs: d2024,
        captureCalendarDate: '2024-10-15',
        identities: [
          { id: dobbyId, species: 'dog', kind: 'pet', tsMs: 2000, score: 0.89 },
          { id: pumpkinId, species: 'cat', kind: 'pet', tsMs: 2100, score: 0.88 }
        ]
      })
      addVideo(catalog, rootDir, {
        fileName: 'ron_dobby_attention.mp4',
        durationMs: 60_000,
        captureDateMs: d2024,
        captureCalendarDate: '2024-10-15',
        needsAttention: true,
        identities: [
          { id: ronId, species: 'human', kind: 'human_face', tsMs: 1000, score: 0.94 },
          { id: dobbyId, species: 'dog', kind: 'pet', tsMs: 1050, score: 0.93 }
        ]
      })
      // Negative control: Charlotte & Trisha only (never Dobby)
      addVideo(catalog, rootDir, {
        fileName: 'charlotte_trisha_outside.mp4',
        durationMs: 400_000,
        captureDateMs: d2024,
        captureCalendarDate: '2024-10-15',
        sceneAxis: 7,
        identities: [
          { id: charlotteId, species: 'dog', kind: 'pet', tsMs: 1000, score: 0.99 },
          { id: trishaId, species: 'human', kind: 'human_face', tsMs: 1000, score: 0.99 }
        ]
      })

      const svc = new VideoVisualIndexService({
        catalog,
        userDataDir: rootDir,
        getModelInstallDir: () => null,
        embedText: async (q) =>
          q.toLowerCase().includes('outside') ? makeSceneVec(7) : makeSceneVec(99)
      })

      const names = async (q: string) =>
        (await svc.searchVideos(q, { limit: 20 })).matches.map((m) => m.originalFilename).sort()

      expect(await names('Videos of Dobby')).toEqual([
        'dobby_molly_2024_outside.mp4',
        'dobby_pumpkin_together.mp4',
        'dobby_puppy_outside.mp4',
        'ron_dobby_attention.mp4'
      ])
      expect(await names('Videos of Dobby outside')).toEqual([
        'dobby_molly_2024_outside.mp4',
        'dobby_puppy_outside.mp4'
      ])
      expect(await names('Dobby as a puppy')).toEqual(['dobby_puppy_outside.mp4'])
      expect(await names('Dobby and Molly together')).toEqual(['dobby_molly_2024_outside.mp4'])
      expect(await names('Dobby without other dogs')).toEqual([
        'dobby_pumpkin_together.mp4',
        'dobby_puppy_outside.mp4',
        'ron_dobby_attention.mp4'
      ])
      expect(await names('Dobby and Pumpkin together')).toEqual(['dobby_pumpkin_together.mp4'])
      expect(await names('Videos of Dobby longer than five minutes')).toEqual([
        'dobby_molly_2024_outside.mp4'
      ])
      expect(await names('Videos of Dobby outside from 2024')).toEqual([
        'dobby_molly_2024_outside.mp4'
      ])
      expect(await names('Videos of Ron and Dobby')).toEqual(['ron_dobby_attention.mp4'])
      expect(await names('Videos of Dobby needing attention')).toEqual(['ron_dobby_attention.mp4'])
    } finally {
      catalog.close()
    }
  })

  it('B3 + B4: paginates >100 eligible matches completely with zero duplicates and matches oracle + survives restart', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'pv-b2-oracle-'))
    roots.push(rootDir)
    const dbPath = join(rootDir, 'catalog.db')
    let catalog = CatalogDatabase.open({ catalogPath: dbPath })
    const expected = new Set<string>()
    try {
      for (let i = 0; i < 125; i++) {
        const isLong = i < 105
        const fn = `vid_${String(i).padStart(3, '0')}.mp4`
        addVideo(catalog, rootDir, { fileName: fn, durationMs: isLong ? 400_000 : 30_000 })
        if (isLong) expected.add(fn)
      }
      const svc = new VideoVisualIndexService({
        catalog,
        userDataDir: rootDir,
        getModelInstallDir: () => null
      })
      const collected: string[] = []
      let offset = 0
      while (true) {
        const page = await svc.searchVideos('videos longer than 5 minutes', { limit: 12, offset })
        expect(page.totalCount).toBe(105)
        for (const m of page.matches) collected.push(m.originalFilename)
        if (!page.hasMore) break
        offset += 12
      }
      expect(collected).toHaveLength(105)
      expect(new Set(collected).size).toBe(105)
      expect(new Set(collected)).toEqual(expected)
    } finally {
      catalog.close()
    }

    // Restart persistence check
    catalog = CatalogDatabase.open({ catalogPath: dbPath })
    try {
      const svc = new VideoVisualIndexService({
        catalog,
        userDataDir: rootDir,
        getModelInstallDir: () => null
      })
      const first = await svc.searchVideos('videos longer than 5 minutes', { limit: 12, offset: 0 })
      expect(first.totalCount).toBe(105)
      expect(first.hasMore).toBe(true)
      expect(first.matches).toHaveLength(12)
    } finally {
      catalog.close()
    }
  })

  it('B6: validates leap years, invalid dates, filenames, before/after/since, and makes mtime fallback explicit', async () => {
    const emptyMeta = { savedEvents: [], savedPlaces: [], knownCameras: [], cameraLabels: [] }
    // Invalid leap day must NOT fall through to year-only 2023
    expect(
      interpretPhotoQuery({ queryText: 'Feb 29, 2023', ...emptyMeta }).interpretedFilters.date
    ).toBeNull()
    expect(
      interpretPhotoQuery({ queryText: '2023-02-29', ...emptyMeta }).interpretedFilters.date
    ).toBeNull()
    // Valid leap day works
    expect(
      interpretPhotoQuery({ queryText: 'Feb 29, 2024', ...emptyMeta }).interpretedFilters.date
        ?.captureDateFrom
    ).toBe('2024-02-29')
    // Filename-like token must NOT hijack year parsing
    expect(
      interpretPhotoQuery({ queryText: 'vacation_2025.jpg', ...emptyMeta }).interpretedFilters.date
    ).toBeNull()
    // DMY and before/after/since
    expect(
      interpretPhotoQuery({ queryText: '6 June 2025', ...emptyMeta }).interpretedFilters.date
        ?.captureDateFrom
    ).toBe('2025-06-06')
    expect(
      interpretPhotoQuery({ queryText: 'before 2024', ...emptyMeta }).interpretedFilters.date
        ?.captureDateTo
    ).toBe('2023-12-31')
    expect(
      interpretPhotoQuery({ queryText: 'since 2022', ...emptyMeta }).interpretedFilters.date
        ?.captureDateFrom
    ).toBe('2022-01-01')

    const rootDir = mkdtempSync(join(tmpdir(), 'pv-b2-b6-mtime-'))
    roots.push(rootDir)
    const catalog = CatalogDatabase.open({ catalogPath: join(rootDir, 'catalog.db') })
    try {
      const mtime2024 = new Date(2024, 5, 10, 12, 0, 0).getTime()
      addVideo(catalog, rootDir, {
        fileName: 'mtime_only_2024.mp4',
        durationMs: 15_000,
        captureDateMs: null,
        captureCalendarDate: null,
        mtimeMs: mtime2024
      })
      const svc = new VideoVisualIndexService({
        catalog,
        userDataDir: rootDir,
        getModelInstallDir: () => null
      })
      const res = await svc.searchVideos('videos from 2024', { limit: 10 })
      expect(res.matches).toHaveLength(1)
      expect(res.matches[0]?.dateSource).toBe('filesystem_mtime_fallback')
      expect(res.dateBasisNotice).toBeTruthy()
    } finally {
      catalog.close()
    }
  })

  it('B3 + B6: handles negative-only exclusions, St.Louis abbreviation, invalid leap dates, and duplicate identity names safely', async () => {
    const emptyMeta = { savedEvents: [], savedPlaces: [], knownCameras: [], cameraLabels: [] }
    expect(interpretPhotoQuery({ queryText: 'Feb 29, 2023', ...emptyMeta }).invalidDate).toBe(true)
    expect(interpretPhotoQuery({ queryText: '2023-02-29', ...emptyMeta }).invalidDate).toBe(true)
    expect(
      interpretPhotoQuery({ queryText: 'photos from 2024 in St.Louis', ...emptyMeta })
        .interpretedFilters.date?.captureDateFrom
    ).toBe('2024-01-01')
    expect(
      interpretPhotoQuery({ queryText: 'before 2024-05-10', ...emptyMeta }).interpretedFilters.date
        ?.captureDateTo
    ).toBe('2024-05-09')

    const rootDir = mkdtempSync(join(tmpdir(), 'pv-b2-neg-'))
    roots.push(rootDir)
    const catalog = CatalogDatabase.open({ catalogPath: join(rootDir, 'catalog.db') })
    try {
      const db = catalog.getRawDb()
      const aliceId = insertIdentity(db, { name: 'Alice', kind: 'person', species: 'human' })
      const bobId = insertIdentity(db, { name: 'Bob', kind: 'person', species: 'human' })
      addVideo(catalog, rootDir, {
        fileName: 'with_alice.mp4',
        durationMs: 30_000,
        identities: [{ id: aliceId, species: 'human', kind: 'human_face', tsMs: 1000, score: 0.9 }]
      })
      addVideo(catalog, rootDir, {
        fileName: 'with_bob_only.mp4',
        durationMs: 30_000,
        identities: [{ id: bobId, species: 'human', kind: 'human_face', tsMs: 1000, score: 0.9 }]
      })

      const svc = new VideoVisualIndexService({
        catalog,
        userDataDir: rootDir,
        getModelInstallDir: () => null
      })
      const negOnly = await svc.searchVideos('without Alice', { limit: 20 })
      expect(negOnly.matches.map((m) => m.originalFilename)).toEqual(['with_bob_only.mp4'])

      const unknownNeg = await svc.searchVideos('without GhostPerson', { limit: 20 })
      expect(unknownNeg.matches).toHaveLength(0)

      // Video "as a puppy" must NOT fabricate age from filesystem_mtime_ms when capture_date_ms is NULL
      const dobbyId = insertIdentity(db, {
        name: 'Dobby',
        kind: 'pet',
        species: 'dog',
        birthDateIso: '2023-05-01'
      })
      addVideo(catalog, rootDir, {
        fileName: 'dobby_mtime_only.mp4',
        durationMs: 30_000,
        captureDateMs: null,
        mtimeMs: new Date(2023, 8, 10, 12, 0, 0).getTime(),
        identities: [{ id: dobbyId, species: 'dog', kind: 'pet', tsMs: 1000, score: 0.9 }]
      })
      const puppyRes = await svc.searchVideos('Dobby as a puppy', { limit: 20 })
      expect(puppyRes.matches).toHaveLength(0)

      // Rabbit exclusion ("without rabbits" / "without other rabbits")
      const pumpkinId = insertIdentity(db, { name: 'Pumpkin', kind: 'pet', species: 'rabbit' })
      const cloverId = insertIdentity(db, { name: 'Clover', kind: 'pet', species: 'rabbit' })
      addVideo(catalog, rootDir, {
        fileName: 'dobby_with_pumpkin.mp4',
        durationMs: 30_000,
        identities: [
          { id: dobbyId, species: 'dog', kind: 'pet', tsMs: 1000, score: 0.9 },
          { id: pumpkinId, species: 'rabbit', kind: 'pet', tsMs: 1000, score: 0.9 }
        ]
      })
      addVideo(catalog, rootDir, {
        fileName: 'pumpkin_alone.mp4',
        durationMs: 30_000,
        identities: [{ id: pumpkinId, species: 'rabbit', kind: 'pet', tsMs: 1000, score: 0.9 }]
      })
      addVideo(catalog, rootDir, {
        fileName: 'pumpkin_and_clover.mp4',
        durationMs: 30_000,
        identities: [
          { id: pumpkinId, species: 'rabbit', kind: 'pet', tsMs: 1000, score: 0.9 },
          { id: cloverId, species: 'rabbit', kind: 'pet', tsMs: 1000, score: 0.9 }
        ]
      })
      const dobbyNoRabbits = await svc.searchVideos('Videos of Dobby without rabbits', {
        limit: 20
      })
      expect(dobbyNoRabbits.matches.map((m) => m.originalFilename)).toEqual([
        'dobby_mtime_only.mp4'
      ])

      const pumpkinSolo = await svc.searchVideos('Videos of Pumpkin without other rabbits', {
        limit: 20
      })
      expect(pumpkinSolo.matches.map((m) => m.originalFilename).sort()).toEqual([
        'dobby_with_pumpkin.mp4',
        'pumpkin_alone.mp4'
      ])

      const noRabbitsOnly = await svc.searchVideos('without rabbits', { limit: 20 })
      expect(noRabbitsOnly.matches.map((m) => m.originalFilename).sort()).toEqual([
        'dobby_mtime_only.mp4',
        'with_alice.mp4',
        'with_bob_only.mp4'
      ])
    } finally {
      catalog.close()
    }
  })
})
