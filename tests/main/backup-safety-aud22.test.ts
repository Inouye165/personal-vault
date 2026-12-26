// @vitest-environment node
/**
 * AUD-22 Backup Safety Remediation Regression Tests (2A-2E)
 *
 * Covers:
 * - 2A: Strict centralized snapshotId validation across schemas, transport, inspection, verify, restore
 * - 2B: Recovery point filesystem read containment (symlinks, Windows junctions, path aliases)
 * - 2C: Authoritative expectedRepositoryId enforcement across list, inspect, verify, restore, reconcile
 * - 2D: Typed, safe malformed backup metadata handling in configureDestination, inspectLocalBackupDestination,
 *       cleanupInterruptedRestoreTarget, and listRecoveryPoints
 * - 2E: Encrypted + unencrypted synthetic fixtures with original-file hash preservation
 */

import { createHash, randomUUID } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AnnotationJournal } from '../../src/main/services/annotations/journal'
import { registerBackupIpcHandlers } from '../../src/main/ipc/backup-handlers'
import {
  inspectLocalBackupDestination,
  resolveValidatedLocalBackupRepoDir,
  validateBackupDestinationPath
} from '../../src/main/services/backup/containment'
import { BackupCoordinator } from '../../src/main/services/backup/coordinator'
import { BackupContainmentError, BackupRestoreError } from '../../src/main/services/backup/errors'
import { inspectRecoveryPointStatus } from '../../src/main/services/backup/engine'
import {
  cleanupInterruptedRestoreTarget,
  listRecoveryPoints,
  listRemoteRecoveryPoints,
  RESTORE_COMPLETE_FILE,
  RESTORE_IN_PROGRESS_FILE,
  restoreRecoveryPointToIsolatedProfile,
  restoreRemoteRecoveryPointToIsolatedProfile,
  verifyRecoveryPoint,
  verifyRemoteRecoveryPoint
} from '../../src/main/services/backup/restore'
import {
  BACKUP_OBJECTS_DIR,
  BACKUP_REPO_IDENTITY_FILE,
  BACKUP_SNAPSHOT_COMPLETE_FILE,
  BACKUP_SNAPSHOT_IN_PROGRESS_FILE,
  BACKUP_SNAPSHOT_MANIFEST_FILE,
  BACKUP_SNAPSHOTS_DIR,
  LocalFsTransport
} from '../../src/main/services/backup/transport'
import { CatalogDatabase } from '../../src/main/services/catalog/database'
import { initializeVault } from '../../src/main/services/vault/identity'
import { writeVaultManifest } from '../../src/main/services/vault/manifest'
import type { VaultManifest } from '../../src/main/services/vault/types'
import {
  BackupRestoreRequestSchema,
  BackupVerifyRecoveryPointRequestSchema
} from '../../src/shared/validation/backup-ipc-schemas'
import {
  BackupEncryptionKdfParams,
  BackupSnapshotCompleteMarkerV1Schema,
  BackupSnapshotInProgressMarkerV1Schema,
  BackupSnapshotManifestV1Schema
} from '../../src/shared/validation/backup-schemas'

const TEST_KDF: BackupEncryptionKdfParams = {
  N: 1024,
  r: 8,
  p: 1,
  keyLenBytes: 32
}

const TEST_SECRET = 'aud22-recovery-key-2026'

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex')
}

