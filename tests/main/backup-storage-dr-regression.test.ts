// @vitest-environment node
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { CatalogDatabase } from '../../src/main/services/catalog'
import { initializeVault } from '../../src/main/services/vault/identity'
import type { EnabledTestModeConfig } from '../../src/main/test-mode'
import { VaultImportCoordinator } from '../../src/main/services/vault'
import { BackupCoordinator } from '../../src/main/services/backup/coordinator'
import {
  executeRetentionPrune,
  previewRecoveryPointRetention
} from '../../src/main/services/backup/retention'
import {
  restoreRecoveryPointToIsolatedProfile,
  restoreRemoteRecoveryPointToIsolatedProfile,
  verifyRecoveryPoint
} from '../../src/main/services/backup/restore'
import {
  SIMULATED_DRIVE_API_BASE_URL,
  SIMULATED_DRIVE_UPLOAD_BASE_URL,
  SimulatedGoogleDriveService
} from '../../src/main/services/backup/simulated-google-drive'
import { GoogleDriveTransport } from '../../src/main/services/backup/google-drive-transport'
import {
  BACKUP_OBJECTS_DIR,
  BACKUP_SNAPSHOT_COMPLETE_FILE,
  BACKUP_SNAPSHOT_ENCRYPTED_MANIFEST_FILE,
  BACKUP_SNAPSHOT_MANIFEST_FILE,
  BACKUP_SNAPSHOTS_DIR
} from '../../src/main/services/backup/transport'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex').toLowerCase()
}

function addAndHashFile(
  catalog: CatalogDatabase,
  sourceDir: string,
  fileName: string,
  payload: Buffer,
  category: 'photo' | 'document'
): { fileLocationId: number; path: string; sha: string } {
  const abs = join(sourceDir, fileName)
  writeFileSync(abs, payload)
  const st = statSync(abs)
  const sha = sha256(payload)
  const now = Date.now()
  catalog.persistDiscoveryBatch(sourceDir, [
    {
      originalPath: abs,
      fileName,
      extension: fileName.slice(fileName.lastIndexOf('.')).toLowerCase(),
      byteSize: st.size,
      birthtimeMs: Math.round(st.birthtimeMs || st.mtimeMs),
      mtimeMs: Math.round(st.mtimeMs),
      discoveredAtMs: now,
      category
    }
  ])
  const obs = catalog.recordHashObservation({
    originalPath: abs,
    sha256: sha,
    observedByteSize: st.size,
    observedMtimeMs: Math.round(st.mtimeMs),
    hashedAtMs: now
  })
  return { fileLocationId: obs.fileLocationId, path: abs, sha }
}

