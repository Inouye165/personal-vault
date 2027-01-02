// @vitest-environment node
/**
 * AUD-01 Regression Tests: Safe, Strictly Validated Backup & Restore Cleanup
 *
 * Verifies:
 * - Valid staging cleanup on completion, cancellation, abandonment, and orphan cleanup
 * - Refusal when DB-stored stagingDir points to an unrelated empty or populated directory
 * - Refusal on protected/ambiguous paths, path traversal, and invalid job IDs
 * - Refusal on Windows junctions / symlinks at root, job, or nested level without deleting target contents
 * - Safe handling of missing staging and Windows case variants
 * - Preservation of interrupted/paused jobs and cross-job ownership checks
 * - Hardening of other recursive cleanups in restore and catalog recovery
 */

import { createHash, randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AnnotationJournal } from '../../src/main/services/annotations/journal'
import {
  cleanupInterruptedCatalogRecoveryTarget,
  RECOVERY_IN_PROGRESS_MARKER,
  RECOVERY_TEMP_DIR
} from '../../src/main/services/backup/catalog-recovery'
import { BackupCoordinator } from '../../src/main/services/backup/coordinator'
import { BackupRestoreError, CatalogRecoveryError } from '../../src/main/services/backup/errors'
import {
  isValidBackupJobId,
  safeCleanupJobStagingDir
} from '../../src/main/services/backup/staging-cleanup'
import {
  cleanupInterruptedRestoreTarget,
  RESTORE_IN_PROGRESS_FILE,
  RESTORE_TEMP_DIR
} from '../../src/main/services/backup/restore'
import { BACKUP_FORMAT_VERSION } from '../../src/shared/validation/backup-schemas'
import { CatalogDatabase } from '../../src/main/services/catalog/database'
import { initializeVault } from '../../src/main/services/vault/identity'
import { writeVaultManifest } from '../../src/main/services/vault/manifest'
import type { VaultManifest } from '../../src/main/services/vault/types'

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex')
}

interface StagingTestFixture {
  rootDir: string
  userDataDir: string
  catalogPath: string
  annotationsDir: string
  sourceDir: string
  vaultDir: string
  backupDir: string
  catalog: CatalogDatabase
  journal: AnnotationJournal
}

