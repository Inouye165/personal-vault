// @vitest-environment node
/**
 * Safe Isolated Backup Self-Test Verification
 *
 * Tests happy path (plaintext & encrypted), wrong/missing recovery secret fail-closed,
 * strict containment refusal matrix, AbortSignal cancellation, honest cleanupVerified
 * reporting when deletion fails, zero changes to originals/active profile/vault, and
 * the `backup:test-recovery-point` IPC handler contract.
 */

import { createHash, randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { registerBackupIpcHandlers } from '../../src/main/ipc/backup-handlers'
import { AnnotationJournal } from '../../src/main/services/annotations/journal'
import { runLocalBackup } from '../../src/main/services/backup/engine'
import { BackupContainmentError, BackupRestoreError } from '../../src/main/services/backup/errors'
import {
  BACKUP_SELF_TEST_DIR_NAME,
  BACKUP_SELF_TEST_OWNER_FILE,
  redactSecretsAndPaths,
  runIsolatedBackupSelfTest,
  sweepOrphanSelfTestDirs
} from '../../src/main/services/backup/self-test'
import { BackupSelfTestCoordinator } from '../../src/main/services/backup/self-test-coordinator'
import { CatalogDatabase } from '../../src/main/services/catalog/database'
import { initializeVault } from '../../src/main/services/vault/identity'
import { writeVaultManifest } from '../../src/main/services/vault/manifest'
import type { VaultManifest } from '../../src/main/services/vault/types'

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex')
}

interface TreeEntry {
  readonly sha256: string
  readonly byteSize: number
  readonly mtimeMs: number
}

function snapshotTree(rootDir: string): Map<string, TreeEntry> {
  const map = new Map<string, TreeEntry>()
  if (!existsSync(rootDir)) return map
  const walk = (dir: string, prefix: string): void => {
    for (const ent of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name)
    )) {
      const full = join(dir, ent.name)
      const rel = prefix ? `${prefix}/${ent.name}` : ent.name
      if (ent.isDirectory()) {
        if (ent.name === BACKUP_SELF_TEST_DIR_NAME && prefix === '') continue
        walk(full, rel)
      } else if (ent.isFile()) {
        const st = statSync(full)
        map.set(rel, {
          sha256: sha256Hex(readFileSync(full)),
          byteSize: st.size,
          mtimeMs: st.mtimeMs
        })
      }
    }
  }
  walk(rootDir, '')
  return map
}

function assertTreeUnchanged(rootDir: string, before: Map<string, TreeEntry>, label: string): void {
  const after = snapshotTree(rootDir)
  expect([...after.keys()], `${label}: file list changed`).toEqual([...before.keys()])
  for (const [rel, expected] of before.entries()) {
    const actual = after.get(rel)
    expect(actual, `${label}: missing ${rel}`).toBeDefined()
    expect(actual!.sha256, `${label}: sha256 changed for ${rel}`).toBe(expected.sha256)
    expect(actual!.byteSize, `${label}: size changed for ${rel}`).toBe(expected.byteSize)
    expect(actual!.mtimeMs, `${label}: mtime changed for ${rel}`).toBe(expected.mtimeMs)
  }
}

interface SelfTestFixture {
  rootDir: string
  userDataDir: string
  sourceDir: string
  vaultDir: string
  backupDir: string
  catalog: CatalogDatabase
  journal: AnnotationJournal
  snapshotId: string
  repositoryId: string
  recoverySecret?: string
}

const cleanupDirs: string[] = []

afterEach(() => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()!
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // best effort test cleanup
    }
  }
})

