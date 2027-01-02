// @vitest-environment node
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { CatalogDatabase } from '../../src/main/services/catalog'
import { initializeVault } from '../../src/main/services/vault/identity'
import { VaultImportCoordinator } from '../../src/main/services/vault'
import { BackupCoordinator } from '../../src/main/services/backup/coordinator'
import { restoreRecoveryPointToIsolatedProfile } from '../../src/main/services/backup/restore'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('backup storage growth controls', () => {
  it('prunes terminal backup_job_units, expired bandwidth rows, terminal Drive states, and excess terminal jobs while preserving non-terminal jobs/units and last_verified_snapshot_id', () => {
    const root = makeTempDir('pv-bkp-prune-')
    const dbPath = join(root, 'vault-catalog.db')
    const catalog = CatalogDatabase.open({ catalogPath: dbPath })
    try {
      const repo = catalog.getBackupRepository()
      const now = 1_750_000_000_000
      const dest = repo.createDestination({
        name: 'Prune Test USB',
        kind: 'local_fs',
        targetPath: join(root, 'repo'),
        nowMs: now
      })

      // Create 5 completed jobs (newest is pinned as last_verified_snapshot_id).
      const completedIds: string[] = []
      for (let i = 0; i < 5; i++) {
        const snapId = `2026-12-0${i + 1}T00-00-00Z_0000000${i}`
        const job = repo.createJob({
          destinationId: dest.id,
          snapshotId: snapId,
          status: 'running',
          createdAtMs: now + i * 1000
        })
        repo.upsertJobUnit({
          jobId: job.id,
          unitKind: 'chunk',
          objectId: `obj-${i}`,
          status: 'verified',
          updatedAtMs: now + i * 1000
        })
        repo.completeJobAndUpdateDestinationAtomically({
          jobId: job.id,
          destinationId: dest.id,
          repositoryId: '11111111-1111-4111-8111-111111111111',
          snapshotId: snapId,
          verificationScope: 'full_readback',
          totalObjectCount: 1,
          totalLogicalBytes: 100,
          totalStoredBytes: 100,
          manifestSha256: 'a'.repeat(64),
          completedAtMs: now + i * 1000
        })
        completedIds.push(job.id)
      }

      // Pin oldest job's snapshot ID as last_verified_snapshot_id to verify it is NEVER deleted.
      const oldestJob = repo.getJob(completedIds[0]!)!
      repo.updateDestination(dest.id, {
        lastVerifiedSnapshotId: oldestJob.snapshotId
      })

      // Create a paused job with an in-progress/pending unit — MUST stay intact.
      const pausedJob = repo.createJob({
        destinationId: dest.id,
        snapshotId: '2026-12-10T00-00-00Z_paused01',
        status: 'paused',
        pauseReason: 'user_paused',
        createdAtMs: now + 10_000
      })
      repo.upsertJobUnit({
        jobId: pausedJob.id,
        unitKind: 'chunk',
        objectId: 'paused-obj-1',
        status: 'pending',
        updatedAtMs: now + 10_000
      })

      // Create an interrupted job with a unit — MUST stay intact.
      const interruptedJob = repo.createJob({
        destinationId: dest.id,
        snapshotId: '2026-12-10T01-00-00Z_interr01',
        status: 'interrupted',
        createdAtMs: now + 11_000
      })
      repo.upsertJobUnit({
        jobId: interruptedJob.id,
        unitKind: 'chunk',
        objectId: 'interr-obj-1',
        status: 'pending',
        updatedAtMs: now + 11_000
      })

      // Bandwidth ledger: 1 expired row (> 7d) + 1 recent row.
      repo.recordBandwidthReservation({
        destinationId: dest.id,
        jobId: completedIds[0],
        bytesReserved: 1024,
        recordedAtMs: now - 8 * 86_400_000
      })
      repo.recordBandwidthReservation({
        destinationId: dest.id,
        jobId: completedIds[4],
        bytesReserved: 2048,
        recordedAtMs: now - 1000
      })

      // Drive upload state: 1 terminal job row, 1 stale orphan row, 1 recent orphan row, 1 paused job row.
      repo.upsertDriveUploadState({
        destinationId: dest.id,
        resourceKey: 'term-key',
        pregeneratedFileId: 'drive-id-1',
        jobId: completedIds[0],
        updatedAtMs: now
      })
      repo.upsertDriveUploadState({
        destinationId: dest.id,
        resourceKey: 'orphan-stale-key',
        pregeneratedFileId: 'drive-id-2',
        jobId: null,
        updatedAtMs: now - 8 * 86_400_000
      })
      repo.upsertDriveUploadState({
        destinationId: dest.id,
        resourceKey: 'orphan-fresh-key',
        pregeneratedFileId: 'drive-id-2b',
        jobId: null,
        updatedAtMs: now - 1000
      })
      repo.upsertDriveUploadState({
        destinationId: dest.id,
        resourceKey: 'paused-key',
        pregeneratedFileId: 'drive-id-3',
        jobId: pausedJob.id,
        updatedAtMs: now
      })

      // First prune: keep only 2 newest terminal jobs (+ pinned oldest), prune all terminal units.
      const first = repo.pruneTerminalOperationalRecords({
        keepRecentTerminalJobsPerDestination: 2,
        keepRecentTerminalJobUnitsPerDestination: 0,
        bandwidthRetentionMs: 7 * 86_400_000,
        nowMs: now + 20_000
      })
      expect(first.deletedJobUnits).toBe(5)
      expect(first.deletedBandwidthRows).toBe(1)
      expect(first.deletedDriveUploadStates).toBe(2)
      expect(first.deletedJobs).toBe(2) // completedIds[1] and completedIds[2]

      // Non-terminal jobs and their units are 100% preserved.
      expect(repo.getJob(pausedJob.id)?.status).toBe('paused')
      expect(repo.listJobUnits(pausedJob.id)).toHaveLength(1)
      expect(repo.getJob(interruptedJob.id)?.status).toBe('interrupted')
      expect(repo.listJobUnits(interruptedJob.id)).toHaveLength(1)
      expect(repo.getDriveUploadState(dest.id, 'paused-key')).not.toBeNull()
      expect(repo.getDriveUploadState(dest.id, 'orphan-fresh-key')).not.toBeNull()
      expect(repo.getDriveUploadState(dest.id, 'term-key')).toBeNull()
      expect(repo.getDriveUploadState(dest.id, 'orphan-stale-key')).toBeNull()

      // Pinned last_verified_snapshot_id job + 2 newest terminal jobs preserved.
      expect(repo.getJob(completedIds[0]!)).not.toBeNull()
      expect(repo.getJob(completedIds[3]!)).not.toBeNull()
      expect(repo.getJob(completedIds[4]!)).not.toBeNull()
      expect(repo.getJob(completedIds[1]!)).toBeNull()
      expect(repo.getJob(completedIds[2]!)).toBeNull()

      // Recent bandwidth ledger row remains (with unit_id safely nulled by FK ON DELETE SET NULL).
      const bwRows = catalog
        .getRawDb()
        .prepare('SELECT bytes_reserved FROM backup_bandwidth_ledger')
        .all() as Array<{ bytes_reserved: number }>
      expect(bwRows).toEqual([{ bytes_reserved: 2048 }])

      // Idempotent second call deletes zero rows.
      const second = repo.pruneTerminalOperationalRecords({
        keepRecentTerminalJobsPerDestination: 2,
        keepRecentTerminalJobUnitsPerDestination: 0,
        bandwidthRetentionMs: 7 * 86_400_000,
        nowMs: now + 20_000
      })
      expect(second).toEqual({
        deletedJobUnits: 0,
        deletedJobs: 0,
        deletedBandwidthRows: 0,
        deletedDriveUploadStates: 0
      })
    } finally {
      catalog.close()
    }
  })

  it('strips transient backup operational tables from staged snapshots while keeping live data and restored library intact', async () => {
    const root = makeTempDir('pv-bkp-snap-strip-')
    const profileDir = join(root, 'profile')
    const sourceDir = join(root, 'sources')
    const vaultDir = join(root, 'vault')
    const backupDir = join(root, 'backups')
    const restoreDir = join(root, 'restore')
    mkdirSync(profileDir, { recursive: true })
    mkdirSync(sourceDir, { recursive: true })
    mkdirSync(vaultDir, { recursive: true })
    mkdirSync(backupDir, { recursive: true })
    mkdirSync(restoreDir, { recursive: true })

    const samplePath = join(sourceDir, 'note.txt')
    const payload = Buffer.from('Personal Vault snapshot strip test payload', 'utf8')
    writeFileSync(samplePath, payload)

    const { createHash } = await import('node:crypto')
    const sha = createHash('sha256').update(payload).digest('hex')

    const catalog = CatalogDatabase.open({ catalogPath: join(profileDir, 'vault-catalog.db') })
    try {
      catalog.registerSource(sourceDir)
      const vInit = initializeVault({ vaultPath: vaultDir, vaultName: 'Strip Test Vault' })
      catalog.registerVault({
        vaultId: vInit.vaultId,
        vaultPath: vaultDir,
        name: vInit.vaultName,
        createdAtMs: vInit.createdAtMs
      })
      catalog.setActiveVault(vaultDir)
      const { statSync } = await import('node:fs')
      const st = statSync(samplePath)
      const mtimeMs = Math.round(st.mtimeMs)
      const birthtimeMs = Math.round(st.birthtimeMs || st.mtimeMs)
      const now = Date.now()
      catalog.persistDiscoveryBatch(sourceDir, [
        {
          originalPath: samplePath,
          fileName: 'note.txt',
          extension: '.txt',
          byteSize: st.size,
          birthtimeMs,
          mtimeMs,
          discoveredAtMs: now,
          category: 'document'
        }
      ])
      const hashObs = catalog.recordHashObservation({
        originalPath: samplePath,
        sha256: sha,
        observedByteSize: st.size,
        observedMtimeMs: mtimeMs,
        hashedAtMs: now
      })

      const importCoord = new VaultImportCoordinator({ catalog })
      await importCoord.startImport({
        vaultId: vInit.vaultId,
        fileLocationIds: [hashObs.fileLocationId]
      })
      const impJob = await importCoord.waitForCompletion()
      expect(impJob.status).toBe('completed')

      const workerScriptPath = resolve(process.cwd(), 'out', 'main', 'backup_snapshot_worker.js')
      const coord = new BackupCoordinator({
        catalog,
        userDataDir: profileDir,
        appVersion: '0.1.4',
        vaultImportCoordinator: importCoord,
        workerScriptPath,
        isPackaged: false
      })
      coord.initialize()
      const dest = coord.configureDestination({
        name: 'Local Test Repo',
        kind: 'local_fs',
        targetPath: backupDir,
        createDirectory: true,
        encryptionMode: 'none'
      })

      // Run 3 sequential backups.
      let lastSnapId = ''
      for (let i = 0; i < 3; i++) {
        await coord.startBackup(dest.id)
        const job = await coord.waitForCompletion()
        expect(job?.status).toBe('completed')
        lastSnapId = job!.snapshotId
      }

      // Live DB keeps backup_job_units bounded to at most 1 newest terminal job (O(1) constant).
      const liveDistinctUnitJobs = (
        catalog
          .getRawDb()
          .prepare('SELECT COUNT(DISTINCT job_id) AS cnt FROM backup_job_units')
          .get() as {
          cnt: number
        }
      ).cnt
      expect(liveDistinctUnitJobs).toBeLessThanOrEqual(1)

      // Restore the latest snapshot and verify transient backup tables were stripped from snapshot
      // while user files, vault, destinations, and verifications remain intact.
      const rst = await restoreRecoveryPointToIsolatedProfile({
        backupRepoDir: backupDir,
        snapshotId: lastSnapId,
        targetProfileDir: join(restoreDir, 'profile'),
        targetVaultDir: join(restoreDir, 'vault')
      })
      expect(rst.verifiedFileCount).toBeGreaterThanOrEqual(1)

      const restoredDb = new DatabaseSync(join(restoreDir, 'profile', 'vault-catalog.db'), {
        readOnly: true
      })
      try {
        const count = (tbl: string) =>
          (restoredDb.prepare(`SELECT COUNT(*) AS cnt FROM ${tbl}`).get() as { cnt: number }).cnt
        expect(count('backup_job_units')).toBe(0)
        expect(count('backup_destination_objects')).toBe(0)
        expect(count('backup_bandwidth_ledger')).toBe(0)
        // At most 1 completed backup_jobs row per destination (matching last_verified_snapshot_id)
        // is preserved in the staged snapshot so backup-coverage UI & verification stay accurate after restore.
        expect(
          (
            restoredDb
              .prepare(
                "SELECT COUNT(*) AS cnt FROM backup_jobs WHERE status IN ('completed','cancelled','failed','abandoned')"
              )
              .get() as { cnt: number }
          ).cnt
        ).toBeLessThanOrEqual(1)
        expect(count('backup_destinations')).toBeGreaterThanOrEqual(1)
        expect(count('file_locations')).toBe(1)
        expect(count('vault_copies')).toBe(1)
      } finally {
        restoredDb.close()
      }
    } finally {
      catalog.close()
    }
  })
})
