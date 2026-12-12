// @vitest-environment node
/**
 * AUD-02 Regression Tests: Backup Coordinator Concurrency, Ownership & Cancellation Races
 *
 * Uses deterministic deferred promises / barriers (zero timing assumptions) and verifies both
 * SQLite database state and actual transfer launch counts across all required race scenarios.
 */

import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AnnotationJournal } from '../../src/main/services/annotations/journal'
import { BackupCoordinator } from '../../src/main/services/backup/coordinator'
import type {
  BackupDestinationRecord,
  BackupJobRecord
} from '../../src/main/services/catalog/backup-repository'
import { CatalogDatabase } from '../../src/main/services/catalog/database'
import { initializeVault } from '../../src/main/services/vault/identity'
import { writeVaultManifest } from '../../src/main/services/vault/manifest'
import type { VaultManifest } from '../../src/main/services/vault/types'

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex')
}

interface Deferred<T = void> {
  promise: Promise<T>
  resolve: (value: T | PromiseLike<T>) => void
  reject: (reason?: unknown) => void
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

interface ConcurrencyFixture {
  rootDir: string
  userDataDir: string
  catalogPath: string
  annotationsDir: string
  sourceDir: string
  vaultDir: string
  backupDirA: string
  backupDirB: string
  catalog: CatalogDatabase
  journal: AnnotationJournal
}

async function createConcurrencyFixture(): Promise<ConcurrencyFixture> {
  const rootDir = mkdtempSync(join(tmpdir(), 'pv-aud02-'))
  const userDataDir = join(rootDir, 'userData')
  const catalogPath = join(userDataDir, 'vault-catalog.db')
  const annotationsDir = join(userDataDir, 'annotations')
  const sourceDir = join(rootDir, 'sources')
  const vaultDir = join(rootDir, 'vault')
  const backupDirA = join(rootDir, 'backup-a')
  const backupDirB = join(rootDir, 'backup-b')

  mkdirSync(userDataDir, { recursive: true })
  mkdirSync(sourceDir, { recursive: true })
  mkdirSync(backupDirA, { recursive: true })
  mkdirSync(backupDirB, { recursive: true })

  const fileBytes = Buffer.from('aud02-concurrency-synthetic-payload', 'utf8')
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

  const identity = initializeVault({ vaultPath: vaultDir, vaultName: 'AUD02 Vault' })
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
    backupDirA,
    backupDirB,
    catalog,
    journal
  }
}

function createBrokenInterruptedJob(
  fx: ConcurrencyFixture,
  dest: BackupDestinationRecord,
  snapshotId: string
): BackupJobRecord {
  const repo = fx.catalog.getBackupRepository()
  const jobId = randomUUID()
  const stagingDir = join(fx.userDataDir, '.backup-staging', jobId)
  // No staging-manifest.json so staging verification fails -> replacement path if not cancelled
  mkdirSync(stagingDir, { recursive: true })
  return repo.createJob({
    id: jobId,
    destinationId: dest.id,
    snapshotId,
    repositoryId: randomUUID(),
    status: 'interrupted',
    stagingDir
  })
}

async function createValidPausedJob(
  fx: ConcurrencyFixture,
  dest: BackupDestinationRecord,
  snapshotId: string
): Promise<BackupJobRecord> {
  const coord = new BackupCoordinator({
    catalog: fx.catalog,
    userDataDir: fx.userDataDir,
    appVersion: '0.1.0-test'
  })
  coord.initialize()
  await coord.startBackup(dest.id, {
    snapshotId,
    hooks: {
      onBeforeChunkWrite: () => {
        const err = new Error('Simulated disconnect') as NodeJS.ErrnoException
        err.code = 'ECONNRESET'
        throw err
      }
    }
  })
  const paused = await coord.waitForCompletion()
  await coord.shutdown()
  if (!paused || paused.status !== 'paused') {
    throw new Error(`Expected paused job, got ${paused?.status}`)
  }
  return paused
}

