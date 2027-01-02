// @vitest-environment node
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import sharp from 'sharp'
import { CatalogDatabase } from '../../src/main/services/catalog/database'
import { HomeService } from '../../src/main/services/home/home-service'

describe('HomeService & Deterministic Memories', () => {
  let rootDir: string
  let photosDir: string
  let docsDir: string
  let catalog: CatalogDatabase

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'pv-home-svc-'))
    photosDir = join(rootDir, 'photos')
    docsDir = join(rootDir, 'docs')
    mkdirSync(photosDir, { recursive: true })
    mkdirSync(docsDir, { recursive: true })
    catalog = CatalogDatabase.open({ catalogPath: join(rootDir, 'catalog.db') })
  })

  afterEach(() => {
    if (!catalog.isClosed()) catalog.close()
    rmSync(rootDir, { recursive: true, force: true })
  })

  async function seedPhoto(params: {
    fileName: string
    rgb: { r: number; g: number; b: number }
    observedAtMs: number
    mtimeMs?: number
    captureDate?: string | null
    captureLocalIso?: string | null
    duplicateBytesOf?: Buffer
  }) {
    const p = join(photosDir, params.fileName)
    const buf =
      params.duplicateBytesOf ??
      (await sharp({
        create: { width: 100, height: 80, channels: 3, background: params.rgb }
      })
        .jpeg()
        .toBuffer())
    writeFileSync(p, buf)
    const st = statSync(p)
    const sha = createHash('sha256').update(buf).digest('hex')
    catalog.persistDiscoveryBatch(photosDir, [
      {
        originalPath: p,
        fileName: params.fileName,
        extension: '.jpg',
        category: 'photo',
        byteSize: buf.length,
        birthtimeMs: st.birthtimeMs,
        mtimeMs: params.mtimeMs ?? st.mtimeMs,
        discoveredAtMs: params.observedAtMs
      }
    ])
    catalog.recordHashObservation({
      originalPath: p,
      sha256: sha,
      observedByteSize: buf.length,
      observedMtimeMs: params.mtimeMs ?? st.mtimeMs,
      hashedAtMs: params.observedAtMs
    })
    const rec = catalog.getFileLocationByPath(p)!
    if (params.captureDate) {
      const yr = Number(params.captureDate.slice(0, 4))
      const mo = Number(params.captureDate.slice(5, 7))
      const dy = Number(params.captureDate.slice(8, 10))
      const localIso = params.captureLocalIso ?? `${params.captureDate}T12:00:00`
      const utcMs = Date.parse(`${localIso}Z`)
      catalog
        .getRawDb()
        .prepare(
          `
          INSERT INTO photo_technical_metadata (
            file_location_id, discovery_observation_id, parser_recipe_version, extraction_status,
            content_sha256, content_revision, observed_byte_size, observed_mtime_ms,
            recorded_extension, detected_format, extension_format_mismatch,
            encoded_width_px, encoded_height_px, exif_orientation, display_width_px, display_height_px,
            capture_date_source_tag, raw_capture_date_text, capture_timezone_status,
            capture_calendar_date, capture_year, capture_month, capture_day,
            capture_local_iso, capture_utc_epoch_ms,
            gps_status, unknown_tag_count, created_at_ms, is_current
          ) VALUES (
            ?, ?, 'exif_tech_v2', 'extracted',
            ?, ?, ?, ?,
            '.jpg', 'jpeg', 0,
            100, 80, 1, 100, 80,
            'DateTimeOriginal', ?, 'local_wall_clock_unknown_tz',
            ?, ?, ?, ?,
            ?, ?,
            'absent', 0, ?, 1
          );
        `
        )
        .run(
          rec.id,
          rec.discoveryObservationId,
          sha,
          catalog.getPhotoRevisionString(rec.id),
          buf.length,
          params.mtimeMs ?? st.mtimeMs,
          params.captureDate,
          params.captureDate,
          yr,
          mo,
          dy,
          localIso,
          utcMs,
          params.observedAtMs
        )
    }
    return { rec, buf, sha }
  }

  it('reports empty, unavailable source, and honest catalog-only / partial / failed backup states (never false green)', async () => {
    const svc = new HomeService({ catalog })
    const emptyOverview = await svc.getOverview({ nowMs: Date.UTC(2026, 11, 18) })
    expect(emptyOverview.libraryState).toBe('empty')
    expect(emptyOverview.backupStatus.state).toBe('not_configured')

    // Add a photo without vault copy -> catalog_only_warning even if a backup dest exists
    await seedPhoto({
      fileName: 'only_cataloged.jpg',
      rgb: { r: 200, g: 50, b: 50 },
      observedAtMs: 1_700_000_000_000
    })

    const dest = catalog.getBackupRepository().createDestination({
      name: 'USB',
      kind: 'local_fs',
      targetPath: join(rootDir, 'backup-usb')
    })
    catalog.getBackupRepository().updateDestination(dest.id, {
      lastVerifiedSnapshotId: '2026-12-18T00-00-00Z_12345678',
      lastVerifiedAtMs: Date.UTC(2026, 11, 18)
    })

    const catalogOnlyOverview = await svc.getOverview({ nowMs: Date.UTC(2026, 11, 18) })
    expect(catalogOnlyOverview.libraryState).toBe('catalog_only')
    expect(catalogOnlyOverview.backupStatus.state).toBe('catalog_only_warning')
    expect(catalogOnlyOverview.backupStatus.unprotectedItemCount).toBe(1)

    // Remove photosDir on disk -> unavailable_sources state + critical non-dismissible suggestion
    rmSync(photosDir, { recursive: true, force: true })
    const unavailOverview = await svc.getOverview({ nowMs: Date.UTC(2026, 11, 18) })
    expect(unavailOverview.libraryState).toBe('unavailable_sources')
    expect(unavailOverview.unavailableSources).toEqual([photosDir])
    expect(
      unavailOverview.suggestions.some((s) => s.kind === 'unavailable_source' && !s.dismissible)
    ).toBe(true)
  })

  it('keeps capture dates separate from filesystem mtime, deduplicates presentation-only bursts/exact duplicates, and generates evidence-based memories with dismissal', async () => {
    const nowMs = Date.UTC(2026, 11, 18, 12, 0, 0) // 2026-12-18

    // Photo 1: exact duplicate pair + burst within 2 seconds on 2025-12-18 (One year ago!)
    const { buf: dupBuf } = await seedPhoto({
      fileName: 'anniversary_a.jpg',
      rgb: { r: 240, g: 120, b: 20 },
      observedAtMs: nowMs - 1000,
      captureDate: '2025-12-18',
      captureLocalIso: '2025-12-18T10:00:00'
    })
    await seedPhoto({
      fileName: 'anniversary_a_copy.jpg',
      rgb: { r: 240, g: 120, b: 20 },
      observedAtMs: nowMs - 900,
      captureDate: '2025-12-18',
      captureLocalIso: '2025-12-18T10:00:00',
      duplicateBytesOf: dupBuf
    })
    // Photo 2: 2021-12-18 (Five years ago!)
    await seedPhoto({
      fileName: 'five_years.jpg',
      rgb: { r: 20, g: 200, b: 90 },
      observedAtMs: nowMs - 500,
      captureDate: '2021-12-18',
      captureLocalIso: '2021-12-18T09:00:00'
    })
    // Photo 3: undated photo with an old mtime (must NOT be given an inferred capture date!)
    await seedPhoto({
      fileName: 'undated_scan.jpg',
      rgb: { r: 90, g: 90, b: 90 },
      observedAtMs: nowMs,
      mtimeMs: Date.UTC(2019, 0, 1),
      captureDate: null
    })

    const svc = new HomeService({ catalog })
    const overview = await svc.getOverview({ nowMs })

    // Presentation-only exact duplicate grouping: 2 dated unique photos shown instead of 3, DB still has 4!
    expect(overview.recentMedia.datedItems.map((p) => p.fileName)).toEqual([
      'anniversary_a.jpg',
      'five_years.jpg'
    ])
    expect(
      overview.recentMedia.recentlyAddedItems.some((p) => p.fileName === 'undated_scan.jpg')
    ).toBe(true)
    expect(overview.recentMedia.unknownCaptureDateCount).toBe(1)
    expect(catalog.countFileLocations()).toBe(4)

    const secondary = await svc.getSecondary({ nowMs })
    const titles = secondary.memories.map((m) => m.title)
    expect(titles).toContain('One year ago')
    expect(titles).toContain('Five years ago')
    // Must not invent holiday/trip/vacation titles
    expect(titles.join(' ')).not.toMatch(/holiday|vacation|trip/i)

    // Dismissing a memory hides it across calls until restored
    const oneYear = secondary.memories.find((m) => m.title === 'One year ago')!
    svc.dismissMemory(oneYear.key)
    const afterDismiss = await svc.getSecondary({ nowMs })
    expect(afterDismiss.memories.some((m) => m.key === oneYear.key)).toBe(false)

    // Querying memory photos returns bounded results
    const memPhotos = svc.getMemoryPhotos({ filterSpec: oneYear.filterSpec, offset: 0, limit: 20 })
    expect(memPhotos.items.map((p) => p.fileName)).toContain('anniversary_a.jpg')

    svc.restoreDismissedMemories()
    const afterRestore = await svc.getSecondary({ nowMs })
    expect(afterRestore.memories.some((m) => m.key === oneYear.key)).toBe(true)
  })

  it('sanitizes raw backup error messages and paths in HomeService backupStatus.detail', async () => {
    const destId = 'dest-home-err'
    const rawDb = catalog.getRawDb()
    rawDb
      .prepare(
        `INSERT INTO backup_destinations (
           id, name, kind, target_path, encryption_mode, is_enabled, created_at_ms, updated_at_ms
         ) VALUES (?, 'Test USB', 'local_fs', 'E:\\Backup', 'none', 1, 1000, 1000);`
      )
      .run(destId)
    rawDb
      .prepare(
        `INSERT INTO backup_jobs (
           id, destination_id, snapshot_id, status, total_object_count, completed_object_count,
           written_chunk_count, reused_chunk_count, total_logical_bytes, total_stored_bytes,
           transferred_bytes, error_code, error_message, created_at_ms, updated_at_ms
         ) VALUES (
           'job-err-1', ?, '2026-12-28T00-00-00Z_abc12345', 'failed', 10, 2,
           2, 0, 1000, 1000, 200, 'destination_disk_full',
           'Failed writing C:\\Users\\Ron Inouye\\My Vault\\chunk.bin (ENOSPC)',
           1000, 2000
         );`
      )
      .run(destId)

    const svc = new HomeService({ catalog })
    const overview = await svc.getOverview({ nowMs: Date.UTC(2026, 11, 28) })
    expect(overview.backupStatus.state).toBe('needs_attention')
    expect(overview.backupStatus.detail).not.toMatch(/ENOSPC|Ron Inouye|C:\\Users|chunk\.bin/i)
    expect(overview.backupStatus.detail).toMatch(/backup drive is full/i)
  })
})