async function createFixture(): Promise<StagingTestFixture> {
  const rootDir = mkdtempSync(join(tmpdir(), 'pv-aud01-'))
  const userDataDir = join(rootDir, 'userData')
  const catalogPath = join(userDataDir, 'vault-catalog.db')
  const annotationsDir = join(userDataDir, 'annotations')
  const sourceDir = join(rootDir, 'sources')
  const vaultDir = join(rootDir, 'vault')
  const backupDir = join(rootDir, 'backup-dest')

  mkdirSync(userDataDir, { recursive: true })
  mkdirSync(sourceDir, { recursive: true })
  mkdirSync(backupDir, { recursive: true })

  const fileBytes = Buffer.from('aud01-synthetic-photo-payload', 'utf8')
  const fileSha256 = sha256Hex(fileBytes)
  const sourceFile = join(sourceDir, 'sample.jpg')
  writeFileSync(sourceFile, fileBytes)

  const journal = new AnnotationJournal({
    storageDir: annotationsDir,
    sourceRoots: () => [sourceDir],
    vaultPath: () => vaultDir
  })
  await journal.initialize()

  const catalog = CatalogDatabase.open({ catalogPath, journal })
  const now = Date.now()
  catalog.persistDiscoveryBatch(sourceDir, [
    {
      originalPath: sourceFile,
      fileName: 'sample.jpg',
      extension: '.jpg',
      category: 'photo',
      byteSize: fileBytes.length,
      birthtimeMs: now - 1000,
      mtimeMs: now - 1000,
      discoveredAtMs: now
    }
  ])

  const loc = catalog.queryFileLocations({ limit: 10 }).items[0]!
  catalog.recordHashObservationsBatch([
    {
      originalPath: sourceFile,
      sha256: fileSha256,
      observedByteSize: fileBytes.length,
      observedMtimeMs: loc.filesystemMtimeMs,
      hashedAtMs: now
    }
  ])
  const hashObs = catalog.getHashObservationsForFile(loc.id).items[0]!

  const identity = initializeVault({ vaultPath: vaultDir, vaultName: 'AUD01 Vault' })
  catalog.registerVault({
    vaultId: identity.vaultId,
    vaultPath: vaultDir,
    name: identity.vaultName,
    createdAtMs: identity.createdAtMs
  })

  const importJob = catalog.createVaultImportJob({
    jobId: randomUUID(),
    vaultId: identity.vaultId,
    totalFiles: 1,
    totalBytes: fileBytes.length,
    items: [
      {
        fileLocationId: loc.id,
        discoveryObservationId: loc.discoveryObservationId,
        hashObservationId: hashObs.id,
        sha256: fileSha256,
        byteSize: fileBytes.length
      }
    ]
  })

  const prefix = fileSha256.slice(0, 2)
  const payloadRel = `files/${prefix}/${fileSha256}/sample.jpg`
  const manifestRel = `files/${prefix}/${fileSha256}/manifest.json`
  mkdirSync(join(vaultDir, 'files', prefix, fileSha256), { recursive: true })
  writeFileSync(join(vaultDir, payloadRel), fileBytes)

  const manifest: VaultManifest = {
    formatVersion: 1,
    vaultId: identity.vaultId,
    sha256: fileSha256,
    byteSize: fileBytes.length,
    managedCopy: {
      relativePath: payloadRel,
      fileName: 'sample.jpg',
      publishedAtMs: now,
      verifiedSha256: fileSha256,
      verifiedByteSize: fileBytes.length
    },
    sources: [
      {
        fileLocationId: loc.id,
        originalPath: sourceFile,
        fileName: 'sample.jpg',
        extension: '.jpg',
        category: 'photo',
        recordedFacts: {
          byteSize: fileBytes.length,
          filesystemBirthtimeMs: loc.filesystemBirthtimeMs,
          filesystemMtimeMs: loc.filesystemMtimeMs,
          firstDiscoveredAtMs: loc.firstDiscoveredAtMs,
          lastSeenAtMs: loc.lastSeenAtMs,
          discoveryObservationId: loc.discoveryObservationId,
          hashObservationId: hashObs.id,
          hashVerifiedAtMs: hashObs.hashedAtMs
        },
        inferredMetadata: { inferredCaptureTimeMs: null },
        reviewDecisions: { isPreferred: true, duplicateReviewStatus: null },
        importResult: {
          importJobId: importJob.id,
          importedAtMs: now,
          verifiedSourceSha256: fileSha256,
          verifiedSourceByteSize: fileBytes.length,
          sourceStability: {
            preCopyMtimeMs: loc.filesystemMtimeMs ?? 0,
            postCopyMtimeMs: loc.filesystemMtimeMs ?? 0,
            preCopyByteSize: fileBytes.length,
            postCopyByteSize: fileBytes.length
          }
        }
      }
    ]
  }
  writeVaultManifest(vaultDir, manifest, importJob.id)

  const copy = catalog.recordVaultCopy({
    vaultId: identity.vaultId,
    sha256: fileSha256,
    byteSize: fileBytes.length,
    relativePath: payloadRel,
    manifestRelativePath: manifestRel,
    verifiedAtMs: now
  })
  catalog.updateVaultImportItem({
    jobId: importJob.id,
    fileLocationId: loc.id,
    status: 'completed',
    vaultCopyId: copy.id,
    completedAtMs: now
  })
  catalog.updateVaultImportStatus(importJob.id, 'completed')

  return {
    rootDir,
    userDataDir,
    catalogPath,
    annotationsDir,
    sourceDir,
    vaultDir,
    backupDir,
    catalog,
    journal
  }
}