describe('AUD-02 — Backup Coordinator Concurrency, Ownership & Cancellation Races', () => {
  const cleanups: Array<() => void> = []

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()!()
    }
  })

  it('1. Resume vs resume: rejects second concurrent resume during reconciliation and launches at most 1 transfer', async () => {
    const fx = await createConcurrencyFixture()
    cleanups.push(() => {
      try {
        fx.catalog.close()
      } catch {
        // ignore
      }
      rmSync(fx.rootDir, { recursive: true, force: true })
    })

    const reconcileEntered = createDeferred<void>()
    const releaseReconcile = createDeferred<void>()
    let transferLaunches = 0

    // Google Drive destination triggers async fetchFn inside tryReconcileCompletedBackupOnDisk
    const coord = new BackupCoordinator({
      catalog: fx.catalog,
      userDataDir: fx.userDataDir,
      appVersion: '0.1.0-test',
      recoverySecret: 'test-secret-aud02',
      kdfParams: { N: 1024, r: 8, p: 1, keyLenBytes: 32 },
      googleDrive: {
        rootFolderId: 'drive-root-1',
        getAccessToken: () => 'token',
        fetchFn: async () => {
          reconcileEntered.resolve()
          await releaseReconcile.promise
          return new Response(JSON.stringify({ files: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          })
        }
      }
    })
    coord.initialize()
    const dest = coord.configureDestination({
      name: 'Drive Dest',
      kind: 'google_drive',
      targetPath: 'drive-root-1',
      encryptionMode: 'aes-256-gcm-v1'
    })
    const job = createBrokenInterruptedJob(fx, dest, 'snap-resume-vs-resume')

    const p1 = coord.resumeBackup(job.id, {
      hooks: {
        onAfterSnapshotCapture: () => {
          transferLaunches += 1
        }
      }
    })
    await reconcileEntered.promise

    const p2 = coord.resumeBackup(job.id, {
      hooks: {
        onAfterSnapshotCapture: () => {
          transferLaunches += 1
        }
      }
    })

    await expect(p2).rejects.toThrow(/already active or starting/i)
    releaseReconcile.resolve()

    const r1 = await p1
    await coord.waitForCompletion()
    expect(r1.abandonedFromJobId).toBe(job.id)
    expect(transferLaunches).toBe(1)
    expect(coord.hasActiveJob()).toBe(false)
    await coord.shutdown()
  })

  it('2 & 3. Start vs resume and start vs start: enforces exclusive coordinator ownership with zero duplicate launches', async () => {
    const fx = await createConcurrencyFixture()
    cleanups.push(() => {
      try {
        fx.catalog.close()
      } catch {
        // ignore
      }
      rmSync(fx.rootDir, { recursive: true, force: true })
    })

    const reconcileEntered = createDeferred<void>()
    const releaseReconcile = createDeferred<void>()
    let transferLaunches = 0

    const coord = new BackupCoordinator({
      catalog: fx.catalog,
      userDataDir: fx.userDataDir,
      appVersion: '0.1.0-test',
      recoverySecret: 'test-secret-aud02',
      kdfParams: { N: 1024, r: 8, p: 1, keyLenBytes: 32 },
      googleDrive: {
        rootFolderId: 'drive-root-2',
        getAccessToken: () => 'token',
        fetchFn: async () => {
          reconcileEntered.resolve()
          await releaseReconcile.promise
          return new Response(JSON.stringify({ files: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          })
        }
      }
    })
    coord.initialize()
    const driveDest = coord.configureDestination({
      name: 'Drive Dest',
      kind: 'google_drive',
      targetPath: 'drive-root-2',
      encryptionMode: 'aes-256-gcm-v1'
    })
    const localDest = coord.configureDestination({
      name: 'Local Dest',
      kind: 'local_fs',
      targetPath: fx.backupDirA
    })
    const job = createBrokenInterruptedJob(fx, driveDest, 'snap-start-vs-resume')

    // Start vs resume while resume is inside reconciliation
    const resumeP = coord.resumeBackup(job.id, {
      hooks: {
        onAfterSnapshotCapture: () => {
          transferLaunches += 1
        }
      }
    })
    await reconcileEntered.promise

    await expect(
      coord.startBackup(localDest.id, {
        hooks: {
          onAfterSnapshotCapture: () => {
            transferLaunches += 1
          }
        }
      })
    ).rejects.toThrow(/already active or starting/i)

    releaseReconcile.resolve()
    await resumeP
    await coord.waitForCompletion()
    expect(transferLaunches).toBe(1)

    // Start vs start while first local transfer is paused on capture barrier
    const transferEntered = createDeferred<void>()
    const releaseTransfer = createDeferred<void>()
    let startLaunches = 0

    const start1 = await coord.startBackup(localDest.id, {
      snapshotId: 'snap-start-1',
      hooks: {
        onAfterSnapshotCapture: async () => {
          startLaunches += 1
          transferEntered.resolve()
          await releaseTransfer.promise
        }
      }
    })
    await transferEntered.promise

    await expect(
      coord.startBackup(localDest.id, {
        snapshotId: 'snap-start-2',
        hooks: {
          onAfterSnapshotCapture: () => {
            startLaunches += 1
          }
        }
      })
    ).rejects.toThrow(/already active or starting/i)

    releaseTransfer.resolve()
    const done1 = await coord.waitForCompletion()
    expect(done1?.id).toBe(start1.id)
    expect(done1?.status).toBe('completed')
    expect(startLaunches).toBe(1)
    await coord.shutdown()
  })

  it('4. Cancel during reconciliation: prevents replacement job creation, preserves cancelled status, cleans staging, and releases ownership', async () => {
    const fx = await createConcurrencyFixture()
    cleanups.push(() => {
      try {
        fx.catalog.close()
      } catch {
        // ignore
      }
      rmSync(fx.rootDir, { recursive: true, force: true })
    })

    const reconcileEntered = createDeferred<void>()
    const releaseReconcile = createDeferred<void>()
    let transferLaunches = 0

    const coord = new BackupCoordinator({
      catalog: fx.catalog,
      userDataDir: fx.userDataDir,
      appVersion: '0.1.0-test',
      recoverySecret: 'test-secret-aud02',
      kdfParams: { N: 1024, r: 8, p: 1, keyLenBytes: 32 },
      googleDrive: {
        rootFolderId: 'drive-root-4',
        getAccessToken: () => 'token',
        fetchFn: async () => {
          reconcileEntered.resolve()
          await releaseReconcile.promise
          return new Response(JSON.stringify({ files: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          })
        }
      }
    })
    coord.initialize()
    const dest = coord.configureDestination({
      name: 'Drive Dest',
      kind: 'google_drive',
      targetPath: 'drive-root-4',
      encryptionMode: 'aes-256-gcm-v1'
    })
    const job = createBrokenInterruptedJob(fx, dest, 'snap-cancel-reconcile')

    const resumeP = coord.resumeBackup(job.id, {
      hooks: {
        onAfterSnapshotCapture: () => {
          transferLaunches += 1
        }
      }
    })
    await reconcileEntered.promise

    expect(coord.cancelBackup(job.id)).toBe(true)
    releaseReconcile.resolve()

    const result = await resumeP
    await coord.waitForCompletion()

    const persisted = coord.getJob(job.id)
    expect(persisted?.status).toBe('cancelled')
    expect(result.status).toBe('cancelled')
    expect(coord.listJobs({ destinationId: dest.id }).total).toBe(1)
    expect(transferLaunches).toBe(0)
    expect(existsSync(join(fx.userDataDir, '.backup-staging', job.id))).toBe(false)
    expect(coord.hasActiveJob()).toBe(false)
    await coord.shutdown()
  })

  it('5 & 6. Cancel during staging verification and right before replacement job creation: never abandons cancelled job or launches replacement', async () => {
    const fx = await createConcurrencyFixture()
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
      name: 'Local Dest',
      kind: 'local_fs',
      targetPath: fx.backupDirA
    })

    // Scenario 5: Cancel while paused inside staging verification
    const pausedJob = await createValidPausedJob(fx, dest, 'snap-cancel-staging-verify')
    const verifyEntered = createDeferred<void>()
    const releaseVerify = createDeferred<void>()
    let launches5 = 0

    const resume5 = coord.resumeBackup(pausedJob.id, {
      hooks: {
        onAfterSnapshotCapture: () => {
          launches5 += 1
        },
        onBeforeChunkWrite: () => {
          launches5 += 1
        }
      },
      coordinatorHooks: {
        onBeforeStagingVerify: async () => {
          verifyEntered.resolve()
          await releaseVerify.promise
        }
      }
    } as Parameters<BackupCoordinator['resumeBackup']>[1])
    await verifyEntered.promise

    expect(coord.cancelBackup(pausedJob.id)).toBe(true)
    releaseVerify.resolve()
    const res5 = await resume5
    await coord.waitForCompletion()

    expect(res5.status).toBe('cancelled')
    expect(coord.getJob(pausedJob.id)?.status).toBe('cancelled')
    expect(
      coord
        .listJobs({ destinationId: dest.id })
        .items.filter((j) => j.abandonedFromJobId === pausedJob.id)
    ).toHaveLength(0)
    expect(launches5).toBe(0)
    expect(existsSync(join(fx.userDataDir, '.backup-staging', pausedJob.id))).toBe(false)

    // Scenario 6: Staging is corrupt -> cancel right before replacement job creation
    const pausedJob6 = await createValidPausedJob(fx, dest, 'snap-cancel-before-replace')
    unlinkSync(join(fx.userDataDir, '.backup-staging', pausedJob6.id, 'vault-catalog.sqlite'))

    const beforeAbandonEntered = createDeferred<void>()
    const releaseBeforeAbandon = createDeferred<void>()
    let launches6 = 0

    const resume6 = coord.resumeBackup(pausedJob6.id, {
      hooks: {
        onAfterSnapshotCapture: () => {
          launches6 += 1
        }
      },
      coordinatorHooks: {
        onBeforeAbandonment: async () => {
          beforeAbandonEntered.resolve()
          await releaseBeforeAbandon.promise
        }
      }
    } as Parameters<BackupCoordinator['resumeBackup']>[1])
    await beforeAbandonEntered.promise

    expect(coord.cancelBackup(pausedJob6.id)).toBe(true)
    releaseBeforeAbandon.resolve()
    const res6 = await resume6
    await coord.waitForCompletion()

    expect(res6.status).toBe('cancelled')
    expect(coord.getJob(pausedJob6.id)?.status).toBe('cancelled')
    expect(
      coord
        .listJobs({ destinationId: dest.id })
        .items.filter((j) => j.abandonedFromJobId === pausedJob6.id)
    ).toHaveLength(0)
    expect(launches6).toBe(0)
    expect(coord.hasActiveJob()).toBe(false)
    await coord.shutdown()
  })

  it('7. Shutdown during resume: drains preparation cleanly, preserves resumable job & staging, launches 0 transfers, and blocks future starts', async () => {
    const fx = await createConcurrencyFixture()
    cleanups.push(() => {
      try {
        fx.catalog.close()
      } catch {
        // ignore
      }
      rmSync(fx.rootDir, { recursive: true, force: true })
    })

    const reconcileEntered = createDeferred<void>()
    const releaseReconcile = createDeferred<void>()
    let launches = 0

    const coord = new BackupCoordinator({
      catalog: fx.catalog,
      userDataDir: fx.userDataDir,
      appVersion: '0.1.0-test',
      recoverySecret: 'test-secret-aud02',
      kdfParams: { N: 1024, r: 8, p: 1, keyLenBytes: 32 },
      googleDrive: {
        rootFolderId: 'drive-root-7',
        getAccessToken: () => 'token',
        fetchFn: async () => {
          reconcileEntered.resolve()
          await releaseReconcile.promise
          return new Response(JSON.stringify({ files: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          })
        }
      }
    })
    coord.initialize()
    const dest = coord.configureDestination({
      name: 'Drive Dest',
      kind: 'google_drive',
      targetPath: 'drive-root-7',
      encryptionMode: 'aes-256-gcm-v1'
    })
    const job = createBrokenInterruptedJob(fx, dest, 'snap-shutdown-resume')

    const resumeP = coord.resumeBackup(job.id, {
      hooks: {
        onAfterSnapshotCapture: () => {
          launches += 1
        }
      }
    })
    await reconcileEntered.promise

    let shutdownCompleted = false
    const shutdownP = coord.shutdown().then(() => {
      shutdownCompleted = true
    })
    await Promise.resolve()
    expect(shutdownCompleted).toBe(false)

    releaseReconcile.resolve()
    await shutdownP
    await resumeP.catch(() => {})

    expect(shutdownCompleted).toBe(true)
    expect(launches).toBe(0)
    expect(coord.getJob(job.id)?.status).toBe('interrupted')
    expect(existsSync(join(fx.userDataDir, '.backup-staging', job.id))).toBe(true)
    expect(coord.listJobs({ destinationId: dest.id }).total).toBe(1)
    await expect(coord.startBackup(dest.id)).rejects.toThrow(/shut down/i)
    await expect(coord.resumeBackup(job.id)).rejects.toThrow(/shut down/i)
  })

  it('8. Update preparation during resume: waitForActiveJobToFinish drains preparation, aborts replacement launch, preserves job, and allows retry after clearing flag', async () => {
    const fx = await createConcurrencyFixture()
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
      name: 'Local Dest',
      kind: 'local_fs',
      targetPath: fx.backupDirA
    })

    const pausedJob = await createValidPausedJob(fx, dest, 'snap-update-prep')
    const verifyEntered = createDeferred<void>()
    const releaseVerify = createDeferred<void>()
    let launches = 0

    const resumeP = coord.resumeBackup(pausedJob.id, {
      hooks: {
        onBeforeChunkWrite: () => {
          launches += 1
        }
      },
      coordinatorHooks: {
        onBeforeStagingVerify: async () => {
          verifyEntered.resolve()
          await releaseVerify.promise
        }
      }
    } as Parameters<BackupCoordinator['resumeBackup']>[1])
    await verifyEntered.promise

    expect(coord.isRunningJob()).toBe(true)
    coord.setUpdateInstallPending(true)
    let drainResolved = false
    const drainP = coord.waitForActiveJobToFinish().then(() => {
      drainResolved = true
    })
    await Promise.resolve()
    expect(drainResolved).toBe(false)

    releaseVerify.resolve()
    await drainP
    await expect(resumeP).rejects.toThrow(/update is installing/i)
    expect(drainResolved).toBe(true)
    expect(launches).toBe(0)
    expect(coord.getJob(pausedJob.id)?.status).toBe('paused')
    expect(
      existsSync(join(fx.userDataDir, '.backup-staging', pausedJob.id, 'staging-manifest.json'))
    ).toBe(true)

    // Retry succeeds once updateInstallPending is cleared
    coord.setUpdateInstallPending(false)
    await coord.resumeBackup(pausedJob.id)
    const completed = await coord.waitForCompletion()
    expect(completed?.status).toBe('completed')
    expect(completed?.id).toBe(pausedJob.id)
    await coord.shutdown()
  })

  it('9, 10, 11 & 12. Failed preparation retry, repeated cancel/resume, late obsolete completion, and competing destinations', async () => {
    const fx = await createConcurrencyFixture()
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
    const destA = coord.configureDestination({
      name: 'Dest A',
      kind: 'local_fs',
      targetPath: fx.backupDirA
    })
    const destB = coord.configureDestination({
      name: 'Dest B',
      kind: 'local_fs',
      targetPath: fx.backupDirB
    })

    // 9. Failed preparation releases ownership cleanly and retry succeeds
    const paused9 = await createValidPausedJob(fx, destA, 'snap-failed-prep')
    await expect(
      coord.resumeBackup(paused9.id, {
        coordinatorHooks: {
          onBeforeStagingVerify: () => {
            throw new Error('Injected preparation error')
          }
        }
      } as Parameters<BackupCoordinator['resumeBackup']>[1])
    ).rejects.toThrow(/Injected preparation error/)
    expect(coord.hasActiveJob()).toBe(false)
    expect(coord.isRunningJob()).toBe(false)

    // 10. Repeated cancellation & pause & resume on cancelled job
    const transferEntered = createDeferred<void>()
    const releaseTransfer = createDeferred<void>()
    let destBLaunches = 0

    // Hold coordinator ownership with paused9 resume while testing competing destination B & repeated cancel
    await coord.resumeBackup(paused9.id, {
      hooks: {
        onBeforeChunkWrite: async () => {
          transferEntered.resolve()
          await releaseTransfer.promise
        }
      }
    })
    await transferEntered.promise

    // 12. Different destination B competing for coordinator ownership
    await expect(
      coord.startBackup(destB.id, {
        hooks: {
          onAfterSnapshotCapture: () => {
            destBLaunches += 1
          }
        }
      })
    ).rejects.toThrow(/already active or starting/i)
    expect(destBLaunches).toBe(0)

    // First cancel accepted; second cancel and subsequent pause rejected; late release does not overwrite cancelled
    expect(coord.cancelBackup(paused9.id)).toBe(true)
    expect(coord.cancelBackup(paused9.id)).toBe(false)
    expect(coord.pauseBackup(paused9.id)).toBe(false)

    releaseTransfer.resolve()
    const terminal = await coord.waitForCompletion()
    expect(terminal?.status).toBe('cancelled')
    expect(coord.getJob(paused9.id)?.status).toBe('cancelled')

    // 11. Late obsolete completion & repository terminal-state immutability guard
    const repo = fx.catalog.getBackupRepository()
    expect(() => repo.updateJobState(paused9.id, { status: 'abandoned' })).toThrow(
      /terminal status "cancelled"/i
    )
    expect(() =>
      repo.completeJobAndUpdateDestinationAtomically({
        jobId: paused9.id,
        destinationId: destA.id,
        repositoryId: randomUUID(),
        snapshotId: paused9.snapshotId,
        verificationScope: 'full_readback',
        totalObjectCount: 1,
        totalLogicalBytes: 1,
        totalStoredBytes: 1,
        manifestSha256: 'a'.repeat(64),
        completedAtMs: Date.now()
      })
    ).toThrow(/terminal status "cancelled"/i)

    // Resume on cancelled job fails with zero launches
    await expect(coord.resumeBackup(paused9.id)).rejects.toThrow(
      /cannot be resumed from status "cancelled"/i
    )

    // Now Destination B succeeds cleanly
    const jobB = await coord.startBackup(destB.id, {
      snapshotId: 'snap-dest-b-ok',
      hooks: {
        onAfterSnapshotCapture: () => {
          destBLaunches += 1
        }
      }
    })
    const doneB = await coord.waitForCompletion()
    expect(doneB?.id).toBe(jobB.id)
    expect(doneB?.status).toBe('completed')
    expect(destBLaunches).toBe(1)

    await coord.shutdown()
  })

  it('13. Update-install pending or throw in onBeforeLaunchTransfer never strands a job in capturing/running', async () => {
    const fx = await createConcurrencyFixture()
    const coord = new BackupCoordinator({
      catalog: fx.catalog,
      userDataDir: fx.userDataDir,
      appVersion: '0.1.0-test'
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

    const dest = coord.configureDestination({
      name: 'Launch Boundary Dest',
      kind: 'local_fs',
      targetPath: fx.backupDirA,
      encryptionMode: 'none'
    })

    // 13a. setUpdateInstallPending(true) during startBackup's onBeforeLaunchTransfer
    await expect(
      coord.startBackup(dest.id, {
        snapshotId: 'snap-update-start-race',
        coordinatorHooks: {
          onBeforeLaunchTransfer: () => {
            coord.setUpdateInstallPending(true)
          }
        }
      })
    ).rejects.toThrow(/update is installing/i)

    const jobsAfterStart = fx.catalog.getBackupRepository().listJobs({ destinationId: dest.id })
    expect(jobsAfterStart.items).toHaveLength(1)
    expect(jobsAfterStart.items[0]!.status).toBe('interrupted')
    coord.setUpdateInstallPending(false)

    // 13b. setUpdateInstallPending(true) during replacement job onBeforeLaunchTransfer -> replacement must become interrupted (never stranded in capturing)
    await expect(
      coord.resumeBackup(jobsAfterStart.items[0]!.id, {
        coordinatorHooks: {
          onBeforeLaunchTransfer: () => {
            coord.setUpdateInstallPending(true)
          }
        }
      })
    ).rejects.toThrow(/update is installing/i)

    const jobsAfter13b = fx.catalog.getBackupRepository().listJobs({ destinationId: dest.id })
    expect(jobsAfter13b.items).toHaveLength(2)
    expect(coord.getJob(jobsAfterStart.items[0]!.id)?.status).toBe('abandoned')
    const replacementJob = jobsAfter13b.items.find((j) => j.id !== jobsAfterStart.items[0]!.id)!
    expect(replacementJob.status).toBe('interrupted')
    coord.setUpdateInstallPending(false)

    // Seed repository.json before creating a paused job so pausing before transfer leaves a valid repository dir
    await coord.startBackup(dest.id, { snapshotId: 'snap-launch-seed' })
    const seeded13 = await coord.waitForCompletion()
    expect(seeded13?.status).toBe('completed')

    // Create a paused job WITH verified staging so resumeBackup hits the 'running' transition before onBeforeLaunchTransfer
    const pauseDeferred = createDeferred()
    const stagedJob = await coord.startBackup(dest.id, {
      snapshotId: 'snap-staged-launch-race',
      hooks: {
        onAfterSnapshotCapture: async () => {
          coord.pauseBackup(stagedJob.id)
          await pauseDeferred.promise
        }
      }
    })
    pauseDeferred.resolve()
    const pausedStaged = await coord.waitForCompletion()
    expect(pausedStaged?.status).toBe('paused')

    // 13c. setUpdateInstallPending(true) after 'running' transition -> reverts to interrupted, 0 launches
    let launchCount13c = 0
    await expect(
      coord.resumeBackup(stagedJob.id, {
        coordinatorHooks: {
          onBeforeLaunchTransfer: () => {
            coord.setUpdateInstallPending(true)
          }
        },
        hooks: {
          onAfterSnapshotCapture: () => {
            launchCount13c += 1
          }
        }
      })
    ).rejects.toThrow(/update is installing/i)

    expect(launchCount13c).toBe(0)
    expect(coord.getJob(stagedJob.id)?.status).toBe('interrupted')
    coord.setUpdateInstallPending(false)

    // 13d. Unexpected throw inside onBeforeLaunchTransfer after 'running' transition -> reverts to interrupted, not abandoned
    let launchCount13d = 0
    await expect(
      coord.resumeBackup(stagedJob.id, {
        coordinatorHooks: {
          onBeforeLaunchTransfer: () => {
            throw new Error('Synthetic preparation crash before worker launch')
          }
        },
        hooks: {
          onAfterSnapshotCapture: () => {
            launchCount13d += 1
          }
        }
      })
    ).rejects.toThrow(/Synthetic preparation crash/i)

    expect(launchCount13d).toBe(0)
    expect(coord.getJob(stagedJob.id)?.status).toBe('interrupted')

    // Ownership released & staged job still completes cleanly on retry
    const completed = await coord.resumeBackup(stagedJob.id)
    const finalJob = (await coord.waitForCompletion()) ?? coord.getJob(completed.id)
    expect(finalJob?.errorMessage).toBeNull()
    expect(finalJob?.id).toBe(stagedJob.id)
    expect(finalJob?.status).toBe('completed')

    await coord.shutdown()
  })

  it('14. pauseBackup during preparation of an interrupted job transitions cleanly to paused', async () => {
    const fx = await createConcurrencyFixture()
    const coord = new BackupCoordinator({
      catalog: fx.catalog,
      userDataDir: fx.userDataDir,
      appVersion: '0.1.0-test'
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

    const dest = coord.configureDestination({
      name: 'Interrupted Pause Dest',
      kind: 'local_fs',
      targetPath: fx.backupDirA,
      encryptionMode: 'none'
    })

    // Seed repository.json first so pausing before transfer does not leave a non-empty repo without repository.json
    await coord.startBackup(dest.id, { snapshotId: 'snap-int-pause-seed' })
    const seeded = await coord.waitForCompletion()
    expect(seeded?.status).toBe('completed')

    const pauseCapture = createDeferred()
    const first = await coord.startBackup(dest.id, {
      snapshotId: 'snap-int-pause',
      hooks: {
        onAfterSnapshotCapture: async () => {
          coord.pauseBackup(first.id)
          await pauseCapture.promise
        }
      }
    })
    pauseCapture.resolve()
    const paused = await coord.waitForCompletion()
    expect(paused?.status).toBe('paused')

    // Force status to interrupted (simulating crash recovery)
    fx.catalog
      .getRawDb()
      .prepare("UPDATE backup_jobs SET status = 'interrupted' WHERE id = ?")
      .run(first.id)

    const reconcileStarted = createDeferred()
    const releaseReconcile = createDeferred()
    let relaunches = 0

    const resumePromise = coord.resumeBackup(first.id, {
      coordinatorHooks: {
        onBeforeReconcile: async () => {
          reconcileStarted.resolve()
          await releaseReconcile.promise
        }
      },
      hooks: {
        onAfterSnapshotCapture: () => {
          relaunches += 1
        }
      }
    })

    await reconcileStarted.promise
    expect(coord.pauseBackup(first.id)).toBe(true)
    releaseReconcile.resolve()

    const outcome = await resumePromise
    expect(outcome.status).toBe('paused')
    expect(outcome.pauseReason).toBe('user_paused')
    expect(coord.getJob(first.id)?.status).toBe('paused')
    expect(relaunches).toBe(0)

    await coord.shutdown()
  })
})
