// @vitest-environment node
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { AnnotationJournal } from '../../src/main/services/annotations/journal'
import { CatalogDatabase } from '../../src/main/services/catalog/database'
import { runLocalBackup } from '../../src/main/services/backup/engine'
import { BackupRestoreError } from '../../src/main/services/backup/errors'
import {
  restoreRecoveryPointToIsolatedProfile,
  verifyRecoveryPoint
} from '../../src/main/services/backup/restore'
import { initializeVault } from '../../src/main/services/vault/identity'
import { writeVaultManifest } from '../../src/main/services/vault/manifest'
import type { VaultManifest } from '../../src/main/services/vault/types'

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex')
}

const tempRoots: string[] = []
afterEach(() => {
  while (tempRoots.length > 0) {
    rmSync(tempRoots.pop()!, { recursive: true, force: true })
  }
})

function createTempFixture() {
  const root = mkdtempSync(join(tmpdir(), 'pv-stage8-c1-'))
  tempRoots.push(root)
  const profileDir = join(root, 'profile')
  const annotationsDir = join(profileDir, 'annotations')
  const sourceDir = join(root, 'sources')
  const vaultDir = join(root, 'vault')
  const backupDir = join(root, 'backup-repo')
  const restoreRoot = join(root, 'restored')
  mkdirSync(profileDir, { recursive: true })
  mkdirSync(sourceDir, { recursive: true })
  mkdirSync(backupDir, { recursive: true })
  mkdirSync(restoreRoot, { recursive: true })
  return { root, profileDir, annotationsDir, sourceDir, vaultDir, backupDir, restoreRoot }
}