async function buildRepoFixture(options: {
  readonly rootDir: string
  readonly label: string
  readonly encryptionMode: 'none' | 'aes-256-gcm-v1'
  readonly snapshotId?: string
}) {
  const userDataDir = join(options.rootDir, `${options.label}-user`)
  const sourceDir = join(options.rootDir, `${options.label}-src`)
  const vaultDir = join(options.rootDir, `${options.label}-vault`)
  const repoDir = join(options.rootDir, `${options.label}-repo`)
  mkdirSync(userDataDir, { recursive: true })
  mkdirSync(sourceDir, { recursive: true })
  mkdirSync(repoDir, { recursive: true })

  const journal = new AnnotationJournal({
    storageDir: join(userDataDir, 'annotations'),
    sourceRoots: () => [sourceDir],
    vaultPath: () => vaultDir
  })
  await journal.initialize()
  const catalogPath = join(userDataDir, 'vault-catalog.db')
  const catalog = CatalogDatabase.open({ catalogPath, journal })
  const vaultIdentity = initializeVault({
    vaultPath: vaultDir,
    vaultName: `AUD-22 Vault (${options.label})`
  })
  catalog.registerVault({
    vaultId: vaultIdentity.vaultId,
    vaultPath: vaultDir,
    name: vaultIdentity.vaultName,
    createdAtMs: vaultIdentity.createdAtMs
  })

  const fileName = `${options.label}-doc.txt`
  const buf = Buffer.from(`Synthetic content for ${options.label}\n`, 'utf8')
  const sha = sha256Hex(buf)
  const srcPath = join(sourceDir, fileName)
  writeFileSync(srcPath, buf)
  const now = Date.now()
  catalog.persistDiscoveryBatch(sourceDir, [
    {
      originalPath: srcPath,
      fileName,
      extension: '.txt',
      category: 'document',
      byteSize: buf.length,
      birthtimeMs: now - 1000,
      mtimeMs: now - 1000,
      discoveredAtMs: now
    }
  ])
  const loc = catalog
    .queryFileLocations({ limit: 10 })
    .items.find((i) => i.originalPath === srcPath)!
  catalog.recordHashObservationsBatch([
    {
      originalPath: srcPath,
      sha256: sha,
      observedByteSize: buf.length,
      observedMtimeMs: loc.filesystemMtimeMs,
      hashedAtMs: now
    }
  ])
  const hashObs = catalog.getHashObservationsForFile(loc.id).items[0]!
  const importJob = catalog.createVaultImportJob({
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
  const rel = `files/${prefix}/${sha}/${fileName}`
  const manRel = `files/${prefix}/${sha}/manifest.json`
  mkdirSync(join(vaultDir, 'files', prefix, sha), { recursive: true })
  writeFileSync(join(vaultDir, 'files', prefix, sha, fileName), buf)
  const manifest: VaultManifest = {
    formatVersion: 1,
    vaultId: vaultIdentity.vaultId,
    sha256: sha,
    byteSize: buf.length,
    managedCopy: {
      relativePath: rel,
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
        extension: '.txt',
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
  const copy = catalog.recordVaultCopy({
    vaultId: vaultIdentity.vaultId,
    sha256: sha,
    byteSize: buf.length,
    relativePath: rel,
    manifestRelativePath: manRel,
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

  const coord = new BackupCoordinator({
    catalog,
    userDataDir,
    appVersion: '0.1.0-aud22',
    kdfParams: TEST_KDF
  })
  coord.initialize()
  const dest = coord.configureDestination({
    name: `Dest-${options.label}`,
    kind: 'local_fs',
    targetPath: repoDir,
    encryptionMode: options.encryptionMode
  })
  const job = await coord.startBackup(dest.id, {
    snapshotId: options.snapshotId,
    recoverySecret: options.encryptionMode === 'aes-256-gcm-v1' ? TEST_SECRET : undefined
  })
  const done = await coord.waitForCompletion()
  expect(done?.status).toBe('completed')
  const updatedDest = coord.getDestination(dest.id)!
  await coord.shutdown()
  catalog.close()

  return {
    userDataDir,
    sourceDir,
    srcPath,
    srcSha: sha,
    vaultDir,
    repoDir,
    repositoryId: updatedDest.repositoryId!,
    snapshotId: done!.snapshotId,
    jobId: job.id
  }
}

// 2E runs two real backups plus a coordinator resume (snapshot worker threads, fsync-heavy).
// Measured: ~1.1 s on a quiet machine, 17.8-20.7 s with 2x-core CPU burners and a continuous
// fsync writer (2 of 3 loaded runs hit the 20 s default; failures were pure timeouts, with no
// assertion failures). The budget absorbs shared-CI starvation without hiding hangs.
const AUD22_HEAVY_TEST_TIMEOUT_MS = 60_000

describe('AUD-22 backup safety: snapshot IDs, read containment, repository identity, malformed metadata', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.()
    }
  })

  it('2A. Enforces strict snapshotId validation across IPC/manifest schemas, LocalFsTransport, inspect, verify, and restore while preserving valid IDs', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'pv-aud22-2a-'))
    cleanups.push(() => rmSync(rootDir, { recursive: true, force: true }))

    const fx = await buildRepoFixture({
      rootDir,
      label: 'valid',
      encryptionMode: 'none',
      snapshotId: '2026-12-12T15-35-26-757Z_c8345100'
    })

    // Legitimate snapshot ID formats continue to succeed
    expect(
      BackupVerifyRecoveryPointRequestSchema.safeParse({
        backupRepoDir: fx.repoDir,
        snapshotId: fx.snapshotId
      }).success
    ).toBe(true)
    expect(
      BackupVerifyRecoveryPointRequestSchema.safeParse({
        backupRepoDir: fx.repoDir,
        snapshotId: 'snap-1'
      }).success
    ).toBe(true)

    const invalidIds = [
      '../escape',
      '..\\escape',
      'foo/bar',
      'foo\\bar',
      '.',
      '..',
      'CON',
      'con',
      'NUL',
      'LPT1',
      'snap:1',
      'snap\0bad',
      '',
      '   ',
      'a'.repeat(129)
    ]

    const dummyChunk = {
      objectId: 'a'.repeat(64),
      index: 0,
      plaintextByteSize: 10,
      storedByteSize: 10,
      plaintextSha256: 'b'.repeat(64)
    }

    for (const badId of invalidIds) {
      expect(
        BackupVerifyRecoveryPointRequestSchema.safeParse({
          backupRepoDir: fx.repoDir,
          snapshotId: badId
        }).success
      ).toBe(false)

      expect(
        BackupRestoreRequestSchema.safeParse({
          backupRepoDir: fx.repoDir,
          snapshotId: badId,
          targetProfileDir: join(rootDir, 'out-prof')
        }).success
      ).toBe(false)

      expect(
        BackupSnapshotCompleteMarkerV1Schema.safeParse({
          formatVersion: 1,
          schema: 'pv_backup_complete_v1',
          snapshotId: badId,
          repositoryId: fx.repositoryId,
          encryptionMode: 'none',
          manifestObjectId: 'c'.repeat(64),
          manifestSha256: 'd'.repeat(64),
          totalObjectCount: 1,
          totalLogicalBytes: 10,
          totalStoredBytes: 10,
          verificationScope: 'full_readback',
          completedAtMs: 1000
        }).success
      ).toBe(false)

      expect(
        BackupSnapshotInProgressMarkerV1Schema.safeParse({
          formatVersion: 1,
          schema: 'pv_backup_in_progress_v1',
          jobId: 'job-1',
          snapshotId: badId,
          repositoryId: fx.repositoryId,
          startedAtMs: 1000
        }).success
      ).toBe(false)

      expect(
        BackupSnapshotManifestV1Schema.safeParse({
          formatVersion: 1,
          snapshotId: badId,
          repositoryId: fx.repositoryId,
          createdAtMs: 1000,
          appVersion: '0.1.0',
          schemaVersion: 24,
          excludesUnimportedOriginals: true,
          catalogFile: {
            logicalPath: 'vault-catalog.db',
            byteSize: 10,
            sha256: 'e'.repeat(64),
            chunks: [dummyChunk]
          },
          annotations: null,
          vault: null
        }).success
      ).toBe(false)

      const transport = new LocalFsTransport({ repositoryDir: fx.repoDir })
      await expect(transport.readSnapshotManifest(badId)).rejects.toThrow()
      await expect(transport.readSnapshotCompleteMarker(badId)).rejects.toThrow()
      await expect(
        transport.writeSnapshotInProgress(badId, {
          formatVersion: 1,
          schema: 'pv_backup_in_progress_v1',
          jobId: 'job-bad',
          snapshotId: badId,
          repositoryId: fx.repositoryId,
          startedAtMs: 1000
        })
      ).rejects.toThrow()

      const inspected = inspectRecoveryPointStatus(fx.repoDir, badId)
      expect(inspected.isComplete).toBe(false)

      await expect(
        verifyRecoveryPoint({ backupRepoDir: fx.repoDir, snapshotId: badId })
      ).rejects.toMatchObject({ name: 'BackupRestoreError', code: 'snapshot_id_invalid' })

      await expect(
        restoreRecoveryPointToIsolatedProfile({
          backupRepoDir: fx.repoDir,
          snapshotId: badId,
          targetProfileDir: join(rootDir, `bad-restore-prof-${badId.length}`),
          targetVaultDir: null
        })
      ).rejects.toMatchObject({ name: 'BackupRestoreError', code: 'snapshot_id_invalid' })
    }

    expect(sha256Hex(readFileSync(fx.srcPath))).toBe(fx.srcSha)
  })

  it('2B. Rejects symlink and Windows junction escapes across list, inspect, verify, restore, and LocalFsTransport', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'pv-aud22-2b-'))
    cleanups.push(() => rmSync(rootDir, { recursive: true, force: true }))

    const fxA = await buildRepoFixture({
      rootDir,
      label: 'contained',
      encryptionMode: 'aes-256-gcm-v1',
      snapshotId: 'snap-contained-ok'
    })
    const fxExternal = await buildRepoFixture({
      rootDir,
      label: 'external-target',
      encryptionMode: 'aes-256-gcm-v1',
      snapshotId: 'snap-external-secret'
    })

    // 1. Repository root itself is a junction/symlink pointing to external repo
    const linkedRepo = join(rootDir, 'linked-repo')
    symlinkSync(fxA.repoDir, linkedRepo, process.platform === 'win32' ? 'junction' : 'dir')

    expect(() => listRecoveryPoints(linkedRepo)).toThrow()
    await expect(
      verifyRecoveryPoint({
        backupRepoDir: linkedRepo,
        snapshotId: fxA.snapshotId,
        recoverySecret: TEST_SECRET
      })
    ).rejects.toThrow()
    await expect(
      restoreRecoveryPointToIsolatedProfile({
        backupRepoDir: linkedRepo,
        snapshotId: fxA.snapshotId,
        targetProfileDir: join(rootDir, 'linked-restore-prof'),
        targetVaultDir: join(rootDir, 'linked-restore-vault'),
        recoverySecret: TEST_SECRET
      })
    ).rejects.toThrow()

    // 2. Snapshot subdirectory inside legitimate repo is a junction/symlink to external snapshot
    const externalSnapSrc = join(fxExternal.repoDir, BACKUP_SNAPSHOTS_DIR, fxExternal.snapshotId)
    const injectedSnapLink = join(fxA.repoDir, BACKUP_SNAPSHOTS_DIR, fxExternal.snapshotId)
    symlinkSync(
      externalSnapSrc,
      injectedSnapLink,
      process.platform === 'win32' ? 'junction' : 'dir'
    )

    // LocalFsTransport refuses junction/symlink snapshots in listSnapshotIds & reads
    const transport = new LocalFsTransport({ repositoryDir: fxA.repoDir })
    const listedIds = await transport.listSnapshotIds()
    expect(listedIds).toContain(fxA.snapshotId)
    expect(listedIds).not.toContain(fxExternal.snapshotId)
    await expect(transport.readSnapshotCompleteMarker(fxExternal.snapshotId)).rejects.toThrow()

    const inspectedJunction = inspectRecoveryPointStatus(fxA.repoDir, fxExternal.snapshotId)
    expect(inspectedJunction.isComplete).toBe(false)

    await expect(
      verifyRecoveryPoint({
        backupRepoDir: fxA.repoDir,
        snapshotId: fxExternal.snapshotId,
        recoverySecret: TEST_SECRET
      })
    ).rejects.toThrow()

    // External target remains untouched and real contained snapshot still verifies cleanly
    expect(existsSync(join(externalSnapSrc, BACKUP_SNAPSHOT_COMPLETE_FILE))).toBe(true)
    const validListed = listRecoveryPoints(fxA.repoDir)
    expect(validListed.recoveryPoints.some((r) => r.snapshotId === fxA.snapshotId)).toBe(true)
    expect(validListed.recoveryPoints.some((r) => r.snapshotId === fxExternal.snapshotId)).toBe(
      false
    )
    const validVerified = await verifyRecoveryPoint({
      backupRepoDir: fxA.repoDir,
      snapshotId: fxA.snapshotId,
      recoverySecret: TEST_SECRET
    })
    expect(validVerified.repositoryId).toBe(fxA.repositoryId)

    // 3. snapshots/ folder replaced with junction -> must be rejected safely
    const originalSnapsDir = join(fxA.repoDir, BACKUP_SNAPSHOTS_DIR)
    const parkedSnapsDir = join(rootDir, 'parked-snaps')
    renameSync(originalSnapsDir, parkedSnapsDir)
    symlinkSync(
      join(fxExternal.repoDir, BACKUP_SNAPSHOTS_DIR),
      originalSnapsDir,
      process.platform === 'win32' ? 'junction' : 'dir'
    )

    expect(() => listRecoveryPoints(fxA.repoDir)).toThrow()
    await expect(
      verifyRecoveryPoint({
        backupRepoDir: fxA.repoDir,
        snapshotId: fxExternal.snapshotId,
        recoverySecret: TEST_SECRET
      })
    ).rejects.toThrow()
    await expect(transport.listSnapshotIds()).rejects.toThrow()
  })

  it('2C. Enforces expectedRepositoryId across list, inspect, verify, restore, remote, and reconciliation without breaking matching repos', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'pv-aud22-2c-'))
    cleanups.push(() => rmSync(rootDir, { recursive: true, force: true }))

    const fxPlain = await buildRepoFixture({
      rootDir,
      label: 'plainA',
      encryptionMode: 'none',
      snapshotId: 'snap-plain-a'
    })
    const fxEnc = await buildRepoFixture({
      rootDir,
      label: 'encB',
      encryptionMode: 'aes-256-gcm-v1',
      snapshotId: 'snap-enc-b'
    })

    // Wrong expectedRepositoryId fails cleanly on unencrypted & encrypted list, verify, inspect, restore
    expect(() =>
      listRecoveryPoints(fxPlain.repoDir, { expectedRepositoryId: fxEnc.repositoryId })
    ).toThrowError(BackupRestoreError)
    try {
      listRecoveryPoints(fxPlain.repoDir, { expectedRepositoryId: fxEnc.repositoryId })
    } catch (err) {
      expect((err as BackupRestoreError).code).toBe('repository_mismatch')
    }

    const wrongInspect = inspectRecoveryPointStatus(fxEnc.repoDir, fxEnc.snapshotId, {
      expectedRepositoryId: fxPlain.repositoryId
    })
    expect(wrongInspect.isComplete).toBe(false)
    expect(wrongInspect.reasons).toContain('repository_mismatch')

    await expect(
      verifyRecoveryPoint({
        backupRepoDir: fxEnc.repoDir,
        snapshotId: fxEnc.snapshotId,
        recoverySecret: TEST_SECRET,
        expectedRepositoryId: fxPlain.repositoryId
      })
    ).rejects.toMatchObject({ name: 'BackupRestoreError', code: 'repository_mismatch' })

    const mismatchRestoreProfile = join(rootDir, 'mismatch-restore-prof')
    await expect(
      restoreRecoveryPointToIsolatedProfile({
        backupRepoDir: fxPlain.repoDir,
        snapshotId: fxPlain.snapshotId,
        targetProfileDir: mismatchRestoreProfile,
        targetVaultDir: join(rootDir, 'mismatch-restore-vault'),
        expectedRepositoryId: fxEnc.repositoryId
      })
    ).rejects.toMatchObject({ name: 'BackupRestoreError', code: 'repository_mismatch' })
    expect(existsSync(join(mismatchRestoreProfile, 'vault-catalog.db'))).toBe(false)

    // Remote verification / listing / restore also enforce expectedRepositoryId
    const remoteTransport = new LocalFsTransport({ repositoryDir: fxEnc.repoDir })
    await expect(
      listRemoteRecoveryPoints(remoteTransport, 'google-drive://test', {
        expectedRepositoryId: fxPlain.repositoryId
      })
    ).rejects.toMatchObject({ name: 'BackupRestoreError', code: 'repository_mismatch' })
    await expect(
      verifyRemoteRecoveryPoint({
        transport: remoteTransport,
        snapshotId: fxEnc.snapshotId,
        recoverySecret: TEST_SECRET,
        expectedRepositoryId: fxPlain.repositoryId
      })
    ).rejects.toMatchObject({ name: 'BackupRestoreError', code: 'repository_mismatch' })
    await expect(
      restoreRemoteRecoveryPointToIsolatedProfile({
        transport: remoteTransport,
        snapshotId: fxEnc.snapshotId,
        recoverySecret: TEST_SECRET,
        targetProfileDir: join(rootDir, 'remote-mismatch-prof'),
        targetVaultDir: join(rootDir, 'remote-mismatch-vault'),
        expectedRepositoryId: fxPlain.repositoryId
      })
    ).rejects.toMatchObject({ name: 'BackupRestoreError', code: 'repository_mismatch' })

    // Matching expectedRepositoryId succeeds on both plain and encrypted backups
    expect(
      listRecoveryPoints(fxEnc.repoDir, { expectedRepositoryId: fxEnc.repositoryId }).repositoryId
    ).toBe(fxEnc.repositoryId)
    const okVerify = await verifyRecoveryPoint({
      backupRepoDir: fxEnc.repoDir,
      snapshotId: fxEnc.snapshotId,
      recoverySecret: TEST_SECRET,
      expectedRepositoryId: fxEnc.repositoryId
    })
    expect(okVerify.repositoryId).toBe(fxEnc.repositoryId)

    const okRestore = await restoreRecoveryPointToIsolatedProfile({
      backupRepoDir: fxEnc.repoDir,
      snapshotId: fxEnc.snapshotId,
      targetProfileDir: join(rootDir, 'ok-restore-prof'),
      targetVaultDir: join(rootDir, 'ok-restore-vault'),
      recoverySecret: TEST_SECRET,
      expectedRepositoryId: fxEnc.repositoryId
    })
    expect(okRestore.repositoryId).toBe(fxEnc.repositoryId)
    expect(sha256Hex(readFileSync(fxEnc.srcPath))).toBe(fxEnc.srcSha)
  })

  it('2D. Handles malformed repository.json and restore marker JSON safely without data loss or raw syntax crashes', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'pv-aud22-2d-'))
    cleanups.push(() => rmSync(rootDir, { recursive: true, force: true }))

    // Setup coordinator on isolated profile
    const userDataDir = join(rootDir, 'user')
    const sourceDir = join(rootDir, 'src')
    mkdirSync(userDataDir, { recursive: true })
    mkdirSync(sourceDir, { recursive: true })
    const catalog = CatalogDatabase.open({ catalogPath: join(userDataDir, 'vault-catalog.db') })
    const coord = new BackupCoordinator({
      catalog,
      userDataDir,
      appVersion: '0.1.0-aud22-2d',
      kdfParams: TEST_KDF
    })
    coord.initialize()
    cleanups.push(async () => {
      await coord.shutdown().catch(() => {})
      catalog.close()
    })

    // 1. Folder containing malformed repository.json alongside existing snapshots data
    const corruptRepoDir = join(rootDir, 'corrupt-repo')
    mkdirSync(join(corruptRepoDir, BACKUP_SNAPSHOTS_DIR, 'snap-preserve'), { recursive: true })
    writeFileSync(join(corruptRepoDir, BACKUP_REPO_IDENTITY_FILE), '{ broken json !!!', 'utf8')
    writeFileSync(
      join(corruptRepoDir, BACKUP_SNAPSHOTS_DIR, 'snap-preserve', BACKUP_SNAPSHOT_MANIFEST_FILE),
      '{"keep":true}',
      'utf8'
    )

    const inspectedCorrupt = inspectLocalBackupDestination({
      destinationDir: corruptRepoDir,
      sourceRoots: [sourceDir],
      vaultRoots: [],
      userDataDir
    })
    expect(inspectedCorrupt.status).toBe('invalid_repository')

    // configureDestination rejects malformed repository.json cleanly with BackupContainmentError (no raw SyntaxError)
    let configErr: unknown = null
    try {
      coord.configureDestination({
        name: 'Damaged Repo',
        kind: 'local_fs',
        targetPath: corruptRepoDir,
        encryptionMode: 'aes-256-gcm-v1'
      })
    } catch (err) {
      configErr = err
    }
    expect(configErr).toBeInstanceOf(BackupContainmentError)
    expect((configErr as Error).message).not.toMatch(
      /SyntaxError|Expected property name|JSON\.parse/i
    )
    // Existing snapshot files were NOT deleted or overwritten
    expect(
      readFileSync(
        join(corruptRepoDir, BACKUP_SNAPSHOTS_DIR, 'snap-preserve', BACKUP_SNAPSHOT_MANIFEST_FILE),
        'utf8'
      )
    ).toBe('{"keep":true}')

    // listRecoveryPoints rejects malformed repository.json with typed repository_invalid instead of silent fallback
    let listErr: unknown = null
    try {
      listRecoveryPoints(corruptRepoDir)
    } catch (err) {
      listErr = err
    }
    expect(listErr).toBeInstanceOf(BackupRestoreError)
    expect((listErr as BackupRestoreError).code).toBe('repository_invalid')
    expect((listErr as Error).message).not.toMatch(/SyntaxError|Expected property name/i)

    // 2. cleanupInterruptedRestoreTarget with malformed JSON in .pv-restore-complete.json throws typed restore_cleanup_refused
    const restoreProf = join(rootDir, 'restore-prof')
    mkdirSync(restoreProf, { recursive: true })
    const restoreJobId = randomUUID()
    writeFileSync(
      join(restoreProf, RESTORE_IN_PROGRESS_FILE),
      JSON.stringify({
        formatVersion: 1,
        schema: 'pv_restore_in_progress_v1',
        restoreJobId,
        repositoryId: randomUUID(),
        snapshotId: 'snap-1',
        targetProfileDir: restoreProf,
        targetVaultDir: null,
        startedAtMs: 1000
      }),
      'utf8'
    )
    writeFileSync(join(restoreProf, RESTORE_COMPLETE_FILE), '{ corrupt complete json', 'utf8')
    writeFileSync(join(restoreProf, 'vault-catalog.db'), 'preserve-db-bytes', 'utf8')

    let cleanupErr: unknown = null
    try {
      cleanupInterruptedRestoreTarget({
        targetProfileDir: restoreProf,
        targetVaultDir: null,
        expectedRestoreJobId: restoreJobId
      })
    } catch (err) {
      cleanupErr = err
    }
    expect(cleanupErr).toBeInstanceOf(BackupRestoreError)
    expect((cleanupErr as BackupRestoreError).code).toBe('restore_cleanup_refused')
    expect((cleanupErr as Error).message).not.toMatch(/SyntaxError|Expected property name/i)
    expect(readFileSync(join(restoreProf, 'vault-catalog.db'), 'utf8')).toBe('preserve-db-bytes')
    expect(statSync(join(corruptRepoDir, BACKUP_REPO_IDENTITY_FILE)).isFile()).toBe(true)
  })

  it(
    '2E. Rejects dangling/broken ancestor & leaf symlinks, write/claim transport symlinks, object/repository symlinks, and foreign reconciliation/IPC mismatch',
    async () => {
      const rootDir = mkdtempSync(join(tmpdir(), 'pv-aud22-2e-'))
      cleanups.push(() => rmSync(rootDir, { recursive: true, force: true }))

      const fxA = await buildRepoFixture({
        rootDir,
        label: 'primary',
        encryptionMode: 'aes-256-gcm-v1',
        snapshotId: 'snap-primary-ok'
      })
      const fxForeign = await buildRepoFixture({
        rootDir,
        label: 'foreign',
        encryptionMode: 'aes-256-gcm-v1',
        snapshotId: 'snap-foreign-on-disk'
      })

      // 1. Dangling (broken) symlink at leaf AND ancestor must fail containment immediately
      const missingTarget = join(rootDir, 'does-not-exist-target')
      const danglingLeaf = join(rootDir, 'dangling-leaf-repo')
      symlinkSync(missingTarget, danglingLeaf, process.platform === 'win32' ? 'junction' : 'dir')
      const nestedUnderDanglingAncestor = join(danglingLeaf, 'nested-repo')

      expect(() => resolveValidatedLocalBackupRepoDir(danglingLeaf)).toThrow(BackupContainmentError)
      expect(() => resolveValidatedLocalBackupRepoDir(nestedUnderDanglingAncestor)).toThrow(
        BackupContainmentError
      )
      expect(() =>
        validateBackupDestinationPath({
          destinationDir: nestedUnderDanglingAncestor,
          sourceRoots: [fxA.sourceDir],
          vaultRoots: [fxA.vaultDir],
          userDataDir: fxA.userDataDir,
          allowUnavailableDestination: true
        })
      ).toThrow(BackupContainmentError)
      expect(() => listRecoveryPoints(nestedUnderDanglingAncestor)).toThrow(BackupContainmentError)

      // 2. LocalFsTransport write / claim / remove-in-progress reject junction targets inside snapshots/ and objects/
      const victimDir = join(rootDir, 'external-victim')
      mkdirSync(victimDir, { recursive: true })
      writeFileSync(join(victimDir, BACKUP_SNAPSHOT_IN_PROGRESS_FILE), 'do-not-delete', 'utf8')
      const injectedSnap = join(fxA.repoDir, BACKUP_SNAPSHOTS_DIR, 'snap-injected-write')
      symlinkSync(victimDir, injectedSnap, process.platform === 'win32' ? 'junction' : 'dir')

      const transport = new LocalFsTransport({ repositoryDir: fxA.repoDir })
      await expect(
        transport.claimOrResumeSnapshotInProgress('snap-injected-write', {
          formatVersion: 1,
          schema: 'pv_backup_in_progress_v1',
          jobId: 'job-x',
          snapshotId: 'snap-injected-write',
          repositoryId: fxA.repositoryId,
          startedAtMs: 1000
        })
      ).rejects.toThrow(BackupContainmentError)
      await expect(transport.removeSnapshotInProgress('snap-injected-write')).rejects.toThrow(
        BackupContainmentError
      )
      expect(readFileSync(join(victimDir, BACKUP_SNAPSHOT_IN_PROGRESS_FILE), 'utf8')).toBe(
        'do-not-delete'
      )
      await expect(
        transport.writeSnapshotManifest('snap-injected-write', Buffer.from('{}'), 'job-x')
      ).rejects.toThrow(BackupContainmentError)
      await expect(
        transport.writeObjectAtomic('f'.repeat(64), Buffer.from('abc'), 'job-x')
      ).resolves.toBeUndefined()
      // Object bucket junction rejected cleanly
      const linkedBucket = join(fxA.repoDir, BACKUP_OBJECTS_DIR, 'aa')
      const victimBucket = join(rootDir, 'victim-bucket')
      mkdirSync(victimBucket, { recursive: true })
      symlinkSync(victimBucket, linkedBucket, process.platform === 'win32' ? 'junction' : 'dir')
      await expect(
        transport.writeObjectAtomic('aa' + '0'.repeat(62), Buffer.from('xyz'), 'job-x')
      ).rejects.toThrow(BackupContainmentError)

      // 3. Coordinator crash reconciliation refuses foreign snapshot identity even if complete.json exists on disk
      const cat = CatalogDatabase.open({ catalogPath: join(fxA.userDataDir, 'vault-catalog.db') })
      const coord = new BackupCoordinator({
        catalog: cat,
        userDataDir: fxA.userDataDir,
        appVersion: '0.1.0-aud22',
        kdfParams: TEST_KDF
      })
      coord.initialize()
      cleanups.push(async () => {
        await coord.shutdown().catch(() => {})
        cat.close()
      })
      const destA = coord.listDestinations()[0]!
      const repo = cat.getBackupRepository()
      const foreignJob = repo.createJob({
        id: randomUUID(),
        destinationId: destA.id,
        snapshotId: fxForeign.snapshotId,
        repositoryId: fxA.repositoryId,
        status: 'interrupted',
        stagingDir: null,
        startedAtMs: Date.now()
      })
      // Point destA temporarily or test IPC auto-enforcement against foreign repo path
      const handlers = new Map<string, (...args: unknown[]) => Promise<unknown> | unknown>()
      registerBackupIpcHandlers({
        handle: (ch, fn) => {
          handlers.set(ch, fn)
        },
        backupCoordinator: coord,
        catalog: cat,
        userDataDir: fxA.userDataDir
      })
      const listHandler = handlers.get('backup:list-recovery-points')!
      const verifyHandler = handlers.get('backup:verify-recovery-point')!
      const restoreHandler = handlers.get('backup:restore-recovery-point')!

      // Calling IPC on destA's registered path auto-enforces destA.repositoryId and succeeds
      await expect(listHandler({ backupRepoDir: fxA.repoDir })).resolves.toMatchObject({
        repositoryId: fxA.repositoryId
      })
      // Passing mismatched expectedRepositoryId over IPC fails cleanly
      await expect(
        listHandler({ backupRepoDir: fxA.repoDir, expectedRepositoryId: fxForeign.repositoryId })
      ).rejects.toMatchObject({
        code: 'repository_mismatch'
      })
      await expect(
        verifyHandler({
          backupRepoDir: fxA.repoDir,
          snapshotId: fxA.snapshotId,
          expectedRepositoryId: fxForeign.repositoryId,
          recoverySecret: TEST_SECRET
        })
      ).rejects.toMatchObject({ code: 'repository_mismatch' })
      await expect(
        restoreHandler({
          backupRepoDir: fxA.repoDir,
          snapshotId: fxA.snapshotId,
          targetProfileDir: join(rootDir, 'ipc-mismatch-prof'),
          targetVaultDir: join(rootDir, 'ipc-mismatch-vault'),
          expectedRepositoryId: fxForeign.repositoryId,
          recoverySecret: TEST_SECRET
        })
      ).rejects.toMatchObject({ code: 'repository_mismatch' })
      // Unconfigured folder ("restore from another backup folder") works when no explicit mismatch is sent
      await expect(listHandler({ backupRepoDir: fxForeign.repoDir })).resolves.toMatchObject({
        repositoryId: fxForeign.repositoryId
      })

      // Place a complete foreign snapshot with matching snapshotId inside fxA's snapshots/ dir;
      // Coordinator resume MUST refuse foreign repositoryId adoption, abandon old job, and run a replacement
      const colocatedForeignSnapDir = join(fxA.repoDir, BACKUP_SNAPSHOTS_DIR, fxForeign.snapshotId)
      mkdirSync(colocatedForeignSnapDir, { recursive: true })
      copyFileSync(
        join(
          fxForeign.repoDir,
          BACKUP_SNAPSHOTS_DIR,
          fxForeign.snapshotId,
          BACKUP_SNAPSHOT_COMPLETE_FILE
        ),
        join(colocatedForeignSnapDir, BACKUP_SNAPSHOT_COMPLETE_FILE)
      )
      const resumed = await coord.resumeBackup(foreignJob.id, { recoverySecret: TEST_SECRET })
      const completed = await coord.waitForCompletion()
      expect(completed?.status).toBe('completed')
      expect(resumed.snapshotId).not.toBe(fxForeign.snapshotId)
      expect(cat.getBackupRepository().getJob(foreignJob.id)?.status).toBe('abandoned')
      expect(sha256Hex(readFileSync(fxA.srcPath))).toBe(fxA.srcSha)
      expect(sha256Hex(readFileSync(fxForeign.srcPath))).toBe(fxForeign.srcSha)
    },
    AUD22_HEAVY_TEST_TIMEOUT_MS
  )
})
