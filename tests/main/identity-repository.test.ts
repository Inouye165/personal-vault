// @vitest-environment node
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CatalogDatabase, CURRENT_SCHEMA_VERSION } from '../../src/main/services/catalog'
import { MIGRATIONS } from '../../src/main/services/catalog/migrations'

describe('Stage 2 Identity Foundation — Migration 25 & IdentityRepository', () => {
  let tempDir: string
  let dbPath: string
  let catalog: CatalogDatabase

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'pv-identity-repo-'))
    dbPath = join(tempDir, 'catalog.db')
    catalog = CatalogDatabase.open({ catalogPath: dbPath })
  })

  afterEach(() => {
    try {
      catalog.close()
    } catch {
      // ignore
    }
    rmSync(tempDir, { recursive: true, force: true })
  })

  function seedSamplePhotos() {
    const srcRoot = join(tempDir, 'sources')
    const p1 = join(srcRoot, 'dobby_2022.jpg')
    const p2 = join(srcRoot, 'dobby_2024.jpg')
    const p3 = join(srcRoot, 'dobby_undated_scan.jpg')

    const batch = catalog.persistDiscoveryBatch(srcRoot, [
      {
        originalPath: p1,
        fileName: 'dobby_2022.jpg',
        extension: '.jpg',
        category: 'photo',
        byteSize: 1000,
        birthtimeMs: 1700000000000,
        mtimeMs: 1700000000000,
        discoveredAtMs: 1700000000000
      },
      {
        originalPath: p2,
        fileName: 'dobby_2024.jpg',
        extension: '.jpg',
        category: 'photo',
        byteSize: 2000,
        birthtimeMs: 1710000000000,
        mtimeMs: 1710000000000,
        discoveredAtMs: 1710000000000
      },
      {
        originalPath: p3,
        fileName: 'dobby_undated_scan.jpg',
        extension: '.jpg',
        category: 'photo',
        byteSize: 3000,
        birthtimeMs: 1720000000000,
        mtimeMs: 1720000000000,
        discoveredAtMs: 1720000000000
      }
    ])

    const rows = catalog.queryFileLocations({ category: 'photo', limit: 10, offset: 0 }).items
    const f1 = rows.find((r) => r.fileName === 'dobby_2022.jpg')!
    const f2 = rows.find((r) => r.fileName === 'dobby_2024.jpg')!
    const f3 = rows.find((r) => r.fileName === 'dobby_undated_scan.jpg')!

    // Record EXIF dates on f1 (2022-05-01) and f2 (2024-06-15); f3 remains undated
    const rawDb = catalog.getRawDb()
    rawDb
      .prepare(
        `INSERT INTO photo_technical_metadata (
          file_location_id, discovery_observation_id, content_revision, recorded_extension, parser_recipe_version, extraction_status,
          capture_calendar_date, capture_year, capture_month, capture_day,
          capture_date_source_tag, capture_utc_epoch_ms, created_at_ms, is_current
        ) VALUES (?, ?, 'rev-1', '.jpg', 'exif_tech_v2', 'extracted', ?, ?, ?, ?, 'DateTimeOriginal', ?, ?, 1);`
      )
      .run(
        f1.id,
        f1.discoveryObservationId,
        '2022-05-01',
        2022,
        5,
        1,
        Date.UTC(2022, 4, 1),
        Date.now()
      )
    rawDb
      .prepare(
        `INSERT INTO photo_technical_metadata (
          file_location_id, discovery_observation_id, content_revision, recorded_extension, parser_recipe_version, extraction_status,
          capture_calendar_date, capture_year, capture_month, capture_day,
          capture_date_source_tag, capture_utc_epoch_ms, created_at_ms, is_current
        ) VALUES (?, ?, 'rev-2', '.jpg', 'exif_tech_v2', 'extracted', ?, ?, ?, ?, 'DateTimeOriginal', ?, ?, 1);`
      )
      .run(
        f2.id,
        f2.discoveryObservationId,
        '2024-06-15',
        2024,
        6,
        15,
        Date.UTC(2024, 5, 15),
        Date.now()
      )

    return { batch, f1, f2, f3 }
  }

  it('sets CURRENT_SCHEMA_VERSION >= 25 and upgrades a v24 database cleanly', () => {
    expect(CURRENT_SCHEMA_VERSION).toBeGreaterThanOrEqual(25)

    // Create a genuine v24 database using migrations 1..24 and upgrade it to v25+
    const legacyPath = join(tempDir, 'legacy-v24.db')
    const raw = new DatabaseSync(legacyPath)
    raw.exec(
      'CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY NOT NULL, name TEXT NOT NULL, applied_at_ms INTEGER NOT NULL);'
    )
    // Batch fixture DDL before closing and testing the actual on-disk upgrade.
    raw.exec('BEGIN')
    for (const m of MIGRATIONS.filter((mig) => mig.version <= 24)) {
      m.up(raw)
      raw
        .prepare('INSERT INTO schema_migrations (version, name, applied_at_ms) VALUES (?, ?, ?);')
        .run(m.version, m.name, 1000)
    }
    raw.exec('COMMIT')
    raw.close()

    const upgraded = CatalogDatabase.open({ catalogPath: legacyPath })
    expect(upgraded.getPeopleRepository().listIdentities({ filter: 'everyone' }).items).toEqual([])
    upgraded.close()
  })

  it('creates people and pet identities with aliases, birthdays, relationships, and manual observations', () => {
    const { f1, f2, f3 } = seedSamplePhotos()
    const repo = catalog.getPeopleRepository()

    const dobby = repo.createIdentity({
      kind: 'pet',
      species: 'dog',
      displayName: 'Dobby',
      aliases: ['Dobster', 'Little Dobby'],
      birthday: { precision: 'exact', isoDate: '2021-11-10' }
    })
    expect(dobby.id).toBeTruthy()
    expect(dobby.displayName).toBe('Dobby')
    expect(dobby.aliases.map((a) => a.alias)).toEqual(['Dobster', 'Little Dobby'])

    const grandchild1 = repo.createIdentity({
      kind: 'person',
      species: 'human',
      displayName: 'Alexandria',
      birthday: { precision: 'approximate', isoDate: '2018-06-01', windowDays: 14 },
      relationships: [{ label: 'Grandchild' }]
    })
    const rabbit = repo.createIdentity({
      kind: 'pet',
      species: 'rabbit',
      displayName: 'Clover',
      birthday: { precision: 'year', year: 2023 },
      relationships: [{ label: 'House Bunny' }]
    })

    expect(grandchild1.relationships[0]!.label).toBe('Grandchild')
    expect(rabbit.species).toBe('rabbit')

    // Tag f1 (2022), f2 (2024), and f3 (undated) with Dobby; also tag f1 with Alexandria (multiple individuals in one photo!)
    const obsDobby1 = repo.createManualObservation({
      fileLocationId: f1.id,
      subjectKind: 'pet',
      species: 'dog',
      bbox: { x: 0.1, y: 0.2, w: 0.3, h: 0.4 },
      identityId: dobby.id
    })
    const obsAlex1 = repo.createManualObservation({
      fileLocationId: f1.id,
      subjectKind: 'human_face',
      species: 'human',
      bbox: { x: 0.55, y: 0.15, w: 0.2, h: 0.25 },
      identityId: grandchild1.id
    })
    repo.createManualObservation({
      fileLocationId: f2.id,
      subjectKind: 'pet',
      species: 'dog',
      bbox: { x: 0.2, y: 0.2, w: 0.4, h: 0.5 },
      identityId: dobby.id
    })
    repo.createManualObservation({
      fileLocationId: f3.id,
      subjectKind: 'pet',
      species: 'dog',
      bbox: { x: 0.3, y: 0.3, w: 0.3, h: 0.3 },
      identityId: dobby.id
    })

    const f1Obs = repo.getPhotoObservations(f1.id)
    expect(f1Obs).toHaveLength(2)
    expect(f1Obs.map((o) => o.identityId).sort()).toEqual([dobby.id, grandchild1.id].sort())
    expect(obsDobby1.assignmentState).toBe('confirmed')
    expect(obsAlex1.assignmentState).toBe('confirmed')

    // Chronological ordering oldest_first vs newest_first + separate unknownDatePhotos
    const oldestFirst = repo.getIdentityPhotos({
      identityId: dobby.id,
      sortOrder: 'oldest_first'
    })
    expect(oldestFirst.datedPhotos.map((p) => p.fileName)).toEqual([
      'dobby_2022.jpg',
      'dobby_2024.jpg'
    ])
    expect(oldestFirst.unknownDatePhotos.map((p) => p.fileName)).toEqual(['dobby_undated_scan.jpg'])

    const newestFirst = repo.getIdentityPhotos({
      identityId: dobby.id,
      sortOrder: 'newest_first'
    })
    expect(newestFirst.datedPhotos.map((p) => p.fileName)).toEqual([
      'dobby_2024.jpg',
      'dobby_2022.jpg'
    ])

    // User date annotation overrides undated scan for timeline without touching source metadata
    repo.setPhotoUserDateAnnotation({
      fileLocationId: f3.id,
      datePrecision: 'year',
      dateFrom: '2020-01-01',
      dateTo: '2020-12-31',
      displayLabel: '2020 (user note)'
    })
    const afterDateNote = repo.getIdentityPhotos({
      identityId: dobby.id,
      sortOrder: 'oldest_first'
    })
    expect(afterDateNote.datedPhotos.map((p) => p.fileName)).toEqual([
      'dobby_undated_scan.jpg',
      'dobby_2022.jpg',
      'dobby_2024.jpg'
    ])
    expect(afterDateNote.unknownDatePhotos).toHaveLength(0)
  })

  it('persists rejections across restarts, supports transactional merge/split/undo, and deletes identity without touching files', () => {
    const { f1, f2 } = seedSamplePhotos()
    const sentinelFile = join(tempDir, 'sentinel.jpg')
    writeFileSync(sentinelFile, 'original-bytes')

    const repo = catalog.getPeopleRepository()
    const dobby = repo.createIdentity({ kind: 'pet', species: 'dog', displayName: 'Dobby' })
    const molly = repo.createIdentity({ kind: 'pet', species: 'dog', displayName: 'Molly' })

    const obs1 = repo.createManualObservation({
      fileLocationId: f1.id,
      subjectKind: 'pet',
      species: 'dog',
      bbox: { x: 0.1, y: 0.1, w: 0.3, h: 0.3 },
      identityId: dobby.id
    })
    const obs2 = repo.createManualObservation({
      fileLocationId: f2.id,
      subjectKind: 'pet',
      species: 'dog',
      bbox: { x: 0.2, y: 0.2, w: 0.3, h: 0.3 },
      identityId: molly.id
    })

    // Reject Molly on obs1
    repo.assignObservation({ observationId: obs1.id, action: 'reject', identityId: molly.id })
    expect(repo.getRejectedIdentityIds(obs1.id)).toEqual([molly.id])

    // Merge Molly into Dobby
    repo.mergeIdentities({ sourceIdentityId: molly.id, targetIdentityId: dobby.id })
    expect(repo.getIdentityDetail(molly.id)).toBeNull()
    expect(repo.getIdentityDetail(dobby.id)!.photoCount).toBe(2)

    // Undo merge
    const undo1 = repo.undoLastAction()
    expect(undo1.undone).toBe(true)
    expect(repo.getIdentityDetail(molly.id)).not.toBeNull()
    expect(repo.getIdentityDetail(dobby.id)!.photoCount).toBe(1)

    // Split obs2 off Dobby after merging again
    repo.mergeIdentities({ sourceIdentityId: molly.id, targetIdentityId: dobby.id })
    const splitRes = repo.splitObservationsToNewIdentity({
      observationIds: [obs2.id],
      kind: 'pet',
      species: 'dog',
      displayName: 'Charlotte'
    })
    expect(splitRes.newIdentity.displayName).toBe('Charlotte')
    expect(splitRes.newIdentity.photoCount).toBe(1)
    expect(repo.getIdentityDetail(dobby.id)!.photoCount).toBe(1)

    // Close and reopen catalog to verify persistent rejections & state survive restart
    catalog.close()
    catalog = CatalogDatabase.open({ catalogPath: dbPath })
    const reopenedRepo = catalog.getPeopleRepository()
    expect(reopenedRepo.getRejectedIdentityIds(obs1.id)).toEqual([molly.id])

    // Delete identity without deleting any files
    reopenedRepo.deleteIdentity(splitRes.newIdentity.id)
    expect(reopenedRepo.getIdentityDetail(splitRes.newIdentity.id)).toBeNull()
    expect(readFileSync(sentinelFile, 'utf8')).toBe('original-bytes')
  })

  it('restores linked relationships, aliases, and unreliable_exif suppression cleanly after delete+undo', () => {
    const { f1 } = seedSamplePhotos()
    const repo = catalog.getPeopleRepository()

    const mom = repo.createIdentity({
      kind: 'person',
      displayName: 'Sarah',
      aliases: ['Mom']
    })
    const daughter = repo.createIdentity({
      kind: 'person',
      displayName: 'Alexandria',
      relationships: [{ label: 'Daughter', relatedToIdentityId: mom.id }]
    })
    repo.addRelationship({
      identityId: mom.id,
      label: 'Mother',
      relatedToIdentityId: daughter.id
    })

    repo.createManualObservation({
      fileLocationId: f1.id,
      subjectKind: 'human_face',
      species: 'human',
      bbox: { x: 0.2, y: 0.2, w: 0.3, h: 0.3 },
      identityId: daughter.id
    })

    // Mark EXIF unreliable without a replacement date -> photo must move to unknownDatePhotos with null captureDate
    repo.setPhotoUserDateAnnotation({
      fileLocationId: f1.id,
      datePrecision: 'unreliable_exif',
      dateFrom: null,
      displayLabel: null
    })
    const beforeDeletePhotos = repo.getIdentityPhotos({ identityId: daughter.id })
    expect(beforeDeletePhotos.datedPhotos).toHaveLength(0)
    expect(beforeDeletePhotos.unknownDatePhotos).toHaveLength(1)
    expect(beforeDeletePhotos.unknownDatePhotos[0]?.captureDate).toBeNull()
    expect(beforeDeletePhotos.unknownDatePhotos[0]?.dateSource).toBe('unknown')

    // Delete Alexandria (who has both incoming and outgoing relationships) then Undo
    repo.deleteIdentity(daughter.id)
    expect(repo.getIdentityDetail(daughter.id)).toBeNull()
    expect(repo.getIdentityDetail(mom.id)!.relationships).toHaveLength(0)

    const undoDelete = repo.undoLastAction()
    expect(undoDelete.undone).toBe(true)
    const restored = repo.getIdentityDetail(daughter.id)
    expect(restored).not.toBeNull()
    expect(restored!.photoCount).toBe(1)
    expect(restored!.relationships).toHaveLength(1)
    expect(restored!.relationships[0]?.relatedToIdentityId).toBe(mom.id)
    expect(repo.getIdentityDetail(mom.id)!.relationships).toHaveLength(1)
  })

  it('batches rejection lookups in getObservationsPendingMatching instead of N+1 queries', () => {
    const { f1, f2 } = seedSamplePhotos()
    const repo = catalog.getPeopleRepository()

    const dobby = repo.createIdentity({ kind: 'pet', species: 'dog', displayName: 'Dobby' })
    const molly = repo.createIdentity({ kind: 'pet', species: 'dog', displayName: 'Molly' })

    const vec = new Float32Array(384)
    vec[0] = 1
    const embed = {
      modelId: 'onnx-community/dinov2-small-ONNX',
      modelCommit: '08c606e3123472a388efa59181b727d428f69bbd',
      modelManifestSha256: 'test-manifest',
      preprocessingVersion: 'rtdetr-640-tight-dinov2-center-patch-cls@v1',
      vector: vec
    }

    const [obs1Id] = repo.saveAutoObservationsForPhoto({
      fileLocationId: f1.id,
      discoveryObservationId: f1.discoveryObservationId,
      contentSha256: null,
      contentRevision: 'rev-1',
      humanModelVersion: null,
      petModelVersion: 'rtdetr-r50vd-q+dinov2-small@v1',
      status: 'analyzed',
      observations: [
        {
          fileLocationId: f1.id,
          discoveryObservationId: f1.discoveryObservationId,
          contentSha256: null,
          contentRevision: 'rev-1',
          subjectKind: 'pet',
          species: 'dog',
          bbox: { x: 0.1, y: 0.1, w: 0.4, h: 0.4 },
          detectorModelId: 'onnx-community/rtdetr_r50vd',
          detectorVersion: 'b5266597ef253407995497df94da34f244bbec05',
          detectionConfidence: 0.95,
          qualityScore: 0.9,
          embedding: embed
        }
      ]
    })
    const [obs2Id] = repo.saveAutoObservationsForPhoto({
      fileLocationId: f2.id,
      discoveryObservationId: f2.discoveryObservationId,
      contentSha256: null,
      contentRevision: 'rev-2',
      humanModelVersion: null,
      petModelVersion: 'rtdetr-r50vd-q+dinov2-small@v1',
      status: 'analyzed',
      observations: [
        {
          fileLocationId: f2.id,
          discoveryObservationId: f2.discoveryObservationId,
          contentSha256: null,
          contentRevision: 'rev-2',
          subjectKind: 'pet',
          species: 'dog',
          bbox: { x: 0.2, y: 0.2, w: 0.4, h: 0.4 },
          detectorModelId: 'onnx-community/rtdetr_r50vd',
          detectorVersion: 'b5266597ef253407995497df94da34f244bbec05',
          detectionConfidence: 0.94,
          qualityScore: 0.85,
          embedding: embed
        }
      ]
    })

    // Record rejections on obs1 for both identities, none on obs2
    repo.assignObservation({
      observationId: obs1Id!,
      action: 'reject',
      identityId: dobby.id
    })
    repo.assignObservation({
      observationId: obs1Id!,
      action: 'reject',
      identityId: molly.id
    })

    const spy = vi.spyOn(repo, 'getRejectedIdentityIds')
    const pending = repo.getObservationsPendingMatching({ subjectKind: 'pet' })
    expect(spy).not.toHaveBeenCalled()

    const p1 = pending.find((p) => p.observationId === obs1Id)
    const p2 = pending.find((p) => p.observationId === obs2Id)
    expect(p1?.rejectedIdentityIds).toEqual([dobby.id, molly.id].sort())
    expect(p2?.rejectedIdentityIds).toEqual([])
  })
})