async function createFixture(options?: { readonly encrypted?: boolean }): Promise<SelfTestFixture> {
  const rootDir = mkdtempSync(join(tmpdir(), 'pv-self-test-'))
  cleanupDirs.push(rootDir)

  const userDataDir = join(rootDir, 'userData')
  const catalogPath = join(userDataDir, 'vault-catalog.db')
  const annotationsDir = join(userDataDir, 'annotations')
  const sourceDir = join(rootDir, 'sources')
  const vaultDir = join(rootDir, 'vault')
  const backupDir = join(rootDir, 'backup-repo')

  mkdirSync(userDataDir, { recursive: true })
  mkdirSync(sourceDir, { recursive: true })
  mkdirSync(backupDir, { recursive: true })

  const docBytes = Buffer.from('Family vacation itinerary 2026', 'utf8')
  const docSha = sha256Hex(docBytes)
  const docSource = join(sourceDir, 'itinerary.txt')
  writeFileSync(docSource, docBytes)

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
      originalPath: docSource,
      fileName: 'itinerary.txt',
      extension: '.txt',
      category: 'document',
      byteSize: docBytes.length,
      birthtimeMs: now - 5000,
      mtimeMs: now - 5000,
      discoveredAtMs: now
    }
  ])

  const docLoc = catalog.queryFileLocations({ limit: 10 }).items[0]!
  catalog.recordHashObservationsBatch([
    {
      originalPath: docSource,
      sha256: docSha,
      observedByteSize: docBytes.length,
      observedMtimeMs: docLoc.filesystemMtimeMs,
      hashedAtMs: now
    }
  ])

  const docHashObs = catalog.getHashObservationsForFile(docLoc.id).items[0]!

  const identity = initializeVault({ vaultPath: vaultDir, vaultName: 'Test Vault' })
  catalog.registerVault({
    vaultId: identity.vaultId,
    vaultPath: vaultDir,
    name: identity.vaultName,
    createdAtMs: identity.createdAtMs
  })

  const prefix = docSha.slice(0, 2)
  const payloadRel = `files/${prefix}/${docSha}/itinerary.txt`
  const manifestRel = `files/${prefix}/${docSha}/manifest.json`
  mkdirSync(join(vaultDir, 'files', prefix, docSha), { recursive: true })
  writeFileSync(join(vaultDir, payloadRel), docBytes)

  const importJobId = randomUUID()
  catalog.createVaultImportJob({
    jobId: importJobId,
    vaultId: identity.vaultId,
    totalFiles: 1,
    totalBytes: docBytes.length,
    items: [
      {
        fileLocationId: docLoc.id,
        discoveryObservationId: docLoc.discoveryObservationId!,
        hashObservationId: docHashObs.id,
        sha256: docSha,
        byteSize: docBytes.length
      }
    ]
  })

  const docCopy = catalog.recordVaultCopy({
    vaultId: identity.vaultId,
    sha256: docSha,
    byteSize: docBytes.length,
    relativePath: payloadRel,
    manifestRelativePath: manifestRel,
    verifiedAtMs: now
  })

  const manifest: VaultManifest = {
    formatVersion: 1,
    vaultId: identity.vaultId,
    sha256: docSha,
    byteSize: docBytes.length,
    managedCopy: {
      relativePath: payloadRel,
      fileName: 'itinerary.txt',
      publishedAtMs: now,
      verifiedSha256: docSha,
      verifiedByteSize: docBytes.length
    },
    sources: [
      {
        fileLocationId: docLoc.id,
        originalPath: docSource,
        fileName: 'itinerary.txt',
        extension: '.txt',
        category: 'document',
        recordedFacts: {
          byteSize: docBytes.length,
          filesystemBirthtimeMs: docLoc.filesystemBirthtimeMs,
          filesystemMtimeMs: docLoc.filesystemMtimeMs,
          firstDiscoveredAtMs: docLoc.firstDiscoveredAtMs,
          lastSeenAtMs: docLoc.lastSeenAtMs,
          discoveryObservationId: docLoc.discoveryObservationId!,
          hashObservationId: docHashObs.id,
          hashVerifiedAtMs: docHashObs.hashedAtMs
        },
        inferredMetadata: { inferredCaptureTimeMs: null },
        reviewDecisions: { isPreferred: true, duplicateReviewStatus: 'reviewed' },
        importResult: {
          importJobId,
          importedAtMs: now,
          verifiedSourceSha256: docSha,
          verifiedSourceByteSize: docBytes.length,
          sourceStability: {
            preCopyMtimeMs: docLoc.filesystemMtimeMs ?? 0,
            postCopyMtimeMs: docLoc.filesystemMtimeMs ?? 0,
            preCopyByteSize: docBytes.length,
            postCopyByteSize: docBytes.length
          }
        }
      }
    ]
  }
  writeVaultManifest(vaultDir, manifest, importJobId)

  catalog.updateVaultImportItem({
    jobId: importJobId,
    fileLocationId: docLoc.id,
    status: 'completed',
    vaultCopyId: docCopy.id,
    completedAtMs: now
  })
  catalog.updateVaultImportStatus(importJobId, 'completed')

  const recoverySecret = options?.encrypted ? 'PVK-TEST-PASS-WORD-1234' : undefined
  const snapshotId = '2026-12-28T08-00-00Z_selftest'
  const backupRes = await runLocalBackup({
    jobId: `backup-selftest-${randomUUID().slice(0, 8)}`,
    snapshotId,
    catalogPath,
    annotationsDir,
    userDataDir,
    sourceRoots: [sourceDir],
    vaultRoots: [vaultDir],
    backupRepoDir: backupDir,
    appVersion: '0.1.0',
    encryptionMode: options?.encrypted ? 'aes-256-gcm-v1' : 'none',
    recoverySecret
  })

  return {
    rootDir,
    userDataDir,
    sourceDir,
    vaultDir,
    backupDir,
    catalog,
    journal,
    snapshotId: backupRes.snapshotId,
    repositoryId: backupRes.repositoryId,
    recoverySecret
  }
}

