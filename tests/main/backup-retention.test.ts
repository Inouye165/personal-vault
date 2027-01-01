import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_BACKUP_RETENTION_POLICY,
  executeRetentionPrune,
  previewRecoveryPointRetention
} from '../../src/main/services/backup/retention'
import {
  BackupRepositoryIdentityV1Schema,
  BackupSnapshotManifestV1Schema
} from '../../src/shared/validation/backup-schemas'
import {
  BACKUP_OBJECTS_DIR,
  BACKUP_REPO_IDENTITY_FILE,
  BACKUP_SNAPSHOT_COMPLETE_FILE,
  BACKUP_SNAPSHOT_ENCRYPTED_MANIFEST_FILE,
  BACKUP_SNAPSHOT_MANIFEST_FILE,
  BACKUP_SNAPSHOTS_DIR
} from '../../src/main/services/backup/transport'

const tempDirs: string[] = []
function makeRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'pv-bkp-ret-'))
  tempDirs.push(dir)
  mkdirSync(join(dir, BACKUP_OBJECTS_DIR), { recursive: true })
  mkdirSync(join(dir, BACKUP_SNAPSHOTS_DIR), { recursive: true })
  const identity = BackupRepositoryIdentityV1Schema.parse({
    formatVersion: 1,
    repositoryId: '11111111-1111-4111-8111-111111111111',
    createdAtMs: 1_700_000_000_000,
    appVersion: '0.1.4',
    chunkSizeBytes: 4 * 1024 * 1024,
    encryptionMode: 'none',
    encryption: null
  })
  writeFileSync(join(dir, BACKUP_REPO_IDENTITY_FILE), JSON.stringify(identity))
  return dir
}

