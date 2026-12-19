// @vitest-environment node
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CatalogDatabase } from '../../src/main/services/catalog/database'
import { buildPhotoFilterClauses } from '../../src/main/services/catalog/photo-filter-sql'
import { HomeService } from '../../src/main/services/home/home-service'

describe('Review Fixes: Privacy, Backup Accuracy, Favorites, and SQL Filters', () => {
  let rootDir: string
  let photosDir: string
  let catalog: CatalogDatabase

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'pv-review-fix-'))
    photosDir = join(rootDir, 'photos')
    mkdirSync(photosDir, { recursive: true })
    catalog = CatalogDatabase.open({ catalogPath: join(rootDir, 'catalog.db') })
  })

  afterEach(() => {
    if (!catalog.isClosed()) catalog.close()
    rmSync(rootDir, { recursive: true, force: true })
  })

  async function seedPhoto(fileName: string) {
    const p = join(photosDir, fileName)
    const buf = await sharp({
      create: { width: 80, height: 80, channels: 3, background: { r: 100, g: 130, b: 160 } }
    })
      .jpeg()
      .toBuffer()
    writeFileSync(p, buf)
    const st = statSync(p)
    const sha = createHash('sha256').update(buf).digest('hex')
    catalog.persistDiscoveryBatch(photosDir, [
      {
        originalPath: p,
        fileName,
        extension: '.jpg',
        category: 'photo',
        byteSize: buf.length,
        birthtimeMs: st.birthtimeMs,
        mtimeMs: st.mtimeMs,
        discoveredAtMs: Date.now()
      }
    ])
    catalog.recordHashObservation({
      originalPath: p,
      sha256: sha,
      observedByteSize: buf.length,
      observedMtimeMs: st.mtimeMs,
      hashedAtMs: Date.now()
    })
    return { loc: catalog.getFileLocationByPath(p)!, sha }
  }

  it('redacts hidden/ignored identities from getPhotoObservations, getReviewQueue, getConfirmedReferenceVectors, and Home review counts', async () => {
    const { loc, sha } = await seedPhoto('secret_person.jpg')
    const { loc: reviewLoc, sha: reviewSha } = await seedPhoto('review_candidate.jpg')
    const repo = catalog.getPeopleRepository()

    const hiddenId = repo.createIdentity({
      kind: 'person',
      species: 'human',
      displayName: 'Private Person'
    })
    repo.updateIdentity({ identityId: hiddenId.id, isHidden: true })

    const obs = repo.createManualObservation({
      fileLocationId: loc.id,
      subjectKind: 'human_face',
      species: 'human',
      bbox: { x: 0.2, y: 0.2, w: 0.3, h: 0.3 },
      identityId: hiddenId.id
    })

    // Confirmed hidden reference vector must NOT participate in matching
    expect(repo.getConfirmedReferenceVectors({ subjectKind: 'human_face' })).toHaveLength(0)

    // Photo observations for viewer must NOT leak hidden identity ID or name
    const photoObs = repo.getPhotoObservations(loc.id)
    expect(photoObs).toHaveLength(1)
    expect(photoObs[0]!.id).toBe(obs.id)
    expect(photoObs[0]!.identityId).toBeNull()
    expect(photoObs[0]!.identityName).toBeNull()

    // A needs_review observation pointing to a hidden identity must be excluded from Home review count and review queue
    const reviewObsIds = repo.saveAutoObservationsForPhoto({
      fileLocationId: reviewLoc.id,
      discoveryObservationId: reviewLoc.discoveryObservationId,
      contentSha256: reviewSha,
      contentRevision: 'r-rev',
      humanModelVersion: '1',
      petModelVersion: null,
      status: 'analyzed',
      observations: [
        {
          fileLocationId: reviewLoc.id,
          discoveryObservationId: reviewLoc.discoveryObservationId,
          contentSha256: reviewSha,
          contentRevision: 'r-rev',
          subjectKind: 'human_face',
          species: 'human',
          bbox: { x: 0.1, y: 0.1, w: 0.3, h: 0.3 },
          detectorModelId: 'yunet',
          detectorVersion: '1',
          detectionConfidence: 0.9,
          qualityScore: 0.8
        }
      ]
    })
    repo.applyMatchDecisions([
      {
        observationId: reviewObsIds[0]!,
        identityId: null,
        assignmentState: 'needs_review',
        suggestedIdentityId: hiddenId.id,
        suggestionScore: 0.33,
        suggestionMargin: 0.1,
        suggestionReason: 'Possible match'
      }
    ])

    expect(repo.getReviewQueue().totalCount).toBe(0)
    const homeSvc = new HomeService({ catalog })
    const overview = await homeSvc.getOverview()
    expect(overview.peopleRow.needsReviewCount).toBe(0)

    // Photo review item also includes isFavorite metadata accurately
    catalog.setPhotoFavorite({ fileLocationId: loc.id, isFavorite: true })
    const hiddenPhotos = repo.getIdentityPhotos({ identityId: hiddenId.id })
    expect(hiddenPhotos.datedPhotos.length + hiddenPhotos.unknownDatePhotos.length).toBe(2)
    const favPhoto = hiddenPhotos.unknownDatePhotos.find((p) => p.fileLocationId === loc.id)
    expect(favPhoto?.isFavorite).toBe(true)

    void sha
  })

  it('never reports green protected status when latest backup job is paused or catalog has zero items', async () => {
    const db = catalog.getRawDb()
    const now = Date.now()
    db.prepare(
      'INSERT INTO sources (root_path, normalized_root_path, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?)'
    ).run(photosDir, photosDir.toLowerCase(), now, now)

    const backupRepo = catalog.getBackupRepository()
    const dest = backupRepo.createDestination({
      name: 'External Drive',
      kind: 'local_fs',
      targetPath: join(rootDir, 'backup-dest')
    })
    backupRepo.updateDestination(dest.id, {
      lastVerifiedSnapshotId: 'snap-ok-0',
      lastVerifiedAtMs: now - 60_000
    })

    // Even with a verified destination, 0 cataloged items must NOT claim "protected"
    const svc = new HomeService({ catalog })
    const zeroOv = await svc.getOverview({ nowMs: now })
    expect(zeroOv.backupStatus.state).not.toBe('protected')

    // Seed a cataloged photo + verified vault copy, then add a paused backup job
    const { loc, sha } = await seedPhoto('backed_up.jpg')
    const vaultId = 'vault-test-1'
    catalog.registerVault({
      vaultId,
      vaultPath: join(rootDir, 'vault'),
      name: 'V',
      createdAtMs: now
    })
    catalog.recordVaultCopy({
      vaultId,
      sha256: sha,
      byteSize: loc.byteSize,
      relativePath: 'v/backed_up.jpg',
      manifestRelativePath: 'v/backed_up.manifest.json',
      verifiedAtMs: now - 120_000
    })

    backupRepo.createJob({
      destinationId: dest.id,
      snapshotId: 'snap-paused-1',
      status: 'paused'
    })

    const pausedOv = await svc.getOverview({ nowMs: now })
    expect(pausedOv.backupStatus.state).toBe('needs_attention')
    expect(pausedOv.backupStatus.headline).toMatch(/paused/i)
  })

  it('builds self-contained EXISTS clause for onlyFavorites without requiring outer pf alias join', () => {
    const built = buildPhotoFilterClauses({ onlyFavorites: true })
    expect(built.conditions.join(' ')).toContain('EXISTS')
    expect(built.conditions.join(' ')).toContain('photo_favorites')
  })
})
