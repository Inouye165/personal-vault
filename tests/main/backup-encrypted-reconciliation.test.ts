// @vitest-environment node
/**
 * AUD-03 Regression Tests: Interrupted Encrypted & Unencrypted Backup Reconciliation
 *
 * Verifies:
 * - Crash before SQLite commit reconciles encrypted (`aes-256-gcm-v1` + `snapshot.pvenc`)
 *   and unencrypted (`none` + `snapshot.json`) snapshots with staging present or missing
 * - Stale owned `.pv-snapshot-in-progress.json` reconciliation on local repositories
 * - Missing / wrong recovery key pauses retryably without creating replacement jobs
 * - Tampered `snapshot.pvenc`, tampered chunks, foreign identity, and plaintext downgrade
 *   attempts are rejected without adopting corrupt/foreign snapshots
 * - Unavailable destinations pause without losing staging and reconcile when reconnected
 * - Repeated resume is strictly idempotent and preserves disk artifacts untouched
 */

import { createHash, randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AnnotationJournal } from '../../src/main/services/annotations/journal'
import { BackupCoordinator } from '../../src/main/services/backup/coordinator'
import { BackupSnapshotError } from '../../src/main/services/backup/errors'
import { inspectRecoveryPointStatus } from '../../src/main/services/backup/engine'
import { restoreRecoveryPointToIsolatedProfile } from '../../src/main/services/backup/restore'
import {
  BACKUP_OBJECTS_DIR,
  BACKUP_SNAPSHOT_COMPLETE_FILE,
  BACKUP_SNAPSHOT_ENCRYPTED_MANIFEST_FILE,
  BACKUP_SNAPSHOT_IN_PROGRESS_FILE,
  BACKUP_SNAPSHOT_MANIFEST_FILE,
  BACKUP_SNAPSHOTS_DIR,
  LocalFsTransport
} from '../../src/main/services/backup/transport'
import type { BackupEncryptionKdfParams } from '../../src/shared/validation/backup-schemas'
import { CatalogDatabase } from '../../src/main/services/catalog/database'
import { initializeVault } from '../../src/main/services/vault/identity'
import { writeVaultManifest } from '../../src/main/services/vault/manifest'
import type { VaultManifest } from '../../src/main/services/vault/types'

const TEST_KDF_PARAMS: BackupEncryptionKdfParams = {
  N: 1024,
  r: 8,
  p: 1,
  keyLenBytes: 32
}
const TEST_SECRET = 'aud03-correct-recovery-secret'
const WRONG_SECRET = 'aud03-wrong-recovery-secret'

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex')
}

interface ReconFixture {
  rootDir: string
  userDataDir: string
  catalogPath: string
  annotationsDir: string
  sourceDir: string
  vaultDir: string
  backupDir: string
  catalog: CatalogDatabase
  journal: AnnotationJournal
  fileBytes: Buffer
  fileSha256: string
}

async function createReconFixture(): Promise<ReconFixture> {
  const rootDir = mkdtempSync(join(tmpdir(), 'pv-aud03-'))
  const userDataDir = join(rootDir, 'userData')
  const catalogPath = join(userDataDir, 'vault-catalog.db')
  const annotationsDir = join(userDataDir, 'annotations')
  const sourceDir = join(rootDir, 'sources')
  const vaultDir = join(rootDir, 'vault')
  const backupDir = join(rootDir, 'backup-repo')

  mkdirSync(userDataDir, { recursive: true })
  mkdirSync(sourceDir, { recursive: true })
  mkdirSync(backupDir, { recursive: true })

  const fileBytes = Buffer.from('aud03-encrypted-reconciliation-payload', 'utf8')
  const fileSha256 = sha256Hex(fileBytes)
  const sourceFile = join(sourceDir, 'doc.txt')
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
      fileName: 'doc.txt',
      extension: '.txt',
      category: 'document',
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

  const identity = initializeVault({ vaultPath: vaultDir, vaultName: 'AUD03 Vault' })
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
  const payloadRel = `files/${prefix}/${fileSha256}/doc.txt`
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
      fileName: 'doc.txt',
      publishedAtMs: now,
      verifiedSha256: fileSha256,
      verifiedByteSize: fileBytes.length
    },
    sources: [
      {
        fileLocationId: loc.id,
        originalPath: sourceFile,
        fileName: 'doc.txt',
        extension: '.txt',
        category: 'document',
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
    journal,
    fileBytes,
    fileSha256
  }
}