function writeObject(repoDir: string, objectId: string, bytes: Buffer): void {
  const shard = objectId.slice(0, 2)
  const dir = join(repoDir, BACKUP_OBJECTS_DIR, shard)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${objectId}.pvchunk`), bytes)
}

function writeSnapshot(
  repoDir: string,
  snapshotId: string,
  createdAtMs: number,
  catalogObjectId: string,
  payloadObjectId: string,
  size = 64
): void {
  const snapDir = join(repoDir, BACKUP_SNAPSHOTS_DIR, snapshotId)
  mkdirSync(snapDir, { recursive: true })
  const manifest = BackupSnapshotManifestV1Schema.parse({
    formatVersion: 1,
    repositoryId: '11111111-1111-4111-8111-111111111111',
    snapshotId,
    createdAtMs,
    appVersion: '0.1.4',
    schemaVersion: 35,
    excludesUnimportedOriginals: true,
    catalogFile: {
      logicalPath: 'vault-catalog.db',
      sha256: 'a'.repeat(64),
      byteSize: size,
      chunks: [
        {
          objectId: catalogObjectId,
          index: 0,
          plaintextByteSize: size,
          storedByteSize: size,
          plaintextSha256: 'a'.repeat(64)
        }
      ]
    },
    annotations: null,
    vault: {
      vaultId: '22222222-2222-4222-8222-222222222222',
      vaultName: 'Test Vault',
      identityFile: {
        logicalPath: 'vault.json',
        sha256: 'b'.repeat(64),
        byteSize: size,
        chunks: [
          {
            objectId: payloadObjectId,
            index: 0,
            plaintextByteSize: size,
            storedByteSize: size,
            plaintextSha256: 'b'.repeat(64)
          }
        ]
      },
      copies: []
    }
  })
  const manifestBytes = JSON.stringify(manifest)
  const manifestSha256 = createHash('sha256').update(manifestBytes, 'utf8').digest('hex')
  writeFileSync(join(snapDir, BACKUP_SNAPSHOT_MANIFEST_FILE), manifestBytes)
  writeFileSync(
    join(snapDir, BACKUP_SNAPSHOT_COMPLETE_FILE),
    JSON.stringify({
      formatVersion: 1,
      schema: 'pv_backup_complete_v1',
      repositoryId: '11111111-1111-4111-8111-111111111111',
      snapshotId,
      encryptionMode: 'none',
      manifestObjectId: null,
      manifestSha256,
      completedAtMs: createdAtMs + 1000,
      verificationScope: 'full_readback',
      totalObjectCount: 2,
      totalLogicalBytes: size * 2,
      totalStoredBytes: size * 2
    })
  )
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('backup recovery-point retention', () => {
  it('defaults to keep_all with zero deletions and protects shared chunks during guarded gfs_tiered prune', async () => {
    const repo = makeRepo()
    const sharedObj = '1'.repeat(64)
    const oldOnlyObj = '2'.repeat(64)
    const midOnlyObj = '3'.repeat(64)
    const newOnlyObj = '4'.repeat(64)

    writeObject(repo, sharedObj, Buffer.alloc(128, 1))
    writeObject(repo, oldOnlyObj, Buffer.alloc(256, 2))
    writeObject(repo, midOnlyObj, Buffer.alloc(256, 3))
    writeObject(repo, newOnlyObj, Buffer.alloc(256, 4))

    const base = Date.UTC(2026, 11, 1, 12, 0, 0)
    const sOld = '2025-01-01T12-00-00Z_00000001'
    const sMid = '2025-01-02T12-00-00Z_00000002'
    const sNew = '2026-12-01T12-00-00Z_00000003'
    writeSnapshot(repo, sOld, base - 700 * 86_400_000, oldOnlyObj, sharedObj, 256)
    writeSnapshot(repo, sMid, base - 699 * 86_400_000, midOnlyObj, sharedObj, 256)
    writeSnapshot(repo, sNew, base, newOnlyObj, sharedObj, 256)

    // Default keep_all never prunes.
    const defaultPreview = await previewRecoveryPointRetention({
      backupRepoDir: repo,
      nowMs: base
    })
    expect(defaultPreview.policy.mode).toBe(DEFAULT_BACKUP_RETENTION_POLICY.mode)
    expect(defaultPreview.canSafelyPrune).toBe(false)
    expect(defaultPreview.proposedRemovalSnapshots).toHaveLength(0)

    // Refuses prune without explicit user confirmation.
    await expect(
      executeRetentionPrune({
        backupRepoDir: repo,
        userConfirmed: false,
        policy: {
          mode: 'gfs_tiered',
          keepRecentCount: 1,
          keepDailyDays: 0,
          keepWeeklyWeeks: 0,
          keepMonthlyMonths: 0,
          protectedSnapshotIds: []
        },
        nowMs: base
      })
    ).rejects.toThrow(/confirmation/i)

    // Active operation blocks prune.
    const activePreview = await previewRecoveryPointRetention({
      backupRepoDir: repo,
      hasActiveOperation: true,
      policy: {
        mode: 'gfs_tiered',
        keepRecentCount: 1,
        keepDailyDays: 0,
        keepWeeklyWeeks: 0,
        keepMonthlyMonths: 0,
        protectedSnapshotIds: []
      },
      nowMs: base
    })
    expect(activePreview.canSafelyPrune).toBe(false)

    // Pinning sOld protects it while allowing sMid to be pruned; sharedObj MUST survive!
    const pruned = await executeRetentionPrune({
      backupRepoDir: repo,
      userConfirmed: true,
      policy: {
        mode: 'gfs_tiered',
        keepRecentCount: 1,
        keepDailyDays: 0,
        keepWeeklyWeeks: 0,
        keepMonthlyMonths: 0,
        protectedSnapshotIds: [sOld]
      },
      nowMs: base
    })
    expect(pruned.deletedSnapshotIds).toEqual([sMid])
    expect(pruned.deletedObjectIds).toEqual([midOnlyObj])
    expect(existsSync(join(repo, BACKUP_SNAPSHOTS_DIR, sOld))).toBe(true)
    expect(existsSync(join(repo, BACKUP_SNAPSHOTS_DIR, sNew))).toBe(true)
    expect(existsSync(join(repo, BACKUP_SNAPSHOTS_DIR, sMid))).toBe(false)
    expect(
      existsSync(join(repo, BACKUP_OBJECTS_DIR, sharedObj.slice(0, 2), `${sharedObj}.pvchunk`))
    ).toBe(true)
    expect(
      existsSync(join(repo, BACKUP_OBJECTS_DIR, oldOnlyObj.slice(0, 2), `${oldOnlyObj}.pvchunk`))
    ).toBe(true)
    expect(
      existsSync(join(repo, BACKUP_OBJECTS_DIR, newOnlyObj.slice(0, 2), `${newOnlyObj}.pvchunk`))
    ).toBe(true)
    expect(
      existsSync(join(repo, BACKUP_OBJECTS_DIR, midOnlyObj.slice(0, 2), `${midOnlyObj}.pvchunk`))
    ).toBe(false)
  })

  it('fails closed when any snapshot manifest is corrupt or encrypted without a recovery key', async () => {
    const repo = makeRepo()
    const obj = '5'.repeat(64)
    const shared = '6'.repeat(64)
    writeObject(repo, obj, Buffer.alloc(64, 5))
    writeObject(repo, shared, Buffer.alloc(64, 6))
    const base = Date.UTC(2026, 11, 1, 12, 0, 0)
    writeSnapshot(repo, '2026-12-01T12-00-00Z_00000010', base, obj, shared, 64)
    const corruptDir = join(repo, BACKUP_SNAPSHOTS_DIR, '2025-01-01T12-00-00Z_00000011')
    mkdirSync(corruptDir, { recursive: true })
    writeFileSync(join(corruptDir, BACKUP_SNAPSHOT_ENCRYPTED_MANIFEST_FILE), 'corrupt')

    const preview = await previewRecoveryPointRetention({
      backupRepoDir: repo,
      policy: {
        mode: 'gfs_tiered',
        keepRecentCount: 1,
        keepDailyDays: 0,
        keepWeeklyWeeks: 0,
        keepMonthlyMonths: 0,
        protectedSnapshotIds: []
      },
      nowMs: base
    })
    expect(preview.canSafelyPrune).toBe(false)
    expect(preview.reclaimableUncertain).toBe(true)
    await expect(
      executeRetentionPrune({
        backupRepoDir: repo,
        userConfirmed: true,
        policy: {
          mode: 'gfs_tiered',
          keepRecentCount: 1,
          keepDailyDays: 0,
          keepWeeklyWeeks: 0,
          keepMonthlyMonths: 0,
          protectedSnapshotIds: []
        },
        nowMs: base
      })
    ).rejects.toThrow(/unreadable|corrupt|locked/i)
  })

  it('fails closed on unexpected snapshot dir name, in-progress marker, manifest hash mismatch, and active operation on executeRetentionPrune', async () => {
    const repo = makeRepo()
    const obj = '7'.repeat(64)
    const shared = '8'.repeat(64)
    writeObject(repo, obj, Buffer.alloc(64, 7))
    writeObject(repo, shared, Buffer.alloc(64, 8))
    const base = Date.UTC(2026, 11, 1, 12, 0, 0)
    const s1 = '2026-12-01T12-00-00Z_00000020'
    const s2 = '2025-01-01T12-00-00Z_00000021'
    writeSnapshot(repo, s1, base, obj, shared, 64)
    writeSnapshot(repo, s2, base - 700 * 86_400_000, obj, shared, 64)

    const policy = {
      mode: 'gfs_tiered' as const,
      keepRecentCount: 1,
      keepDailyDays: 0,
      keepWeeklyWeeks: 0,
      keepMonthlyMonths: 0,
      protectedSnapshotIds: []
    }

    // Active operation guard on executeRetentionPrune.
    await expect(
      executeRetentionPrune({
        backupRepoDir: repo,
        userConfirmed: true,
        hasActiveOperation: true,
        policy,
        nowMs: base
      })
    ).rejects.toThrow(/currently running/i)

    // In-progress marker must fail closed even when complete.json exists.
    writeFileSync(join(repo, BACKUP_SNAPSHOTS_DIR, s2, '.pv-snapshot-in-progress.json'), '{}')
    const inProg = await previewRecoveryPointRetention({
      backupRepoDir: repo,
      policy,
      nowMs: base
    })
    expect(inProg.canSafelyPrune).toBe(false)
    expect(inProg.reclaimableUncertain).toBe(true)
    rmSync(join(repo, BACKUP_SNAPSHOTS_DIR, s2, '.pv-snapshot-in-progress.json'))

    // Invalidly-named snapshot directory must fail closed.
    mkdirSync(join(repo, BACKUP_SNAPSHOTS_DIR, 'unexpected-foreign-dir'), { recursive: true })
    const badName = await previewRecoveryPointRetention({
      backupRepoDir: repo,
      policy,
      nowMs: base
    })
    expect(badName.canSafelyPrune).toBe(false)
    rmSync(join(repo, BACKUP_SNAPSHOTS_DIR, 'unexpected-foreign-dir'), {
      recursive: true,
      force: true
    })

    // manifestSha256 mismatch must fail closed.
    const completePath = join(repo, BACKUP_SNAPSHOTS_DIR, s2, BACKUP_SNAPSHOT_COMPLETE_FILE)
    writeFileSync(
      completePath,
      JSON.stringify({
        formatVersion: 1,
        schema: 'pv_backup_complete_v1',
        repositoryId: '11111111-1111-4111-8111-111111111111',
        snapshotId: s2,
        encryptionMode: 'none',
        manifestObjectId: null,
        manifestSha256: 'f'.repeat(64),
        completedAtMs: base - 700 * 86_400_000 + 1000,
        verificationScope: 'full_readback',
        totalObjectCount: 2,
        totalLogicalBytes: 128,
        totalStoredBytes: 128
      })
    )
    const badHash = await previewRecoveryPointRetention({
      backupRepoDir: repo,
      policy,
      nowMs: base
    })
    expect(badHash.canSafelyPrune).toBe(false)
    expect(badHash.reclaimableUncertain).toBe(true)
  })
})