async function seedFullStage6And7Library(fx: ReturnType<typeof createTempFixture>) {
  const dbPath = join(fx.profileDir, 'vault-catalog.db')
  const journal = new AnnotationJournal({
    storageDir: fx.annotationsDir,
    sourceRoots: () => [fx.sourceDir],
    vaultPath: () => fx.vaultDir
  })
  await journal.initialize()

  const catalog = CatalogDatabase.open({ catalogPath: dbPath, journal })
  try {
    const now = Date.now()
    const photo1Bytes = Buffer.from('FAKE_JPEG_PHOTO_ONE_' + 'A'.repeat(128))
    const photo2Bytes = Buffer.from('FAKE_JPEG_PHOTO_TWO_' + 'B'.repeat(128))
    const photo1Hash = sha256Hex(photo1Bytes)
    const photo2Hash = sha256Hex(photo2Bytes)
    const p1Source = join(fx.sourceDir, 'dobby-beach.jpg')
    const p2Source = join(fx.sourceDir, 'molly-yard.jpg')
    writeFileSync(p1Source, photo1Bytes)
    writeFileSync(p2Source, photo2Bytes)

    catalog.persistDiscoveryBatch(fx.sourceDir, [
      {
        originalPath: p1Source,
        fileName: 'dobby-beach.jpg',
        extension: '.jpg',
        category: 'photo',
        byteSize: photo1Bytes.length,
        birthtimeMs: now - 10_000,
        mtimeMs: now - 10_000,
        discoveredAtMs: now
      },
      {
        originalPath: p2Source,
        fileName: 'molly-yard.jpg',
        extension: '.jpg',
        category: 'photo',
        byteSize: photo2Bytes.length,
        birthtimeMs: now - 9_000,
        mtimeMs: now - 9_000,
        discoveredAtMs: now
      }
    ])

    const locs = catalog.queryFileLocations({ limit: 10 }).items
    const loc1 = locs.find((l) => l.fileName === 'dobby-beach.jpg')!
    const loc2 = locs.find((l) => l.fileName === 'molly-yard.jpg')!

    catalog.recordHashObservationsBatch([
      {
        originalPath: p1Source,
        sha256: photo1Hash,
        observedByteSize: photo1Bytes.length,
        observedMtimeMs: loc1.filesystemMtimeMs,
        hashedAtMs: now
      },
      {
        originalPath: p2Source,
        sha256: photo2Hash,
        observedByteSize: photo2Bytes.length,
        observedMtimeMs: loc2.filesystemMtimeMs,
        hashedAtMs: now
      }
    ])

    const hashObs1 = catalog.getHashObservationsForFile(loc1.id).items[0]!
    const hashObs2 = catalog.getHashObservationsForFile(loc2.id).items[0]!
    const identity = initializeVault({ vaultPath: fx.vaultDir, vaultName: 'Stage 8 Test Vault' })
    catalog.registerVault({
      vaultId: identity.vaultId,
      vaultPath: fx.vaultDir,
      name: identity.vaultName,
      createdAtMs: identity.createdAtMs
    })

    const importJobId = 'stage8-import-job-1'
    catalog.createVaultImportJob({
      jobId: importJobId,
      vaultId: identity.vaultId,
      totalFiles: 2,
      totalBytes: photo1Bytes.length + photo2Bytes.length,
      items: [
        {
          fileLocationId: loc1.id,
          discoveryObservationId: loc1.discoveryObservationId!,
          hashObservationId: hashObs1.id,
          sha256: photo1Hash,
          byteSize: photo1Bytes.length
        },
        {
          fileLocationId: loc2.id,
          discoveryObservationId: loc2.discoveryObservationId!,
          hashObservationId: hashObs2.id,
          sha256: photo2Hash,
          byteSize: photo2Bytes.length
        }
      ]
    })

    const writeVaultItem = (
      loc: typeof loc1,
      hash: string,
      bytes: Buffer,
      hashObsId: number,
      fileName: string
    ) => {
      const prefix = hash.slice(0, 2)
      const relPath = `files/${prefix}/${hash}/${fileName}`
      const manifestRel = `files/${prefix}/${hash}/manifest.json`
      mkdirSync(join(fx.vaultDir, 'files', prefix, hash), { recursive: true })
      writeFileSync(join(fx.vaultDir, relPath), bytes)
      const copy = catalog.recordVaultCopy({
        vaultId: identity.vaultId,
        sha256: hash,
        byteSize: bytes.length,
        relativePath: relPath,
        manifestRelativePath: manifestRel,
        verifiedAtMs: now
      })
      const manifest: VaultManifest = {
        formatVersion: 1,
        vaultId: identity.vaultId,
        sha256: hash,
        byteSize: bytes.length,
        managedCopy: {
          relativePath: relPath,
          fileName,
          publishedAtMs: now,
          verifiedSha256: hash,
          verifiedByteSize: bytes.length
        },
        sources: [
          {
            fileLocationId: loc.id,
            originalPath: loc.originalPath,
            fileName,
            extension: '.jpg',
            category: 'photo',
            recordedFacts: {
              byteSize: bytes.length,
              filesystemBirthtimeMs: loc.filesystemBirthtimeMs,
              filesystemMtimeMs: loc.filesystemMtimeMs,
              firstDiscoveredAtMs: loc.firstDiscoveredAtMs,
              lastSeenAtMs: loc.lastSeenAtMs,
              discoveryObservationId: loc.discoveryObservationId!,
              hashObservationId: hashObsId,
              hashVerifiedAtMs: now
            },
            inferredMetadata: { inferredCaptureTimeMs: null },
            reviewDecisions: { isPreferred: true, duplicateReviewStatus: 'reviewed' },
            importResult: {
              importJobId,
              importedAtMs: now,
              verifiedSourceSha256: hash,
              verifiedSourceByteSize: bytes.length,
              sourceStability: {
                preCopyMtimeMs: loc.filesystemMtimeMs ?? 0,
                postCopyMtimeMs: loc.filesystemMtimeMs ?? 0,
                preCopyByteSize: bytes.length,
                postCopyByteSize: bytes.length
              }
            }
          }
        ]
      }
      writeVaultManifest(fx.vaultDir, manifest, importJobId)
      catalog.updateVaultImportItem({
        jobId: importJobId,
        fileLocationId: loc.id,
        status: 'completed',
        vaultCopyId: copy.id,
        completedAtMs: now
      })
      return relPath
    }

    const v1Rel = writeVaultItem(loc1, photo1Hash, photo1Bytes, hashObs1.id, 'dobby-beach.jpg')
    const v2Rel = writeVaultItem(loc2, photo2Hash, photo2Bytes, hashObs2.id, 'molly-yard.jpg')
    catalog.updateVaultImportStatus(importJobId, 'completed')

    // Seed annotations + collection
    const rev1 = `rev:${loc1.discoveryObservationId}:${photo1Bytes.length}:${loc1.filesystemMtimeMs}:${photo1Hash}`
    catalog.setPhotoAnnotation({
      fileLocationId: loc1.id,
      expectedRevision: rev1,
      expectedVersion: 0,
      rating: 5,
      flag: 'pick'
    })
    const collection = catalog.createCollection({ name: 'Stage 8 Memories' })
    catalog.addCollectionMember({
      collectionId: collection.id,
      fileLocationId: loc1.id,
      expectedRevision: rev1
    })

    // Seed Stage 6 & 7 identities, aliases, relationships, obs, rejections, date overrides, Life Story prefs & milestone overrides
    const peopleRepo = catalog.getPeopleRepository()
    const dobby = peopleRepo.createIdentity({
      kind: 'pet',
      species: 'dog',
      displayName: 'Dobby'
    })
    const molly = peopleRepo.createIdentity({
      kind: 'pet',
      species: 'dog',
      displayName: 'Molly'
    })
    const hiddenDog = peopleRepo.createIdentity({
      kind: 'pet',
      species: 'dog',
      displayName: 'HiddenStray'
    })
    peopleRepo.updateIdentity({ identityId: hiddenDog.id, isHidden: true })

    const db = catalog.getRawDb()
    db.prepare(
      `UPDATE identities SET birth_date_iso = '2022-05-01', birth_precision = 'exact' WHERE id = ?;`
    ).run(dobby.id)
    db.prepare(
      `UPDATE identities SET birth_date_iso = '2021-01-10', birth_precision = 'exact' WHERE id = ?;`
    ).run(molly.id)
    db.prepare(
      `INSERT INTO identity_aliases (identity_id, alias, normalized_alias, created_at_ms)
       VALUES (?, 'Dobster', 'dobster', ?);`
    ).run(dobby.id, now)
    db.prepare(
      `INSERT INTO identity_relationships (identity_id, relationship_label, normalized_label, source, created_at_ms)
       VALUES (?, 'my dog', 'my dog', 'user', ?);`
    ).run(dobby.id, now)
    db.prepare(
      `INSERT INTO identity_observations (
         id, file_location_id, discovery_observation_id, content_sha256, content_revision,
         subject_kind, species, bbox_x, bbox_y, bbox_w, bbox_h,
         detection_source, identity_id, assignment_state, is_active, created_at_ms, updated_at_ms
       ) VALUES (?, ?, ?, ?, ?, 'pet', 'dog', 0.1, 0.1, 0.5, 0.5, 'user_manual', ?, 'confirmed', 1, ?, ?);`
    ).run(
      'obs-dobby-1',
      loc1.id,
      loc1.discoveryObservationId!,
      photo1Hash,
      rev1,
      dobby.id,
      now,
      now
    )
    db.prepare(
      `INSERT INTO identity_observation_rejections (observation_id, identity_id, rejected_at_ms)
       VALUES (?, ?, ?);`
    ).run('obs-dobby-1', molly.id, now)
    db.prepare(
      `INSERT INTO photo_user_date_annotations (file_location_id, date_precision, date_from, note, created_at_ms, updated_at_ms)
       VALUES (?, 'exact', '2023-06-14', 'User corrected date', ?, ?);`
    ).run(loc1.id, now, now)
    db.prepare(
      `INSERT INTO identity_life_story_preferences (
         identity_id, view_mode, grouping, confirmed_only, slideshow_interval_ms, slideshow_repeat, slideshow_show_captions, updated_at_ms
       ) VALUES (?, 'milestones', 'age', 1, 5500, 1, 0, ?);`
    ).run(dobby.id, now)
    db.prepare(
      `INSERT INTO identity_milestone_overrides (identity_id, slot_key, file_location_id, override_kind, created_at_ms, updated_at_ms)
       VALUES (?, 'year:2023', ?, 'selected', ?, ?);`
    ).run(dobby.id, loc1.id, now, now)
    db.prepare(
      `INSERT INTO identity_milestone_overrides (identity_id, slot_key, file_location_id, override_kind, created_at_ms, updated_at_ms)
       VALUES (?, 'year:2024', ?, 'excluded', ?, ?);`
    ).run(dobby.id, loc2.id, now, now)

    return {
      dbPath,
      vaultId: identity.vaultId,
      dobbyId: dobby.id,
      mollyId: molly.id,
      hiddenDogId: hiddenDog.id,
      photo1Hash,
      photo2Hash,
      f1: loc1.id,
      f2: loc2.id,
      v1Rel,
      v2Rel
    }
  } finally {
    catalog.close()
  }
}

