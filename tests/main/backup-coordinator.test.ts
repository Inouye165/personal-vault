// @vitest-environment node
/**
 * Personal Vault — Stage 8B Sub-slice 1B: Migration 17, BackupRepository &
 * Persistent BackupCoordinator Tests (T5a–T5c)
 *
 * Exercises real SQLite close & reopen across every restart/recovery scenario.
 */

import { createHash, randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { AnnotationJournal } from '../../src/main/services/annotations/journal'
import { CatalogDatabase } from '../../src/main/services/catalog/database'
import { CURRENT_SCHEMA_VERSION, MIGRATIONS } from '../../src/main/services/catalog/migrations'
import { initializeVault } from '../../src/main/services/vault/identity'
import { writeVaultManifest } from '../../src/main/services/vault/manifest'
import type { VaultManifest } from '../../src/main/services/vault/types'
import { BackupCoordinator } from '../../src/main/services/backup/coordinator'
import { inspectRecoveryPointStatus } from '../../src/main/services/backup/engine'
import { describeBackupDestinationLocation } from '../../src/main/services/backup/location-info'
import {
  restoreRecoveryPointToIsolatedProfile,
  verifyRecoveryPoint
} from '../../src/main/services/backup/restore'
import {
  BACKUP_OBJECTS_DIR,
  BACKUP_SNAPSHOT_IN_PROGRESS_FILE,
  BACKUP_SNAPSHOT_MANIFEST_FILE,
  BACKUP_SNAPSHOTS_DIR
} from '../../src/main/services/backup/transport'

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex')
}

interface CoordinatorFixture {
  rootDir: string
  userDataDir: string
  catalogPath: string
  annotationsDir: string
  sourceDir: string
  vaultDir: string
  backupDir: string
  catalog: CatalogDatabase
  journal: AnnotationJournal
  vaultId: string
  fileSha256: string
  fileBytes: Buffer
}

async function createCoordinatorFixture(): Promise<CoordinatorFixture> {
  const rootDir = mkdtempSync(join(tmpdir(), 'pv-8b-1b-'))
  const userDataDir = join(rootDir, 'userData')
  const catalogPath = join(userDataDir, 'vault-catalog.db')
  const annotationsDir = join(userDataDir, 'annotations')
  const sourceDir = join(rootDir, 'sources')
  const vaultDir = join(rootDir, 'vault')
  const backupDir = join(rootDir, 'backup-usb')

  mkdirSync(userDataDir, { recursive: true })
  mkdirSync(sourceDir, { recursive: true })
  mkdirSync(backupDir, { recursive: true })

  const fileBytes = Buffer.alloc(128 * 1024, 0x51)
  fileBytes.write('PV-1B-START', 0)
  fileBytes.write('PV-1B-END', fileBytes.length - 9)
  const fileSha256 = sha256Hex(fileBytes)
  const sourceFile = join(sourceDir, 'sample-photo.tif')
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
      fileName: 'sample-photo.tif',
      extension: '.tif',
      category: 'photo',
      byteSize: fileBytes.length,
      birthtimeMs: now - 5000,
      mtimeMs: now - 5000,
      discoveredAtMs: now
    }
  ])

  const importedLoc = catalog.queryFileLocations({ limit: 10 }).items[0]!
  catalog.recordHashObservationsBatch([
    {
      originalPath: sourceFile,
      sha256: fileSha256,
      observedByteSize: fileBytes.length,
      observedMtimeMs: importedLoc.filesystemMtimeMs,
      hashedAtMs: now
    }
  ])
  const hashObs = catalog.getHashObservationsForFile(importedLoc.id).items[0]!

  const identity = initializeVault({ vaultPath: vaultDir, vaultName: 'Test Vault 1B' })
  const vaultId = identity.vaultId
  catalog.registerVault({
    vaultId,
    vaultPath: vaultDir,
    name: identity.vaultName,
    createdAtMs: identity.createdAtMs
  })

  const importJob = catalog.createVaultImportJob({
    jobId: randomUUID(),
    vaultId,
    totalFiles: 1,
    totalBytes: fileBytes.length,
    items: [
      {
        fileLocationId: importedLoc.id,
        discoveryObservationId: importedLoc.discoveryObservationId,
        hashObservationId: hashObs.id,
        sha256: fileSha256,
        byteSize: fileBytes.length
      }
    ]
  })

  const prefix = fileSha256.slice(0, 2)
  const payloadRel = `files/${prefix}/${fileSha256}/sample-photo.tif`
  const manifestRel = `files/${prefix}/${fileSha256}/manifest.json`
  mkdirSync(join(vaultDir, 'files', prefix, fileSha256), { recursive: true })
  writeFileSync(join(vaultDir, payloadRel), fileBytes)

  const manifest: VaultManifest = {
    formatVersion: 1,
    vaultId,
    sha256: fileSha256,
    byteSize: fileBytes.length,
    managedCopy: {
      relativePath: payloadRel,
      fileName: 'sample-photo.tif',
      publishedAtMs: now,
      verifiedSha256: fileSha256,
      verifiedByteSize: fileBytes.length
    },
    sources: [
      {
        fileLocationId: importedLoc.id,
        originalPath: sourceFile,
        fileName: 'sample-photo.tif',
        extension: '.tif',
        category: 'photo',
        recordedFacts: {
          byteSize: fileBytes.length,
          filesystemBirthtimeMs: importedLoc.filesystemBirthtimeMs,
          filesystemMtimeMs: importedLoc.filesystemMtimeMs,
          firstDiscoveredAtMs: importedLoc.firstDiscoveredAtMs,
          lastSeenAtMs: importedLoc.lastSeenAtMs,
          discoveryObservationId: importedLoc.discoveryObservationId,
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
            preCopyMtimeMs: importedLoc.filesystemMtimeMs ?? 0,
            postCopyMtimeMs: importedLoc.filesystemMtimeMs ?? 0,
            preCopyByteSize: fileBytes.length,
            postCopyByteSize: fileBytes.length
          }
        }
      }
    ]
  }
  writeVaultManifest(vaultDir, manifest, importJob.id)

  const vaultCopy = catalog.recordVaultCopy({
    vaultId,
    sha256: fileSha256,
    byteSize: fileBytes.length,
    relativePath: payloadRel,
    manifestRelativePath: manifestRel,
    verifiedAtMs: now
  })
  catalog.updateVaultImportItem({
    jobId: importJob.id,
    fileLocationId: importedLoc.id,
    status: 'completed',
    vaultCopyId: vaultCopy.id,
    completedAtMs: now
  })
  catalog.updateVaultImportStatus(importJob.id, 'completed')

  catalog.setPhotoAnnotation({
    fileLocationId: importedLoc.id,
    expectedRevision: `rev:${importedLoc.discoveryObservationId}:${fileBytes.length}:${importedLoc.filesystemMtimeMs}:${fileSha256}`,
    expectedVersion: 0,
    rating: 5,
    flag: 'pick'
  })

  return {
    rootDir,
    userDataDir,
    catalogPath,
    annotationsDir,
    sourceDir,
    vaultDir,
    backupDir,
    catalog,
    journal,
    vaultId,
    fileSha256,
    fileBytes
  }
}

async function reopenDatabase(fixture: CoordinatorFixture): Promise<{
  catalog: CatalogDatabase
  journal: AnnotationJournal
}> {
  const journal = new AnnotationJournal({
    storageDir: fixture.annotationsDir,
    sourceRoots: () => [fixture.sourceDir],
    vaultPath: () => fixture.vaultDir
  })
  await journal.initialize()
  const catalog = CatalogDatabase.open({ catalogPath: fixture.catalogPath, journal })
  return { catalog, journal }
}

