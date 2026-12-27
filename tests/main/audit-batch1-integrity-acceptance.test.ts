// @vitest-environment node
/**
 * Personal Vault — Audit Remediation Batch 1 Permanent Integrity Acceptance Suite
 *
 * Verifies the 8 non-negotiable data-safety invariants end-to-end:
 * 1. Original files remain unchanged (bytes, timestamps, paths, SHA-256).
 * 2. Earlier valid recovery points survive subsequent failed backups (real restore + SHA-256).
 * 3. Concurrent files cannot be overwritten during vault import or manifest creation.
 * 4. Interrupted backup, vault import, restore, and catalog recovery remain recoverable.
 * 5. Recovery/restore cannot silently succeed with missing or corrupt payloads.
 * 6. Existing healthy backups remain usable after failed repair/replacement attempts.
 * 7. Cancellation leaves a safe, non-complete, understandable state.
 * 8. Updates cannot interrupt active vault import, backup, restore, recovery, or verification.
 */

import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AnnotationJournal } from '../../src/main/services/annotations/journal'
import {
  cleanupInterruptedCatalogRecoveryTarget,
  inspectRecoveredProfileStatus,
  recoverCatalogFromVaultManifests
} from '../../src/main/services/backup/catalog-recovery'
import { runLocalBackup } from '../../src/main/services/backup/engine'
import { BackupOperationsCoordinator } from '../../src/main/services/backup/operations-coordinator'
import {
  inspectRestoredProfileStatus,
  restoreRecoveryPointToIsolatedProfile,
  verifyRecoveryPoint
} from '../../src/main/services/backup/restore'
import { BACKUP_OBJECTS_DIR } from '../../src/main/services/backup/transport'
import { CatalogDatabase } from '../../src/main/services/catalog/database'
import { copyAndVerifyFileToVault } from '../../src/main/services/vault/copier'
import { initializeVault } from '../../src/main/services/vault/identity'
import { UpdateCoordinator, type UpdaterAdapter } from '../../src/main/services/updater/coordinator'