async function reopenCatalog(fx: ReconFixture): Promise<CatalogDatabase> {
  const journal = new AnnotationJournal({
    storageDir: fx.annotationsDir,
    sourceRoots: () => [fx.sourceDir],
    vaultPath: () => fx.vaultDir
  })
  await journal.initialize()
  return CatalogDatabase.open({ catalogPath: fx.catalogPath, journal })
}

function revertToPreCommitState(
  fx: ReconFixture,
  jobId: string,
  destId: string,
  withStagingPresent: boolean
): string {
  const stagingDir = join(fx.userDataDir, '.backup-staging', jobId)
  if (withStagingPresent) {
    mkdirSync(stagingDir, { recursive: true })
    writeFileSync(join(stagingDir, 'marker.tmp'), 'leftover-staging', 'utf8')
  }
  fx.catalog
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
    .run(withStagingPresent ? stagingDir : null, jobId)
  fx.catalog
    .getRawDb()
    .prepare(
      `UPDATE backup_destinations
       SET last_verified_snapshot_id = NULL,
           last_verified_at_ms = NULL
       WHERE id = ?`
    )
    .run(destId)
  return stagingDir
}

describe('AUD-03 — Interrupted Encrypted & Unencrypted Backup Reconciliation', () => {
  const cleanups: Array<() => void> = []

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()!()
    }
  })

  it('reconciles a completed encrypted local snapshot before SQLite commit (staging present and staging missing), idempotently without plaintext downgrade or duplicate jobs', async () => {
    for (const withStaging of [true, false]) {
      const fx = await createReconFixture()
      cleanups.push(() => {
        try {
          fx.catalog.close()
        } catch {
          // ignore
        }
        rmSync(fx.rootDir, { recursive: true, force: true })
      })

      const coord1 = new BackupCoordinator({
        catalog: fx.catalog,
        userDataDir: fx.userDataDir,
        appVersion: '0.1.0-test',
        recoverySecret: TEST_SECRET,
        kdfParams: TEST_KDF_PARAMS
      })
      coord1.initialize()
      const dest = coord1.configureDestination({
        name: 'Encrypted Local',
        kind: 'local_fs',
        targetPath: fx.backupDir,
        encryptionMode: 'aes-256-gcm-v1'
      })

      const snapId = `snap-enc-reconcile-${withStaging ? 'with' : 'no'}-staging`
      const job = await coord1.startBackup(dest.id, { snapshotId: snapId })
      const done = await coord1.waitForCompletion()
      expect(done?.status).toBe('completed')

      const snapDir = join(fx.backupDir, BACKUP_SNAPSHOTS_DIR, snapId)
      const encManifestPath = join(snapDir, BACKUP_SNAPSHOT_ENCRYPTED_MANIFEST_FILE)
      const completePath = join(snapDir, BACKUP_SNAPSHOT_COMPLETE_FILE)
      expect(existsSync(encManifestPath)).toBe(true)
      expect(existsSync(join(snapDir, BACKUP_SNAPSHOT_MANIFEST_FILE))).toBe(false)

      const encBytesBefore = readFileSync(encManifestPath)
      const completeBytesBefore = readFileSync(completePath, 'utf8')
      const completeMtimeBefore = statSync(completePath).mtimeMs

      const stagingDir = revertToPreCommitState(fx, job.id, dest.id, withStaging)
      await coord1.shutdown()
      fx.catalog.close()

      fx.catalog = await reopenCatalog(fx)
      const coord2 = new BackupCoordinator({
        catalog: fx.catalog,
        userDataDir: fx.userDataDir,
        appVersion: '0.1.0-test',
        kdfParams: TEST_KDF_PARAMS
      })
      const initSummary = coord2.initialize()
      expect(initSummary.interruptedCount).toBe(1)

      const reconciled1 = await coord2.resumeBackup(job.id, { recoverySecret: TEST_SECRET })
      expect(reconciled1.id).toBe(job.id)
      expect(reconciled1.snapshotId).toBe(snapId)
      expect(reconciled1.status).toBe('completed')
      expect(reconciled1.verificationScope).toBe('full_readback')

      // Idempotent repeat
      const reconciled2 = await coord2.resumeBackup(job.id, { recoverySecret: TEST_SECRET })
      expect(reconciled2.id).toBe(job.id)
      expect(reconciled2.status).toBe('completed')

      expect(coord2.getDestination(dest.id)?.lastVerifiedSnapshotId).toBe(snapId)
      expect(coord2.listJobs({ destinationId: dest.id }).total).toBe(1)
      expect(existsSync(stagingDir)).toBe(false)
      expect(existsSync(join(snapDir, BACKUP_SNAPSHOT_MANIFEST_FILE))).toBe(false)
      expect(readFileSync(encManifestPath)).toEqual(encBytesBefore)
      expect(readFileSync(completePath, 'utf8')).toBe(completeBytesBefore)
      expect(statSync(completePath).mtimeMs).toBe(completeMtimeBefore)

      await coord2.shutdown()
    }
  })

  it('reconciles a completed encrypted local snapshot with a stale owned .pv-snapshot-in-progress.json marker and rejects a foreign marker', async () => {
    const fx = await createReconFixture()
    cleanups.push(() => {
      try {
        fx.catalog.close()
      } catch {
        // ignore
      }
      rmSync(fx.rootDir, { recursive: true, force: true })
    })

    const coord1 = new BackupCoordinator({
      catalog: fx.catalog,
      userDataDir: fx.userDataDir,
      appVersion: '0.1.0-test',
      recoverySecret: TEST_SECRET,
      kdfParams: TEST_KDF_PARAMS
    })
    coord1.initialize()
    const dest = coord1.configureDestination({
      name: 'Encrypted Local Stale Marker',
      kind: 'local_fs',
      targetPath: fx.backupDir,
      encryptionMode: 'aes-256-gcm-v1'
    })

    const snapId = 'snap-enc-stale-marker'
    const job = await coord1.startBackup(dest.id, { snapshotId: snapId })
    const done = await coord1.waitForCompletion()
    expect(done?.status).toBe('completed')

    const snapDir = join(fx.backupDir, BACKUP_SNAPSHOTS_DIR, snapId)
    const inProgPath = join(snapDir, BACKUP_SNAPSHOT_IN_PROGRESS_FILE)
    // Simulate crash after complete.json before removing .pv-snapshot-in-progress.json
    writeFileSync(
      inProgPath,
      JSON.stringify({
        formatVersion: 1,
        schema: 'pv_backup_in_progress_v1',
        jobId: job.id,
        snapshotId: snapId,
        repositoryId: done!.repositoryId!,
        startedAtMs: Date.now()
      }),
      'utf8'
    )
    revertToPreCommitState(fx, job.id, dest.id, false)
    await coord1.shutdown()
    fx.catalog.close()

    fx.catalog = await reopenCatalog(fx)
    const coord2 = new BackupCoordinator({
      catalog: fx.catalog,
      userDataDir: fx.userDataDir,
      appVersion: '0.1.0-test',
      kdfParams: TEST_KDF_PARAMS
    })
    coord2.initialize()

    const reconciled = await coord2.resumeBackup(job.id, { recoverySecret: TEST_SECRET })
    expect(reconciled.id).toBe(job.id)
    expect(reconciled.status).toBe('completed')
    expect(reconciled.snapshotId).toBe(snapId)
    expect(existsSync(inProgPath)).toBe(false)
    expect(inspectRecoveryPointStatus(fx.backupDir, snapId).isComplete).toBe(true)

    const restoreRoot = join(fx.rootDir, 'restored-stale-marker')
    const restored = await restoreRecoveryPointToIsolatedProfile({
      backupRepoDir: fx.backupDir,
      snapshotId: snapId,
      targetProfileDir: join(restoreRoot, 'profile'),
      targetVaultDir: join(restoreRoot, 'vault'),
      activeUserDataDir: fx.userDataDir,
      activeSourceRoots: [fx.sourceDir],
      activeVaultRoots: [fx.vaultDir],
      recoverySecret: TEST_SECRET
    })
    expect(restored.snapshotId).toBe(snapId)

    // Foreign in-progress marker belonging to a different jobId must NOT be cleared or adopted
    const foreignSnapId = 'snap-enc-foreign-marker'
    const foreignOrigJob = await coord2.startBackup(dest.id, { snapshotId: foreignSnapId })
    const foreignOrigDone = await coord2.waitForCompletion()
    const foreignMarkerPath = join(
      fx.backupDir,
      BACKUP_SNAPSHOTS_DIR,
      foreignSnapId,
      BACKUP_SNAPSHOT_IN_PROGRESS_FILE
    )
    writeFileSync(
      foreignMarkerPath,
      JSON.stringify({
        formatVersion: 1,
        schema: 'pv_backup_in_progress_v1',
        jobId: foreignOrigJob.id,
        snapshotId: foreignSnapId,
        repositoryId: foreignOrigDone!.repositoryId!,
        startedAtMs: Date.now()
      }),
      'utf8'
    )
    const imposterJob = fx.catalog.getBackupRepository().createJob({
      destinationId: dest.id,
      snapshotId: foreignSnapId,
      repositoryId: foreignOrigDone!.repositoryId!,
      status: 'interrupted',
      stagingDir: null
    })
    const imposterRes = await coord2.resumeBackup(imposterJob.id, { recoverySecret: TEST_SECRET })
    await coord2.waitForCompletion()
    expect(coord2.getJob(imposterJob.id)?.status).toBe('abandoned')
    expect(imposterRes.snapshotId).not.toBe(foreignSnapId)
    expect(existsSync(foreignMarkerPath)).toBe(true)

    await coord2.shutdown()
  })

  it('pauses retryably on missing or wrong recovery key without creating replacement jobs, then reconciles on correct key', async () => {
    const fx = await createReconFixture()
    cleanups.push(() => {
      try {
        fx.catalog.close()
      } catch {
        // ignore
      }
      rmSync(fx.rootDir, { recursive: true, force: true })
    })

    const coord1 = new BackupCoordinator({
      catalog: fx.catalog,
      userDataDir: fx.userDataDir,
      appVersion: '0.1.0-test',
      recoverySecret: TEST_SECRET,
      kdfParams: TEST_KDF_PARAMS
    })
    coord1.initialize()
    const dest = coord1.configureDestination({
      name: 'Encrypted Key Retry',
      kind: 'local_fs',
      targetPath: fx.backupDir,
      encryptionMode: 'aes-256-gcm-v1'
    })

    const snapId = 'snap-enc-key-retry'
    const job = await coord1.startBackup(dest.id, { snapshotId: snapId })
    await coord1.waitForCompletion()

    const stagingDir = revertToPreCommitState(fx, job.id, dest.id, true)
    await coord1.shutdown()
    fx.catalog.close()

    fx.catalog = await reopenCatalog(fx)
    const coord2 = new BackupCoordinator({
      catalog: fx.catalog,
      userDataDir: fx.userDataDir,
      appVersion: '0.1.0-test',
      kdfParams: TEST_KDF_PARAMS
    })
    coord2.initialize()

    // 1. Missing key -> paused with recovery_secret_required, 0 replacement jobs, staging kept
    const missingRes = await coord2.resumeBackup(job.id)
    expect(missingRes.id).toBe(job.id)
    expect(missingRes.status).toBe('paused')
    expect(missingRes.errorCode).toBe('recovery_secret_required')
    expect(coord2.listJobs({ destinationId: dest.id }).total).toBe(1)
    expect(existsSync(stagingDir)).toBe(true)

    // 2. Wrong key -> paused with wrong_recovery_secret, 0 replacement jobs, staging kept
    const wrongRes = await coord2.resumeBackup(job.id, { recoverySecret: WRONG_SECRET })
    expect(wrongRes.id).toBe(job.id)
    expect(wrongRes.status).toBe('paused')
    expect(wrongRes.errorCode).toBe('wrong_recovery_secret')
    expect(coord2.listJobs({ destinationId: dest.id }).total).toBe(1)
    expect(existsSync(stagingDir)).toBe(true)

    // 3. Correct key -> reconciles existing snapshot cleanly
    const okRes = await coord2.resumeBackup(job.id, { recoverySecret: TEST_SECRET })
    expect(okRes.id).toBe(job.id)
    expect(okRes.status).toBe('completed')
    expect(okRes.snapshotId).toBe(snapId)
    expect(coord2.listJobs({ destinationId: dest.id }).total).toBe(1)
    expect(existsSync(stagingDir)).toBe(false)
    await coord2.shutdown()
  })

  it('rejects corrupted encrypted manifest, corrupted chunk, foreign identity, and plaintext downgrade without adopting snapshot', async () => {
    // 1. Corrupted encrypted manifest (snapshot.pvenc)
    const fx1 = await createReconFixture()
    cleanups.push(() => {
      try {
        fx1.catalog.close()
      } catch {
        // ignore
      }
      rmSync(fx1.rootDir, { recursive: true, force: true })
    })
    const c1 = new BackupCoordinator({
      catalog: fx1.catalog,
      userDataDir: fx1.userDataDir,
      appVersion: '0.1.0-test',
      recoverySecret: TEST_SECRET,
      kdfParams: TEST_KDF_PARAMS
    })
    c1.initialize()
    const d1 = c1.configureDestination({
      name: 'Corrupt Enc Manifest',
      kind: 'local_fs',
      targetPath: fx1.backupDir,
      encryptionMode: 'aes-256-gcm-v1'
    })
    const j1 = await c1.startBackup(d1.id, { snapshotId: 'snap-corrupt-pvenc' })
    await c1.waitForCompletion()

    const encPath1 = join(
      fx1.backupDir,
      BACKUP_SNAPSHOTS_DIR,
      'snap-corrupt-pvenc',
      BACKUP_SNAPSHOT_ENCRYPTED_MANIFEST_FILE
    )
    const tamperedManifest = readFileSync(encPath1)
    tamperedManifest[tamperedManifest.length - 1] =
      tamperedManifest[tamperedManifest.length - 1]! ^ 0xff
    writeFileSync(encPath1, tamperedManifest)
    revertToPreCommitState(fx1, j1.id, d1.id, false)
    fx1.catalog
      .getRawDb()
      .prepare("UPDATE backup_jobs SET status = 'interrupted' WHERE id = ?")
      .run(j1.id)

    const r1 = await c1.resumeBackup(j1.id, { recoverySecret: TEST_SECRET })
    await c1.waitForCompletion()
    expect(c1.getJob(j1.id)?.status).toBe('abandoned')
    expect(r1.snapshotId).not.toBe('snap-corrupt-pvenc')
    await c1.shutdown()

    // 2. Corrupted encrypted chunk content
    const fx2 = await createReconFixture()
    cleanups.push(() => {
      try {
        fx2.catalog.close()
      } catch {
        // ignore
      }
      rmSync(fx2.rootDir, { recursive: true, force: true })
    })
    const c2 = new BackupCoordinator({
      catalog: fx2.catalog,
      userDataDir: fx2.userDataDir,
      appVersion: '0.1.0-test',
      recoverySecret: TEST_SECRET,
      kdfParams: TEST_KDF_PARAMS
    })
    c2.initialize()
    const d2 = c2.configureDestination({
      name: 'Corrupt Enc Chunk',
      kind: 'local_fs',
      targetPath: fx2.backupDir,
      encryptionMode: 'aes-256-gcm-v1'
    })
    const j2 = await c2.startBackup(d2.id, { snapshotId: 'snap-corrupt-enc-chunk' })
    await c2.waitForCompletion()

    const objRoot = join(fx2.backupDir, BACKUP_OBJECTS_DIR)
    const pDir = readdirSync(objRoot)[0]!
    const chunkFile = join(objRoot, pDir, readdirSync(join(objRoot, pDir))[0]!)
    const chunkBuf = readFileSync(chunkFile)
    chunkBuf[chunkBuf.length - 1] = chunkBuf[chunkBuf.length - 1]! ^ 0xff
    writeFileSync(chunkFile, chunkBuf)

    revertToPreCommitState(fx2, j2.id, d2.id, false)
    fx2.catalog
      .getRawDb()
      .prepare("UPDATE backup_jobs SET status = 'interrupted' WHERE id = ?")
      .run(j2.id)

    const r2 = await c2.resumeBackup(j2.id, { recoverySecret: TEST_SECRET })
    await c2.waitForCompletion()
    expect(c2.getJob(j2.id)?.status).toBe('abandoned')
    expect(r2.snapshotId).not.toBe('snap-corrupt-enc-chunk')
    await c2.shutdown()

    // 3. Foreign repository identity on encrypted snapshot
    const fx3 = await createReconFixture()
    cleanups.push(() => {
      try {
        fx3.catalog.close()
      } catch {
        // ignore
      }
      rmSync(fx3.rootDir, { recursive: true, force: true })
    })
    const c3 = new BackupCoordinator({
      catalog: fx3.catalog,
      userDataDir: fx3.userDataDir,
      appVersion: '0.1.0-test',
      recoverySecret: TEST_SECRET,
      kdfParams: TEST_KDF_PARAMS
    })
    c3.initialize()
    const d3 = c3.configureDestination({
      name: 'Foreign Enc Repo',
      kind: 'local_fs',
      targetPath: fx3.backupDir,
      encryptionMode: 'aes-256-gcm-v1'
    })
    await c3.startBackup(d3.id, { snapshotId: 'snap-enc-foreign' })
    await c3.waitForCompletion()

    const foreignJob = fx3.catalog.getBackupRepository().createJob({
      destinationId: d3.id,
      snapshotId: 'snap-enc-foreign',
      repositoryId: randomUUID(),
      status: 'interrupted',
      stagingDir: null
    })
    const r3 = await c3.resumeBackup(foreignJob.id, { recoverySecret: TEST_SECRET })
    await c3.waitForCompletion()
    expect(c3.getJob(foreignJob.id)?.status).toBe('abandoned')
    expect(r3.snapshotId).not.toBe('snap-enc-foreign')
    await c3.shutdown()

    // 4. Plaintext downgrade attempt: encrypted destination (`aes-256-gcm-v1`) must NOT adopt a plaintext snapshot.json
    const fx4 = await createReconFixture()
    cleanups.push(() => {
      try {
        fx4.catalog.close()
      } catch {
        // ignore
      }
      rmSync(fx4.rootDir, { recursive: true, force: true })
    })
    const c4 = new BackupCoordinator({
      catalog: fx4.catalog,
      userDataDir: fx4.userDataDir,
      appVersion: '0.1.0-test'
    })
    c4.initialize()
    const d4 = c4.configureDestination({
      name: 'Plaintext Repo',
      kind: 'local_fs',
      targetPath: fx4.backupDir,
      encryptionMode: 'none'
    })
    const j4 = await c4.startBackup(d4.id, { snapshotId: 'snap-downgrade-check' })
    await c4.waitForCompletion()

    // Flip destination encryption_mode in DB to aes-256-gcm-v1 while disk repo is plaintext 'none'
    fx4.catalog
      .getRawDb()
      .prepare("UPDATE backup_destinations SET encryption_mode = 'aes-256-gcm-v1' WHERE id = ?")
      .run(d4.id)
    revertToPreCommitState(fx4, j4.id, d4.id, true)
    fx4.catalog
      .getRawDb()
      .prepare("UPDATE backup_jobs SET status = 'interrupted' WHERE id = ?")
      .run(j4.id)

    const r4 = await c4.resumeBackup(j4.id, { recoverySecret: TEST_SECRET })
    await c4.waitForCompletion()
    // Must refuse to adopt plaintext snapshot for encrypted destination
    expect(c4.getJob(j4.id)?.status).toBe('abandoned')
    expect(r4.snapshotId).not.toBe('snap-downgrade-check')
    await c4.shutdown()
  })

  it('pauses on unavailable destination during encrypted reconciliation and reconciles cleanly when reconnected, plus unencrypted stale marker reconciliation', async () => {
    // 1. Unavailable destination during encrypted reconciliation
    const fx1 = await createReconFixture()
    cleanups.push(() => {
      try {
        fx1.catalog.close()
      } catch {
        // ignore
      }
      rmSync(fx1.rootDir, { recursive: true, force: true })
    })
    const c1 = new BackupCoordinator({
      catalog: fx1.catalog,
      userDataDir: fx1.userDataDir,
      appVersion: '0.1.0-test',
      recoverySecret: TEST_SECRET,
      kdfParams: TEST_KDF_PARAMS
    })
    c1.initialize()
    const d1 = c1.configureDestination({
      name: 'Removable Encrypted',
      kind: 'local_fs',
      targetPath: fx1.backupDir,
      encryptionMode: 'aes-256-gcm-v1'
    })
    const j1 = await c1.startBackup(d1.id, { snapshotId: 'snap-enc-unavail' })
    await c1.waitForCompletion()

    revertToPreCommitState(fx1, j1.id, d1.id, false)
    fx1.catalog
      .getRawDb()
      .prepare("UPDATE backup_jobs SET status = 'interrupted' WHERE id = ?")
      .run(j1.id)

    const parked = join(fx1.rootDir, 'backup-parked')
    renameSync(fx1.backupDir, parked)
    const paused = await c1.resumeBackup(j1.id, { recoverySecret: TEST_SECRET })
    expect(paused.status).toBe('paused')
    expect(paused.pauseReason).toBe('destination_unavailable')
    expect(c1.listJobs({ destinationId: d1.id }).total).toBe(1)

    renameSync(parked, fx1.backupDir)
    const recovered = await c1.resumeBackup(j1.id, { recoverySecret: TEST_SECRET })
    expect(recovered.status).toBe('completed')
    expect(recovered.snapshotId).toBe('snap-enc-unavail')
    await c1.shutdown()

    // 2. Unencrypted stale marker + staging missing reconciliation
    const fx2 = await createReconFixture()
    cleanups.push(() => {
      try {
        fx2.catalog.close()
      } catch {
        // ignore
      }
      rmSync(fx2.rootDir, { recursive: true, force: true })
    })
    const c2 = new BackupCoordinator({
      catalog: fx2.catalog,
      userDataDir: fx2.userDataDir,
      appVersion: '0.1.0-test'
    })
    c2.initialize()
    const d2 = c2.configureDestination({
      name: 'Unencrypted Stale Marker',
      kind: 'local_fs',
      targetPath: fx2.backupDir,
      encryptionMode: 'none'
    })
    const j2 = await c2.startBackup(d2.id, { snapshotId: 'snap-plain-stale-marker' })
    const done2 = await c2.waitForCompletion()
    const inProg2 = join(
      fx2.backupDir,
      BACKUP_SNAPSHOTS_DIR,
      'snap-plain-stale-marker',
      BACKUP_SNAPSHOT_IN_PROGRESS_FILE
    )
    writeFileSync(
      inProg2,
      JSON.stringify({
        formatVersion: 1,
        schema: 'pv_backup_in_progress_v1',
        jobId: j2.id,
        snapshotId: 'snap-plain-stale-marker',
        repositoryId: done2!.repositoryId!,
        startedAtMs: Date.now()
      }),
      'utf8'
    )
    revertToPreCommitState(fx2, j2.id, d2.id, false)
    fx2.catalog
      .getRawDb()
      .prepare("UPDATE backup_jobs SET status = 'interrupted' WHERE id = ?")
      .run(j2.id)

    const reconciled2 = await c2.resumeBackup(j2.id)
    expect(reconciled2.id).toBe(j2.id)
    expect(reconciled2.status).toBe('completed')
    expect(existsSync(inProg2)).toBe(false)
    await c2.shutdown()
  })

  it('rethrows destination_unavailable in LocalFsTransport.readSnapshotInProgressMarker on transport I/O disconnect', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'pv-aud03-transport-'))
    cleanups.push(() => rmSync(rootDir, { recursive: true, force: true }))
    const snapId = 'snap-disconnect-marker'
    const snapDir = join(rootDir, BACKUP_SNAPSHOTS_DIR, snapId)
    mkdirSync(snapDir, { recursive: true })
    writeFileSync(
      join(snapDir, BACKUP_SNAPSHOT_IN_PROGRESS_FILE),
      JSON.stringify({
        formatVersion: 1,
        schema: 'pv_backup_in_progress_v1',
        jobId: randomUUID(),
        snapshotId: snapId,
        repositoryId: randomUUID(),
        startedAtMs: Date.now()
      }),
      'utf8'
    )

    const transport = new LocalFsTransport({ repositoryDir: rootDir })
    // Simulate volume disconnect / I/O error during readPacedFile
    ;(
      transport as unknown as {
        readPacedFile: () => Promise<Buffer>
      }
    ).readPacedFile = async () => {
      const ioErr = Object.assign(new Error('ENODEV: no such device'), { code: 'ENODEV' })
      throw new BackupSnapshotError('destination_unavailable', ioErr.message)
    }

    await expect(transport.readSnapshotInProgressMarker(snapId)).rejects.toMatchObject({
      name: 'BackupSnapshotError',
      code: 'destination_unavailable'
    })
  })
})