describe('AUD-01 — Safe backup staging & subsystem recursive cleanup', () => {
  const cleanups: Array<() => void> = []

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()!()
    }
  })

  it('refuses to delete an unrelated empty or non-empty directory stored in backup_jobs.staging_dir across cancel, abandonment, and reconciliation', async () => {
    const fx = await createFixture()
    cleanups.push(() => {
      try {
        fx.catalog.close()
      } catch {
        // ignore
      }
      rmSync(fx.rootDir, { recursive: true, force: true })
    })

    const diagnostics: Array<{ status: string; reason: string; jobId: string }> = []
    const coord = new BackupCoordinator({
      catalog: fx.catalog,
      userDataDir: fx.userDataDir,
      appVersion: '0.1.0-test',
      onCleanupDiagnostic: (d) => diagnostics.push(d)
    } as ConstructorParameters<typeof BackupCoordinator>[0] & {
      onCleanupDiagnostic?: (d: { status: string; reason: string; jobId: string }) => void
    })
    try {
      coord.initialize()

      const dest = coord.configureDestination({
        name: 'AUD01 USB',
        kind: 'local_fs',
        targetPath: fx.backupDir
      })
      const repo = fx.catalog.getBackupRepository()

      // 1. Unrelated empty directory targeted via cancelBackup
      const unrelatedEmpty = join(fx.rootDir, 'unrelated-empty-dir')
      mkdirSync(unrelatedEmpty, { recursive: true })
      const cancelJob = repo.createJob({
        destinationId: dest.id,
        snapshotId: 'snap-aud01-cancel',
        status: 'paused',
        pauseReason: 'user_paused',
        stagingDir: unrelatedEmpty
      })
      expect(coord.cancelBackup(cancelJob.id)).toBe(true)
      expect(existsSync(unrelatedEmpty)).toBe(true)
      expect(coord.getJob(cancelJob.id)?.status).toBe('cancelled')

      // 2. Unrelated populated directory targeted via abandonment on resumeBackup
      const unrelatedPopulated = join(fx.rootDir, 'unrelated-user-docs')
      mkdirSync(unrelatedPopulated, { recursive: true })
      const preciousFile = join(unrelatedPopulated, 'taxes.txt')
      writeFileSync(preciousFile, 'important-user-data', 'utf8')
      const abandonJob = repo.createJob({
        destinationId: dest.id,
        snapshotId: 'snap-aud01-abandon',
        status: 'paused',
        pauseReason: 'user_paused',
        stagingDir: unrelatedPopulated
      })
      const replacement = await coord.resumeBackup(abandonJob.id)
      await coord.waitForCompletion()
      expect(coord.getJob(abandonJob.id)?.status).toBe('abandoned')
      expect(replacement.status).toBe('capturing')
      expect(existsSync(unrelatedPopulated)).toBe(true)
      expect(readFileSync(preciousFile, 'utf8')).toBe('important-user-data')

      // 3. Unrelated directory targeted during completion reconciliation
      const completedJob = await coord.startBackup(dest.id, { snapshotId: 'snap-aud01-reconcile' })
      await coord.waitForCompletion()
      const unrelatedReconcile = join(fx.rootDir, 'unrelated-reconcile-dir')
      mkdirSync(unrelatedReconcile, { recursive: true })
      fx.catalog
        .getRawDb()
        .prepare(
          `UPDATE backup_jobs
         SET status = 'interrupted', staging_dir = ?, completed_at_ms = NULL
         WHERE id = ?`
        )
        .run(unrelatedReconcile, completedJob.id)

      const reconciled = await coord.resumeBackup(completedJob.id)
      expect(reconciled.status).toBe('completed')
      expect(existsSync(unrelatedReconcile)).toBe(true)

      expect(diagnostics.filter((d) => d.status === 'refused').length).toBeGreaterThanOrEqual(3)
    } finally {
      await coord.shutdown()
    }
  })

  it('refuses path aliases/traversal, protected roots, and cross-job staging pointers while accepting benign case aliases', async () => {
    const fx = await createFixture()
    cleanups.push(() => {
      try {
        fx.catalog.close()
      } catch {
        // ignore
      }
      rmSync(fx.rootDir, { recursive: true, force: true })
    })

    const coord = new BackupCoordinator({
      catalog: fx.catalog,
      userDataDir: fx.userDataDir,
      appVersion: '0.1.0-test'
    })
    coord.initialize()
    const dest = coord.configureDestination({
      name: 'AUD01 Aliases',
      kind: 'local_fs',
      targetPath: fx.backupDir
    })
    const repo = fx.catalog.getBackupRepository()

    // A: Traversal inside stored staging_dir pointing to another job's staging dir
    const preservedJobId = randomUUID()
    const preservedStaging = join(fx.userDataDir, '.backup-staging', preservedJobId)
    mkdirSync(preservedStaging, { recursive: true })
    writeFileSync(join(preservedStaging, 'keep.txt'), 'keep-me', 'utf8')

    repo.createJob({
      id: preservedJobId,
      destinationId: dest.id,
      snapshotId: 'snap-preserved',
      status: 'paused',
      pauseReason: 'user_paused',
      stagingDir: preservedStaging
    })

    const evilJobId = randomUUID()
    const traversalPath = join(fx.userDataDir, '.backup-staging', evilJobId, '..', preservedJobId)
    repo.createJob({
      id: evilJobId,
      destinationId: dest.id,
      snapshotId: 'snap-evil',
      status: 'paused',
      pauseReason: 'user_paused',
      stagingDir: traversalPath
    })
    expect(coord.cancelBackup(evilJobId)).toBe(true)
    expect(existsSync(join(preservedStaging, 'keep.txt'))).toBe(true)

    // B: Stored staging_dir pointing directly to userDataDir or .backup-staging root or vaultDir
    for (const [idx, protectedTarget] of [
      fx.userDataDir,
      join(fx.userDataDir, '.backup-staging'),
      fx.vaultDir,
      fx.sourceDir
    ].entries()) {
      const badJob = repo.createJob({
        id: randomUUID(),
        destinationId: dest.id,
        snapshotId: `snap-protected-${idx}`,
        status: 'interrupted',
        stagingDir: protectedTarget
      })
      expect(coord.cancelBackup(badJob.id)).toBe(true)
      expect(existsSync(protectedTarget)).toBe(true)
      expect(existsSync(fx.catalogPath)).toBe(true)
    }

    // C: Invalid job ID (e.g. traversal or reserved name) stored directly in DB
    const traversalJobId = '..\\outside-target'
    const outsideTarget = join(fx.userDataDir, 'outside-target')
    mkdirSync(outsideTarget, { recursive: true })
    writeFileSync(join(outsideTarget, 'data.txt'), 'safe', 'utf8')
    repo.createJob({
      id: traversalJobId,
      destinationId: dest.id,
      snapshotId: 'snap-bad-id',
      status: 'paused',
      pauseReason: 'user_paused',
      stagingDir: outsideTarget
    })
    expect(coord.cancelBackup(traversalJobId)).toBe(true)
    expect(existsSync(join(outsideTarget, 'data.txt'))).toBe(true)

    // D: Benign Windows case difference on the legitimate <userDataDir>/.backup-staging/<jobId>
    if (process.platform === 'win32') {
      const validId = randomUUID()
      const validDir = join(fx.userDataDir, '.backup-staging', validId)
      mkdirSync(validDir, { recursive: true })
      writeFileSync(join(validDir, 'temp.bin'), 'ok', 'utf8')
      const upperStaging = validDir.toUpperCase()
      repo.createJob({
        id: validId,
        destinationId: dest.id,
        snapshotId: 'snap-case-ok',
        status: 'paused',
        pauseReason: 'user_paused',
        stagingDir: upperStaging
      })
      expect(coord.cancelBackup(validId)).toBe(true)
      expect(existsSync(validDir)).toBe(false)
    }

    await coord.shutdown()
  })

  it('refuses Windows junctions and nested symlinks during job cleanup and initialize() orphan cleanup without deleting targets', async () => {
    const fx = await createFixture()
    cleanups.push(() => {
      try {
        fx.catalog.close()
      } catch {
        // ignore
      }
      rmSync(fx.rootDir, { recursive: true, force: true })
    })

    const targetDir1 = join(fx.rootDir, 'junction-target-job')
    const targetDir2 = join(fx.rootDir, 'junction-target-nested')
    const targetDir3 = join(fx.rootDir, 'junction-target-orphan')
    mkdirSync(targetDir1, { recursive: true })
    mkdirSync(targetDir2, { recursive: true })
    mkdirSync(targetDir3, { recursive: true })
    writeFileSync(join(targetDir1, 'keep1.txt'), 'safe-1', 'utf8')
    writeFileSync(join(targetDir2, 'keep2.txt'), 'safe-2', 'utf8')
    writeFileSync(join(targetDir3, 'keep3.txt'), 'safe-3', 'utf8')

    const stagingRoot = join(fx.userDataDir, '.backup-staging')
    mkdirSync(stagingRoot, { recursive: true })

    // 1. Job staging directory itself is a junction
    const job1Id = randomUUID()
    const job1Staging = join(stagingRoot, job1Id)
    symlinkSync(targetDir1, job1Staging, process.platform === 'win32' ? 'junction' : 'dir')

    // 2. Job staging directory contains a nested junction inside
    const job2Id = randomUUID()
    const job2Staging = join(stagingRoot, job2Id)
    mkdirSync(job2Staging, { recursive: true })
    writeFileSync(join(job2Staging, 'regular.txt'), 'regular', 'utf8')
    symlinkSync(
      targetDir2,
      join(job2Staging, 'nested-link'),
      process.platform === 'win32' ? 'junction' : 'dir'
    )

    // 3. Orphan directory inside .backup-staging that is a junction
    const orphanLink = join(stagingRoot, 'orphan-junction')
    symlinkSync(targetDir3, orphanLink, process.platform === 'win32' ? 'junction' : 'dir')

    // 4. Genuine safe orphan directory
    const safeOrphan = join(stagingRoot, 'safe-orphan-dir')
    mkdirSync(safeOrphan, { recursive: true })
    writeFileSync(join(safeOrphan, 'junk.tmp'), 'cleanup-me', 'utf8')

    // 5. Legitimate paused job staging MUST survive initialize()
    const pausedId = randomUUID()
    const pausedDir = join(stagingRoot, pausedId)
    mkdirSync(pausedDir, { recursive: true })
    writeFileSync(join(pausedDir, 'vault-catalog.sqlite'), 'staged-db', 'utf8')

    const repo = fx.catalog.getBackupRepository()
    const dest = repo.createDestination({
      name: 'AUD01 Junctions',
      kind: 'local_fs',
      targetPath: fx.backupDir
    })
    repo.createJob({
      id: job1Id,
      destinationId: dest.id,
      snapshotId: 'snap-junc-1',
      status: 'paused',
      pauseReason: 'user_paused',
      stagingDir: job1Staging
    })
    repo.createJob({
      id: job2Id,
      destinationId: dest.id,
      snapshotId: 'snap-junc-2',
      status: 'interrupted',
      stagingDir: job2Staging
    })
    repo.createJob({
      id: pausedId,
      destinationId: dest.id,
      snapshotId: 'snap-paused-keep',
      status: 'paused',
      pauseReason: 'user_paused',
      stagingDir: pausedDir
    })

    const coord = new BackupCoordinator({
      catalog: fx.catalog,
      userDataDir: fx.userDataDir,
      appVersion: '0.1.0-test'
    })
    const initSummary = coord.initialize()

    // Safe orphan cleaned, paused job kept, junction targets 100% preserved
    expect(initSummary.cleanedStagingDirs).toContain('safe-orphan-dir')
    expect(initSummary.cleanedStagingDirs).not.toContain('orphan-junction')
    expect(existsSync(safeOrphan)).toBe(false)
    expect(existsSync(join(pausedDir, 'vault-catalog.sqlite'))).toBe(true)
    expect(readFileSync(join(targetDir3, 'keep3.txt'), 'utf8')).toBe('safe-3')

    // Cancelling job1 (root junction) and job2 (nested junction) must preserve targets
    expect(coord.cancelBackup(job1Id)).toBe(true)
    expect(coord.cancelBackup(job2Id)).toBe(true)
    expect(readFileSync(join(targetDir1, 'keep1.txt'), 'utf8')).toBe('safe-1')
    expect(readFileSync(join(targetDir2, 'keep2.txt'), 'utf8')).toBe('safe-2')
    // Pre-flight walk should refuse BEFORE deleting even regular files inside job2Staging
    expect(existsSync(join(job2Staging, 'regular.txt'))).toBe(true)

    await coord.shutdown()
  })

  it('handles missing staging cleanly and refuses orphan cleanup if staging-manifest belongs to a preserved job', async () => {
    const fx = await createFixture()
    cleanups.push(() => {
      try {
        fx.catalog.close()
      } catch {
        // ignore
      }
      rmSync(fx.rootDir, { recursive: true, force: true })
    })

    const stagingRoot = join(fx.userDataDir, '.backup-staging')
    mkdirSync(stagingRoot, { recursive: true })
    const repo = fx.catalog.getBackupRepository()
    const dest = repo.createDestination({
      name: 'AUD01 Missing',
      kind: 'local_fs',
      targetPath: fx.backupDir
    })

    const missingId = randomUUID()
    repo.createJob({
      id: missingId,
      destinationId: dest.id,
      snapshotId: 'snap-missing-staging',
      status: 'paused',
      pauseReason: 'user_paused',
      stagingDir: join(stagingRoot, missingId)
    })

    // Preserved job whose manifest was placed in an unexpected folder name
    const pausedId = randomUUID()
    repo.createJob({
      id: pausedId,
      destinationId: dest.id,
      snapshotId: 'snap-preserved-owner',
      status: 'paused',
      pauseReason: 'user_paused',
      stagingDir: join(stagingRoot, pausedId)
    })
    const mismatchedFolder = join(stagingRoot, 'unexpected-folder-name')
    mkdirSync(mismatchedFolder, { recursive: true })
    writeFileSync(
      join(mismatchedFolder, 'staging-manifest.json'),
      JSON.stringify({
        formatVersion: 1,
        schema: 'pv_backup_staging_v1',
        jobId: pausedId,
        snapshotId: 'snap-preserved-owner',
        capturedAtMs: Date.now(),
        schemaVersion: 19,
        excludesUnimportedOriginals: true,
        catalog: {
          stagedRelativePath: 'vault-catalog.sqlite',
          sha256: 'a'.repeat(64),
          byteSize: 1
        },
        annotations: null,
        vault: null
      }),
      'utf8'
    )

    const coord = new BackupCoordinator({
      catalog: fx.catalog,
      userDataDir: fx.userDataDir,
      appVersion: '0.1.0-test'
    })
    const summary = coord.initialize()
    expect(summary.cleanedStagingDirs).not.toContain('unexpected-folder-name')
    expect(existsSync(join(mismatchedFolder, 'staging-manifest.json'))).toBe(true)

    // Missing staging cancel succeeds cleanly
    expect(coord.cancelBackup(missingId)).toBe(true)
    expect(coord.getJob(missingId)?.status).toBe('cancelled')

    await coord.shutdown()
  })

  it('refuses junctions inside cleanupInterruptedRestoreTarget and cleanupInterruptedCatalogRecoveryTarget', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'pv-aud01-sub-'))
    cleanups.push(() => rmSync(rootDir, { recursive: true, force: true }))

    const outsideTarget = join(rootDir, 'outside-precious')
    mkdirSync(outsideTarget, { recursive: true })
    writeFileSync(join(outsideTarget, 'precious.txt'), 'do-not-delete', 'utf8')

    // 1. cleanupInterruptedRestoreTarget with junction at RESTORE_TEMP_DIR
    const restoreProfile = join(rootDir, 'restore-profile')
    mkdirSync(restoreProfile, { recursive: true })
    const restoreJobId = randomUUID()
    writeFileSync(
      join(restoreProfile, RESTORE_IN_PROGRESS_FILE),
      JSON.stringify({
        formatVersion: BACKUP_FORMAT_VERSION,
        schema: 'pv_restore_in_progress_v1',
        restoreJobId,
        repositoryId: randomUUID(),
        snapshotId: 'snap-restore-junc',
        targetProfileDir: restoreProfile,
        targetVaultDir: null,
        startedAtMs: Date.now()
      }),
      'utf8'
    )
    symlinkSync(
      outsideTarget,
      join(restoreProfile, RESTORE_TEMP_DIR),
      process.platform === 'win32' ? 'junction' : 'dir'
    )

    expect(() =>
      cleanupInterruptedRestoreTarget({
        targetProfileDir: restoreProfile,
        targetVaultDir: null,
        expectedRestoreJobId: restoreJobId
      })
    ).toThrow(BackupRestoreError)
    expect(readFileSync(join(outsideTarget, 'precious.txt'), 'utf8')).toBe('do-not-delete')

    // 2. cleanupInterruptedCatalogRecoveryTarget with junction at RECOVERY_TEMP_DIR
    const recProfile = join(rootDir, 'rec-profile')
    mkdirSync(recProfile, { recursive: true })
    const recJobId = randomUUID()
    writeFileSync(
      join(recProfile, RECOVERY_IN_PROGRESS_MARKER),
      JSON.stringify({
        formatVersion: BACKUP_FORMAT_VERSION,
        schema: 'pv_recovery_in_progress_v1',
        recoveryJobId: recJobId,
        vaultId: randomUUID(),
        sourceVaultDir: join(rootDir, 'vault'),
        targetProfileDir: recProfile,
        stagedCatalogSha256: null,
        startedAtMs: Date.now()
      }),
      'utf8'
    )
    symlinkSync(
      outsideTarget,
      join(recProfile, RECOVERY_TEMP_DIR),
      process.platform === 'win32' ? 'junction' : 'dir'
    )

    await expect(
      cleanupInterruptedCatalogRecoveryTarget({
        targetProfileDir: recProfile,
        expectedRecoveryJobId: recJobId
      })
    ).rejects.toThrow(CatalogRecoveryError)
    expect(readFileSync(join(outsideTarget, 'precious.txt'), 'utf8')).toBe('do-not-delete')
  })

  it('refuses mismatched targetVaultDir on catalog-only restore marker, missing targetProfileDir, reserved job IDs, and fs errors cleanly', () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'pv-aud01-review-'))
    cleanups.push(() => rmSync(rootDir, { recursive: true, force: true }))

    // 1. Catalog-only restore marker (targetVaultDir: null) + caller passing a populated targetVaultDir
    const restoreProfile = join(rootDir, 'restore-profile')
    const unrelatedVault = join(rootDir, 'unrelated-vault')
    mkdirSync(restoreProfile, { recursive: true })
    mkdirSync(unrelatedVault, { recursive: true })
    writeFileSync(join(unrelatedVault, 'vault.json'), '{"keep":true}', 'utf8')
    const rJobId = randomUUID()
    writeFileSync(
      join(restoreProfile, RESTORE_IN_PROGRESS_FILE),
      JSON.stringify({
        formatVersion: BACKUP_FORMAT_VERSION,
        schema: 'pv_restore_in_progress_v1',
        restoreJobId: rJobId,
        repositoryId: randomUUID(),
        snapshotId: 'snap-cat-only',
        targetProfileDir: restoreProfile,
        targetVaultDir: null,
        startedAtMs: Date.now()
      }),
      'utf8'
    )

    expect(() =>
      cleanupInterruptedRestoreTarget({
        targetProfileDir: restoreProfile,
        targetVaultDir: unrelatedVault,
        expectedRestoreJobId: rJobId
      })
    ).toThrow(BackupRestoreError)
    expect(readFileSync(join(unrelatedVault, 'vault.json'), 'utf8')).toBe('{"keep":true}')

    // 2. Missing targetProfileDir when vault holds marker -> must throw BackupRestoreError('restore_cleanup_refused'), not raw ENOENT
    const missingProfile = join(rootDir, 'missing-profile')
    const vaultWithMarker = join(rootDir, 'vault-with-marker')
    mkdirSync(vaultWithMarker, { recursive: true })
    const rJobId2 = randomUUID()
    writeFileSync(
      join(vaultWithMarker, RESTORE_IN_PROGRESS_FILE),
      JSON.stringify({
        formatVersion: BACKUP_FORMAT_VERSION,
        schema: 'pv_restore_in_progress_v1',
        restoreJobId: rJobId2,
        repositoryId: randomUUID(),
        snapshotId: 'snap-missing-prof',
        targetProfileDir: missingProfile,
        targetVaultDir: vaultWithMarker,
        startedAtMs: Date.now()
      }),
      'utf8'
    )
    let missingErr: unknown = null
    try {
      cleanupInterruptedRestoreTarget({
        targetProfileDir: missingProfile,
        targetVaultDir: vaultWithMarker,
        expectedRestoreJobId: rJobId2
      })
    } catch (err) {
      missingErr = err
    }
    expect(missingErr).toBeInstanceOf(BackupRestoreError)
    expect((missingErr as BackupRestoreError).code).toBe('restore_cleanup_refused')

    // 3. Windows reserved device names rejected as invalid job IDs
    expect(isValidBackupJobId('CON')).toBe(false)
    expect(isValidBackupJobId('nul')).toBe(false)
    expect(isValidBackupJobId('com1')).toBe(false)

    const userDataDir = join(rootDir, 'userdata')
    mkdirSync(userDataDir, { recursive: true })
    const reservedRes = safeCleanupJobStagingDir({
      userDataDir,
      jobId: 'CON',
      recordedStagingDir: null
    })
    expect(reservedRes.status).toBe('refused')
    expect(reservedRes.reason).toBe('invalid_job_id')
  })
})
