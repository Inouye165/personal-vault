// @vitest-environment node
/**
 * Local Backup Encryption Integration & Compatibility Tests
 *
 * Covers:
 * - Repository encryption detection in inspectLocalBackupDestination (direct & suggested subfolder)
 * - configureDestination encryption selection & existing-repository compatibility guards (Local/USB, NAS, Drive)
 * - Encrypted incremental backup, interruption & resume, crash reconciliation
 * - Missing / wrong / correct recovery key handling without secret disclosure
 * - Encrypted restore & unencrypted restore compatibility with SHA-256 verification and untouched originals
 * - Disconnected / reconnected encrypted local destination lifecycle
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
import { inspectLocalBackupDestination } from '../../src/main/services/backup/containment'
import { BackupCoordinator } from '../../src/main/services/backup/coordinator'
import { BackupContainmentError } from '../../src/main/services/backup/errors'
import { runLocalBackup } from '../../src/main/services/backup/engine'
import {
  listRecoveryPoints,
  restoreRecoveryPointToIsolatedProfile,
  verifyRecoveryPoint
} from '../../src/main/services/backup/restore'
import {
  BACKUP_REPO_IDENTITY_FILE,
  BACKUP_SNAPSHOT_ENCRYPTED_MANIFEST_FILE,
  BACKUP_SNAPSHOT_MANIFEST_FILE,
  BACKUP_SNAPSHOTS_DIR
} from '../../src/main/services/backup/transport'
import { CatalogDatabase } from '../../src/main/services/catalog/database'
import { initializeVault } from '../../src/main/services/vault/identity'
import { writeVaultManifest } from '../../src/main/services/vault/manifest'
import type { VaultManifest } from '../../src/main/services/vault/types'
import {
  BackupRepositoryIdentityV1Schema,
  type BackupEncryptionKdfParams
} from '../../src/shared/validation/backup-schemas'

const TEST_KDF: BackupEncryptionKdfParams = {
  N: 1024,
  r: 8,
  p: 1,
  keyLenBytes: 32
}

const TEST_SECRET = 'local-encryption-recovery-key-2026'

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex')
}

interface LocalEncryptionFixture {
  rootDir: string
  userDataDir: string
  catalogPath: string
  annotationsDir: string
  sourceDir: string
  vaultDir: string
  vaultId: string
  encBackupDir: string
  plainBackupDir: string
  sample1Path: string
  sample1Sha: string
  sample1MtimeMs: number
  catalog: CatalogDatabase
  journal: AnnotationJournal
  addVaultFile: (
    fileName: string,
    content: string
  ) => { path: string; sha: string; mtimeMs: number }
}

async function createLocalEncryptionFixture(): Promise<LocalEncryptionFixture> {
  const rootDir = mkdtempSync(join(tmpdir(), 'pv-local-enc-'))
  const userDataDir = join(rootDir, 'userData')
  const catalogPath = join(userDataDir, 'vault-catalog.db')
  const annotationsDir = join(userDataDir, 'annotations')
  const sourceDir = join(rootDir, 'sources')
  const vaultDir = join(rootDir, 'vault')
  const encBackupDir = join(rootDir, 'backup-enc')
  const plainBackupDir = join(rootDir, 'backup-plain')

  mkdirSync(userDataDir, { recursive: true })
  mkdirSync(sourceDir, { recursive: true })
  mkdirSync(encBackupDir, { recursive: true })
  mkdirSync(plainBackupDir, { recursive: true })

  const journal = new AnnotationJournal({
    storageDir: annotationsDir,
    sourceRoots: () => [sourceDir],
    vaultPath: () => vaultDir
  })
  await journal.initialize()

  const catalog = CatalogDatabase.open({ catalogPath, journal })
  const vaultIdentity = initializeVault({
    vaultPath: vaultDir,
    vaultName: 'Local Encryption Test Vault'
  })
  catalog.registerVault({
    vaultId: vaultIdentity.vaultId,
    vaultPath: vaultDir,
    name: vaultIdentity.vaultName,
    createdAtMs: vaultIdentity.createdAtMs
  })

  let activeCatalog = catalog
  const addVaultFile = (fileName: string, content: string) => {
    const db = activeCatalog
    const buf = Buffer.from(content, 'utf8')
    const sha = sha256Hex(buf)
    const srcPath = join(sourceDir, fileName)
    writeFileSync(srcPath, buf)
    const now = Date.now()
    db.persistDiscoveryBatch(sourceDir, [
      {
        originalPath: srcPath,
        fileName,
        extension: `.${fileName.split('.').pop() ?? 'txt'}`,
        category: 'document',
        byteSize: buf.length,
        birthtimeMs: now - 1000,
        mtimeMs: now - 1000,
        discoveredAtMs: now
      }
    ])
    const loc = db.queryFileLocations({ limit: 50 }).items.find((i) => i.originalPath === srcPath)!
    db.recordHashObservationsBatch([
      {
        originalPath: srcPath,
        sha256: sha,
        observedByteSize: buf.length,
        observedMtimeMs: loc.filesystemMtimeMs,
        hashedAtMs: now
      }
    ])
    const hashObs = db.getHashObservationsForFile(loc.id).items[0]!
    const importJob = db.createVaultImportJob({
      jobId: randomUUID(),
      vaultId: vaultIdentity.vaultId,
      totalFiles: 1,
      totalBytes: buf.length,
      items: [
        {
          fileLocationId: loc.id,
          discoveryObservationId: loc.discoveryObservationId,
          hashObservationId: hashObs.id,
          sha256: sha,
          byteSize: buf.length
        }
      ]
    })
    const prefix = sha.slice(0, 2)
    const payloadRel = `files/${prefix}/${sha}/${fileName}`
    const manifestRel = `files/${prefix}/${sha}/manifest.json`
    const vaultFileDir = join(vaultDir, 'files', prefix, sha)
    mkdirSync(vaultFileDir, { recursive: true })
    writeFileSync(join(vaultFileDir, fileName), buf)
    const manifest: VaultManifest = {
      formatVersion: 1,
      vaultId: vaultIdentity.vaultId,
      sha256: sha,
      byteSize: buf.length,
      managedCopy: {
        relativePath: payloadRel,
        fileName,
        publishedAtMs: now,
        verifiedSha256: sha,
        verifiedByteSize: buf.length
      },
      sources: [
        {
          fileLocationId: loc.id,
          originalPath: srcPath,
          fileName,
          extension: `.${fileName.split('.').pop() ?? 'txt'}`,
          category: 'document',
          recordedFacts: {
            byteSize: buf.length,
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
            verifiedSourceSha256: sha,
            verifiedSourceByteSize: buf.length,
            sourceStability: {
              preCopyMtimeMs: loc.filesystemMtimeMs ?? 0,
              postCopyMtimeMs: loc.filesystemMtimeMs ?? 0,
              preCopyByteSize: buf.length,
              postCopyByteSize: buf.length
            }
          }
        }
      ]
    }
    writeVaultManifest(vaultDir, manifest, importJob.id)
    const copy = db.recordVaultCopy({
      vaultId: vaultIdentity.vaultId,
      sha256: sha,
      byteSize: buf.length,
      relativePath: payloadRel,
      manifestRelativePath: manifestRel,
      verifiedAtMs: now
    })
    db.updateVaultImportItem({
      jobId: importJob.id,
      fileLocationId: loc.id,
      status: 'completed',
      vaultCopyId: copy.id,
      completedAtMs: now
    })
    db.updateVaultImportStatus(importJob.id, 'completed')
    return { path: srcPath, sha, mtimeMs: statSync(srcPath).mtimeMs }
  }

  const first = addVaultFile(
    'lease.txt',
    'Personal Vault encrypted local backup initial document\n'
  )
  const fixture: LocalEncryptionFixture = {
    rootDir,
    userDataDir,
    catalogPath,
    annotationsDir,
    sourceDir,
    vaultDir,
    vaultId: vaultIdentity.vaultId,
    encBackupDir,
    plainBackupDir,
    sample1Path: first.path,
    sample1Sha: first.sha,
    sample1MtimeMs: first.mtimeMs,
    get catalog() {
      return activeCatalog
    },
    set catalog(next: CatalogDatabase) {
      activeCatalog = next
    },
    journal,
    addVaultFile
  }
  return fixture
}

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!
    await fn()
  }
})

describe('Local Backup Encryption — Detection, Compatibility, Lifecycle & Secret Safety', () => {
  it('1-7 & 17. Detects existing encrypted vs unencrypted repos, enforces compatibility on local/USB & NAS, and keeps Google Drive encrypted', async () => {
    const fx = await createLocalEncryptionFixture()
    const coord = new BackupCoordinator({
      catalog: fx.catalog,
      userDataDir: fx.userDataDir,
      appVersion: '0.1.0-test',
      kdfParams: TEST_KDF
    })
    cleanups.push(async () => {
      await coord.shutdown().catch(() => {})
      try {
        fx.catalog.close()
      } catch {
        // ignore
      }
      rmSync(fx.rootDir, { recursive: true, force: true })
    })
    coord.initialize()

    // Google Drive refuses explicit 'none' encryption
    expect(() =>
      coord.configureDestination({
        name: 'Drive Invalid Plaintext',
        kind: 'google_drive',
        targetPath: 'drive-folder-1',
        encryptionMode: 'none'
      })
    ).toThrow(BackupContainmentError)

    // Configure encrypted NAS destination (with speed limit) and unencrypted USB/local destination
    const encNasDest = coord.configureDestination({
      name: 'Encrypted NAS Backup',
      kind: 'local_fs',
      targetPath: fx.encBackupDir,
      maxBytesPerSecond: 4 * 1024 * 1024,
      encryptionMode: 'aes-256-gcm-v1'
    })
    expect(encNasDest.encryptionMode).toBe('aes-256-gcm-v1')
    expect(encNasDest.maxBytesPerSecond).toBe(4 * 1024 * 1024)

    const plainUsbDest = coord.configureDestination({
      name: 'Unencrypted USB Drive',
      kind: 'local_fs',
      targetPath: fx.plainBackupDir,
      encryptionMode: 'none'
    })
    expect(plainUsbDest.encryptionMode).toBe('none')

    // Run one backup to each so repository.json is written on disk
    await coord.startBackup(encNasDest.id, { recoverySecret: TEST_SECRET })
    const doneEnc = await coord.waitForCompletion()
    expect(doneEnc?.status).toBe('completed')

    await coord.startBackup(plainUsbDest.id)
    const donePlain = await coord.waitForCompletion()
    expect(donePlain?.status).toBe('completed')

    // inspectLocalBackupDestination reports existingRepository.encryptionMode accurately
    const encInspect = inspectLocalBackupDestination({
      destinationDir: fx.encBackupDir,
      sourceRoots: [fx.sourceDir],
      vaultRoots: [fx.vaultDir],
      userDataDir: fx.userDataDir
    })
    expect(encInspect.status).toBe('existing_backup')
    expect(encInspect.existingRepository?.encryptionMode).toBe('aes-256-gcm-v1')

    const plainInspect = inspectLocalBackupDestination({
      destinationDir: fx.plainBackupDir,
      sourceRoots: [fx.sourceDir],
      vaultRoots: [fx.vaultDir],
      userDataDir: fx.userDataDir
    })
    expect(plainInspect.status).toBe('existing_backup')
    expect(plainInspect.existingRepository?.encryptionMode).toBe('none')

    const encRepoRawBefore = readFileSync(join(fx.encBackupDir, BACKUP_REPO_IDENTITY_FILE), 'utf8')
    const plainRepoRawBefore = readFileSync(
      join(fx.plainBackupDir, BACKUP_REPO_IDENTITY_FILE),
      'utf8'
    )

    // Incompatible explicit mode on existing encrypted repo throws without altering disk
    expect(() =>
      coord.configureDestination({
        name: 'Downgrade Attempt',
        kind: 'local_fs',
        targetPath: fx.encBackupDir,
        encryptionMode: 'none'
      })
    ).toThrow(BackupContainmentError)
    expect(readFileSync(join(fx.encBackupDir, BACKUP_REPO_IDENTITY_FILE), 'utf8')).toBe(
      encRepoRawBefore
    )

    // Incompatible explicit mode on existing unencrypted repo throws without altering disk
    expect(() =>
      coord.configureDestination({
        name: 'Upgrade In-Place Attempt',
        kind: 'local_fs',
        targetPath: fx.plainBackupDir,
        encryptionMode: 'aes-256-gcm-v1'
      })
    ).toThrow(BackupContainmentError)
    expect(readFileSync(join(fx.plainBackupDir, BACKUP_REPO_IDENTITY_FILE), 'utf8')).toBe(
      plainRepoRawBefore
    )

    // Omitting encryptionMode against existing encrypted repo inherits 'aes-256-gcm-v1' (never silently downgrades)
    const inheritedEnc = coord.configureDestination({
      name: 'Reattached Encrypted USB',
      kind: 'local_fs',
      targetPath: fx.encBackupDir
    })
    expect(inheritedEnc.encryptionMode).toBe('aes-256-gcm-v1')

    await coord.shutdown()
  })

  it('8-16 & 18. Exercises local encrypted lifecycle (missing/wrong/right keys, incremental, interrupt/resume, crash reconciliation, disconnect/reconnect, restore & unencrypted compatibility, zero secret leaks)', async () => {
    const fx = await createLocalEncryptionFixture()
    const coord1 = new BackupCoordinator({
      catalog: fx.catalog,
      userDataDir: fx.userDataDir,
      appVersion: '0.1.0-test',
      kdfParams: TEST_KDF
    })
    cleanups.push(async () => {
      await coord1.shutdown().catch(() => {})
      try {
        fx.catalog.close()
      } catch {
        // ignore
      }
      rmSync(fx.rootDir, { recursive: true, force: true })
    })
    coord1.initialize()

    const encDest = coord1.configureDestination({
      name: 'Encrypted USB Drive',
      kind: 'local_fs',
      targetPath: fx.encBackupDir,
      encryptionMode: 'aes-256-gcm-v1'
    })
    const plainDest = coord1.configureDestination({
      name: 'Unencrypted USB Drive',
      kind: 'local_fs',
      targetPath: fx.plainBackupDir,
      encryptionMode: 'none'
    })

    // 1. Missing secret on first encrypted backup pauses retryably, leaves destination clean, and completes on resume with key
    const jobMissing = await coord1.startBackup(encDest.id)
    const doneMissing = await coord1.waitForCompletion()
    expect(doneMissing?.status).toBe('paused')
    expect(doneMissing?.errorCode).toBe('recovery_secret_required')
    expect(doneMissing?.errorMessage ?? '').not.toContain(TEST_SECRET)

    const wrongSecret = 'wrong-local-secret-999'
    await coord1.resumeBackup(jobMissing.id, {
      recoverySecret: TEST_SECRET
    })
    const j1Done = await coord1.waitForCompletion()
    expect(j1Done?.id).toBe(jobMissing.id)
    expect(j1Done?.status).toBe('completed')
    expect(
      existsSync(
        join(
          fx.encBackupDir,
          BACKUP_SNAPSHOTS_DIR,
          jobMissing.snapshotId,
          BACKUP_SNAPSHOT_ENCRYPTED_MANIFEST_FILE
        )
      )
    ).toBe(true)
    expect(
      existsSync(
        join(
          fx.encBackupDir,
          BACKUP_SNAPSHOTS_DIR,
          jobMissing.snapshotId,
          BACKUP_SNAPSHOT_MANIFEST_FILE
        )
      )
    ).toBe(false)

    // Verify existing repository.json records aes-256-gcm-v1
    const repoJson = BackupRepositoryIdentityV1Schema.parse(
      JSON.parse(readFileSync(join(fx.encBackupDir, BACKUP_REPO_IDENTITY_FILE), 'utf8'))
    )
    expect(repoJson.encryptionMode).toBe('aes-256-gcm-v1')

    // Also run an unencrypted backup for restore compatibility comparison
    const jPlain = await coord1.startBackup(plainDest.id, { snapshotId: 'snap-local-plain-1' })
    const jPlainDone = await coord1.waitForCompletion()
    expect(jPlainDone?.status).toBe('completed')

    // 2. Restart coordinator (empty secretCache) -> wrong recovery key pauses with wrong_recovery_secret & never logs secret
    await coord1.shutdown()
    fx.catalog.close()
    fx.catalog = CatalogDatabase.open({ catalogPath: fx.catalogPath, journal: fx.journal })

    const coord2 = new BackupCoordinator({
      catalog: fx.catalog,
      userDataDir: fx.userDataDir,
      appVersion: '0.1.0-test',
      kdfParams: TEST_KDF
    })
    cleanups.push(async () => {
      await coord2.shutdown().catch(() => {})
    })
    coord2.initialize()

    const extra = fx.addVaultFile(
      'tax-return.md',
      '# Tax Return 2025\nEncrypted incremental test.\n'
    )

    const j2WrongStart = await coord2.startBackup(encDest.id, {
      snapshotId: 'snap-local-enc-wrong',
      recoverySecret: wrongSecret
    })
    const j2WrongDone = await coord2.waitForCompletion()
    expect(j2WrongDone?.id).toBe(j2WrongStart.id)
    expect(j2WrongDone?.status).toBe('paused')
    expect(j2WrongDone?.errorCode).toBe('wrong_recovery_secret')
    expect(j2WrongDone?.errorMessage ?? '').not.toContain(wrongSecret)
    expect(j2WrongDone?.errorMessage ?? '').not.toContain(TEST_SECRET)

    // Disconnected destination during resume -> destination_unavailable, then reconnect & resume incrementally with right secret
    const disconnectedDir = join(fx.rootDir, 'backup-enc-offline')
    renameSync(fx.encBackupDir, disconnectedDir)
    const resumedOffline = await coord2.resumeBackup(j2WrongStart.id, {
      recoverySecret: TEST_SECRET
    })
    expect(resumedOffline.status).toBe('paused')
    expect(resumedOffline.pauseReason).toBe('destination_unavailable')

    renameSync(disconnectedDir, fx.encBackupDir)
    const resumedOnline = await coord2.resumeBackup(j2WrongStart.id, {
      recoverySecret: TEST_SECRET
    })
    const j2Done = (await coord2.waitForCompletion()) ?? resumedOnline
    expect(j2Done.status).toBe('completed')
    expect(j2Done.reusedChunkCount).toBeGreaterThan(0)

    // 3. Simulate crash reconciliation on interrupted encrypted backup
    fx.catalog
      .getRawDb()
      .prepare(
        `UPDATE backup_jobs
         SET status = 'interrupted',
             verification_scope = NULL,
             manifest_sha256 = NULL,
             completed_at_ms = NULL
         WHERE id = ?`
      )
      .run(j2Done.id)
    const reconciled = await coord2.resumeBackup(j2Done.id, { recoverySecret: TEST_SECRET })
    expect(reconciled.id).toBe(j2Done.id)
    expect(reconciled.status).toBe('completed')

    // 4. Verify & restore both encrypted and unencrypted snapshots independently
    await expect(
      verifyRecoveryPoint({
        backupRepoDir: fx.encBackupDir,
        snapshotId: j2Done.snapshotId,
        recoverySecret: wrongSecret
      })
    ).rejects.toThrow()

    const encVerified = await verifyRecoveryPoint({
      backupRepoDir: fx.encBackupDir,
      snapshotId: j2Done.snapshotId,
      recoverySecret: TEST_SECRET
    })
    expect(encVerified.verifiedFileCount).toBeGreaterThanOrEqual(2)

    const encRestoreProfile = join(fx.rootDir, 'restore-enc-profile')
    const encRestoreVault = join(fx.rootDir, 'restore-enc-vault')
    await restoreRecoveryPointToIsolatedProfile({
      backupRepoDir: fx.encBackupDir,
      snapshotId: j2Done.snapshotId,
      targetProfileDir: encRestoreProfile,
      targetVaultDir: encRestoreVault,
      activeUserDataDir: fx.userDataDir,
      activeSourceRoots: [fx.sourceDir],
      activeVaultRoots: [fx.vaultDir],
      recoverySecret: TEST_SECRET
    })
    expect(
      sha256Hex(
        readFileSync(
          join(encRestoreVault, 'files', fx.sample1Sha.slice(0, 2), fx.sample1Sha, 'lease.txt')
        )
      )
    ).toBe(fx.sample1Sha)
    expect(
      sha256Hex(
        readFileSync(
          join(encRestoreVault, 'files', extra.sha.slice(0, 2), extra.sha, 'tax-return.md')
        )
      )
    ).toBe(extra.sha)

    const plainRestoreProfile = join(fx.rootDir, 'restore-plain-profile')
    const plainRestoreVault = join(fx.rootDir, 'restore-plain-vault')
    await restoreRecoveryPointToIsolatedProfile({
      backupRepoDir: fx.plainBackupDir,
      snapshotId: jPlain.snapshotId,
      targetProfileDir: plainRestoreProfile,
      targetVaultDir: plainRestoreVault,
      activeUserDataDir: fx.userDataDir,
      activeSourceRoots: [fx.sourceDir],
      activeVaultRoots: [fx.vaultDir]
    })
    expect(
      sha256Hex(
        readFileSync(
          join(plainRestoreVault, 'files', fx.sample1Sha.slice(0, 2), fx.sample1Sha, 'lease.txt')
        )
      )
    ).toBe(fx.sample1Sha)

    // Originals strictly unchanged
    expect(sha256Hex(readFileSync(fx.sample1Path))).toBe(fx.sample1Sha)
    expect(statSync(fx.sample1Path).mtimeMs).toBe(fx.sample1MtimeMs)
    expect(sha256Hex(readFileSync(extra.path))).toBe(extra.sha)
    expect(statSync(extra.path).mtimeMs).toBe(extra.mtimeMs)
    expect(JSON.stringify(coord2.getCleanupDiagnostics())).not.toContain(TEST_SECRET)
    expect(JSON.stringify(coord2.getCleanupDiagnostics())).not.toContain(wrongSecret)
  })

  it('R1-H1, R1-M1 & R3-M2. Keeps empty local dir clean on capture-phase abort, ignores spoofed snapshot.json in encrypted listRecoveryPoints, and caches secret on queued unavailable start', async () => {
    const fx = await createLocalEncryptionFixture()
    cleanups.push(() => {
      try {
        fx.catalog.close()
      } catch {
        // ignore
      }
      rmSync(fx.rootDir, { recursive: true, force: true })
    })

    // R1-H1: Aborting right during/after snapshot capture before writeRepositoryIdentity must leave empty folder clean
    const abortController = new AbortController()
    const freshEmptyDir = join(fx.rootDir, 'aborted-first-backup-dest')
    mkdirSync(freshEmptyDir, { recursive: true })
    await expect(
      runLocalBackup(
        {
          jobId: randomUUID(),
          snapshotId: 'snap-abort-capture',
          catalogPath: fx.catalogPath,
          annotationsDir: fx.annotationsDir,
          userDataDir: fx.userDataDir,
          appVersion: '1.0.0-test',
          backupRepoDir: freshEmptyDir,
          sourceRoots: [fx.sourceDir],
          vaultRoots: [fx.vaultDir],
          encryptionMode: 'aes-256-gcm-v1',
          recoverySecret: TEST_SECRET,
          kdfParams: TEST_KDF,
          signal: abortController.signal
        },
        {
          onAfterSnapshotCapture: () => {
            abortController.abort()
          }
        }
      )
    ).rejects.toThrow(/cancel|abort/i)
    expect(readdirSync(freshEmptyDir)).toEqual([])
    const inspectAfterAbort = inspectLocalBackupDestination({
      destinationDir: freshEmptyDir,
      sourceRoots: [fx.sourceDir],
      vaultRoots: [fx.vaultDir],
      userDataDir: fx.userDataDir
    })
    expect(inspectAfterAbort.status).toBe('ready_empty')

    // R1-M1: Complete an encrypted backup, plant a spoofed plaintext snapshot.json, and verify listRecoveryPoints ignores it
    const coord = new BackupCoordinator({
      catalog: fx.catalog,
      userDataDir: fx.userDataDir,
      appVersion: '1.0.0-test',
      kdfParams: TEST_KDF
    })
    cleanups.push(() => coord.shutdown())
    await coord.initialize()

    const encDest = coord.configureDestination({
      name: 'Hardening Encrypted Drive',
      kind: 'local_fs',
      targetPath: fx.encBackupDir,
      encryptionMode: 'aes-256-gcm-v1'
    })
    const job1 = await coord.startBackup(encDest.id, { recoverySecret: TEST_SECRET })
    const job1Done = await coord.waitForCompletion()
    expect(job1Done?.status).toBe('completed')

    const spoofedPlainJson = JSON.stringify({
      formatVersion: 1,
      schema: 'pv_backup_snapshot_v1',
      repositoryId: job1Done!.repositoryId,
      snapshotId: job1Done!.snapshotId,
      parentSnapshotId: null,
      createdAtMs: 123456,
      completedAtMs: 123456,
      appVersion: '1.0.0-test',
      vault: {
        vaultId: 'spoof-vault',
        vaultName: 'Spoofed Plaintext Vault',
        vaultRoot: 'C:\\SpoofVault',
        copies: [
          {
            id: 'c1',
            sha256: 'a'.repeat(64),
            byteSize: 10,
            originalFilename: 'spoof.txt',
            relativeVaultPath: 'files/aa/a/spoof.txt',
            chunks: []
          }
        ]
      },
      catalogFile: { logicalBytes: 0, sha256: 'b'.repeat(64), chunks: [] },
      annotationState: null,
      stats: { totalObjectCount: 0, totalLogicalBytes: 0, totalStoredBytes: 0 }
    })
    writeFileSync(
      join(
        fx.encBackupDir,
        BACKUP_SNAPSHOTS_DIR,
        job1Done!.snapshotId,
        BACKUP_SNAPSHOT_MANIFEST_FILE
      ),
      spoofedPlainJson,
      'utf8'
    )
    const listed = listRecoveryPoints(fx.encBackupDir)
    const listedSnap = listed.recoveryPoints.find((rp) => rp.snapshotId === job1Done!.snapshotId)
    expect(listedSnap?.vaultName).toBeNull()
    expect(listedSnap?.vaultCopyCount).toBeNull()
    expect(listedSnap?.createdAtMs).toBeNull()
    expect(job1.id).toBe(job1Done!.id)

    // R3-M2: Queue backup while destination is offline with a recoverySecret -> reconnect -> same-session resume succeeds without re-entering key
    const parkedDir = `${fx.encBackupDir}.offline-parked`
    renameSync(fx.encBackupDir, parkedDir)
    try {
      const queued = await coord.startBackup(encDest.id, { recoverySecret: TEST_SECRET })
      expect(queued.status).toBe('queued_destination_unavailable')

      renameSync(parkedDir, fx.encBackupDir)
      const resumed = await coord.resumeBackup(queued.id)
      const resumedDone = await coord.waitForCompletion()
      expect(resumed.id).toBe(queued.id)
      expect(resumedDone?.status).toBe('completed')
    } finally {
      if (existsSync(parkedDir) && !existsSync(fx.encBackupDir)) {
        renameSync(parkedDir, fx.encBackupDir)
      }
    }
  })
})
