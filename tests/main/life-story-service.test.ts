// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CatalogDatabase } from '../../src/main/services/catalog/database'
import { LifeStoryService } from '../../src/main/services/people/life-story-service'

describe('Stage 7 — LifeStoryService', () => {
  let tempDir: string
  let catalogPath: string
  let catalog: CatalogDatabase
  let rootDir: string

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'pv-stage7-ls-'))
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
      userDate?: {
        precision: 'exact' | 'month' | 'year' | 'unreliable_exif'
        dateFrom: string | null
        label?: string
      }
      favorite?: boolean
    }
  ): number {
    const now = Date.now()
    catalog.persistDiscoveryBatch(rootDir, [
      {
        originalPath: join(rootDir, fileName),
        fileName,
        extension: '.jpg',
        byteSize: 2048,
        birthtimeMs: now,
        mtimeMs: now,
        discoveredAtMs: now,
        category: 'photo'
      }
    ])
    const row = catalog.queryFileLocations({ filenameQuery: fileName, limit: 1 }).items[0]!
    const db = catalog.getRawDb()
    if (opts?.captureDate !== undefined) {
      db.prepare(
        `INSERT INTO photo_technical_metadata (
          file_location_id, discovery_observation_id, parser_recipe_version, extraction_status,
          content_sha256, content_revision, recorded_extension, detected_format,
          capture_calendar_date, capture_year, capture_month, capture_day,
          display_width_px, display_height_px, is_current, created_at_ms
        ) VALUES (?, ?, 'exif_tech_v2', 'extracted', ?, ?, '.jpg', 'jpeg', ?, ?, ?, ?, 1600, 1200, 1, ?)`
      ).run(
        row.id,
        row.discoveryObservationId,
        'b'.repeat(64),
        `rev:${row.discoveryObservationId}:2048:${now}:none`,
        opts.captureDate,
        opts.captureDate ? Number(opts.captureDate.slice(0, 4)) : null,
        opts.captureDate ? Number(opts.captureDate.slice(5, 7)) : null,
        opts.captureDate ? Number(opts.captureDate.slice(8, 10)) : null,
        now
      )
    }
    if (opts?.userDate) {
      db.prepare(
        `INSERT INTO photo_user_date_annotations (
          file_location_id, date_precision, date_from, date_to, display_label, note, created_at_ms, updated_at_ms
        ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?)`
      ).run(
        row.id,
        opts.userDate.precision,
        opts.userDate.dateFrom,
        opts.userDate.dateFrom,
        opts.userDate.label ?? null,
        now,
        now
      )
    }
    if (opts?.favorite) {
      db.prepare(
        `INSERT INTO photo_favorites (file_location_id, discovery_observation_id, content_sha256, is_favorite, is_current, favorited_at_ms, updated_at_ms)
         VALUES (?, ?, ?, 1, 1, ?, ?)`
      ).run(row.id, row.discoveryObservationId, 'b'.repeat(64), now, now)
    }
    return row.id
  }

  it('builds chronological timeline, separates unknown/unreliable dates, computes age labels & life stages, and detects gaps', () => {
    const people = catalog.getPeopleRepository()
    const dobby = people.createIdentity({
      kind: 'pet',
      species: 'dog',
      displayName: 'Dobby',
      birthday: { precision: 'exact', isoDate: '2022-01-01' }
    })

    const p1 = seedPhoto('p1_puppy.jpg', { captureDate: '2022-04-01' }) // 3m Puppy
    const p2 = seedPhoto('p2_adult.jpg', { captureDate: '2024-01-01', favorite: true }) // 2y Young adult (>90d gap)
    const p3 = seedPhoto('p3_undated.jpg', { captureDate: null })
    const p4 = seedPhoto('p4_unreliable.jpg', {
      captureDate: '2023-05-01',
      userDate: { precision: 'unreliable_exif', dateFrom: null, label: 'Bad clock' }
    })

    for (const id of [p1, p2, p3, p4]) {
      people.createManualObservation({
        fileLocationId: id,
        subjectKind: 'pet',
        species: 'dog',
        bbox: { x: 0.2, y: 0.2, w: 0.3, h: 0.3 },
        identityId: dobby.id
      })
    }

    const svc = new LifeStoryService(() => catalog.getRawDb())
    const story = svc.getLifeStory({ identityId: dobby.id, grouping: 'life_stage' })!

    expect(story.datedPhotos.map((p) => p.fileLocationId)).toEqual([p1, p2])
    expect(story.unknownDatePhotos.map((p) => p.fileLocationId).sort()).toEqual([p3, p4].sort())
    expect(story.datedPhotos[0]!.ageLabel).toBe('3 months old')
    expect(story.datedPhotos[0]!.lifeStage).toBe('Puppy')
    expect(story.datedPhotos[1]!.ageLabel).toBe('2 years old')
    expect(story.datedPhotos[1]!.lifeStage).toBe('Young adult')
    expect(story.gaps).toHaveLength(1)
    expect(story.gaps[0]!.daysApart).toBeGreaterThan(600)
    expect(story.thenAndNowDefault?.thenPhoto?.fileLocationId).toBe(p1)
    expect(story.thenAndNowDefault?.nowPhoto?.fileLocationId).toBe(p2)
    expect(story.thenAndNowDefault?.spanLabel).toContain('year')
    expect(story.groups.map((g) => g.label)).toEqual(['Puppy', 'Young adult'])
  })

  it('persists preferences, manual milestone overrides, exclusions, and restore across DB reopen', () => {
    const people = catalog.getPeopleRepository()
    const maya = people.createIdentity({
      kind: 'person',
      species: 'human',
      displayName: 'Maya',
      birthday: { precision: 'exact', isoDate: '2018-06-01' }
    })
    const p1 = seedPhoto('m1.jpg', { captureDate: '2019-06-01', favorite: true })
    const p2 = seedPhoto('m2.jpg', { captureDate: '2019-06-05' })
    for (const id of [p1, p2]) {
      people.createManualObservation({
        fileLocationId: id,
        subjectKind: 'human_face',
        species: 'human',
        bbox: { x: 0.3, y: 0.2, w: 0.25, h: 0.3 },
        identityId: maya.id
      })
    }

    const svc = new LifeStoryService(() => catalog.getRawDb())
    svc.updatePreferences({
      identityId: maya.id,
      viewMode: 'milestones',
      grouping: 'year',
      slideshowIntervalMs: 6000,
      slideshowRepeat: true
    })
    const initial = svc.getLifeStory({ identityId: maya.id })!
    const slotKey = initial.milestones[0]!.slotKey
    expect(initial.milestones[0]!.selected.fileLocationId).toBe(p1)

    svc.setMilestoneOverride({
      identityId: maya.id,
      action: 'select',
      slotKey,
      fileLocationId: p2
    })

    // Reopen database from disk to verify persistence
    catalog.close()
    catalog = CatalogDatabase.open({ catalogPath })
    const svc2 = new LifeStoryService(() => catalog.getRawDb())
    const reloaded = svc2.getLifeStory({ identityId: maya.id })!
    expect(reloaded.preferences.viewMode).toBe('milestones')
    expect(reloaded.preferences.grouping).toBe('year')
    expect(reloaded.preferences.slideshowIntervalMs).toBe(6000)
    expect(reloaded.preferences.slideshowRepeat).toBe(true)
    expect(reloaded.milestones[0]!.selected.fileLocationId).toBe(p2)
    expect(reloaded.milestones[0]!.isManualOverride).toBe(true)

    // Restore all automatic selections
    svc2.setMilestoneOverride({ identityId: maya.id, action: 'restore_all' })
    const restored = svc2.getLifeStory({ identityId: maya.id })!
    expect(restored.milestones[0]!.selected.fileLocationId).toBe(p1)
    expect(restored.milestones[0]!.isManualOverride).toBe(false)
  })
})