describe('runIsolatedBackupSelfTest', () => {
  it('passes for a valid plaintext backup, opens catalog read-only, removes temp dir, and leaves originals/active data untouched', async () => {
    const fx = await createFixture({ encrypted: false })
    try {
      const sourceBefore = snapshotTree(fx.sourceDir)
      const vaultBefore = snapshotTree(fx.vaultDir)
      const profileBefore = snapshotTree(fx.userDataDir)

      const result = await runIsolatedBackupSelfTest({
        userDataDir: fx.userDataDir,
        backupRepoDir: fx.backupDir,
        snapshotId: fx.snapshotId,
        expectedRepositoryId: fx.repositoryId,
        activeSourceRoots: [fx.sourceDir],
        activeVaultRoots: [fx.vaultDir]
      })

      expect(result.passed).toBe(true)
      expect(result.snapshotId).toBe(fx.snapshotId)
      expect(result.repositoryId).toBe(fx.repositoryId)
      expect(result.catalogOpenedReadOnly).toBe(true)
      expect(result.catalogIntegrityOk).toBe(true)
      expect(result.catalogHashMatched).toBe(true)
      expect(result.catalogTableCount).toBeGreaterThan(0)
      expect(result.verifiedFileCount).toBeGreaterThan(0)
      expect(result.hasVault).toBe(true)
      expect(result.cleanupVerified).toBe(true)
      expect(result.cleanupError).toBeNull()
      expect(result.failureCode).toBeNull()
      expect(result.failureReason).toBeNull()

      // No personal file paths in returned result
      const serialized = JSON.stringify(result)
      expect(serialized).not.toContain(fx.sourceDir)
      expect(serialized).not.toContain(fx.vaultDir)
      expect(serialized).not.toContain(fx.userDataDir)

      // Temporary UUID run directory is gone
      const selfTestBase = join(fx.userDataDir, BACKUP_SELF_TEST_DIR_NAME)
      if (existsSync(selfTestBase)) {
        expect(readdirSync(selfTestBase)).toEqual([])
      }

      // Originals, active vault, and active profile are untouched
      assertTreeUnchanged(fx.sourceDir, sourceBefore, 'originals')
      assertTreeUnchanged(fx.vaultDir, vaultBefore, 'active vault')
      assertTreeUnchanged(fx.userDataDir, profileBefore, 'active profile')
    } finally {
      fx.catalog.close()
    }
  })

  it('passes for an encrypted backup with the correct recovery secret and never leaks the secret', async () => {
    const fx = await createFixture({ encrypted: true })
    try {
      const result = await runIsolatedBackupSelfTest({
        userDataDir: fx.userDataDir,
        backupRepoDir: fx.backupDir,
        snapshotId: fx.snapshotId,
        expectedRepositoryId: fx.repositoryId,
        activeSourceRoots: [fx.sourceDir],
        activeVaultRoots: [fx.vaultDir],
        recoverySecret: fx.recoverySecret
      })

      expect(result.passed).toBe(true)
      expect(result.catalogOpenedReadOnly).toBe(true)
      expect(result.catalogIntegrityOk).toBe(true)
      expect(result.cleanupVerified).toBe(true)
      expect(JSON.stringify(result)).not.toContain(fx.recoverySecret!)
    } finally {
      fx.catalog.close()
    }
  })

  it('fails closed on wrong recovery secret, verifies cleanup, and never leaks the wrong secret', async () => {
    const fx = await createFixture({ encrypted: true })
    try {
      const sourceBefore = snapshotTree(fx.sourceDir)
      const vaultBefore = snapshotTree(fx.vaultDir)
      const wrongSecret = 'WRONG-SECRET-DO-NOT-LEAK-999'

      const result = await runIsolatedBackupSelfTest({
        userDataDir: fx.userDataDir,
        backupRepoDir: fx.backupDir,
        snapshotId: fx.snapshotId,
        expectedRepositoryId: fx.repositoryId,
        activeSourceRoots: [fx.sourceDir],
        activeVaultRoots: [fx.vaultDir],
        recoverySecret: wrongSecret
      })

      expect(result.passed).toBe(false)
      expect(result.failureCode).toBe('wrong_recovery_secret')
      expect(result.catalogOpenedReadOnly).toBe(false)
      expect(result.cleanupVerified).toBe(true)
      expect(result.cleanupError).toBeNull()
      expect(JSON.stringify(result)).not.toContain(wrongSecret)

      const selfTestBase = join(fx.userDataDir, BACKUP_SELF_TEST_DIR_NAME)
      if (existsSync(selfTestBase)) {
        expect(readdirSync(selfTestBase)).toEqual([])
      }

      assertTreeUnchanged(fx.sourceDir, sourceBefore, 'originals')
      assertTreeUnchanged(fx.vaultDir, vaultBefore, 'active vault')
    } finally {
      fx.catalog.close()
    }
  })

  it('fails closed on missing recovery secret for an encrypted backup', async () => {
    const fx = await createFixture({ encrypted: true })
    try {
      const result = await runIsolatedBackupSelfTest({
        userDataDir: fx.userDataDir,
        backupRepoDir: fx.backupDir,
        snapshotId: fx.snapshotId,
        expectedRepositoryId: fx.repositoryId,
        activeSourceRoots: [fx.sourceDir],
        activeVaultRoots: [fx.vaultDir]
      })

      expect(result.passed).toBe(false)
      expect(result.failureCode).toBe('recovery_secret_required')
      expect(result.cleanupVerified).toBe(true)
    } finally {
      fx.catalog.close()
    }
  })

  it('refuses unsafe containment targets before creating or deleting anything', async () => {
    const fx = await createFixture({ encrypted: false })
    try {
      const base = join(fx.userDataDir, BACKUP_SELF_TEST_DIR_NAME)
      mkdirSync(base, { recursive: true })
      const existingDir = join(base, randomUUID())
      mkdirSync(existingDir)
      writeFileSync(join(existingDir, 'keep-me.txt'), 'do-not-delete')

      const unsafeTargets = [
        base,
        fx.userDataDir,
        join(fx.rootDir, randomUUID()),
        join(base, '..', randomUUID()),
        join(base, 'not-a-uuid'),
        existingDir
      ]

      for (const target of unsafeTargets) {
        await expect(
          runIsolatedBackupSelfTest({
            userDataDir: fx.userDataDir,
            backupRepoDir: fx.backupDir,
            snapshotId: fx.snapshotId,
            targetTestRootDir: target
          })
        ).rejects.toBeInstanceOf(BackupContainmentError)
      }

      // Existing folder and sentinel file MUST remain untouched
      expect(existsSync(join(existingDir, 'keep-me.txt'))).toBe(true)
    } finally {
      fx.catalog.close()
    }
  })

  it('refuses when backup-self-test root is a symlink or junction', async () => {
    const fx = await createFixture({ encrypted: false })
    try {
      const decoyTarget = join(fx.rootDir, 'decoy-dir')
      mkdirSync(decoyTarget, { recursive: true })
      const selfTestBase = join(fx.userDataDir, BACKUP_SELF_TEST_DIR_NAME)
      try {
        symlinkSync(decoyTarget, selfTestBase, process.platform === 'win32' ? 'junction' : 'dir')
      } catch {
        // Environment may disallow symlink creation; skip assertion safely
        return
      }

      await expect(
        runIsolatedBackupSelfTest({
          userDataDir: fx.userDataDir,
          backupRepoDir: fx.backupDir,
          snapshotId: fx.snapshotId
        })
      ).rejects.toBeInstanceOf(BackupContainmentError)
    } finally {
      fx.catalog.close()
    }
  })

  it('handles AbortSignal cancellation cleanly without leaving files behind', async () => {
    const fx = await createFixture({ encrypted: false })
    try {
      const controller = new AbortController()
      controller.abort()

      await expect(
        runIsolatedBackupSelfTest({
          userDataDir: fx.userDataDir,
          backupRepoDir: fx.backupDir,
          snapshotId: fx.snapshotId,
          signal: controller.signal
        })
      ).rejects.toBeInstanceOf(BackupRestoreError)

      const selfTestBase = join(fx.userDataDir, BACKUP_SELF_TEST_DIR_NAME)
      expect(existsSync(selfTestBase)).toBe(false)
    } finally {
      fx.catalog.close()
    }
  })

  it('reports cleanupVerified: false honestly when temporary test files cannot be removed', async () => {
    const fx = await createFixture({ encrypted: false })
    let leftoverPath = ''
    try {
      const result = await runIsolatedBackupSelfTest({
        userDataDir: fx.userDataDir,
        backupRepoDir: fx.backupDir,
        snapshotId: fx.snapshotId,
        expectedRepositoryId: fx.repositoryId,
        __cleanupOverride: (targetDir) => {
          leftoverPath = targetDir
          // Intentionally leave targetDir on disk to simulate failed cleanup
        }
      })

      expect(result.passed).toBe(true)
      expect(result.cleanupVerified).toBe(false)
      expect(result.cleanupError).toMatch(/still remain/i)
      expect(leftoverPath).toBeTruthy()
      expect(existsSync(leftoverPath)).toBe(true)
    } finally {
      fx.catalog.close()
      if (leftoverPath && existsSync(leftoverPath)) {
        rmSync(leftoverPath, { recursive: true, force: true })
      }
    }
  })

  it('wires backup:test-recovery-point IPC handler with strict Zod validation', async () => {
    const fx = await createFixture({ encrypted: false })
    try {
      const handlers = new Map<string, (...args: unknown[]) => Promise<unknown> | unknown>()
      registerBackupIpcHandlers({
        handle: (ch, fn) => {
          handlers.set(ch, fn)
        },
        catalog: fx.catalog,
        userDataDir: fx.userDataDir
      })

      const handler = handlers.get('backup:test-recovery-point')
      expect(handler).toBeDefined()

      // Rejects invalid snapshotId via Zod
      await expect(
        handler!({
          destinationKind: 'local_fs',
          backupRepoDir: fx.backupDir,
          snapshotId: '../escape'
        })
      ).rejects.toThrow()

      // Happy path validated response
      const res = (await handler!({
        destinationKind: 'local_fs',
        backupRepoDir: fx.backupDir,
        snapshotId: fx.snapshotId,
        expectedRepositoryId: fx.repositoryId
      })) as { passed: boolean; cleanupVerified: boolean; catalogOpenedReadOnly: boolean }

      expect(res.passed).toBe(true)
      expect(res.cleanupVerified).toBe(true)
      expect(res.catalogOpenedReadOnly).toBe(true)
    } finally {
      fx.catalog.close()
    }
  })

  it('redacts unquoted extensionless Windows directory paths containing spaces', () => {
    const out = redactSecretsAndPaths(
      'Failed at C:\\Users\\Ron Inouye\\My Backups\\Folder Name during write',
      'my-secret-key-123'
    )
    expect(out).not.toContain('Ron Inouye')
    expect(out).not.toContain('My Backups')
    expect(out).not.toContain('Folder Name')
    expect(out).toContain('[path]')

    const quoted = redactSecretsAndPaths(
      'Cannot open "D:\\Photos Archive\\Backup Folder" because it is missing'
    )
    expect(quoted).not.toContain('Photos Archive')
    expect(quoted).toContain('"[path]"')
  })

  it('sweeps only owned UUID orphan self-test directories and preserves foreign, markerless, and symlinked entries', () => {
    const fxRoot = mkdtempSync(join(tmpdir(), 'pv-self-test-sweep-'))
    try {
      const userDataDir = join(fxRoot, 'profile')
      const baseDir = join(userDataDir, BACKUP_SELF_TEST_DIR_NAME)
      const foreignOutside = join(fxRoot, 'foreign-outside')
      mkdirSync(baseDir, { recursive: true })
      mkdirSync(foreignOutside, { recursive: true })
      writeFileSync(join(foreignOutside, 'precious.txt'), 'keep-me', 'utf8')

      // 1. Owned UUID orphan -> MUST be removed
      const ownedId = randomUUID()
      const ownedDir = join(baseDir, ownedId)
      mkdirSync(ownedDir, { recursive: true })
      writeFileSync(
        join(ownedDir, BACKUP_SELF_TEST_OWNER_FILE),
        JSON.stringify({
          schema: 'pv_self_test_owner_v1',
          runId: ownedId,
          snapshotId: 'snap-orphan',
          startedAtMs: Date.now(),
          pid: 99999
        }),
        'utf8'
      )
      writeFileSync(join(ownedDir, 'temp.db'), 'orphan-bytes', 'utf8')

      // 2. Non-UUID foreign dir -> MUST be preserved
      const nonUuidDir = join(baseDir, 'not-a-uuid')
      mkdirSync(nonUuidDir, { recursive: true })
      writeFileSync(join(nonUuidDir, 'keep.txt'), 'keep', 'utf8')

      // 3. UUID dir without owner marker -> MUST be preserved
      const markerlessId = randomUUID()
      const markerlessDir = join(baseDir, markerlessId)
      mkdirSync(markerlessDir, { recursive: true })
      writeFileSync(join(markerlessDir, 'keep.txt'), 'keep', 'utf8')

      // 4. UUID dir with mismatched owner marker -> MUST be preserved
      const mismatchId = randomUUID()
      const mismatchDir = join(baseDir, mismatchId)
      mkdirSync(mismatchDir, { recursive: true })
      writeFileSync(
        join(mismatchDir, BACKUP_SELF_TEST_OWNER_FILE),
        JSON.stringify({
          schema: 'pv_self_test_owner_v1',
          runId: randomUUID(),
          snapshotId: 'snap-other',
          startedAtMs: Date.now(),
          pid: 1234
        }),
        'utf8'
      )

      // 5. UUID symlink/junction pointing outside -> MUST be refused & target untouched
      const linkId = randomUUID()
      const linkPath = join(baseDir, linkId)
      symlinkSync(foreignOutside, linkPath, process.platform === 'win32' ? 'junction' : 'dir')

      const res = sweepOrphanSelfTestDirs(userDataDir)
      expect(res.removed).toEqual([ownedId])
      expect(existsSync(ownedDir)).toBe(false)
      expect(existsSync(nonUuidDir)).toBe(true)
      expect(existsSync(markerlessDir)).toBe(true)
      expect(existsSync(mismatchDir)).toBe(true)
      expect(existsSync(join(foreignOutside, 'precious.txt'))).toBe(true)
    } finally {
      rmSync(fxRoot, { recursive: true, force: true })
    }
  })

  it('tracks active self-tests, enforces update/conflict/shutdown guards, emits progress, and cancels cleanly', async () => {
    const fx = await createFixture({ encrypted: false })
    try {
      const progressEvents: string[] = []
      let conflictFlag = false
      const selfTestCoord = new BackupSelfTestCoordinator({
        onProgress: (ev) => progressEvents.push(ev.phase),
        isConflictingBackupActive: () => conflictFlag
      })

      // Conflict guard blocks when backup active
      conflictFlag = true
      await expect(
        selfTestCoord.runSelfTest({
          userDataDir: fx.userDataDir,
          backupRepoDir: fx.backupDir,
          snapshotId: fx.snapshotId,
          expectedRepositoryId: fx.repositoryId
        })
      ).rejects.toThrow(/currently running/i)
      conflictFlag = false

      // Update-install guard blocks when update pending
      selfTestCoord.setUpdateInstallPending(true)
      await expect(
        selfTestCoord.runSelfTest({
          userDataDir: fx.userDataDir,
          backupRepoDir: fx.backupDir,
          snapshotId: fx.snapshotId,
          expectedRepositoryId: fx.repositoryId
        })
      ).rejects.toThrow(/update is installing/i)
      selfTestCoord.setUpdateInstallPending(false)

      // Happy path emits progress and sets full_restore_test outcome
      const ok = await selfTestCoord.runSelfTest({
        userDataDir: fx.userDataDir,
        backupRepoDir: fx.backupDir,
        snapshotId: fx.snapshotId,
        expectedRepositoryId: fx.repositoryId
      })
      expect(ok.passed).toBe(true)
      expect(ok.outcome).toBe('full_restore_test')
      expect(ok.cancelled).toBe(false)
      expect(ok.cleanupVerified).toBe(true)
      expect(progressEvents.length).toBeGreaterThan(0)
      expect(progressEvents).toContain('cleaning_up')
      expect(selfTestCoord.isActive()).toBe(false)

      // Cancellation via coordinator during progress produces cancelled outcome + verified cleanup
      const cancelPromise = selfTestCoord.runSelfTest({
        userDataDir: fx.userDataDir,
        backupRepoDir: fx.backupDir,
        snapshotId: fx.snapshotId,
        expectedRepositoryId: fx.repositoryId,
        onProgress: (ev) => {
          if (ev.phase === 'checking_space' || ev.phase === 'restoring_files') {
            selfTestCoord.cancelSelfTest(ev.runId)
          }
        }
      })
      const cancelledRes = await cancelPromise
      expect(cancelledRes.passed).toBe(false)
      expect(cancelledRes.cancelled).toBe(true)
      expect(cancelledRes.outcome).toBe('cancelled')
      expect(cancelledRes.cleanupVerified).toBe(true)
      expect(selfTestCoord.isActive()).toBe(false)

      // Shutdown prevents new tests cleanly
      await selfTestCoord.shutdown()
      await expect(
        selfTestCoord.runSelfTest({
          userDataDir: fx.userDataDir,
          backupRepoDir: fx.backupDir,
          snapshotId: fx.snapshotId
        })
      ).rejects.toThrow(/closing/i)
    } finally {
      fx.catalog.close()
    }
  })
})