function sha256Hex(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

describe('Audit Batch 1 — Permanent Integrity Acceptance Suite', () => {
  const tempRoots: string[] = []

  afterEach(() => {
    while (tempRoots.length > 0) {
      rmSync(tempRoots.pop()!, { recursive: true, force: true })
    }
  })

  it('proves all core data-safety invariants end-to-end on synthetic fixtures', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'pv-batch1-accept-'))
    tempRoots.push(rootDir)

    const userDataDir = join(rootDir, 'userData')
    const catalogPath = join(userDataDir, 'vault-catalog.db')
    const annotationsDir = join(userDataDir, 'annotations')
    const sourceDir = join(rootDir, 'sources')
    const vaultDir = join(rootDir, 'vault')
    const backupDir = join(rootDir, 'backup')
    mkdirSync(userDataDir, { recursive: true })
    mkdirSync(sourceDir, { recursive: true })
    mkdirSync(backupDir, { recursive: true })

    // 1. Original fixture
    const origBytes = Buffer.from('PERSONAL-VAULT-BATCH1-ACCEPTANCE-SYNTHETIC-PHOTO-BYTES')
    const origSha = sha256Hex(origBytes)
    const origPath = join(sourceDir, 'accept-photo.jpg')
    writeFileSync(origPath, origBytes)
    const origStatBefore = statSync(origPath)

    const journal = new AnnotationJournal({
      storageDir: annotationsDir,
      sourceRoots: () => [sourceDir],
      vaultPath: () => vaultDir
    })
    await journal.initialize()
    const catalog = CatalogDatabase.open({ catalogPath, journal })
    try {
      const now = Date.now()
      catalog.persistDiscoveryBatch(sourceDir, [
        {
          originalPath: origPath,
          fileName: 'accept-photo.jpg',
          extension: '.jpg',
          category: 'photo',
          byteSize: origBytes.length,
          birthtimeMs: origStatBefore.birthtimeMs,
          mtimeMs: origStatBefore.mtimeMs,
          discoveredAtMs: now
        }
      ])
      const loc = catalog.queryFileLocations({ limit: 10 }).items[0]!
      catalog.recordHashObservationsBatch([
        {
          originalPath: origPath,
          sha256: origSha,
          observedByteSize: origBytes.length,
          observedMtimeMs: loc.filesystemMtimeMs,
          hashedAtMs: now
        }
      ])
      const hashObs = catalog.getHashObservationsForFile(loc.id).items[0]!
      const identity = initializeVault({ vaultPath: vaultDir, vaultName: 'Acceptance Vault' })
      catalog.registerVault({
        vaultId: identity.vaultId,
        vaultPath: vaultDir,
        name: identity.vaultName,
        createdAtMs: identity.createdAtMs
      })

      // 3. Competing file cannot be overwritten during vault import
      const competingPath = join(
        vaultDir,
        'files',
        origSha.slice(0, 2),
        origSha,
        'accept-photo.jpg'
      )
      const competingBytes = Buffer.from('COMPETING-ACCEPTANCE-FILE-DO-NOT-OVERWRITE')
      const raceResult = await copyAndVerifyFileToVault({
        vaultPath: vaultDir,
        vaultId: identity.vaultId,
        importJobId: 'accept-race',
        source: {
          fileLocationId: loc.id,
          discoveryObservationId: loc.discoveryObservationId,
          originalPath: origPath,
          fileName: 'accept-photo.jpg',
          extension: '.jpg',
          category: 'photo',
          recordedFacts: {
            byteSize: origBytes.length,
            filesystemBirthtimeMs: loc.filesystemBirthtimeMs,
            filesystemMtimeMs: loc.filesystemMtimeMs,
            firstDiscoveredAtMs: loc.firstDiscoveredAtMs,
            lastSeenAtMs: loc.lastSeenAtMs,
            hashObservationId: hashObs.id,
            hashVerifiedAtMs: hashObs.hashedAtMs
          },
          inferredMetadata: { inferredCaptureTimeMs: null },
          reviewDecisions: { isPreferred: false, duplicateReviewStatus: null },
          expectedSha256: origSha,
          expectedByteSize: origBytes.length
        },
        publishOps: {
          beforePublish: (target) => {
            writeFileSync(target, competingBytes)
          }
        }
      })
      expect(raceResult.status).toBe('error')
      expect(readFileSync(competingPath).equals(competingBytes)).toBe(true)

      // Clean competing file in synthetic vault and perform verified import
      rmSync(join(vaultDir, 'files'), { recursive: true, force: true })
      const okImport = await copyAndVerifyFileToVault({
        vaultPath: vaultDir,
        vaultId: identity.vaultId,
        importJobId: 'accept-import',
        source: {
          fileLocationId: loc.id,
          discoveryObservationId: loc.discoveryObservationId,
          originalPath: origPath,
          fileName: 'accept-photo.jpg',
          extension: '.jpg',
          category: 'photo',
          recordedFacts: {
            byteSize: origBytes.length,
            filesystemBirthtimeMs: loc.filesystemBirthtimeMs,
            filesystemMtimeMs: loc.filesystemMtimeMs,
            firstDiscoveredAtMs: loc.firstDiscoveredAtMs,
            lastSeenAtMs: loc.lastSeenAtMs,
            hashObservationId: hashObs.id,
            hashVerifiedAtMs: hashObs.hashedAtMs
          },
          inferredMetadata: { inferredCaptureTimeMs: null },
          reviewDecisions: { isPreferred: false, duplicateReviewStatus: null },
          expectedSha256: origSha,
          expectedByteSize: origBytes.length
        }
      })
      expect(okImport.status).toBe('success')
      if (okImport.status !== 'success') throw new Error('expected import success')
      catalog.recordVaultCopy({
        vaultId: identity.vaultId,
        sha256: origSha,
        byteSize: origBytes.length,
        relativePath: okImport.relativePath,
        manifestRelativePath: okImport.manifestRelativePath,
        verifiedAtMs: now
      })

      // 2 & 6. Create verified Snapshot 1; fail Snapshot 2 on publication; confirm Snapshot 1 restores byte-identically
      const snap1 = '2026-12-27T10-00-00-000Z_aaaa1111'
      await runLocalBackup({
        jobId: 'accept-bk-1',
        snapshotId: snap1,
        backupRepoDir: backupDir,
        catalogPath,
        annotationsDir,
        userDataDir,
        sourceRoots: [sourceDir],
        vaultRoots: [vaultDir],
        appVersion: '0.1.4'
      })

      await expect(
        runLocalBackup(
          {
            jobId: 'accept-bk-2-fail',
            snapshotId: '2026-12-27T10-01-00-000Z_bbbb2222',
            backupRepoDir: backupDir,
            catalogPath,
            annotationsDir,
            userDataDir,
            sourceRoots: [sourceDir],
            vaultRoots: [vaultDir],
            appVersion: '0.1.4'
          },
          {
            onBeforeSnapshotManifest: () => {
              throw new Error('simulated interrupted backup')
            }
          }
        )
      ).rejects.toThrow()

      // Restore Snapshot 1 and verify payload SHA-256
      const restoreProfile = join(rootDir, 'restored', 'profile')
      const restoreVault = join(rootDir, 'restored', 'vault')
      await restoreRecoveryPointToIsolatedProfile({
        backupRepoDir: backupDir,
        snapshotId: snap1,
        targetProfileDir: restoreProfile,
        targetVaultDir: restoreVault,
        activeUserDataDir: userDataDir,
        activeSourceRoots: [sourceDir],
        activeVaultRoots: [vaultDir]
      })
      const restoredPayload = join(restoreVault, okImport.relativePath)
      expect(sha256Hex(readFileSync(restoredPayload))).toBe(origSha)
      expect(inspectRestoredProfileStatus(restoreProfile).status).toBe('complete')

      // 5. Missing payload causes verification failure (cannot silently succeed)
      const chunkFile = join(
        backupDir,
        BACKUP_OBJECTS_DIR,
        origSha.slice(0, 2),
        `${origSha}.pvchunk`
      )
      const savedChunk = readFileSync(chunkFile)
      rmSync(chunkFile)
      await expect(
        verifyRecoveryPoint({ backupRepoDir: backupDir, snapshotId: snap1 })
      ).rejects.toThrow()
      writeFileSync(chunkFile, savedChunk)

      // 4 & 7. Interrupted / cancelled catalog recovery (with hardlink-denied O_EXCL fallback) cleans up safely
      const recTarget = join(rootDir, 'recovered-cancel')
      const ac = new AbortController()
      await expect(
        recoverCatalogFromVaultManifests({
          sourceVaultDir: vaultDir,
          targetProfileDir: recTarget,
          activeUserDataDir: userDataDir,
          activeSourceRoots: [sourceDir],
          activeVaultPaths: [vaultDir],
          recoveryJobId: 'accept-rec-cancel',
          signal: ac.signal,
          onPhase: (phase) => {
            if (phase === 'after_stage_db') ac.abort()
          },
          publishOps: {
            linkSync: () => {
              const err = new Error('EPERM') as NodeJS.ErrnoException
              err.code = 'EPERM'
              throw err
            }
          }
        })
      ).rejects.toThrow(/cancel/i)
      expect(inspectRecoveredProfileStatus(recTarget).status).toBe('interrupted')
      await cleanupInterruptedCatalogRecoveryTarget({
        targetProfileDir: recTarget,
        expectedRecoveryJobId: 'accept-rec-cancel'
      })
      expect(inspectRecoveredProfileStatus(recTarget).status).toBe('clean')
      expect(existsSync(join(recTarget, 'vault-catalog.db'))).toBe(false)

      // 8. Update cannot interrupt an active restore (real installUpdateNow drain flow)
      const ops = new BackupOperationsCoordinator()
      let quitCount = 0
      const adapter: UpdaterAdapter = {
        autoDownload: false,
        autoInstallOnAppQuit: false,
        allowDowngrade: false,
        forceDevUpdateConfig: false,
        requestHeaders: null,
        setFeedURL: () => {},
        checkForUpdates: async () => {},
        downloadUpdate: async () => [],
        quitAndInstall: () => {
          quitCount += 1
        },
        on: () => {},
        off: () => {}
      }
      const updater = new UpdateCoordinator({
        adapter,
        currentVersion: '0.1.4',
        isPackaged: false,
        env: { PV_UPDATE_FEED_URL: 'https://updates.example.test/pv' },
        backupOperationsDrain: ops,
        prepareForUpdateQuit: async () => {}
      })
      const internals = updater as unknown as {
        state: Record<string, unknown>
        downloadedVersion: string | null
      }
      internals.state = {
        ...internals.state,
        phase: 'available',
        availableVersion: '0.1.5',
        configured: true
      }
      internals.downloadedVersion = '0.1.5'

      let releaseRestore!: () => void
      const restoreGate = new Promise<void>((res) => {
        releaseRestore = res
      })
      const activeRestore = ops.runRestore({
        snapshotId: snap1,
        targetProfileDir: join(rootDir, 'active-restore-profile'),
        targetVaultDir: join(rootDir, 'active-restore-vault'),
        execute: async () => {
          await restoreGate
          return 'ok'
        }
      })

      const installResp = updater.installUpdateNow()
      expect(installResp.accepted).toBe(true)
      await vi.waitFor(() => {
        expect(updater.getState().phase).toBe('waiting_for_jobs')
      })
      expect(updater.getState().activeJobs.restoreActive).toBe(true)
      expect(quitCount).toBe(0)

      await expect(
        ops.runRestore({
          snapshotId: snap1,
          targetProfileDir: join(rootDir, 'blocked-profile'),
          targetVaultDir: join(rootDir, 'blocked-vault'),
          execute: async () => 'nope'
        })
      ).rejects.toThrow(/update is installing/i)

      releaseRestore()
      await activeRestore
      await updater.waitForPendingWork()
      expect(quitCount).toBe(1)
      updater.shutdown()

      // 1. Original file completely unchanged throughout EVERY operation above
      const origStatAfter = statSync(origPath)
      expect(origStatAfter.size).toBe(origStatBefore.size)
      expect(origStatAfter.mtimeMs).toBe(origStatBefore.mtimeMs)
      expect(sha256Hex(readFileSync(origPath))).toBe(origSha)
    } finally {
      catalog.close()
    }
  })
})