describe('Stage 8B Sub-slice 1B — Migration 17, BackupRepository & BackupCoordinator', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('Migration 17 creates backup persistence tables and BackupRepository persists destinations, jobs, units & objects across DB reopen', async () => {
    const fixture = await createCoordinatorFixture()
    tempDirs.push(fixture.rootDir)

    expect(CURRENT_SCHEMA_VERSION).toBeGreaterThanOrEqual(19)
    const tables = fixture.catalog
      .getRawDb()
      .prepare(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (
          'backup_destinations',
          'backup_jobs',
          'backup_job_units',
          'backup_destination_objects',
          'backup_bandwidth_ledger'
        ) ORDER BY name`
      )
      .all() as Array<{ name: string }>
    expect(tables.map((t) => t.name)).toEqual([
      'backup_bandwidth_ledger',
      'backup_destination_objects',
      'backup_destinations',
      'backup_job_units',
      'backup_jobs'
    ])

    const repo = fixture.catalog.getBackupRepository()
    const dest = repo.createDestination({
      name: 'NAS Share',
      kind: 'local_fs',
      targetPath: fixture.backupDir,
      maxBytesPerSecond: 256 * 1024
    })
    expect(dest.maxBytesPerSecond).toBe(256 * 1024)

    const job = repo.createJob({
      destinationId: dest.id,
      snapshotId: '2026-11-21T00-00-00Z_test1',
      status: 'paused',
      pauseReason: 'destination_unavailable',
      stagingDir: join(fixture.userDataDir, '.backup-staging', 'job-1')
    })

    repo.upsertJobUnit({
      jobId: job.id,
      unitKind: 'chunk',
      objectId: fixture.fileSha256,
      plaintextSha256: fixture.fileSha256,
      plaintextByteSize: fixture.fileBytes.length,
      storedByteSize: fixture.fileBytes.length,
      status: 'verified'
    })
    repo.upsertDestinationObject({
      destinationId: dest.id,
      objectId: fixture.fileSha256,
      storedByteSize: fixture.fileBytes.length,
      plaintextSha256: fixture.fileSha256,
      lastSnapshotId: job.snapshotId
    })

    fixture.catalog.close()

    const reopened = await reopenDatabase(fixture)
    try {
      const repo2 = reopened.catalog.getBackupRepository()
      const dest2 = repo2.getDestination(dest.id)
      expect(dest2?.name).toBe('NAS Share')
      expect(dest2?.maxBytesPerSecond).toBe(256 * 1024)

      const job2 = repo2.getJob(job.id)
      expect(job2?.status).toBe('paused')
      expect(job2?.pauseReason).toBe('destination_unavailable')

      const units2 = repo2.listJobUnits(job.id)
      expect(units2).toHaveLength(1)
      expect(units2[0]?.status).toBe('verified')

      const obj2 = repo2.getDestinationObject(dest.id, fixture.fileSha256)
      expect(obj2?.storedByteSize).toBe(fixture.fileBytes.length)
    } finally {
      reopened.catalog.close()
    }
  })

  it('T5a: pre-flight unavailable destination queues job as queued_destination_unavailable with zero staging created, survives DB reopen, and completes on reconnect', async () => {
    const fixture = await createCoordinatorFixture()
    tempDirs.push(fixture.rootDir)

    const disconnectedParent = join(fixture.rootDir, 'usb-mount-offline')
    const disconnectedDest = join(disconnectedParent, 'PersonalVaultBackup')

    const coord1 = new BackupCoordinator({
      catalog: fixture.catalog,
      userDataDir: fixture.userDataDir,
      appVersion: '1.0.0'
    })
    coord1.initialize()

    const dest = coord1.configureDestination({
      name: 'Offline USB',
      kind: 'local_fs',
      targetPath: disconnectedDest
    })

    const queuedJob = await coord1.startBackup(dest.id, {
      snapshotId: 'snap-t5a-1'
    })
    expect(queuedJob.status).toBe('queued_destination_unavailable')
    expect(queuedJob.stagingDir).toBeNull()
    expect(existsSync(join(fixture.userDataDir, '.backup-staging', queuedJob.id))).toBe(false)

    await coord1.shutdown()
    fixture.catalog.close()

    // Reopen DB across restart
    const reopened = await reopenDatabase(fixture)
    try {
      const coord2 = new BackupCoordinator({
        catalog: reopened.catalog,
        userDataDir: fixture.userDataDir,
        appVersion: '1.0.0'
      })
      coord2.initialize()

      const persisted = coord2.getJob(queuedJob.id)
      expect(persisted?.status).toBe('queued_destination_unavailable')
      expect(existsSync(join(fixture.userDataDir, '.backup-staging', queuedJob.id))).toBe(false)

      // Destination comes online
      mkdirSync(disconnectedDest, { recursive: true })
      await coord2.resumeBackup(queuedJob.id)
      const completed = await coord2.waitForCompletion()
      expect(completed?.status).toBe('completed')
      expect(completed?.snapshotId).toBe('snap-t5a-1')
      expect(completed?.verificationScope).toBe('full_readback')
      expect(inspectRecoveryPointStatus(disconnectedDest, 'snap-t5a-1').isComplete).toBe(true)
      expect(existsSync(join(fixture.userDataDir, '.backup-staging', queuedJob.id))).toBe(false)

      await coord2.shutdown()
    } finally {
      reopened.catalog.close()
    }
  })

  it('T5b: disconnect during transfer pauses job, retains staging across DB close/reopen, validates ownership & re-verifies chunks, and finishes same snapshotId without touching prior recovery point', async () => {
    const fixture = await createCoordinatorFixture()
    tempDirs.push(fixture.rootDir)

    const coord1 = new BackupCoordinator({
      catalog: fixture.catalog,
      userDataDir: fixture.userDataDir,
      appVersion: '1.0.0'
    })
    coord1.initialize()

    const dest = coord1.configureDestination({
      name: 'USB Drive',
      kind: 'local_fs',
      targetPath: fixture.backupDir
    })

    // 1. Complete Recovery Point 1 (S1)
    await coord1.startBackup(dest.id, { snapshotId: 'snap-t5b-1' })
    const s1Result = await coord1.waitForCompletion()
    expect(s1Result?.status).toBe('completed')
    expect(inspectRecoveryPointStatus(fixture.backupDir, 'snap-t5b-1').isComplete).toBe(true)
    const s1CompleteBefore = readFileSync(
      join(fixture.backupDir, BACKUP_SNAPSHOTS_DIR, 'snap-t5b-1', 'complete.json'),
      'utf8'
    )

    // 2. Add a second file/annotation so S2 has new chunks to transfer
    const extraBytes = Buffer.from('extra-payload-for-t5b-disconnect-test', 'utf8')
    const extraFile = join(fixture.sourceDir, 'extra.txt')
    writeFileSync(extraFile, extraBytes)

    // 3. Inject mid-transfer disconnect (ERROR_NETNAME_DELETED) on second chunk write
    let chunkWriteCount = 0
    const s2Job = await coord1.startBackup(dest.id, {
      snapshotId: 'snap-t5b-2',
      hooks: {
        onBeforeChunkWrite: () => {
          chunkWriteCount += 1
          if (chunkWriteCount >= 1) {
            const err = new Error(
              'The specified network name is no longer available'
            ) as NodeJS.ErrnoException
            err.code = 'ERROR_NETNAME_DELETED'
            throw err
          }
        }
      }
    })
    const pausedJob = await coord1.waitForCompletion()
    expect(pausedJob?.id).toBe(s2Job.id)
    expect(pausedJob?.status).toBe('paused')
    expect(pausedJob?.pauseReason).toBe('destination_unavailable')

    const stagingDir = join(fixture.userDataDir, '.backup-staging', s2Job.id)
    expect(existsSync(join(stagingDir, 'staging-manifest.json'))).toBe(true)
    expect(existsSync(join(stagingDir, 'vault-catalog.sqlite'))).toBe(true)
    expect(
      existsSync(
        join(
          fixture.backupDir,
          BACKUP_SNAPSHOTS_DIR,
          'snap-t5b-2',
          BACKUP_SNAPSHOT_IN_PROGRESS_FILE
        )
      )
    ).toBe(true)
    expect(inspectRecoveryPointStatus(fixture.backupDir, 'snap-t5b-2').isComplete).toBe(false)
    expect(inspectRecoveryPointStatus(fixture.backupDir, 'snap-t5b-1').isComplete).toBe(true)

    // Also create an orphaned staging dir and a terminal staging dir to verify initialize() cleanup boundary
    const orphanStagingDir = join(fixture.userDataDir, '.backup-staging', 'orphan-job-id')
    mkdirSync(orphanStagingDir, { recursive: true })
    writeFileSync(join(orphanStagingDir, 'junk.txt'), 'orphan')

    await coord1.shutdown()
    fixture.catalog.close()

    // 4. Reopen DB and initialize BackupCoordinator
    const reopened = await reopenDatabase(fixture)
    try {
      const coord2 = new BackupCoordinator({
        catalog: reopened.catalog,
        userDataDir: fixture.userDataDir,
        appVersion: '1.0.0'
      })
      const initSummary = coord2.initialize()
      expect(initSummary.cleanedStagingDirs).toContain('orphan-job-id')
      expect(existsSync(orphanStagingDir)).toBe(false)
      // Retained paused staging MUST survive initialize()
      expect(existsSync(join(stagingDir, 'staging-manifest.json'))).toBe(true)

      // Collision protection: fresh startBackup with S1 or S2 must fail with destination_collision
      await expect(
        (async () => {
          await coord2.startBackup(dest.id, { snapshotId: 'snap-t5b-1' })
          return await coord2.waitForCompletion()
        })()
      ).resolves.toMatchObject({ status: 'failed', errorCode: 'destination_collision' })

      // Resume S2 cleanly after reconnect
      await coord2.resumeBackup(s2Job.id)
      const resumedDone = await coord2.waitForCompletion()
      expect(resumedDone?.id).toBe(s2Job.id)
      expect(resumedDone?.status).toBe('completed')
      expect(resumedDone?.snapshotId).toBe('snap-t5b-2')
      expect(resumedDone?.verificationScope).toBe('full_readback')
      expect(resumedDone?.reusedChunkCount).toBeGreaterThan(0)

      expect(inspectRecoveryPointStatus(fixture.backupDir, 'snap-t5b-2').isComplete).toBe(true)
      expect(inspectRecoveryPointStatus(fixture.backupDir, 'snap-t5b-1').isComplete).toBe(true)
      expect(
        readFileSync(
          join(fixture.backupDir, BACKUP_SNAPSHOTS_DIR, 'snap-t5b-1', 'complete.json'),
          'utf8'
        )
      ).toBe(s1CompleteBefore)
      expect(existsSync(stagingDir)).toBe(false)

      await coord2.shutdown()
    } finally {
      reopened.catalog.close()
    }
  })

  it('T5b-ownership: refuses resuming a snapshot directory whose .pv-snapshot-in-progress.json belongs to another job', async () => {
    const fixture = await createCoordinatorFixture()
    tempDirs.push(fixture.rootDir)

    const coord = new BackupCoordinator({
      catalog: fixture.catalog,
      userDataDir: fixture.userDataDir,
      appVersion: '1.0.0'
    })
    coord.initialize()

    const dest = coord.configureDestination({
      name: 'USB Drive',
      kind: 'local_fs',
      targetPath: fixture.backupDir
    })

    const job = await coord.startBackup(dest.id, {
      snapshotId: 'snap-ownership-test',
      hooks: {
        onBeforeChunkWrite: () => {
          const err = new Error('Connection reset') as NodeJS.ErrnoException
          err.code = 'ECONNRESET'
          throw err
        }
      }
    })
    const paused = await coord.waitForCompletion()
    expect(paused?.status).toBe('paused')

    // Tamper .pv-snapshot-in-progress.json so it belongs to a different jobId
    const markerPath = join(
      fixture.backupDir,
      BACKUP_SNAPSHOTS_DIR,
      'snap-ownership-test',
      BACKUP_SNAPSHOT_IN_PROGRESS_FILE
    )
    const marker = JSON.parse(readFileSync(markerPath, 'utf8'))
    marker.jobId = 'different-owner-job-id'
    writeFileSync(markerPath, JSON.stringify(marker, null, 2))

    await coord.resumeBackup(job.id)
    const failed = await coord.waitForCompletion()
    expect(failed?.status).toBe('failed')
    expect(failed?.errorCode).toBe('destination_collision')

    await coord.shutdown()
    fixture.catalog.close()
  })

  it('T5c: missing or corrupt staging on restart marks old snapshot abandoned, cleans broken staging, and completes a fresh backup under a new snapshotId reusing verified chunks', async () => {
    const fixture = await createCoordinatorFixture()
    tempDirs.push(fixture.rootDir)

    const coord1 = new BackupCoordinator({
      catalog: fixture.catalog,
      userDataDir: fixture.userDataDir,
      appVersion: '1.0.0'
    })
    coord1.initialize()

    const dest = coord1.configureDestination({
      name: 'USB Drive',
      kind: 'local_fs',
      targetPath: fixture.backupDir
    })

    // Complete Recovery Point 1
    await coord1.startBackup(dest.id, { snapshotId: 'snap-t5c-1' })
    const s1 = await coord1.waitForCompletion()
    expect(s1?.status).toBe('completed')

    // Start Recovery Point 2 and disconnect mid-transfer
    const s2Job = await coord1.startBackup(dest.id, {
      snapshotId: 'snap-t5c-2',
      hooks: {
        onBeforeChunkWrite: () => {
          const err = new Error('ENOENT: drive disconnected') as NodeJS.ErrnoException
          err.code = 'ENOENT'
          throw err
        }
      }
    })
    const paused = await coord1.waitForCompletion()
    expect(paused?.status).toBe('paused')

    const brokenStagingDir = join(fixture.userDataDir, '.backup-staging', s2Job.id)
    expect(existsSync(join(brokenStagingDir, 'vault-catalog.sqlite'))).toBe(true)

    await coord1.shutdown()
    fixture.catalog.close()

    // Corrupt staged vault-catalog.sqlite while offline
    unlinkSync(join(brokenStagingDir, 'vault-catalog.sqlite'))

    // Reopen DB and resume
    const reopened = await reopenDatabase(fixture)
    try {
      const coord2 = new BackupCoordinator({
        catalog: reopened.catalog,
        userDataDir: fixture.userDataDir,
        appVersion: '1.0.0'
      })
      coord2.initialize()

      const replacementJob = await coord2.resumeBackup(s2Job.id)
      const replacementDone = await coord2.waitForCompletion()

      const oldJobAfter = coord2.getJob(s2Job.id)
      expect(oldJobAfter?.status).toBe('abandoned')
      expect(existsSync(brokenStagingDir)).toBe(false)

      expect(replacementJob.id).not.toBe(s2Job.id)
      expect(replacementJob.snapshotId).not.toBe('snap-t5c-2')
      expect(replacementJob.abandonedFromJobId).toBe(s2Job.id)
      expect(replacementDone?.status).toBe('completed')
      expect(replacementDone?.reusedChunkCount).toBeGreaterThan(0)

      expect(inspectRecoveryPointStatus(fixture.backupDir, 'snap-t5c-1').isComplete).toBe(true)
      expect(inspectRecoveryPointStatus(fixture.backupDir, 'snap-t5c-2').isComplete).toBe(false)
      expect(
        inspectRecoveryPointStatus(fixture.backupDir, replacementJob.snapshotId).isComplete
      ).toBe(true)

      await coord2.shutdown()
    } finally {
      reopened.catalog.close()
    }
  })

  it('abruptly running job at DB reopen transitions to interrupted via initialize(), retains staging, and resumes to completion', async () => {
    const fixture = await createCoordinatorFixture()
    tempDirs.push(fixture.rootDir)

    const coord1 = new BackupCoordinator({
      catalog: fixture.catalog,
      userDataDir: fixture.userDataDir,
      appVersion: '1.0.0'
    })
    coord1.initialize()

    const dest = coord1.configureDestination({
      name: 'USB Drive',
      kind: 'local_fs',
      targetPath: fixture.backupDir
    })

    // Simulate a job that was paused/interrupted with valid staging
    const job = await coord1.startBackup(dest.id, {
      snapshotId: 'snap-interrupted-1',
      hooks: {
        onBeforeChunkWrite: () => {
          const err = new Error('ECONNRESET') as NodeJS.ErrnoException
          err.code = 'ECONNRESET'
          throw err
        }
      }
    })
    await coord1.waitForCompletion()
    await coord1.shutdown()

    // Force status back to 'running' in DB to simulate an ungraceful process crash
    fixture.catalog
      .getRawDb()
      .prepare("UPDATE backup_jobs SET status = 'running', pause_reason = NULL WHERE id = ?")
      .run(job.id)
    fixture.catalog.close()

    const reopened = await reopenDatabase(fixture)
    try {
      const coord2 = new BackupCoordinator({
        catalog: reopened.catalog,
        userDataDir: fixture.userDataDir,
        appVersion: '1.0.0'
      })
      const initSummary = coord2.initialize()
      expect(initSummary.interruptedCount).toBe(1)

      const interruptedJob = coord2.getJob(job.id)
      expect(interruptedJob?.status).toBe('interrupted')
      expect(
        existsSync(join(fixture.userDataDir, '.backup-staging', job.id, 'staging-manifest.json'))
      ).toBe(true)

      await coord2.resumeBackup(job.id)
      const completed = await coord2.waitForCompletion()
      expect(completed?.status).toBe('completed')
      expect(completed?.snapshotId).toBe('snap-interrupted-1')
      expect(inspectRecoveryPointStatus(fixture.backupDir, 'snap-interrupted-1').isComplete).toBe(
        true
      )

      await coord2.shutdown()
    } finally {
      reopened.catalog.close()
    }
  })

  it('wires AsyncCaptureGuard into VaultImportCoordinator and serializes capture-window execution', async () => {
    const fixture = await createCoordinatorFixture()
    tempDirs.push(fixture.rootDir)

    const { VaultImportCoordinator } = await import('../../src/main/services/vault/coordinator')
    const importCoord = new VaultImportCoordinator({ catalog: fixture.catalog })
    const backupCoord = new BackupCoordinator({
      catalog: fixture.catalog,
      userDataDir: fixture.userDataDir,
      appVersion: '1.0.0',
      vaultImportCoordinator: importCoord
    })

    const order: string[] = []
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })

    const guard = backupCoord.getCaptureGuard()
    const p1 = guard.runExclusive(async () => {
      order.push('first-start')
      await firstGate
      order.push('first-end')
    })
    const p2 = guard.runExclusive(async () => {
      order.push('second-start')
      order.push('second-end')
    })

    await new Promise((r) => setTimeout(r, 20))
    expect(order).toEqual(['first-start'])
    releaseFirst()
    await Promise.all([p1, p2])
    expect(order).toEqual(['first-start', 'first-end', 'second-start', 'second-end'])

    await backupCoord.shutdown()
    fixture.catalog.close()
  })

  it('reconciles a backup that published complete.json on disk before SQLite commit (both with staging present and staging missing), idempotently and without creating a new snapshot', async () => {
    for (const removeStagingBeforeRestart of [false, true]) {
      const fixture = await createCoordinatorFixture()
      tempDirs.push(fixture.rootDir)

      const coord1 = new BackupCoordinator({
        catalog: fixture.catalog,
        userDataDir: fixture.userDataDir,
        appVersion: '1.0.0'
      })
      coord1.initialize()

      const dest = coord1.configureDestination({
        name: 'USB Drive',
        kind: 'local_fs',
        targetPath: fixture.backupDir
      })

      const job = await coord1.startBackup(dest.id, { snapshotId: 'snap-reconcile-1' })
      const done = await coord1.waitForCompletion()
      expect(done?.status).toBe('completed')

      const completePath = join(
        fixture.backupDir,
        BACKUP_SNAPSHOTS_DIR,
        'snap-reconcile-1',
        'complete.json'
      )
      const completeBytesBefore = readFileSync(completePath, 'utf8')
      const completeMtimeBefore = statSync(completePath).mtimeMs

      // Simulate crash right after on-disk publication, before SQLite commit:
      // revert backup_jobs & backup_destinations in SQLite to pre-commit state.
      const stagingDir = join(fixture.userDataDir, '.backup-staging', job.id)
      if (!removeStagingBeforeRestart) {
        mkdirSync(stagingDir, { recursive: true })
        writeFileSync(join(stagingDir, 'marker.tmp'), 'leftover-staging')
      }
      fixture.catalog
        .getRawDb()
        .prepare(
          `UPDATE backup_jobs
           SET status = 'running',
               verification_scope = NULL,
               manifest_sha256 = NULL,
               completed_at_ms = NULL,
               staging_dir = ?
           WHERE id = ?`
        )
        .run(stagingDir, job.id)
      fixture.catalog
        .getRawDb()
        .prepare(
          `UPDATE backup_destinations
           SET last_verified_snapshot_id = NULL,
               last_verified_at_ms = NULL
           WHERE id = ?`
        )
        .run(dest.id)

      await coord1.shutdown()
      fixture.catalog.close()

      // Reopen real catalog & coordinator
      const reopened = await reopenDatabase(fixture)
      try {
        const coord2 = new BackupCoordinator({
          catalog: reopened.catalog,
          userDataDir: fixture.userDataDir,
          appVersion: '1.0.0'
        })
        const initSummary = coord2.initialize()
        expect(initSummary.interruptedCount).toBe(1)

        const reconciled1 = await coord2.resumeBackup(job.id)
        expect(reconciled1.id).toBe(job.id)
        expect(reconciled1.snapshotId).toBe('snap-reconcile-1')
        expect(reconciled1.status).toBe('completed')
        expect(reconciled1.verificationScope).toBe('full_readback')

        // Idempotent second call
        const reconciled2 = await coord2.resumeBackup(job.id)
        expect(reconciled2.id).toBe(job.id)
        expect(reconciled2.status).toBe('completed')

        // Upload reconciliation does NOT prematurely mark destination verified before verification runs
        const destAfterReconcile = coord2.getDestination(dest.id)
        expect(destAfterReconcile?.repositoryId).toBe(reconciled1.repositoryId)
        expect(destAfterReconcile?.lastVerifiedSnapshotId).toBeNull()
        expect(destAfterReconcile?.lastVerifiedAtMs).toBeNull()
        expect(existsSync(stagingDir)).toBe(false)
        expect(coord2.listJobs({ destinationId: dest.id }).total).toBe(1)

        // Final verification check persists destination & snapshot verification
        const verifiedAt = coord2.recordSnapshotVerification({
          destinationKind: 'local_fs',
          targetPath: fixture.backupDir,
          snapshotId: 'snap-reconcile-1',
          repositoryId: reconciled1.repositoryId
        })
        const destAfterVerify = coord2.getDestination(dest.id)
        expect(destAfterVerify?.lastVerifiedSnapshotId).toBe('snap-reconcile-1')
        expect(destAfterVerify?.lastVerifiedAtMs).toBe(verifiedAt)

        // Backup files on disk untouched
        expect(readFileSync(completePath, 'utf8')).toBe(completeBytesBefore)
        expect(statSync(completePath).mtimeMs).toBe(completeMtimeBefore)

        await coord2.shutdown()
      } finally {
        reopened.catalog.close()
      }
    }
  })

  it('never adopts a foreign or corrupt snapshot during reconciliation and keeps unavailable destinations recoverable', async () => {
    // 1. Foreign snapshot (different repositoryId / no matching job units) must NOT be adopted
    const f1 = await createCoordinatorFixture()
    tempDirs.push(f1.rootDir)
    const c1 = new BackupCoordinator({
      catalog: f1.catalog,
      userDataDir: f1.userDataDir,
      appVersion: '1.0.0'
    })
    c1.initialize()
    const d1 = c1.configureDestination({
      name: 'Foreign Repo USB',
      kind: 'local_fs',
      targetPath: f1.backupDir
    })
    await c1.startBackup(d1.id, { snapshotId: 'snap-foreign-1' })
    await c1.waitForCompletion()

    // Create a second job in SQLite pointing at the same snapshotId, but with a different repositoryId and no units
    const foreignJob = f1.catalog.getBackupRepository().createJob({
      destinationId: d1.id,
      snapshotId: 'snap-foreign-1',
      repositoryId: randomUUID(),
      status: 'interrupted',
      stagingDir: null
    })
    const resumedForeign = await c1.resumeBackup(foreignJob.id)
    const foreignResult = await c1.waitForCompletion()
    // Should NOT adopt snap-foreign-1 as foreignJob completed; instead abandons & creates new snapshot
    expect(f1.catalog.getBackupRepository().getJob(foreignJob.id)?.status).toBe('abandoned')
    expect(resumedForeign.id).not.toBe(foreignJob.id)
    expect(resumedForeign.snapshotId).not.toBe('snap-foreign-1')
    expect(foreignResult?.status).toBe('completed')
    await c1.shutdown()
    f1.catalog.close()

    // 2. Corrupt snapshot on disk must NOT be adopted
    const f2 = await createCoordinatorFixture()
    tempDirs.push(f2.rootDir)
    const c2 = new BackupCoordinator({
      catalog: f2.catalog,
      userDataDir: f2.userDataDir,
      appVersion: '1.0.0'
    })
    c2.initialize()
    const d2 = c2.configureDestination({
      name: 'Corrupt USB',
      kind: 'local_fs',
      targetPath: f2.backupDir
    })
    const j2 = await c2.startBackup(d2.id, { snapshotId: 'snap-corrupt-1' })
    await c2.waitForCompletion()

    // Flip a byte in a .pvchunk object on disk and revert job to interrupted with missing staging
    const objPrefixDir = join(f2.backupDir, BACKUP_OBJECTS_DIR)
    const firstPrefix = (await import('node:fs')).readdirSync(objPrefixDir)[0]!
    const firstChunk = (await import('node:fs')).readdirSync(join(objPrefixDir, firstPrefix))[0]!
    const chunkPath = join(objPrefixDir, firstPrefix, firstChunk)
    const chunkBuf = readFileSync(chunkPath)
    chunkBuf[0] = chunkBuf[0]! ^ 0xff
    writeFileSync(chunkPath, chunkBuf)

    f2.catalog
      .getRawDb()
      .prepare("UPDATE backup_jobs SET status = 'interrupted', staging_dir = NULL WHERE id = ?")
      .run(j2.id)

    const replacement2 = await c2.resumeBackup(j2.id)
    await c2.waitForCompletion()
    expect(f2.catalog.getBackupRepository().getJob(j2.id)?.status).toBe('abandoned')
    expect(replacement2.snapshotId).not.toBe('snap-corrupt-1')
    await c2.shutdown()
    f2.catalog.close()

    // 3. Unavailable destination during crash window remains recoverable when reconnected
    const f3 = await createCoordinatorFixture()
    tempDirs.push(f3.rootDir)
    const offlineDir = join(f3.rootDir, 'removable-drive')
    mkdirSync(offlineDir, { recursive: true })
    const c3 = new BackupCoordinator({
      catalog: f3.catalog,
      userDataDir: f3.userDataDir,
      appVersion: '1.0.0'
    })
    c3.initialize()
    const d3 = c3.configureDestination({
      name: 'Removable USB',
      kind: 'local_fs',
      targetPath: offlineDir
    })
    const j3 = await c3.startBackup(d3.id, { snapshotId: 'snap-unavail-reconcile' })
    await c3.waitForCompletion()

    f3.catalog
      .getRawDb()
      .prepare("UPDATE backup_jobs SET status = 'interrupted', staging_dir = NULL WHERE id = ?")
      .run(j3.id)

    // Simulate destination disconnected (rename away temporarily)
    const parkedDir = join(f3.rootDir, 'removable-drive-parked')
    ;(await import('node:fs')).renameSync(offlineDir, parkedDir)

    const pausedOnUnavail = await c3.resumeBackup(j3.id)
    expect(pausedOnUnavail.status).toBe('paused')
    expect(pausedOnUnavail.pauseReason).toBe('destination_unavailable')

    // Reconnect destination and reconcile cleanly
    ;(await import('node:fs')).renameSync(parkedDir, offlineDir)
    const recovered = await c3.resumeBackup(j3.id)
    expect(recovered.status).toBe('completed')
    expect(recovered.snapshotId).toBe('snap-unavail-reconcile')
    await c3.shutdown()
    f3.catalog.close()
  })

  it('upgrades a genuine v16 database with existing catalog records, export_jobs, and export_job_items to v17 without data loss', () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'pv-8b-v16-v17-'))
    tempDirs.push(tempRoot)
    const dbPath = join(tempRoot, 'vault-catalog.db')
    const sourceRoot = join(tempRoot, 'sources')
    const vaultRoot = join(tempRoot, 'vault')
    const exportDir = join(tempRoot, 'export-bundle')
    mkdirSync(sourceRoot, { recursive: true })
    mkdirSync(vaultRoot, { recursive: true })

    const raw = new DatabaseSync(dbPath)
    raw.exec('PRAGMA foreign_keys = ON;')
    raw.exec(`
      CREATE TABLE schema_migrations (
        version INTEGER PRIMARY KEY NOT NULL,
        name TEXT NOT NULL,
        applied_at_ms INTEGER NOT NULL
      );
    `)
    for (const m of MIGRATIONS.filter((mig) => mig.version <= 16)) {
      raw.exec('PRAGMA foreign_keys = OFF;')
      raw.exec('BEGIN TRANSACTION;')
      m.up(raw)
      raw
        .prepare('INSERT INTO schema_migrations (version, name, applied_at_ms) VALUES (?, ?, ?);')
        .run(m.version, m.name, 1000)
      raw.exec('COMMIT;')
      raw.exec('PRAGMA foreign_keys = ON;')
    }

    const sha = 'a'.repeat(64)
    const vaultId = randomUUID()
    try {
      raw
        .prepare(
          'INSERT INTO sources (root_path, normalized_root_path, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?);'
        )
        .run(sourceRoot, sourceRoot.toLowerCase(), 1000, 1000)
      raw
        .prepare(
          `INSERT INTO file_locations (
            source_id, original_path, normalized_path, file_name, extension, category,
            created_at_ms, updated_at_ms
          ) VALUES (1, ?, ?, 'v16-doc.pdf', '.pdf', 'document', 1000, 1000);`
        )
        .run(join(sourceRoot, 'v16-doc.pdf'), join(sourceRoot, 'v16-doc.pdf').toLowerCase())
      raw
        .prepare(
          `INSERT INTO discovery_observations (
            file_location_id, byte_size, filesystem_birthtime_ms, filesystem_mtime_ms, observed_at_ms, last_seen_at_ms
          ) VALUES (1, 2048, 900, 950, 1000, 1000);`
        )
        .run()
      raw
        .prepare(
          `INSERT INTO hash_observations (
            file_location_id, discovery_observation_id, sha256, observed_byte_size, hashed_at_ms
          ) VALUES (1, 1, ?, 2048, 1000);`
        )
        .run(sha)
      raw
        .prepare(
          `INSERT INTO vaults (
            vault_id, vault_path, normalized_vault_path, name, is_active, created_at_ms, updated_at_ms
          ) VALUES (?, ?, ?, 'V16 Vault', 1, 1000, 1000);`
        )
        .run(vaultId, vaultRoot, vaultRoot.toLowerCase())
      raw
        .prepare(
          `INSERT INTO vault_copies (
            vault_id, sha256, byte_size, relative_path, manifest_relative_path, verified_at_ms, created_at_ms, updated_at_ms
          ) VALUES (?, ?, 2048, 'files/aa/doc.pdf', 'files/aa/manifest.json', 1000, 1000, 1000);`
        )
        .run(vaultId, sha)
      raw
        .prepare(
          `INSERT INTO export_jobs (
            id, bundle_dir, bundle_folder_name, status, include_original_paths, include_extracted_text,
            manifest_published, bundle_verified, total_items, exported_items, failed_items,
            cancelled_items, vault_integrity_warnings, started_at_ms, updated_at_ms, completed_at_ms
          ) VALUES ('exp-v16-1', ?, 'export-bundle', 'completed', 0, 0, 1, 1, 1, 1, 0, 0, 0, 1000, 2000, 2000);`
        )
        .run(exportDir)
      raw
        .prepare(
          `INSERT INTO export_job_items (
            job_id, file_location_id, discovery_observation_id, hash_observation_id, category,
            original_file_name, expected_sha256, expected_byte_size, status, exported_file_name,
            sidecar_file_name, byte_source_used, updated_at_ms
          ) VALUES ('exp-v16-1', 1, 1, 1, 'document', 'v16-doc.pdf', ?, 2048, 'completed', 'v16-doc.pdf', 'v16-doc.json', 'vault_copy', 2000);`
        )
        .run(sha)
    } finally {
      raw.close()
    }

    const catalog = CatalogDatabase.open({ catalogPath: dbPath })
    try {
      const db = catalog.getRawDb()
      const versionRow = db
        .prepare('SELECT MAX(version) AS max_version FROM schema_migrations;')
        .get() as { max_version: number }
      expect(versionRow.max_version).toBe(CURRENT_SCHEMA_VERSION)

      const backupTables = db
        .prepare(
          `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (
            'backup_destinations',
            'backup_jobs',
            'backup_job_units',
            'backup_destination_objects',
            'backup_bandwidth_ledger'
          ) ORDER BY name;`
        )
        .all() as Array<{ name: string }>
      expect(backupTables).toHaveLength(5)

      const loc = db
        .prepare('SELECT file_name, category FROM file_locations WHERE id = 1;')
        .get() as {
        file_name: string
        category: string
      }
      expect(loc).toEqual({ file_name: 'v16-doc.pdf', category: 'document' })

      const vault = db.prepare('SELECT vault_id, name FROM vaults WHERE is_active = 1;').get() as {
        vault_id: string
        name: string
      }
      expect(vault).toEqual({ vault_id: vaultId, name: 'V16 Vault' })

      const copy = db.prepare('SELECT sha256, byte_size FROM vault_copies WHERE id = 1;').get() as {
        sha256: string
        byte_size: number
      }
      expect(copy).toEqual({ sha256: sha, byte_size: 2048 })

      const exportJob = catalog.getExportRepository().getExportJob('exp-v16-1')
      expect(exportJob?.status).toBe('completed')
      expect(exportJob?.bundleVerified).toBe(true)
      expect(exportJob?.exportedItems).toBe(1)

      const exportItems = catalog.getExportRepository().getExportJobItems('exp-v16-1')
      expect(exportItems.total).toBe(1)
      expect(exportItems.items[0]?.originalFileName).toBe('v16-doc.pdf')
      expect(exportItems.items[0]?.expectedSha256).toBe(sha)
    } finally {
      catalog.close()
    }
  })

  it('rolls back both job completion and destination pointer when destination update fails during normal completion, then reconciles atomically on reopen', async () => {
    const fixture = await createCoordinatorFixture()
    tempDirs.push(fixture.rootDir)

    const coord1 = new BackupCoordinator({
      catalog: fixture.catalog,
      userDataDir: fixture.userDataDir,
      appVersion: '1.0.0'
    })
    coord1.initialize()

    const dest = coord1.configureDestination({
      name: 'USB Drive',
      kind: 'local_fs',
      targetPath: fixture.backupDir
    })

    // Force the destination update to fail after the job row update inside completeJobAndUpdateDestinationAtomically
    fixture.catalog.getRawDb().exec(`
      CREATE TRIGGER fail_dest_pointer_update
      BEFORE UPDATE ON backup_destinations
      WHEN EXISTS (
        SELECT 1 FROM backup_jobs
        WHERE destination_id = NEW.id
          AND status = 'completed'
          AND manifest_sha256 IS NOT NULL
      )
      BEGIN
        SELECT RAISE(ABORT, 'simulated destination pointer failure');
      END;
    `)

    const job = await coord1.startBackup(dest.id, { snapshotId: 'snap-atomic-rollback-1' })
    await expect(coord1.waitForCompletion()).rejects.toThrow(
      /simulated destination pointer failure/
    )

    // Both backup_jobs and backup_destinations must be rolled back
    const jobAfterFail = coord1.getJob(job.id)
    expect(jobAfterFail?.status).toBe('running')
    expect(jobAfterFail?.completedAtMs).toBeNull()
    expect(jobAfterFail?.manifestSha256).toBeNull()

    const destAfterFail = coord1.getDestination(dest.id)
    expect(destAfterFail?.lastVerifiedSnapshotId).toBeNull()
    expect(destAfterFail?.lastVerifiedAtMs).toBeNull()

    fixture.catalog.getRawDb().exec('DROP TRIGGER fail_dest_pointer_update;')
    await coord1.shutdown()
    fixture.catalog.close()

    // Reopen catalog and recover via the existing reconciliation path
    const reopened = await reopenDatabase(fixture)
    try {
      const coord2 = new BackupCoordinator({
        catalog: reopened.catalog,
        userDataDir: fixture.userDataDir,
        appVersion: '1.0.0'
      })
      const initSummary = coord2.initialize()
      expect(initSummary.interruptedCount).toBe(1)

      const reconciled = await coord2.resumeBackup(job.id)
      expect(reconciled.id).toBe(job.id)
      expect(reconciled.snapshotId).toBe('snap-atomic-rollback-1')
      expect(reconciled.status).toBe('completed')
      expect(reconciled.writtenChunkCount).toBeGreaterThan(0)
      expect(reconciled.verificationScope).toBe('full_readback')

      const destAfterRecover = coord2.getDestination(dest.id)
      expect(destAfterRecover?.repositoryId).toBe(reconciled.repositoryId)
      expect(destAfterRecover?.lastVerifiedSnapshotId).toBeNull()
      expect(destAfterRecover?.lastVerifiedAtMs).toBeNull()
      const verifiedAt = coord2.recordSnapshotVerification({
        destinationKind: 'local_fs',
        targetPath: fixture.backupDir,
        snapshotId: 'snap-atomic-rollback-1',
        repositoryId: reconciled.repositoryId
      })
      const destAfterVerify = coord2.getDestination(dest.id)
      expect(destAfterVerify?.lastVerifiedSnapshotId).toBe('snap-atomic-rollback-1')
      expect(destAfterVerify?.lastVerifiedAtMs).toBe(verifiedAt)
      expect(coord2.listJobs({ destinationId: dest.id }).total).toBe(1)

      await coord2.shutdown()
    } finally {
      reopened.catalog.close()
    }
  })

  it('validates local destinations at save time while allowing unmounted drives and handling unavailable source roots during backup and restore', async () => {
    const fixture = await createCoordinatorFixture()
    tempDirs.push(fixture.rootDir)

    const coord = new BackupCoordinator({
      catalog: fixture.catalog,
      userDataDir: fixture.userDataDir,
      appVersion: '1.0.0'
    })
    coord.initialize()

    try {
      // Overlapping active vault, source root, and userDataDir must fail immediately at save time
      expect(() =>
        coord.configureDestination({
          name: 'Bad Vault Overlap',
          kind: 'local_fs',
          targetPath: join(fixture.vaultDir, 'nested-backup')
        })
      ).toThrow(/overlaps with a registered vault/i)

      expect(() =>
        coord.configureDestination({
          name: 'Bad Source Overlap',
          kind: 'local_fs',
          targetPath: fixture.sourceDir
        })
      ).toThrow(/overlaps with a registered source root/i)

      expect(() =>
        coord.configureDestination({
          name: 'Bad UserData Overlap',
          kind: 'local_fs',
          targetPath: join(fixture.userDataDir, 'backups')
        })
      ).toThrow(/overlaps with app-owned data storage/i)

      // Non-empty directory without repository.json must fail at save time
      const nonEmptyDir = join(fixture.rootDir, 'non-empty-folder')
      mkdirSync(nonEmptyDir, { recursive: true })
      writeFileSync(join(nonEmptyDir, 'notes.txt'), 'not a backup repo', 'utf8')
      expect(() =>
        coord.configureDestination({
          name: 'Non-empty Dir',
          kind: 'local_fs',
          targetPath: nonEmptyDir
        })
      ).toThrow(/non-empty/i)

      // Disconnected/unmounted drive path can still be saved (T5a queueable offline)
      const unmountedDest = coord.configureDestination({
        name: 'Offline Drive Z',
        kind: 'local_fs',
        targetPath: 'Z:\\PersonalVaultBackupOffline'
      })
      expect(unmountedDest.targetPath).toBe('Z:\\PersonalVaultBackupOffline')

      // Register an unavailable source root on an unmounted drive letter and verify healthy local backup + restore still work
      const offlineSourceRoot = 'Z:\\OfflinePhotosSource'
      fixture.catalog
        .getRawDb()
        .prepare(
          `INSERT INTO sources (root_path, normalized_root_path, created_at_ms, updated_at_ms)
           VALUES (?, ?, ?, ?)`
        )
        .run(offlineSourceRoot, offlineSourceRoot.toLowerCase(), 1000, 1000)

      const healthyDest = coord.configureDestination({
        name: 'Healthy Local Folder',
        kind: 'local_fs',
        targetPath: fixture.backupDir
      })

      const job = await coord.startBackup(healthyDest.id, { snapshotId: 'snap-offline-src-1' })
      expect(job.status).not.toBe('queued_destination_unavailable')
      const completed = await coord.waitForCompletion()
      expect(completed?.status).toBe('completed')

      const restoreRoot = join(fixture.rootDir, 'restored-offline-src')
      const restored = await (
        await import('../../src/main/services/backup/restore')
      ).restoreRecoveryPointToIsolatedProfile({
        backupRepoDir: fixture.backupDir,
        snapshotId: 'snap-offline-src-1',
        targetProfileDir: join(restoreRoot, 'profile'),
        targetVaultDir: join(restoreRoot, 'vault'),
        activeUserDataDir: fixture.userDataDir,
        activeSourceRoots: fixture.catalog.getAllSourceRoots(),
        activeVaultRoots: [fixture.vaultDir]
      })
      expect(restored.verifiedFileCount).toBeGreaterThanOrEqual(4)
    } finally {
      await coord.shutdown()
      fixture.catalog.close()
    }
  })

  it('computes accurate pre-backup summary for catalog-only, empty-vault, and populated-vault states', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'pv-8b-summary-'))
    tempDirs.push(rootDir)
    const userDataDir = join(rootDir, 'userData')
    const sourceDir = join(rootDir, 'sources')
    const vaultDir = join(rootDir, 'vault')
    mkdirSync(userDataDir, { recursive: true })
    mkdirSync(sourceDir, { recursive: true })

    const photo1 = join(sourceDir, 'one.jpg')
    const photo2 = join(sourceDir, 'two.jpg')
    const bytes1 = Buffer.alloc(1024, 0x11)
    const bytes2 = Buffer.alloc(2048, 0x22)
    writeFileSync(photo1, bytes1)
    writeFileSync(photo2, bytes2)

    const journal = new AnnotationJournal({
      storageDir: join(userDataDir, 'annotations'),
      sourceRoots: () => [sourceDir],
      vaultPath: () => vaultDir
    })
    await journal.initialize()
    const catalog = CatalogDatabase.open({
      catalogPath: join(userDataDir, 'vault-catalog.db'),
      journal
    })

    const coord = new BackupCoordinator({
      catalog,
      userDataDir,
      appVersion: '1.0.0'
    })

    try {
      const now = Date.now()
      catalog.persistDiscoveryBatch(sourceDir, [
        {
          originalPath: photo1,
          fileName: 'one.jpg',
          extension: '.jpg',
          category: 'photo',
          byteSize: bytes1.length,
          birthtimeMs: now - 2000,
          mtimeMs: now - 2000,
          discoveredAtMs: now
        },
        {
          originalPath: photo2,
          fileName: 'two.jpg',
          extension: '.jpg',
          category: 'photo',
          byteSize: bytes2.length,
          birthtimeMs: now - 1000,
          mtimeMs: now - 1000,
          discoveredAtMs: now
        }
      ])

      // 1. Scanned files only, no vault initialized yet
      const noVaultSummary = coord.getBackupSummary()
      expect(noVaultSummary.hasActiveVault).toBe(false)
      expect(noVaultSummary.activeVaultName).toBeNull()
      expect(noVaultSummary.vaultFileCount).toBe(0)
      expect(noVaultSummary.vaultLogicalBytes).toBe(0)
      expect(noVaultSummary.catalogedFileCount).toBe(2)
      expect(noVaultSummary.excludedScannedOnlyCount).toBe(2)
      expect(noVaultSummary.catalogApproxBytes).toBeGreaterThan(0)
      expect(noVaultSummary.estimatedTotalBytes).toBe(
        noVaultSummary.catalogApproxBytes + noVaultSummary.annotationsApproxBytes
      )
      expect(noVaultSummary.isCatalogOnly).toBe(true)

      // 2. Empty initialized vault
      const identity = initializeVault({ vaultPath: vaultDir, vaultName: 'Empty Summary Vault' })
      catalog.registerVault({
        vaultId: identity.vaultId,
        vaultPath: vaultDir,
        name: identity.vaultName,
        createdAtMs: identity.createdAtMs
      })
      const emptyVaultSummary = coord.getBackupSummary()
      expect(emptyVaultSummary.hasActiveVault).toBe(true)
      expect(emptyVaultSummary.activeVaultName).toBe('Empty Summary Vault')
      expect(emptyVaultSummary.vaultFileCount).toBe(0)
      expect(emptyVaultSummary.excludedScannedOnlyCount).toBe(2)
      expect(emptyVaultSummary.isCatalogOnly).toBe(true)

      // 3. Import photo1 into vault, leaving photo2 scanned-only
      const sha1 = sha256Hex(bytes1)
      const loc1 = catalog
        .queryFileLocations({ limit: 10 })
        .items.find((i) => i.fileName === 'one.jpg')!
      catalog.recordHashObservationsBatch([
        {
          originalPath: photo1,
          sha256: sha1,
          observedByteSize: bytes1.length,
          observedMtimeMs: loc1.filesystemMtimeMs,
          hashedAtMs: now
        }
      ])
      catalog.recordVaultCopy({
        vaultId: identity.vaultId,
        sha256: sha1,
        byteSize: bytes1.length,
        relativePath: `files/${sha1.slice(0, 2)}/${sha1}/one.jpg`,
        manifestRelativePath: `files/${sha1.slice(0, 2)}/${sha1}/manifest.json`,
        verifiedAtMs: now
      })

      const populatedSummary = coord.getBackupSummary()
      expect(populatedSummary.hasActiveVault).toBe(true)
      expect(populatedSummary.activeVaultName).toBe('Empty Summary Vault')
      expect(populatedSummary.vaultFileCount).toBe(1)
      expect(populatedSummary.vaultLogicalBytes).toBe(bytes1.length)
      expect(populatedSummary.catalogedFileCount).toBe(2)
      expect(populatedSummary.excludedScannedOnlyCount).toBe(1)
      expect(populatedSummary.isCatalogOnly).toBe(false)
      expect(populatedSummary.estimatedTotalBytes).toBe(
        bytes1.length +
          populatedSummary.catalogApproxBytes +
          populatedSummary.annotationsApproxBytes
      )
    } finally {
      await coord.shutdown()
      catalog.close()
    }
  })

  it('pauses a Google Drive job on destination_rate_limited without discarding staging and resumes the exact same job', async () => {
    const fixture = await createCoordinatorFixture()
    tempDirs.push(fixture.rootDir)

    let failListWithRateLimit = true
    const mockDrive = {
      files: new Map<
        string,
        { id: string; name: string; mimeType: string; parents: string[]; bytes: Buffer }
      >()
    }
    mockDrive.files.set('root-rate-limit', {
      id: 'root-rate-limit',
      name: 'Personal Vault Backup',
      mimeType: 'application/vnd.google-apps.folder',
      parents: ['root'],
      bytes: Buffer.alloc(0)
    })

    const coord = new BackupCoordinator({
      catalog: fixture.catalog,
      userDataDir: fixture.userDataDir,
      appVersion: '0.1.0-test',
      kdfParams: { N: 1024, r: 8, p: 1, keyLenBytes: 32 },
      googleDrive: {
        rootFolderId: 'root-rate-limit',
        getAccessToken: () => 'mock-access-token',
        apiBaseUrl: 'https://mock-drive.local/drive/v3',
        uploadBaseUrl: 'https://mock-drive.local/upload/drive/v3',
        resumableThresholdBytes: 10 * 1024 * 1024,
        retryDelaysMs: [5],
        fetchFn: async (input, init) => {
          const url = new URL(typeof input === 'string' ? input : input.toString())
          const method = init?.method ?? 'GET'
          if (failListWithRateLimit && url.pathname === '/drive/v3/files' && method === 'GET') {
            return new Response(
              JSON.stringify({
                error: {
                  code: 403,
                  message: 'Rate Limit Exceeded',
                  errors: [{ domain: 'usageLimits', reason: 'rateLimitExceeded' }]
                }
              }),
              {
                status: 403,
                headers: { 'Content-Type': 'application/json', 'Retry-After': '1' }
              }
            )
          }
          if (url.pathname === '/drive/v3/files/generateIds' && method === 'GET') {
            const count = Number(url.searchParams.get('count') ?? '1')
            return new Response(
              JSON.stringify({ ids: Array.from({ length: count }, () => `id_${randomUUID()}`) }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            )
          }
          if (url.pathname === '/drive/v3/files' && method === 'GET') {
            const q = url.searchParams.get('q') ?? ''
            const parentMatch = /'([^']+)' in parents/.exec(q)
            const nameMatch = /name = '([^']+)'/.exec(q)
            const mimeMatch = /mimeType = '([^']+)'/.exec(q)
            const matched = [...mockDrive.files.values()].filter((f) => {
              if (parentMatch && !f.parents.includes(parentMatch[1]!)) return false
              if (nameMatch && f.name !== nameMatch[1]) return false
              if (mimeMatch && f.mimeType !== mimeMatch[1]) return false
              return true
            })
            return new Response(
              JSON.stringify({
                files: matched.map((f) => ({
                  id: f.id,
                  name: f.name,
                  mimeType: f.mimeType,
                  size: String(f.bytes.length)
                }))
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            )
          }
          if (url.pathname.startsWith('/drive/v3/files/') && method === 'GET') {
            const id = decodeURIComponent(url.pathname.slice('/drive/v3/files/'.length))
            const file = mockDrive.files.get(id)
            if (!file) return new Response('Not found', { status: 404 })
            if (url.searchParams.get('alt') === 'media') {
              return new Response(new Uint8Array(file.bytes), { status: 200 })
            }
            return new Response(
              JSON.stringify({
                id: file.id,
                name: file.name,
                mimeType: file.mimeType,
                size: String(file.bytes.length),
                trashed: false
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            )
          }
          if (url.pathname.startsWith('/drive/v3/files/') && method === 'DELETE') {
            const id = decodeURIComponent(url.pathname.slice('/drive/v3/files/'.length))
            mockDrive.files.delete(id)
            return new Response(null, { status: 204 })
          }
          if (url.pathname === '/drive/v3/files' && method === 'POST') {
            const body = JSON.parse(String(init?.body ?? '{}')) as {
              id?: string
              name: string
              mimeType: string
              parents?: string[]
            }
            const id = body.id ?? `folder_${randomUUID()}`
            mockDrive.files.set(id, {
              id,
              name: body.name,
              mimeType: body.mimeType,
              parents: body.parents ?? ['root-rate-limit'],
              bytes: Buffer.alloc(0)
            })
            return new Response(
              JSON.stringify({ id, name: body.name, mimeType: body.mimeType, size: '0' }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            )
          }
          if (url.pathname.startsWith('/upload/drive/v3/files')) {
            const patchId = url.pathname.startsWith('/upload/drive/v3/files/')
              ? decodeURIComponent(url.pathname.slice('/upload/drive/v3/files/'.length))
              : undefined
            const uploadType = url.searchParams.get('uploadType')
            if (uploadType === 'multipart') {
              const raw = Buffer.from(init?.body as Uint8Array)
              const ct = new Headers(init?.headers).get('Content-Type') ?? ''
              const bm = /boundary=([^;\s]+)/.exec(ct)
              const boundary = bm![1]!
              const marker = Buffer.from(`--${boundary}`)
              const parts: Buffer[] = []
              let pos = raw.indexOf(marker)
              while (pos !== -1) {
                const next = raw.indexOf(marker, pos + marker.length)
                if (next === -1) break
                parts.push(raw.subarray(pos + marker.length, next))
                pos = next
              }
              const metaJson = JSON.parse(
                parts[0]!.toString('utf8').split('\r\n\r\n')[1]!.trim()
              ) as {
                id?: string
                name: string
                parents?: string[]
                mimeType?: string
              }
              const dataPart = parts[1]!
              const headerEnd = dataPart.indexOf(Buffer.from('\r\n\r\n'))
              const fileBytes = dataPart.subarray(headerEnd + 4, dataPart.length - 2)
              const existing = patchId ? mockDrive.files.get(patchId) : undefined
              const fileId = patchId ?? metaJson.id ?? `file_${randomUUID()}`
              mockDrive.files.set(fileId, {
                id: fileId,
                name: metaJson.name ?? existing?.name ?? 'file',
                mimeType: metaJson.mimeType ?? existing?.mimeType ?? 'application/octet-stream',
                parents: metaJson.parents ?? existing?.parents ?? ['root-rate-limit'],
                bytes: Buffer.from(fileBytes)
              })
              return new Response(
                JSON.stringify({
                  id: fileId,
                  name: metaJson.name ?? existing?.name ?? 'file',
                  mimeType: metaJson.mimeType ?? existing?.mimeType,
                  size: String(fileBytes.length)
                }),
                { status: 200, headers: { 'Content-Type': 'application/json' } }
              )
            }
          }
          return new Response('Not Found', { status: 404 })
        }
      }
    })
    await coord.initialize()

    try {
      const dest = coord.configureDestination({
        name: 'Google Drive Rate Limit Test',
        kind: 'google_drive',
        targetPath: 'root-rate-limit',
        encryptionMode: 'aes-256-gcm-v1'
      })

      const started = await coord.startBackup(dest.id, { recoverySecret: 'dummy-test-key' })
      const paused = await coord.waitForCompletion()

      expect(paused?.id).toBe(started.id)
      expect(paused?.status).toBe('paused')
      expect(paused?.pauseReason).toBe('provider_quota')
      expect(paused?.errorCode).toBe('destination_rate_limited')
      expect(paused?.stagingDir).toBeTruthy()
      expect(existsSync(paused!.stagingDir!)).toBe(true)

      failListWithRateLimit = false
      const resumed = await coord.resumeBackup(started.id, { recoverySecret: 'dummy-test-key' })
      const completed = (await coord.waitForCompletion()) ?? resumed
      expect(completed.id).toBe(started.id)
      expect(completed.snapshotId).toBe(started.snapshotId)
      expect(completed.status).toBe('completed')
    } finally {
      await coord.shutdown()
      fixture.catalog.close()
    }
  })

  it('flags app-generated recovery-key exports without flagging normal documents and reports unimportedLogicalBytes', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'pv-backup-key-flag-'))
    tempDirs.push(tempDir)
    const userDataDir = join(tempDir, 'profile')
    const sourceDir = join(tempDir, 'sources')
    const vaultDir = join(tempDir, 'vault')
    mkdirSync(userDataDir, { recursive: true })
    mkdirSync(sourceDir, { recursive: true })

    const photoPath = join(sourceDir, 'sample.jpg')
    const normalDocPath = join(sourceDir, 'notes.txt')
    const keyDocPath = join(sourceDir, 'personal-vault-recovery-key.txt')
    const photoBytes = Buffer.from('photo-bytes-123456')
    const normalBytes = Buffer.from('Normal family trip itinerary notes.\nFlight departs 8am.')
    const dummyKeyBytes = Buffer.from(
      [
        'Personal Vault — Backup Recovery Key',
        '====================================',
        '',
        'Recovery key: PVK-DUMM-YKEY-TEST-1234',
        ''
      ].join('\r\n'),
      'utf8'
    )
    writeFileSync(photoPath, photoBytes)
    writeFileSync(normalDocPath, normalBytes)
    writeFileSync(keyDocPath, dummyKeyBytes)

    const journal = new AnnotationJournal({
      storageDir: join(userDataDir, 'annotations'),
      sourceRoots: () => [sourceDir],
      vaultPath: () => vaultDir
    })
    await journal.initialize()
    const catalog = CatalogDatabase.open({
      catalogPath: join(userDataDir, 'vault-catalog.db'),
      journal
    })
    const coord = new BackupCoordinator({ catalog, userDataDir, appVersion: '1.0.0' })
    coord.initialize()

    try {
      const now = Date.now()
      catalog.persistDiscoveryBatch(sourceDir, [
        {
          originalPath: photoPath,
          fileName: 'sample.jpg',
          extension: '.jpg',
          category: 'photo',
          byteSize: photoBytes.length,
          birthtimeMs: now,
          mtimeMs: now,
          discoveredAtMs: now
        },
        {
          originalPath: normalDocPath,
          fileName: 'notes.txt',
          extension: '.txt',
          category: 'document',
          byteSize: normalBytes.length,
          birthtimeMs: now,
          mtimeMs: now,
          discoveredAtMs: now
        },
        {
          originalPath: keyDocPath,
          fileName: 'personal-vault-recovery-key.txt',
          extension: '.txt',
          category: 'document',
          byteSize: dummyKeyBytes.length,
          birthtimeMs: now,
          mtimeMs: now,
          discoveredAtMs: now
        }
      ])

      const summary = coord.getBackupSummary()
      expect(summary.photoCount).toBe(1)
      expect(summary.documentCount).toBe(1)
      expect(summary.unimportedLogicalBytes).toBe(photoBytes.length + normalBytes.length)
      expect(summary.flaggedRecoveryKeyFiles).toHaveLength(1)
      expect(summary.flaggedRecoveryKeyFiles?.[0]).toEqual({
        fileName: 'personal-vault-recovery-key.txt',
        filePath: keyDocPath,
        fileLocationId: expect.any(String),
        isInVault: false,
        isExcludedFromBackup: true
      })
    } finally {
      await coord.shutdown()
      catalog.close()
    }
  })

  it('rejects local backup folders overlapping the active copy folder or default copy folder before vault creation', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'pv-backup-overlap-'))
    tempDirs.push(tempDir)
    const userDataDir = join(tempDir, 'profile')
    const defaultVaultDir = join(tempDir, 'vault')
    const sourceDir = join(tempDir, 'sources')
    mkdirSync(userDataDir, { recursive: true })
    mkdirSync(defaultVaultDir, { recursive: true })
    mkdirSync(sourceDir, { recursive: true })

    const journal = new AnnotationJournal({
      storageDir: join(userDataDir, 'annotations'),
      sourceRoots: () => [sourceDir],
      vaultPath: () => null
    })
    await journal.initialize()
    const catalog = CatalogDatabase.open({
      catalogPath: join(userDataDir, 'vault-catalog.db'),
      journal
    })
    const coord = new BackupCoordinator({ catalog, userDataDir, appVersion: '1.0.0' })
    coord.initialize()

    const prevRestoredRoot = process.env.PV_RESTORED_LIBRARIES_ROOT
    process.env.PV_RESTORED_LIBRARIES_ROOT = join(tempDir, 'restored')
    try {
      expect(() =>
        coord.configureDestination({
          name: 'Overlap Default Copy Folder',
          kind: 'local_fs',
          targetPath: join(defaultVaultDir, 'backup-sub')
        })
      ).toThrow(/overlaps/i)

      catalog.registerVault({
        vaultId: randomUUID(),
        vaultPath: defaultVaultDir,
        name: 'Overlap Test Vault',
        createdAtMs: Date.now()
      })
      expect(() =>
        coord.configureDestination({
          name: 'Overlap Active Copy Folder',
          kind: 'local_fs',
          targetPath: defaultVaultDir
        })
      ).toThrow(/overlaps/i)

      const safeDir = join(tempDir, 'safe-backup')
      mkdirSync(safeDir, { recursive: true })
      const created = coord.configureDestination({
        name: 'Safe USB Backup',
        kind: 'local_fs',
        targetPath: safeDir
      })
      expect(created.targetPath).toBe(safeDir)
    } finally {
      if (prevRestoredRoot === undefined) {
        delete process.env.PV_RESTORED_LIBRARIES_ROOT
      } else {
        process.env.PV_RESTORED_LIBRARIES_ROOT = prevRestoredRoot
      }
      await coord.shutdown()
      catalog.close()
    }
  })

  it('tracks per-location freshness across unchanged library, same-count changed document, new photo, unplugged USB, failed backup, and labels locations clearly', async () => {
    const f = await createCoordinatorFixture()
    tempDirs.push(f.rootDir)
    const backupDir2 = join(f.rootDir, 'backup-usb-second')
    mkdirSync(backupDir2, { recursive: true })

    let usbConnected = true
    const coord = new BackupCoordinator({
      catalog: f.catalog,
      userDataDir: f.userDataDir,
      appVersion: '1.0.0',
      detectDriveInfo: (targetPath) => {
        if (targetPath === f.backupDir) {
          return {
            driveLetter: 'E:',
            driveType: 'Removable',
            volumeLabel: 'FAMILY_USB',
            isReady: usbConnected
          }
        }
        return {
          driveLetter: 'F:',
          driveType: 'Fixed',
          volumeLabel: 'LocalDisk',
          isReady: true
        }
      }
    })
    coord.initialize()

    try {
      // Friendly location labels
      expect(
        describeBackupDestinationLocation(
          {
            id: 'd-gd',
            name: 'Personal Vault Backup 2',
            kind: 'google_drive',
            targetPath: 'gd-2',
            maxBytesPerSecond: null,
            dailyBudgetBytes: null,
            encryptionMode: 'aes-256-gcm-v1',
            repositoryId: null,
            isEnabled: true,
            lastVerifiedSnapshotId: null,
            lastVerifiedAtMs: null,
            createdAtMs: 1,
            updatedAtMs: 1
          },
          { isConnected: true }
        ).displayLabel
      ).toBe('Google Drive · Personal Vault Backup 2')

      expect(
        describeBackupDestinationLocation(
          {
            id: 'd-usb',
            name: 'My USB',
            kind: 'local_fs',
            targetPath: 'E:\\Personal Vault Backup',
            maxBytesPerSecond: null,
            dailyBudgetBytes: null,
            encryptionMode: 'none',
            repositoryId: null,
            isEnabled: true,
            lastVerifiedSnapshotId: null,
            lastVerifiedAtMs: null,
            createdAtMs: 1,
            updatedAtMs: 1
          },
          {
            isConnected: true,
            detectDriveInfo: () => ({
              driveLetter: 'E:',
              driveType: 'Removable',
              volumeLabel: null,
              isReady: true
            })
          }
        ).displayLabel
      ).toBe('USB drive (E:) · Personal Vault Backup')

      expect(
        describeBackupDestinationLocation(
          {
            id: 'd-nas',
            name: 'Photo Backups',
            kind: 'local_fs',
            targetPath: '\\\\NAS\\Photo Backups',
            maxBytesPerSecond: null,
            dailyBudgetBytes: null,
            encryptionMode: 'none',
            repositoryId: null,
            isEnabled: true,
            lastVerifiedSnapshotId: null,
            lastVerifiedAtMs: null,
            createdAtMs: 1,
            updatedAtMs: 1
          },
          { isConnected: true }
        ).displayLabel
      ).toBe('File server · Photo Backups')

      expect(
        describeBackupDestinationLocation(
          {
            id: 'd-unk',
            name: 'Custom Vault Store',
            kind: 'local_fs',
            targetPath: 'Z:\\Somewhere',
            maxBytesPerSecond: null,
            dailyBudgetBytes: null,
            encryptionMode: 'none',
            repositoryId: null,
            isEnabled: true,
            lastVerifiedSnapshotId: null,
            lastVerifiedAtMs: null,
            createdAtMs: 1,
            updatedAtMs: 1
          },
          { isConnected: true, detectDriveInfo: () => null }
        ).displayLabel
      ).toBe('Custom Vault Store (Z:\\Somewhere)')

      // Add a document to catalog alongside sample-photo.tif
      const docPath = join(f.sourceDir, 'notes.txt')
      const docV1 = Buffer.from('Tax receipt draft 2025')
      const docV1Sha = sha256Hex(docV1)
      writeFileSync(docPath, docV1)
      const t0 = Date.now()
      f.catalog.persistDiscoveryBatch(f.sourceDir, [
        {
          originalPath: docPath,
          fileName: 'notes.txt',
          extension: '.txt',
          category: 'document',
          byteSize: docV1.length,
          birthtimeMs: t0,
          mtimeMs: t0,
          discoveredAtMs: t0
        }
      ])
      f.catalog.recordHashObservationsBatch([
        {
          originalPath: docPath,
          sha256: docV1Sha,
          observedByteSize: docV1.length,
          observedMtimeMs: t0,
          hashedAtMs: t0
        }
      ])

      const destA = coord.configureDestination({
        name: 'USB A',
        kind: 'local_fs',
        targetPath: f.backupDir
      })
      const destB = coord.configureDestination({
        name: 'Backup B',
        kind: 'local_fs',
        targetPath: backupDir2
      })

      // Initially both destinations report never_backed_up
      const initialStatuses = coord.getDestinationStatuses()
      expect(initialStatuses.find((s) => s.destinationId === destA.id)?.freshnessStatus).toBe(
        'never_backed_up'
      )
      expect(initialStatuses.find((s) => s.destinationId === destB.id)?.freshnessStatus).toBe(
        'never_backed_up'
      )

      // Complete backup to destA -> stays never_backed_up until final verification check runs; destB untouched
      await coord.startBackup(destA.id)
      const finishedA = await coord.waitForCompletion()
      expect(finishedA?.status).toBe('completed')
      expect(
        coord.getDestinationStatuses().find((s) => s.destinationId === destA.id)?.lastVerifiedAtMs
      ).toBeNull()
      coord.recordSnapshotVerification({
        destinationKind: 'local_fs',
        targetPath: f.backupDir,
        snapshotId: finishedA!.snapshotId,
        repositoryId: finishedA!.repositoryId
      })

      const afterBackupA = coord.getDestinationStatuses()
      const statusA1 = afterBackupA.find((s) => s.destinationId === destA.id)!
      const statusB1 = afterBackupA.find((s) => s.destinationId === destB.id)!
      expect(statusA1.freshnessStatus).toBe('up_to_date')
      expect(statusA1.lastVerifiedAtMs).toBeTypeOf('number')
      expect(statusB1.freshnessStatus).toBe('never_backed_up')
      expect(statusB1.lastVerifiedAtMs).toBeNull()

      // Changed document with the exact SAME item count -> changes_to_back_up
      const docV2 = Buffer.from('Tax receipt FINAL 2025!!')
      const docV2Sha = sha256Hex(docV2)
      writeFileSync(docPath, docV2)
      const t1 = t0 + 1000
      f.catalog.persistDiscoveryBatch(f.sourceDir, [
        {
          originalPath: docPath,
          fileName: 'notes.txt',
          extension: '.txt',
          category: 'document',
          byteSize: docV2.length,
          birthtimeMs: t0,
          mtimeMs: t1,
          discoveredAtMs: t1
        }
      ])
      f.catalog.recordHashObservationsBatch([
        {
          originalPath: docPath,
          sha256: docV2Sha,
          observedByteSize: docV2.length,
          observedMtimeMs: t1,
          hashedAtMs: t1
        }
      ])

      expect(
        coord.getDestinationStatuses().find((s) => s.destinationId === destA.id)?.freshnessStatus
      ).toBe('changes_to_back_up')

      // Back up again -> verify -> up_to_date again
      await coord.startBackup(destA.id)
      const finishedA2 = await coord.waitForCompletion()
      expect(finishedA2?.status).toBe('completed')
      coord.recordSnapshotVerification({
        destinationKind: 'local_fs',
        targetPath: f.backupDir,
        snapshotId: finishedA2!.snapshotId,
        repositoryId: finishedA2!.repositoryId
      })
      expect(
        coord.getDestinationStatuses().find((s) => s.destinationId === destA.id)?.freshnessStatus
      ).toBe('up_to_date')

      // New photo added -> changes_to_back_up
      const extraPhotoPath = join(f.sourceDir, 'new-photo.jpg')
      const extraBytes = Buffer.from('extra-photo-bytes')
      writeFileSync(extraPhotoPath, extraBytes)
      const t2 = t1 + 1000
      f.catalog.persistDiscoveryBatch(f.sourceDir, [
        {
          originalPath: extraPhotoPath,
          fileName: 'new-photo.jpg',
          extension: '.jpg',
          category: 'photo',
          byteSize: extraBytes.length,
          birthtimeMs: t2,
          mtimeMs: t2,
          discoveredAtMs: t2
        }
      ])
      expect(
        coord.getDestinationStatuses().find((s) => s.destinationId === destA.id)?.freshnessStatus
      ).toBe('changes_to_back_up')

      // Failed job after an older verified backup keeps older lastVerifiedSnapshotId intact
      f.catalog.getBackupRepository().createJob({
        destinationId: destA.id,
        snapshotId: 'snap-failed-later',
        repositoryId: null,
        status: 'failed',
        createdAtMs: Date.now() + 5000
      })
      const statusAfterFail = coord
        .getDestinationStatuses()
        .find((s) => s.destinationId === destA.id)!
      expect(statusAfterFail.latestJobStatus).toBe('failed')
      expect(statusAfterFail.lastVerifiedSnapshotId).toBe(finishedA2!.snapshotId)

      // Unplugged USB drive -> disconnected
      usbConnected = false
      rmSync(f.backupDir, { recursive: true, force: true })
      const statusDisconnected = coord
        .getDestinationStatuses()
        .find((s) => s.destinationId === destA.id)!
      expect(statusDisconnected.isConnected).toBe(false)
      expect(statusDisconnected.freshnessStatus).toBe('disconnected')
    } finally {
      await coord.shutdown()
      f.catalog.close()
    }
  })

  it('excludes an already-copied dummy recovery-key file from both saved backup and restored library while leaving original untouched', async () => {
    const f = await createCoordinatorFixture()
    tempDirs.push(f.rootDir)

    const dummyKeyText =
      'Personal Vault — Backup Recovery Key\r\n' + 'Recovery key: PVK-TEST-0000-0000-0000-0000\r\n'
    const dummyKeyBytes = Buffer.from(dummyKeyText, 'utf8')
    const dummyKeySha = sha256Hex(dummyKeyBytes)
    const dummyKeyName = 'personal-vault-recovery-key.txt'
    const dummyKeySourcePath = join(f.sourceDir, dummyKeyName)
    writeFileSync(dummyKeySourcePath, dummyKeyBytes)

    const now = Date.now()
    f.catalog.persistDiscoveryBatch(f.sourceDir, [
      {
        originalPath: dummyKeySourcePath,
        fileName: dummyKeyName,
        extension: '.txt',
        category: 'document',
        byteSize: dummyKeyBytes.length,
        birthtimeMs: now,
        mtimeMs: now,
        discoveredAtMs: now
      }
    ])
    const keyLoc = f.catalog
      .queryFileLocations({ limit: 20 })
      .items.find((it) => it.fileName === dummyKeyName)!
    f.catalog.recordHashObservationsBatch([
      {
        originalPath: dummyKeySourcePath,
        sha256: dummyKeySha,
        observedByteSize: dummyKeyBytes.length,
        observedMtimeMs: keyLoc.filesystemMtimeMs,
        hashedAtMs: now
      }
    ])
    const keyHashObs = f.catalog.getHashObservationsForFile(keyLoc.id).items[0]!

    // Copy the dummy key into the vault so it is ALREADY copied in library (isInVault = true)
    const prefix = dummyKeySha.slice(0, 2)
    const keyPayloadRel = `files/${prefix}/${dummyKeySha}/${dummyKeyName}`
    const keyManifestRel = `files/${prefix}/${dummyKeySha}/manifest.json`
    mkdirSync(join(f.vaultDir, 'files', prefix, dummyKeySha), { recursive: true })
    writeFileSync(join(f.vaultDir, keyPayloadRel), dummyKeyBytes)

    const keyImportJob = f.catalog.createVaultImportJob({
      jobId: randomUUID(),
      vaultId: f.vaultId,
      totalFiles: 1,
      totalBytes: dummyKeyBytes.length,
      items: [
        {
          fileLocationId: keyLoc.id,
          discoveryObservationId: keyLoc.discoveryObservationId,
          hashObservationId: keyHashObs.id,
          sha256: dummyKeySha,
          byteSize: dummyKeyBytes.length
        }
      ]
    })
    writeVaultManifest(
      f.vaultDir,
      {
        formatVersion: 1,
        vaultId: f.vaultId,
        sha256: dummyKeySha,
        byteSize: dummyKeyBytes.length,
        managedCopy: {
          relativePath: keyPayloadRel,
          fileName: dummyKeyName,
          publishedAtMs: now,
          verifiedSha256: dummyKeySha,
          verifiedByteSize: dummyKeyBytes.length
        },
        sources: [
          {
            fileLocationId: keyLoc.id,
            originalPath: dummyKeySourcePath,
            fileName: dummyKeyName,
            extension: '.txt',
            category: 'document',
            recordedFacts: {
              byteSize: dummyKeyBytes.length,
              filesystemBirthtimeMs: keyLoc.filesystemBirthtimeMs,
              filesystemMtimeMs: keyLoc.filesystemMtimeMs,
              firstDiscoveredAtMs: keyLoc.firstDiscoveredAtMs,
              lastSeenAtMs: keyLoc.lastSeenAtMs,
              discoveryObservationId: keyLoc.discoveryObservationId,
              hashObservationId: keyHashObs.id,
              hashVerifiedAtMs: keyHashObs.hashedAtMs
            },
            inferredMetadata: { inferredCaptureTimeMs: null },
            reviewDecisions: { isPreferred: true, duplicateReviewStatus: null },
            importResult: {
              importJobId: keyImportJob.id,
              importedAtMs: now,
              verifiedSourceSha256: dummyKeySha,
              verifiedSourceByteSize: dummyKeyBytes.length,
              sourceStability: {
                preCopyMtimeMs: keyLoc.filesystemMtimeMs ?? 0,
                postCopyMtimeMs: keyLoc.filesystemMtimeMs ?? 0,
                preCopyByteSize: dummyKeyBytes.length,
                postCopyByteSize: dummyKeyBytes.length
              }
            }
          }
        ]
      },
      keyImportJob.id
    )
    const keyVaultCopy = f.catalog.recordVaultCopy({
      vaultId: f.vaultId,
      sha256: dummyKeySha,
      byteSize: dummyKeyBytes.length,
      relativePath: keyPayloadRel,
      manifestRelativePath: keyManifestRel,
      verifiedAtMs: now
    })
    f.catalog.updateVaultImportItem({
      jobId: keyImportJob.id,
      fileLocationId: keyLoc.id,
      status: 'completed',
      vaultCopyId: keyVaultCopy.id,
      completedAtMs: now
    })
    f.catalog.updateVaultImportStatus(keyImportJob.id, 'completed')

    const scannedKeyName = 'another-recovery-key.txt'
    const scannedKeyPath = join(f.sourceDir, scannedKeyName)
    writeFileSync(scannedKeyPath, dummyKeyBytes)
    f.catalog.persistDiscoveryBatch(f.sourceDir, [
      {
        originalPath: scannedKeyPath,
        fileName: scannedKeyName,
        extension: '.txt',
        category: 'document',
        byteSize: dummyKeyBytes.length,
        birthtimeMs: now,
        mtimeMs: now,
        discoveredAtMs: now
      }
    ])
    // The export changed after scanning, just as resaving a key can change its byte count.
    writeFileSync(scannedKeyPath, Buffer.concat([dummyKeyBytes, Buffer.from(' ')]))

    const coord = new BackupCoordinator({
      catalog: f.catalog,
      userDataDir: f.userDataDir,
      appVersion: '1.0.0'
    })
    coord.initialize()

    try {
      const beforeSummary = coord.getBackupSummary()
      expect(beforeSummary.vaultFileCount).toBe(1)
      const flaggedBefore = beforeSummary.flaggedRecoveryKeyFiles?.find(
        (item) => item.fileName === dummyKeyName
      )
      expect(flaggedBefore?.isInVault).toBe(true)
      expect(flaggedBefore?.sha256).toBe(dummyKeySha)
      expect(flaggedBefore?.isExcludedFromBackup).toBe(true)
      expect(
        beforeSummary.flaggedRecoveryKeyFiles?.find((file) => file.fileName === scannedKeyName)
      ).toMatchObject({ isInVault: false, isExcludedFromBackup: true })
      expect(beforeSummary.documentCount).toBe(0)
      expect(beforeSummary.excludedScannedOnlyCount).toBe(0)

      const dest = coord.configureDestination({
        name: 'Clean USB Backup',
        kind: 'local_fs',
        targetPath: f.backupDir
      })
      await coord.startBackup(dest.id)
      const completed = await coord.waitForCompletion()
      expect(completed?.status).toBe('completed')
      expect(
        coord.getDestinationStatuses().find((status) => status.destinationId === dest.id)
      ).toMatchObject({ freshnessStatus: 'never_backed_up', lastVerifiedAtMs: null })
      coord.recordSnapshotVerification({
        destinationKind: 'local_fs',
        targetPath: f.backupDir,
        snapshotId: completed!.snapshotId,
        repositoryId: completed!.repositoryId
      })
      expect(
        coord.getDestinationStatuses().find((status) => status.destinationId === dest.id)
      ).toMatchObject({ freshnessStatus: 'up_to_date' })

      // 1. Original source file stayed completely untouched
      expect(readFileSync(dummyKeySourcePath)).toEqual(dummyKeyBytes)
      expect(sha256Hex(readFileSync(dummyKeySourcePath))).toBe(dummyKeySha)

      // 2. Live vault still untouched
      expect(existsSync(join(f.vaultDir, keyPayloadRel))).toBe(true)

      // 3. Saved backup snapshot.json excludes the dummy key copy completely
      const manifestRaw = readFileSync(
        join(
          f.backupDir,
          BACKUP_SNAPSHOTS_DIR,
          completed!.snapshotId,
          BACKUP_SNAPSHOT_MANIFEST_FILE
        ),
        'utf8'
      )
      const manifestJson = JSON.parse(manifestRaw) as {
        vault: { copies: Array<{ sha256: string; payloadRelativePath: string }> }
      }
      expect(manifestJson.vault.copies).toHaveLength(1)
      expect(manifestJson.vault.copies[0]!.sha256).toBe(f.fileSha256)
      expect(manifestJson.vault.copies.some((c) => c.sha256 === dummyKeySha)).toBe(false)

      const verified = await verifyRecoveryPoint({
        backupRepoDir: f.backupDir,
        snapshotId: completed!.snapshotId
      })
      expect(verified.verifiedFileCount).toBeGreaterThan(1)
      expect(verified.verifiedPhotoCount).toBe(1)
      expect(verified.verifiedVideoCount).toBe(0)
      expect(verified.verifiedDocumentCount).toBe(0)

      // 4. Restored library has ONLY sample-photo.tif and is completely free of the dummy key file
      const restoredProfile = join(f.rootDir, 'restored-profile')
      const restoredVault = join(f.rootDir, 'restored-vault')
      await restoreRecoveryPointToIsolatedProfile({
        backupRepoDir: f.backupDir,
        snapshotId: completed!.snapshotId,
        targetProfileDir: restoredProfile,
        targetVaultDir: restoredVault
      })

      expect(existsSync(join(restoredVault, keyPayloadRel))).toBe(false)
      expect(
        existsSync(
          join(restoredVault, `files/${f.fileSha256.slice(0, 2)}/${f.fileSha256}/sample-photo.tif`)
        )
      ).toBe(true)

      const restoredDb = new DatabaseSync(join(restoredProfile, 'vault-catalog.db'), {
        readOnly: true
      })
      try {
        const restoredFiles = restoredDb
          .prepare('SELECT file_name FROM file_locations')
          .all() as Array<{ file_name: string }>
        const restoredVaultCopies = restoredDb
          .prepare('SELECT lower(sha256) AS sha256 FROM vault_copies')
          .all() as Array<{ sha256: string }>
        expect(restoredFiles.map((r) => r.file_name)).toEqual(['sample-photo.tif'])
        expect(restoredVaultCopies.map((r) => r.sha256)).toEqual([f.fileSha256])
      } finally {
        restoredDb.close()
      }
    } finally {
      await coord.shutdown()
      f.catalog.close()
    }
  })

  it('recordSnapshotVerification updates lastVerifiedAtMs and missing or modified scanned key exports do not strand backups', async () => {
    const f = await createCoordinatorFixture()
    tempDirs.push(f.rootDir)
    const now = Date.now()
    const missingKeyPath = join(f.sourceDir, 'personal-vault-recovery-key.txt')
    const editedKeyPath = join(f.sourceDir, 'personal-vault-recovery-key (1).txt')
    const initialKeyBytes = Buffer.from(
      'Personal Vault — Backup Recovery Key\r\nRecovery key: PVK-DUMM-YKEY-TEST-5678\r\n',
      'utf8'
    )
    writeFileSync(missingKeyPath, initialKeyBytes)
    writeFileSync(editedKeyPath, initialKeyBytes)
    f.catalog.persistDiscoveryBatch(f.sourceDir, [
      {
        originalPath: missingKeyPath,
        fileName: 'personal-vault-recovery-key.txt',
        extension: '.txt',
        category: 'document',
        byteSize: initialKeyBytes.length,
        birthtimeMs: now,
        mtimeMs: now,
        discoveredAtMs: now
      },
      {
        originalPath: editedKeyPath,
        fileName: 'personal-vault-recovery-key (1).txt',
        extension: '.txt',
        category: 'document',
        byteSize: initialKeyBytes.length,
        birthtimeMs: now,
        mtimeMs: now,
        discoveredAtMs: now
      }
    ])

    // Simulate user deleting/moving the first key export and editing the second to drop the PVK- line
    unlinkSync(missingKeyPath)
    writeFileSync(
      editedKeyPath,
      Buffer.from('Personal Vault — Backup Recovery Key\r\n(key removed after backup)\r\n', 'utf8')
    )

    const coord = new BackupCoordinator({
      catalog: f.catalog,
      userDataDir: f.userDataDir,
      appVersion: '1.0.0'
    })
    coord.initialize()

    try {
      const summary = coord.getBackupSummary()
      expect(summary.photoCount).toBe(1)
      expect(summary.documentCount).toBe(0)
      expect(summary.unavailableCount).toBe(0)
      expect(summary.flaggedRecoveryKeyFiles?.map((item) => item.fileName).sort()).toEqual([
        'personal-vault-recovery-key (1).txt',
        'personal-vault-recovery-key.txt'
      ])

      const dest = coord.configureDestination({
        name: 'USB Drive Backup',
        kind: 'local_fs',
        targetPath: f.backupDir
      })
      await coord.startBackup(dest.id)
      const completed = await coord.waitForCompletion()
      expect(completed?.status).toBe('completed')

      const verifiedAtMs = (completed?.completedAtMs ?? now) + 45_000
      const recordedAt = coord.recordSnapshotVerification({
        destinationKind: 'local_fs',
        targetPath: f.backupDir,
        snapshotId: completed!.snapshotId,
        verifiedAtMs
      })
      expect(recordedAt).toBe(verifiedAtMs)

      const updatedDest = coord.listDestinations().find((d) => d.id === dest.id)
      const updatedStatus = coord
        .getDestinationStatuses()
        .find((status) => status.destinationId === dest.id)
      expect(updatedDest?.lastVerifiedAtMs).toBe(verifiedAtMs)
      expect(updatedDest?.lastVerifiedSnapshotId).toBe(completed!.snapshotId)
      expect(updatedStatus?.lastVerifiedAtMs).toBe(verifiedAtMs)
    } finally {
      await coord.shutdown()
      f.catalog.close()
    }
  })

  it('persists per-snapshot verification across reopen only after final verification check, keeps unchecked backups out of history, isolates destinations, and migrates v24 profiles safely', async () => {
    const f = await createCoordinatorFixture()
    tempDirs.push(f.rootDir)
    const backupDirB = join(f.rootDir, 'backup-usb-b')
    mkdirSync(backupDirB, { recursive: true })

    let coord = new BackupCoordinator({
      catalog: f.catalog,
      userDataDir: f.userDataDir,
      appVersion: '1.0.0'
    })
    coord.initialize()

    const destA = coord.configureDestination({
      name: 'USB A',
      kind: 'local_fs',
      targetPath: f.backupDir
    })
    const destB = coord.configureDestination({
      name: 'USB B',
      kind: 'local_fs',
      targetPath: backupDirB
    })

    // 1. Save backup snap-1, stop BEFORE final verification check -> restart DB -> still unverified everywhere
    const job1 = await coord.startBackup(destA.id, { snapshotId: 'snap-persist-1' })
    const completed1 = await coord.waitForCompletion()
    expect(completed1?.status).toBe('completed')
    expect(completed1?.verifiedAtMs).toBeNull()
    expect(coord.getDestination(destA.id)?.lastVerifiedSnapshotId).toBeNull()
    expect(coord.getDestination(destA.id)?.lastVerifiedAtMs).toBeNull()
    expect(coord.getDestination(destA.id)?.verifiedSnapshots).toEqual({})

    await coord.shutdown()
    f.catalog.close()

    const reopened1 = await reopenDatabase(f)
    coord = new BackupCoordinator({
      catalog: reopened1.catalog,
      userDataDir: f.userDataDir,
      appVersion: '1.0.0'
    })
    coord.initialize()
    expect(coord.getJob(job1.id)?.verifiedAtMs).toBeNull()
    expect(coord.getDestination(destA.id)?.lastVerifiedSnapshotId).toBeNull()
    expect(coord.getDestination(destA.id)?.lastVerifiedAtMs).toBeNull()
    expect(coord.getDestination(destA.id)?.verifiedSnapshots).toEqual({})

    // 2. Pass final check for snap-1 -> restart DB -> persisted once with exact verifiedAtMs, destB untouched
    const verify1 = await verifyRecoveryPoint({
      backupRepoDir: f.backupDir,
      snapshotId: 'snap-persist-1'
    })
    const verifiedAt1 = (completed1!.completedAtMs ?? Date.now()) + 12_000
    coord.recordSnapshotVerification({
      destinationKind: 'local_fs',
      targetPath: f.backupDir,
      snapshotId: 'snap-persist-1',
      repositoryId: verify1.repositoryId,
      verifiedAtMs: verifiedAt1
    })

    await coord.shutdown()
    reopened1.catalog.close()

    const reopened2 = await reopenDatabase(f)
    coord = new BackupCoordinator({
      catalog: reopened2.catalog,
      userDataDir: f.userDataDir,
      appVersion: '1.0.0'
    })
    coord.initialize()
    expect(coord.getJob(job1.id)?.verifiedAtMs).toBe(verifiedAt1)
    expect(coord.getDestination(destA.id)?.lastVerifiedSnapshotId).toBe('snap-persist-1')
    expect(coord.getDestination(destA.id)?.lastVerifiedAtMs).toBe(verifiedAt1)
    expect(coord.getDestination(destA.id)?.verifiedSnapshots).toEqual({
      'snap-persist-1': verifiedAt1
    })
    expect(coord.getDestination(destB.id)?.lastVerifiedSnapshotId).toBeNull()
    expect(coord.getDestination(destB.id)?.lastVerifiedAtMs).toBeNull()
    expect(coord.getDestination(destB.id)?.verifiedSnapshots).toEqual({})

    // 3. Save snap-2 WITHOUT checking it, then save & check snap-3 -> reopen -> snap-1 & snap-3 verified, snap-2 STILL unverified!
    const job2 = await coord.startBackup(destA.id, { snapshotId: 'snap-unchecked-2' })
    const completed2 = await coord.waitForCompletion()
    expect(completed2?.status).toBe('completed')

    const job3 = await coord.startBackup(destA.id, { snapshotId: 'snap-verified-3' })
    const completed3 = await coord.waitForCompletion()
    expect(completed3?.status).toBe('completed')
    const verifiedAt3 = (completed3!.completedAtMs ?? verifiedAt1) + 25_000
    coord.recordSnapshotVerification({
      destinationKind: 'local_fs',
      targetPath: f.backupDir,
      snapshotId: 'snap-verified-3',
      repositoryId: completed3!.repositoryId,
      verifiedAtMs: verifiedAt3
    })

    // 4. Pause & cancel job4 -> verification records must not change until a verification succeeds
    const job4 = await coord.startBackup(destA.id, { snapshotId: 'snap-cancel-4' })
    coord.pauseBackup(job4.id)
    const paused4 = await coord.waitForCompletion()
    expect(paused4?.status).toBe('paused')
    await coord.resumeBackup(job4.id)
    coord.cancelBackup(job4.id)
    const canceled4 = await coord.waitForCompletion()
    expect(canceled4?.status).toBe('cancelled')

    await coord.shutdown()
    reopened2.catalog.close()

    const reopened3 = await reopenDatabase(f)
    try {
      const coordFinal = new BackupCoordinator({
        catalog: reopened3.catalog,
        userDataDir: f.userDataDir,
        appVersion: '1.0.0'
      })
      coordFinal.initialize()

      expect(coordFinal.getJob(job1.id)?.verifiedAtMs).toBe(verifiedAt1)
      expect(coordFinal.getJob(job2.id)?.status).toBe('completed')
      expect(coordFinal.getJob(job2.id)?.verifiedAtMs).toBeNull()
      expect(coordFinal.getJob(job3.id)?.verifiedAtMs).toBe(verifiedAt3)
      expect(coordFinal.getDestination(destA.id)?.verifiedSnapshots).toEqual({
        'snap-persist-1': verifiedAt1,
        'snap-verified-3': verifiedAt3
      })
      expect(coordFinal.getDestination(destA.id)?.lastVerifiedSnapshotId).toBe('snap-verified-3')
      expect(coordFinal.getDestination(destA.id)?.lastVerifiedAtMs).toBe(verifiedAt3)
      expect(coordFinal.getDestination(destB.id)?.lastVerifiedAtMs).toBeNull()
      expect(coordFinal.getDestination(destB.id)?.verifiedSnapshots).toEqual({})

      // Verify Migration 24 -> 25 preserves an existing profile's verified snapshot without marking older completed jobs verified
      const v24Db = new DatabaseSync(join(f.rootDir, 'v24-legacy.db'))
      try {
        v24Db.exec('PRAGMA foreign_keys = OFF;')
        v24Db.exec(`
          CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at_ms INTEGER NOT NULL);
          CREATE TABLE backup_destinations (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            kind TEXT NOT NULL,
            target_path TEXT,
            max_bytes_per_second INTEGER,
            daily_budget_bytes INTEGER,
            encryption_mode TEXT NOT NULL,
            repository_id TEXT,
            is_enabled INTEGER NOT NULL,
            last_verified_snapshot_id TEXT,
            last_verified_at_ms INTEGER,
            last_verified_fingerprint TEXT,
            created_at_ms INTEGER NOT NULL,
            updated_at_ms INTEGER NOT NULL
          );
          CREATE TABLE backup_jobs (
            id TEXT PRIMARY KEY,
            destination_id TEXT NOT NULL,
            snapshot_id TEXT NOT NULL,
            repository_id TEXT,
            status TEXT NOT NULL,
            pause_reason TEXT,
            staging_dir TEXT,
            verification_scope TEXT,
            total_object_count INTEGER NOT NULL,
            completed_object_count INTEGER NOT NULL,
            written_chunk_count INTEGER NOT NULL,
            reused_chunk_count INTEGER NOT NULL,
            total_logical_bytes INTEGER NOT NULL,
            total_stored_bytes INTEGER NOT NULL,
            transferred_bytes INTEGER NOT NULL,
            manifest_sha256 TEXT,
            last_verified_fingerprint TEXT,
            abandoned_from_job_id TEXT,
            error_code TEXT,
            error_message TEXT,
            created_at_ms INTEGER NOT NULL,
            started_at_ms INTEGER,
            updated_at_ms INTEGER NOT NULL,
            completed_at_ms INTEGER
          );
        `)
        v24Db.exec(`
          INSERT INTO schema_migrations VALUES (24, 'backup_freshness_and_exclusions', 1000);
          INSERT INTO backup_destinations VALUES (
            'd-legacy', 'Legacy Drive', 'google_drive', 'folder-legacy', NULL, NULL, 'aes-256-gcm-v1', 'repo-leg', 1,
            'snap-leg-2', 9000, 'fp-2', 1000, 9000
          );
          INSERT INTO backup_jobs VALUES (
            'j-leg-1', 'd-legacy', 'snap-leg-1', 'repo-leg', 'completed', NULL, NULL, 'full_readback',
            5, 5, 5, 0, 100, 100, 100, 'm1', 'fp-1', NULL, NULL, NULL, 1000, 1000, 5000, 5000
          ), (
            'j-leg-2', 'd-legacy', 'snap-leg-2', 'repo-leg', 'completed', NULL, NULL, 'full_readback',
            5, 5, 5, 0, 100, 100, 100, 'm2', 'fp-2', NULL, NULL, NULL, 6000, 6000, 9000, 9000
          );
        `)
        MIGRATIONS.find((m) => m.version === 25)!.up(v24Db)
        const legRepo = reopened3.catalog.getBackupRepository()
        void legRepo
        const jobRow1 = v24Db
          .prepare('SELECT verified_at_ms FROM backup_jobs WHERE id = ?')
          .get('j-leg-1') as { verified_at_ms: number | null }
        const jobRow2 = v24Db
          .prepare('SELECT verified_at_ms FROM backup_jobs WHERE id = ?')
          .get('j-leg-2') as { verified_at_ms: number | null }
        const verifRows = v24Db
          .prepare('SELECT snapshot_id, verified_at_ms FROM backup_snapshot_verifications')
          .all() as Array<{ snapshot_id: string; verified_at_ms: number }>
        expect(jobRow1.verified_at_ms).toBeNull()
        expect(jobRow2.verified_at_ms).toBe(9000)
        expect(verifRows).toEqual([{ snapshot_id: 'snap-leg-2', verified_at_ms: 9000 }])
      } finally {
        v24Db.close()
      }

      await coordFinal.shutdown()
    } finally {
      reopened3.catalog.close()
    }
  })

  it('rejects starting an encrypted backup cleanly without creating a job when no recovery key is provided', async () => {
    const fx = await createCoordinatorFixture()
    const coord = new BackupCoordinator({
      catalog: fx.catalog,
      userDataDir: fx.userDataDir,
      appVersion: '0.1.0'
    })
    coord.initialize()
    try {
      const dest = coord.configureDestination({
        name: 'Encrypted Drive Dest',
        kind: 'local_fs',
        targetPath: join(fx.rootDir, 'encrypted-backup'),
        encryptionMode: 'aes-256-gcm-v1'
      })

      await expect(coord.startBackup(dest.id)).rejects.toThrow(
        /recovery key is required before starting an encrypted backup/i
      )
      const jobs = fx.catalog.getBackupRepository().listJobs({ destinationId: dest.id }).items
      expect(jobs).toHaveLength(0)
    } finally {
      await coord.shutdown()
      fx.catalog.close()
      rmSync(fx.rootDir, { recursive: true, force: true })
    }
  })
})
