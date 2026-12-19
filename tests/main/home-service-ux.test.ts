// @vitest-environment node
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CatalogDatabase } from '../../src/main/services/catalog'
import { HomeService } from '../../src/main/services/home/home-service'
import { generateDeterministicMemories } from '../../src/main/services/home/memories'

describe('HomeService consumer UX refinements', () => {
  let root: string
  let catalog: CatalogDatabase
  let srcDir: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'pv-home-ux-'))
    srcDir = join(root, 'photos')
    mkdirSync(srcDir, { recursive: true })
    catalog = CatalogDatabase.open({ catalogPath: join(root, 'catalog.db') })
  })

  afterEach(() => {
    if (!catalog.isClosed()) catalog.close()
    rmSync(root, { recursive: true, force: true })
  })

  function seedPhoto(name: string, discoveredAtMs: number, captureDateIso?: string): number {
    const filePath = join(srcDir, name)
    writeFileSync(filePath, name)
    catalog.persistDiscoveryBatch(srcDir, [
      {
        originalPath: filePath,
        fileName: name,
        extension: '.jpg',
        byteSize: name.length,
        birthtimeMs: discoveredAtMs,
        mtimeMs: discoveredAtMs,
        discoveredAtMs,
        category: 'photo',
        mediaKind: 'photo'
      }
    ])
    const row = catalog
      .getRawDb()
      .prepare('SELECT id FROM file_locations WHERE file_name = ?')
      .get(name) as { id: number }
    if (captureDateIso) {
      catalog
        .getRawDb()
        .prepare(
          `INSERT INTO photo_user_date_annotations (file_location_id, date_precision, date_from, created_at_ms, updated_at_ms)
           VALUES (?, 'exact', ?, ?, ?)`
        )
        .run(row.id, captureDateIso, discoveredAtMs, discoveredAtMs)
    }
    return row.id
  }

  it('returns a unified recentMedia.items list ordered by recently_added or date_taken without hiding undated photos', async () => {
    const base = Date.UTC(2026, 11, 18, 12, 0, 0)
    const idOldUndated = seedPhoto('undated_old.jpg', base - 10_000)
    const idDatedOlder = seedPhoto('dated_2021.jpg', base - 5_000, '2021-12-18')
    const idNewUndated = seedPhoto('undated_new.jpg', base)

    const svc = new HomeService({ catalog })
    const byAdded = await svc.getOverview({ nowMs: base, mediaSort: 'recently_added' })
    expect(byAdded.recentMedia.items.map((p) => p.id)).toEqual([
      idNewUndated,
      idDatedOlder,
      idOldUndated
    ])

    const byDate = await svc.getOverview({ nowMs: base, mediaSort: 'date_taken' })
    // Dated photo comes first, undated photos follow without being hidden or given fabricated dates
    expect(byDate.recentMedia.items.map((p) => p.id)).toEqual([
      idDatedOlder,
      idNewUndated,
      idOldUndated
    ])
    const undated = byDate.recentMedia.items.find((p) => p.id === idNewUndated)
    expect(undated?.inferredCaptureTimeMs).toBeNull()
  })

  it('uses calm consumer backup phrasing and never duplicates backup/search setup in suggestions', async () => {
    const base = Date.UTC(2026, 11, 18, 12, 0, 0)
    seedPhoto('a.jpg', base)

    const svc = new HomeService({ catalog, isSearchModelReady: () => false })
    const overview = await svc.getOverview({ nowMs: base })

    expect(overview.backupStatus.state).toBe('catalog_only_warning')
    expect(overview.backupStatus.headline).toBe('Set up a backup')
    expect(overview.backupStatus.detail).toMatch(/not copied|not backed up/i)
    // No duplicate backup or nagging search-setup suggestions on Home
    expect(overview.suggestions.find((s) => s.kind === 'backup_unprotected')).toBeUndefined()
    expect(overview.suggestions.find((s) => s.kind === 'finish_search_setup')).toBeUndefined()
  })

  it('avoids repeating identical single-photo memories across multiple cards and labels collections as Albums', () => {
    const now = Date.UTC(2026, 11, 18, 12, 0, 0)
    const id1 = seedPhoto('one_year.jpg', now - 1000, '2025-12-18')
    const id2 = seedPhoto('five_year.jpg', now - 2000, '2021-12-18')
    const col = catalog.createCollection({ name: 'Summer Trip' })
    const photo1 = catalog.getFileLocationById(id1)!
    const disc1 = catalog
      .getRawDb()
      .prepare(
        'SELECT id, byte_size, filesystem_mtime_ms FROM discovery_observations WHERE file_location_id = ?'
      )
      .get(id1) as { id: number; byte_size: number; filesystem_mtime_ms: number | null }
    const photo2 = catalog.getFileLocationById(id2)!
    const disc2 = catalog
      .getRawDb()
      .prepare(
        'SELECT id, byte_size, filesystem_mtime_ms FROM discovery_observations WHERE file_location_id = ?'
      )
      .get(id2) as { id: number; byte_size: number; filesystem_mtime_ms: number | null }
    catalog.addCollectionMember({
      collectionId: col.id,
      fileLocationId: photo1.id,
      expectedRevision: `rev:${disc1.id}:${disc1.byte_size}:${disc1.filesystem_mtime_ms ?? 'null'}:unhashed`
    })
    catalog.addCollectionMember({
      collectionId: col.id,
      fileLocationId: photo2.id,
      expectedRevision: `rev:${disc2.id}:${disc2.byte_size}:${disc2.filesystem_mtime_ms ?? 'null'}:unhashed`
    })

    const memories = generateDeterministicMemories(catalog, now)
    // Exact 1-year and 5-year cards should appear; redundant rollups overlapping solely those same photos should not repeat them
    const keys = memories.map((m) => m.kind)
    expect(keys).toContain('one_year_ago')
    expect(keys).toContain('five_years_ago')
    expect(keys).not.toContain('on_this_day')
    expect(keys).not.toContain('this_month_previous_years')
    expect(id2).toBeGreaterThan(0)

    const albumMem = memories.find((m) => m.kind === 'named_collection')
    expect(albumMem?.subtitle).toMatch(/^Album · /)
  })
})