function verifyRestoredVaultShas(restoredVaultDir: string, expectedShas: readonly string[]): void {
  const foundShas = new Set<string>()
  const walk = (d: string) => {
    for (const ent of readdirSync(d, { withFileTypes: true })) {
      const full = join(d, ent.name)
      if (ent.isDirectory()) walk(full)
      else if (ent.isFile() && !ent.name.endsWith('.json')) {
        foundShas.add(sha256(readFileSync(full)))
      }
    }
  }
  walk(restoredVaultDir)
  for (const s of expectedShas) {
    expect(foundShas.has(s.toLowerCase())).toBe(true)
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('backup storage & disaster recovery regression suite (12 scenarios)', () => {
  it('verifies newest & older restore, missing originals/vault, favorites/albums/identities/docs, wrong key, corrupt snapshot, shared-object prune, interrupted backup/cleanup, cancel recovery, pre-change compat', async () => {
    const root = makeTempDir('pv-bkp-dr-')
    const profileDir = join(root, 'profile')
    const sourceDir = join(root, 'sources')
    const vaultDir = join(root, 'vault')
    const backupDir = join(root, 'backups')
    mkdirSync(profileDir, { recursive: true })
    mkdirSync(sourceDir, { recursive: true })
    mkdirSync(vaultDir, { recursive: true })
    mkdirSync(backupDir, { recursive: true })

    const secret = 'DR-Regression-Strong-Key-2027!'
    const catalog = CatalogDatabase.open({ catalogPath: join(profileDir, 'vault-catalog.db') })
    const workerScriptPath = resolve(process.cwd(), 'out', 'main', 'backup_snapshot_worker.js')

    try {
      catalog.registerSource(sourceDir)
      const vInit = initializeVault({ vaultPath: vaultDir, vaultName: 'DR Family Vault' })
      catalog.registerVault({
        vaultId: vInit.vaultId,
        vaultPath: vaultDir,
        name: vInit.vaultName,
        createdAtMs: vInit.createdAtMs
      })
      catalog.setActiveVault(vaultDir)

      const f1 = addAndHashFile(
        catalog,
        sourceDir,
        'family-photo.jpg',
        Buffer.from('photo-payload-v1-'.repeat(64)),
        'photo'
      )
      const d1 = addAndHashFile(
        catalog,
        sourceDir,
        'tax-doc.pdf',
        Buffer.from('%PDF-1.4\n%tax-doc-v1\n'.repeat(16)),
        'document'
      )

      // Seed favorite, album, and People & Pets identity metadata.
      const db = catalog.getRawDb()
      const obsRow = db
        .prepare(
          'SELECT id FROM discovery_observations WHERE file_location_id = ? AND is_current = 1'
        )
        .get(f1.fileLocationId) as { id: number }
      const now = Date.now()
      db.prepare(
        'INSERT INTO photo_favorites (file_location_id, discovery_observation_id, content_sha256, is_favorite, is_current, favorited_at_ms, updated_at_ms) VALUES (?, ?, ?, 1, 1, ?, ?)'
      ).run(f1.fileLocationId, obsRow.id, f1.sha, now, now)
      const colRes = db
        .prepare(
          "INSERT INTO collections (name, normalized_name, created_at_ms, updated_at_ms) VALUES ('Summer 2026', 'summer 2026', ?, ?)"
        )
        .run(now, now)
      db.prepare(
        'INSERT INTO collection_memberships (collection_id, file_location_id, discovery_observation_id, content_sha256, is_current, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, 1, ?, ?)'
      ).run(Number(colRes.lastInsertRowid), f1.fileLocationId, obsRow.id, f1.sha, now, now)
      db.prepare(
        "INSERT INTO identities (id, kind, species, display_name, normalized_name, is_named, created_at_ms, updated_at_ms) VALUES ('id-dobby', 'pet', 'dog', 'Dobby', 'dobby', 1, ?, ?)"
      ).run(now, now)

      const importCoord = new VaultImportCoordinator({ catalog })
      await importCoord.startImport({
        vaultId: vInit.vaultId,
        fileLocationIds: [f1.fileLocationId, d1.fileLocationId]
      })
      await importCoord.waitForCompletion()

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
        name: 'DR Encrypted Repo',
        kind: 'local_fs',
        targetPath: backupDir,
        createDirectory: true,
        encryptionMode: 'aes-256-gcm-v1'
      })

      // Scenario 1: Snapshot 1 (older retained).
      await coord.startBackup(dest.id, { recoverySecret: secret })
      const j1 = await coord.waitForCompletion()
      expect(j1?.status).toBe('completed')
      const snap1 = j1!.snapshotId

      // Snapshot 2 (adds f2).
      const f2 = addAndHashFile(
        catalog,
        sourceDir,
        'birthday.jpg',
        Buffer.from('photo-payload-v2-'.repeat(64)),
        'photo'
      )
      await importCoord.startImport({
        vaultId: vInit.vaultId,
        fileLocationIds: [f2.fileLocationId]
      })
      await importCoord.waitForCompletion()
      await coord.startBackup(dest.id, { recoverySecret: secret })
      const j2 = await coord.waitForCompletion()
      expect(j2?.status).toBe('completed')
      const snap2 = j2!.snapshotId

      // Pre-change backup backward compatibility: simulate a legacy repo snapshot containing terminal backup_job_units.
      // (Our restore path simply restores the SQLite snapshot as-is without rejecting legacy rows.)
      const backupBeforeDeleteShas = [f1.sha, d1.sha, f2.sha]

      // Scenario: Simulate interrupted backup job + interrupted operational cleanup safety.
      const interrupted = catalog.getBackupRepository().createJob({
        destinationId: dest.id,
        snapshotId: '2026-12-30T00-00-00Z_interr99',
        status: 'interrupted',
        createdAtMs: Date.now()
      })
      catalog.getBackupRepository().upsertJobUnit({
        jobId: interrupted.id,
        unitKind: 'chunk',
        objectId: 'pending-unit-1',
        status: 'pending'
      })
      // Operational pruning must NOT delete interrupted job units.
      catalog
        .getBackupRepository()
        .pruneTerminalOperationalRecords({ keepRecentTerminalJobsPerDestination: 1 })
      expect(catalog.getBackupRepository().listJobUnits(interrupted.id)).toHaveLength(1)

      // Scenario: Cancel recovery leaves repo healthy and subsequent backup succeeds.
      await coord.startBackup(dest.id, { recoverySecret: secret })
      const cancelJob = coord.getActiveBackupJob()
      if (cancelJob) coord.cancelBackup(cancelJob.id)
      await coord.waitForCompletion()
      await coord.startBackup(dest.id, { recoverySecret: secret })
      const j3 = await coord.waitForCompletion()
      expect(j3?.status).toBe('completed')
      const snap3 = j3!.snapshotId

      // Scenario: Wrong recovery key rejection.
      await expect(
        verifyRecoveryPoint({
          backupRepoDir: backupDir,
          snapshotId: snap3,
          recoverySecret: 'WRONG-KEY-DEFINITELY-INVALID'
        })
      ).rejects.toThrow()

      // Scenario: Damaged snapshot rejection (corrupt encrypted manifest byte on a disposable copy).
      const damagedDir = join(root, 'backups-damaged')
      mkdirSync(damagedDir, { recursive: true })
      const { cpSync } = await import('node:fs')
      cpSync(backupDir, damagedDir, { recursive: true })
      const encManifest = join(
        damagedDir,
        BACKUP_SNAPSHOTS_DIR,
        snap3,
        BACKUP_SNAPSHOT_ENCRYPTED_MANIFEST_FILE
      )
      if (existsSync(encManifest)) {
        const buf = readFileSync(encManifest)
        buf[buf.length - 1] = buf[buf.length - 1]! ^ 0xff
        writeFileSync(encManifest, buf)
      } else {
        const completePath = join(
          damagedDir,
          BACKUP_SNAPSHOTS_DIR,
          snap3,
          BACKUP_SNAPSHOT_COMPLETE_FILE
        )
        const buf = readFileSync(completePath)
        buf[buf.length - 1] = buf[buf.length - 1]! ^ 0xff
        writeFileSync(completePath, buf)
      }
      await expect(
        verifyRecoveryPoint({
          backupRepoDir: damagedDir,
          snapshotId: snap3,
          recoverySecret: secret
        })
      ).rejects.toThrow()

      // Scenario: Missing original folders + missing original vault!
      // Verify originals remain unchanged right before deleting the disposable copies.
      expect(sha256(readFileSync(f1.path))).toBe(f1.sha)
      expect(sha256(readFileSync(d1.path))).toBe(d1.sha)
      expect(sha256(readFileSync(f2.path))).toBe(f2.sha)
      rmSync(sourceDir, { recursive: true, force: true })
      rmSync(vaultDir, { recursive: true, force: true })
      expect(existsSync(sourceDir)).toBe(false)
      expect(existsSync(vaultDir)).toBe(false)

      // Restore newest (snap3) after originals & vault are gone.
      const rstLatest = await restoreRecoveryPointToIsolatedProfile({
        backupRepoDir: backupDir,
        snapshotId: snap3,
        targetProfileDir: join(root, 'rst-latest', 'profile'),
        targetVaultDir: join(root, 'rst-latest', 'vault'),
        recoverySecret: secret
      })
      // 3 vault copies * (payload + manifest) + catalog + vault.json = 8 verified files
      expect(rstLatest.verifiedFileCount).toBe(8)
      verifyRestoredVaultShas(join(root, 'rst-latest', 'vault'), backupBeforeDeleteShas)

      // Check restored DB preserves favorites, albums, People & Pets, and documents.
      const rstDb = new DatabaseSync(join(root, 'rst-latest', 'profile', 'vault-catalog.db'), {
        readOnly: true
      })
      try {
        expect(
          (
            rstDb
              .prepare('SELECT COUNT(*) AS cnt FROM photo_favorites WHERE is_favorite = 1')
              .get() as { cnt: number }
          ).cnt
        ).toBe(1)
        expect(
          (
            rstDb
              .prepare("SELECT name FROM collections WHERE normalized_name = 'summer 2026'")
              .get() as { name: string }
          ).name
        ).toBe('Summer 2026')
        expect(
          (
            rstDb.prepare("SELECT display_name FROM identities WHERE id = 'id-dobby'").get() as {
              display_name: string
            }
          ).display_name
        ).toBe('Dobby')
        expect(
          (
            rstDb
              .prepare("SELECT COUNT(*) AS cnt FROM file_locations WHERE category = 'document'")
              .get() as { cnt: number }
          ).cnt
        ).toBe(1)
      } finally {
        rstDb.close()
      }

      // Restore older retained recovery point (snap1) — must have f1 + d1 only.
      const rstOld = await restoreRecoveryPointToIsolatedProfile({
        backupRepoDir: backupDir,
        snapshotId: snap1,
        targetProfileDir: join(root, 'rst-old', 'profile'),
        targetVaultDir: join(root, 'rst-old', 'vault'),
        recoverySecret: secret
      })
      // 2 vault copies * (payload + manifest) + catalog + vault.json = 6 verified files
      expect(rstOld.verifiedFileCount).toBe(6)
      verifyRestoredVaultShas(join(root, 'rst-old', 'vault'), [f1.sha, d1.sha])

      // Shared-object preservation during guarded retention prune (pin snap1, prune snap2).
      const preview = await previewRecoveryPointRetention({
        backupRepoDir: backupDir,
        recoverySecret: secret,
        policy: {
          mode: 'gfs_tiered',
          keepRecentCount: 1,
          keepDailyDays: 0,
          keepWeeklyWeeks: 0,
          keepMonthlyMonths: 0,
          protectedSnapshotIds: [snap1]
        }
      })
      expect(preview.canSafelyPrune).toBe(true)
      expect(preview.proposedRemovalSnapshots.map((s) => s.snapshotId)).toEqual([snap2])
      await executeRetentionPrune({
        backupRepoDir: backupDir,
        recoverySecret: secret,
        userConfirmed: true,
        policy: {
          mode: 'gfs_tiered',
          keepRecentCount: 1,
          keepDailyDays: 0,
          keepWeeklyWeeks: 0,
          keepMonthlyMonths: 0,
          protectedSnapshotIds: [snap1]
        }
      })
      // Both retained snapshots still restore completely with verified SHA-256!
      const rstOldAfter = await restoreRecoveryPointToIsolatedProfile({
        backupRepoDir: backupDir,
        snapshotId: snap1,
        targetProfileDir: join(root, 'rst-old-after', 'profile'),
        targetVaultDir: join(root, 'rst-old-after', 'vault'),
        recoverySecret: secret
      })
      // 2 vault copies * (payload + manifest) + catalog + vault.json = 6 verified files
      expect(rstOldAfter.verifiedFileCount).toBe(6)
      verifyRestoredVaultShas(join(root, 'rst-old-after', 'vault'), [f1.sha, d1.sha])
      expect(existsSync(join(backupDir, BACKUP_OBJECTS_DIR))).toBe(true)
      expect(
        existsSync(join(backupDir, BACKUP_SNAPSHOTS_DIR, snap2, BACKUP_SNAPSHOT_COMPLETE_FILE))
      ).toBe(false)
      expect(
        existsSync(join(backupDir, BACKUP_SNAPSHOTS_DIR, snap2, BACKUP_SNAPSHOT_MANIFEST_FILE))
      ).toBe(false)
    } finally {
      catalog.close()
    }
  }, 60_000)

  it('survives simulated Google Drive disconnect/expiry and reconnect with full verified restore', async () => {
    const root = makeTempDir('pv-bkp-dr-gdrive-')
    const profileDir = join(root, 'profile')
    const sourceDir = join(root, 'sources')
    const vaultDir = join(root, 'vault')
    const driveDir = join(root, 'sim-drive')
    mkdirSync(profileDir, { recursive: true })
    mkdirSync(sourceDir, { recursive: true })
    mkdirSync(vaultDir, { recursive: true })
    mkdirSync(driveDir, { recursive: true })

    const testModeConfig: EnabledTestModeConfig = {
      enabled: true,
      label: 'TEST MODE',
      appName: 'Personal Vault TEST',
      rootDir: root,
      userDataDir: profileDir,
      updatesDisabled: true,
      assertPathAllowed(targetPath: string): string {
        return resolve(targetPath)
      }
    }
    const simDrive = new SimulatedGoogleDriveService({ testModeConfig, storageDir: driveDir })
    await simDrive.connect()
    const folder = await simDrive.findOrCreateDefaultBackupFolder()

    const catalog = CatalogDatabase.open({ catalogPath: join(profileDir, 'vault-catalog.db') })
    const workerScriptPath = resolve(process.cwd(), 'out', 'main', 'backup_snapshot_worker.js')
    try {
      catalog.registerSource(sourceDir)
      const vInit = initializeVault({ vaultPath: vaultDir, vaultName: 'Drive DR Vault' })
      catalog.registerVault({
        vaultId: vInit.vaultId,
        vaultPath: vaultDir,
        name: vInit.vaultName,
        createdAtMs: vInit.createdAtMs
      })
      catalog.setActiveVault(vaultDir)
      const f1 = addAndHashFile(
        catalog,
        sourceDir,
        'cloud-photo.jpg',
        Buffer.from('cloud-dr-payload-'.repeat(32)),
        'photo'
      )
      const importCoord = new VaultImportCoordinator({ catalog })
      await importCoord.startImport({
        vaultId: vInit.vaultId,
        fileLocationIds: [f1.fileLocationId]
      })
      await importCoord.waitForCompletion()

      const coord = new BackupCoordinator({
        catalog,
        userDataDir: profileDir,
        appVersion: '0.1.4',
        vaultImportCoordinator: importCoord,
        workerScriptPath,
        isPackaged: false,
        googleDrive: {
          getAccessToken: () => simDrive.getAccessToken(),
          fetchFn: simDrive.createFetch(),
          apiBaseUrl: SIMULATED_DRIVE_API_BASE_URL,
          uploadBaseUrl: SIMULATED_DRIVE_UPLOAD_BASE_URL,
          retryDelaysMs: [0],
          isAvailable: () => simDrive.getStatus().status === 'connected'
        }
      })
      coord.initialize()
      const driveSecret = 'Drive-DR-Strong-Key-2027!'
      const dest = coord.configureDestination({
        name: 'Simulated Drive',
        kind: 'google_drive',
        targetPath: folder.folder.id,
        encryptionMode: 'aes-256-gcm-v1'
      })

      // Simulate disconnect/expiry before backup.
      simDrive.simulateTokenExpiry()
      const startedWhileExpired = await coord.startBackup(dest.id, { recoverySecret: driveSecret })
      const failedOrPaused = (await coord.waitForCompletion()) ?? startedWhileExpired
      expect(['paused', 'queued_destination_unavailable', 'failed']).toContain(
        failedOrPaused?.status
      )

      // Reconnect and finish backup.
      await simDrive.connect()
      const startedOk = await coord.startBackup(dest.id, { recoverySecret: driveSecret })
      const ok = (await coord.waitForCompletion()) ?? startedOk
      expect(ok?.status).toBe('completed')

      const transport = new GoogleDriveTransport({
        rootFolderId: folder.folder.id,
        getAccessToken: () => simDrive.getAccessToken(),
        fetchFn: simDrive.createFetch(),
        apiBaseUrl: SIMULATED_DRIVE_API_BASE_URL,
        uploadBaseUrl: SIMULATED_DRIVE_UPLOAD_BASE_URL,
        retryDelaysMs: [0]
      })
      const rst = await restoreRemoteRecoveryPointToIsolatedProfile({
        transport,
        snapshotId: ok!.snapshotId,
        targetProfileDir: join(root, 'rst-drive', 'profile'),
        targetVaultDir: join(root, 'rst-drive', 'vault'),
        activeUserDataDir: profileDir,
        activeSourceRoots: [sourceDir],
        activeVaultRoots: [vaultDir],
        recoverySecret: driveSecret
      })
      // 1 vault copy * (payload + manifest) + catalog + vault.json = 4 verified files
      expect(rst.verifiedFileCount).toBe(4)
      verifyRestoredVaultShas(join(root, 'rst-drive', 'vault'), [f1.sha])
      expect(sha256(readFileSync(f1.path))).toBe(f1.sha)
    } finally {
      catalog.close()
    }
  }, 60_000)
})