describe('Stage 8 C1: Backup & Restore Integrity for Stage 6 & 7 data', () => {
  it('preserves identities, aliases, relationships, birthdays, user dates, rejections, Life Story prefs & milestone overrides after source removal and fresh profile restore', async () => {
    const fx = createTempFixture()
    const seeded = await seedFullStage6And7Library(fx)
    const recoverySecret = 'stage8-test-recovery-key-9941'
    const snapshotId = '2026-12-20T08-00-00Z_stage8c1'

    const backupResult = await runLocalBackup({
      jobId: 'stage8-backup-job-1',
      snapshotId,
      backupRepoDir: fx.backupDir,
      catalogPath: seeded.dbPath,
      annotationsDir: fx.annotationsDir,
      userDataDir: fx.profileDir,
      sourceRoots: [fx.sourceDir],
      vaultRoots: [fx.vaultDir],
      appVersion: '0.1.0-test',
      recoverySecret,
      encryptionMode: 'aes-256-gcm-v1'
    })

    expect(backupResult.snapshotId).toBe(snapshotId)
    expect(backupResult.manifestSha256).toMatch(/^[0-9a-f]{64}$/)

    // Simulate unavailable original source drive
    rmSync(fx.sourceDir, { recursive: true, force: true })
    expect(existsSync(fx.sourceDir)).toBe(false)

    // Wrong recovery key must fail cleanly
    await expect(
      verifyRecoveryPoint({
        backupRepoDir: fx.backupDir,
        snapshotId,
        recoverySecret: 'wrong-secret-key'
      })
    ).rejects.toThrow(BackupRestoreError)

    // Correct recovery key verifies cleanly
    const verified = await verifyRecoveryPoint({
      backupRepoDir: fx.backupDir,
      snapshotId,
      recoverySecret
    })
    expect(verified.snapshotId).toBe(snapshotId)
    expect(verified.verifiedObjectCount).toBeGreaterThanOrEqual(1)

    // Restore to fresh isolated profile (no AI models installed)
    const restoredProfile = join(fx.restoreRoot, 'profile')
    const restoredVault = join(fx.restoreRoot, 'vault')
    await restoreRecoveryPointToIsolatedProfile({
      backupRepoDir: fx.backupDir,
      snapshotId,
      targetProfileDir: restoredProfile,
      targetVaultDir: restoredVault,
      recoverySecret
    })

    // Compare actual logical records field-by-field and file hashes
    const restoredDb = new DatabaseSync(join(restoredProfile, 'vault-catalog.db'), {
      readOnly: true
    })
    try {
      const dobbyRow = restoredDb
        .prepare(
          'SELECT display_name, kind, birth_date_iso, birth_precision FROM identities WHERE id = ?;'
        )
        .get(seeded.dobbyId) as Record<string, unknown>
      expect(dobbyRow).toEqual({
        display_name: 'Dobby',
        kind: 'pet',
        birth_date_iso: '2022-05-01',
        birth_precision: 'exact'
      })

      const hiddenRow = restoredDb
        .prepare('SELECT is_hidden FROM identities WHERE id = ?;')
        .get(seeded.hiddenDogId) as { is_hidden: number }
      expect(hiddenRow.is_hidden).toBe(1)

      const aliasRow = restoredDb
        .prepare('SELECT alias FROM identity_aliases WHERE identity_id = ?;')
        .get(seeded.dobbyId) as { alias: string }
      expect(aliasRow.alias).toBe('Dobster')

      const relRow = restoredDb
        .prepare('SELECT relationship_label FROM identity_relationships WHERE identity_id = ?;')
        .get(seeded.dobbyId) as { relationship_label: string }
      expect(relRow.relationship_label).toBe('my dog')

      const rejRow = restoredDb
        .prepare(
          'SELECT identity_id FROM identity_observation_rejections WHERE observation_id = ?;'
        )
        .get('obs-dobby-1') as { identity_id: string }
      expect(rejRow.identity_id).toBe(seeded.mollyId)

      const dateRow = restoredDb
        .prepare(
          'SELECT date_from, note FROM photo_user_date_annotations WHERE file_location_id = ?;'
        )
        .get(seeded.f1) as { date_from: string; note: string }
      expect(dateRow).toEqual({
        date_from: '2023-06-14',
        note: 'User corrected date'
      })

      const prefRow = restoredDb
        .prepare(
          'SELECT view_mode, grouping, confirmed_only, slideshow_interval_ms, slideshow_repeat, slideshow_show_captions FROM identity_life_story_preferences WHERE identity_id = ?;'
        )
        .get(seeded.dobbyId) as Record<string, unknown>
      expect(prefRow).toEqual({
        view_mode: 'milestones',
        grouping: 'age',
        confirmed_only: 1,
        slideshow_interval_ms: 5500,
        slideshow_repeat: 1,
        slideshow_show_captions: 0
      })

      const overrides = restoredDb
        .prepare(
          'SELECT slot_key, file_location_id, override_kind FROM identity_milestone_overrides WHERE identity_id = ? ORDER BY slot_key;'
        )
        .all(seeded.dobbyId) as Array<{
        slot_key: string
        file_location_id: number
        override_kind: string
      }>
      expect(overrides).toEqual([
        { slot_key: 'year:2023', file_location_id: seeded.f1, override_kind: 'selected' },
        { slot_key: 'year:2024', file_location_id: seeded.f2, override_kind: 'excluded' }
      ])
    } finally {
      restoredDb.close()
    }

    // Verify restored vault copies match original SHA-256 hashes
    expect(sha256Hex(readFileSync(join(restoredVault, seeded.v1Rel)))).toBe(seeded.photo1Hash)
    expect(sha256Hex(readFileSync(join(restoredVault, seeded.v2Rel)))).toBe(seeded.photo2Hash)
  })
})
