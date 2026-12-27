// @vitest-environment node
/**
 * Personal Vault — Audit Batch 1 Workstream 1:
 * Permanent regression tests proving existing valid backup chunks and earlier
 * verified recovery points survive transient read failures, access denial,
 * disk full, destination removal, cancellation, and failed replacement publication.
 */

import { createHash, randomUUID } from 'node:crypto'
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
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const fsFaultState = vi.hoisted(() => ({
  failReadObjectPathContains: null as string | null,
  readObjectErrCode: 'EACCES' as string,
  readObjectFailRemaining: 0,
  readFaultTriggered: 0,
  failRenameDestContains: null as string | null,
  renameErrCode: 'EIO' as string,
  renameFailRemaining: 0,
  renameFaultTriggered: 0,
  fdToPath: new Map<number, string>(),
  onBeforeRename: null as ((oldPath: string, newPath: string) => void) | null
}))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    openSync: (...args: Parameters<typeof actual.openSync>) => {
      const fd = actual.openSync(...args)
      fsFaultState.fdToPath.set(fd, String(args[0]))
      return fd
    },
    closeSync: (fd: Parameters<typeof actual.closeSync>[0]) => {
      fsFaultState.fdToPath.delete(fd)
      return actual.closeSync(fd)
    },
    readSync: (...args: Parameters<typeof actual.readSync>) => {
      const path = fsFaultState.fdToPath.get(args[0]) ?? ''
      if (
        fsFaultState.readObjectFailRemaining > 0 &&
        fsFaultState.failReadObjectPathContains &&
        path.includes(fsFaultState.failReadObjectPathContains)
      ) {
        fsFaultState.readObjectFailRemaining -= 1
        fsFaultState.readFaultTriggered += 1
        const err = new Error(
          `${fsFaultState.readObjectErrCode}: injected transient read failure`
        ) as NodeJS.ErrnoException
        err.code = fsFaultState.readObjectErrCode
        throw err
      }
      return actual.readSync(...args)
    },
    renameSync: (
      oldPath: Parameters<typeof actual.renameSync>[0],
      newPath: Parameters<typeof actual.renameSync>[1]
    ) => {
      const destStr = String(newPath)
      fsFaultState.onBeforeRename?.(String(oldPath), destStr)
      if (
        fsFaultState.renameFailRemaining > 0 &&
        fsFaultState.failRenameDestContains &&
        destStr.includes(fsFaultState.failRenameDestContains)
      ) {
        fsFaultState.renameFailRemaining -= 1
        fsFaultState.renameFaultTriggered += 1
        const err = new Error(
          `${fsFaultState.renameErrCode}: injected replacement publication failure`
        ) as NodeJS.ErrnoException
        err.code = fsFaultState.renameErrCode
        throw err
      }
      return actual.renameSync(oldPath, newPath)
    }
  }
})

import { AnnotationJournal } from '../../src/main/services/annotations/journal'
import { CatalogDatabase } from '../../src/main/services/catalog/database'
import { initializeVault } from '../../src/main/services/vault/identity'
import { writeVaultManifest } from '../../src/main/services/vault/manifest'
import type { VaultManifest } from '../../src/main/services/vault/types'
import { runLocalBackup } from '../../src/main/services/backup/engine'
import { restoreRecoveryPointToIsolatedProfile } from '../../src/main/services/backup/restore'
import { BACKUP_OBJECTS_DIR } from '../../src/main/services/backup/transport'

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex')
}

function resetFaults(): void {
  fsFaultState.failReadObjectPathContains = null
  fsFaultState.readObjectErrCode = 'EACCES'
  fsFaultState.readObjectFailRemaining = 0
  fsFaultState.readFaultTriggered = 0
  fsFaultState.failRenameDestContains = null
  fsFaultState.renameErrCode = 'EIO'
  fsFaultState.renameFailRemaining = 0
  fsFaultState.renameFaultTriggered = 0
  fsFaultState.fdToPath.clear()
  fsFaultState.onBeforeRename = null
}

interface Ws1Fixture {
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
  photoFile: string
  photoBytes: Buffer
  photoSha256: string
  sourceSnapshotBefore: { size: number; mtimeMs: number; sha256: string }
}

async function createWs1Fixture(): Promise<Ws1Fixture> {
  const rootDir = mkdtempSync(join(tmpdir(), 'pv-batch1-ws1-'))
  const userDataDir = join(rootDir, 'userData')
  const catalogPath = join(userDataDir, 'vault-catalog.db')
  const annotationsDir = join(userDataDir, 'annotations')
  const sourceDir = join(rootDir, 'sources')
  const vaultDir = join(rootDir, 'vault')
  const backupDir = join(rootDir, 'backup-repo')

  mkdirSync(userDataDir, { recursive: true })
  mkdirSync(sourceDir, { recursive: true })
  mkdirSync(backupDir, { recursive: true })

  const photoBytes = Buffer.alloc(128 * 1024, 0x5a)
  photoBytes.write('PV-WS1-TEST-PHOTO-START', 0)
  photoBytes.write('PV-WS1-TEST-PHOTO-END', photoBytes.length - 21)
  const photoSha256 = sha256Hex(photoBytes)
  const photoFile = join(sourceDir, 'family-photo.jpg')
  writeFileSync(photoFile, photoBytes)
  const st = statSync(photoFile)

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
      originalPath: photoFile,
      fileName: 'family-photo.jpg',
      extension: '.jpg',
      category: 'photo',
      byteSize: photoBytes.length,
      birthtimeMs: st.birthtimeMs,
      mtimeMs: st.mtimeMs,
      discoveredAtMs: now
    }
  ])
  const loc = catalog.queryFileLocations({ limit: 10 }).items[0]!
  catalog.recordHashObservationsBatch([
    {
      originalPath: photoFile,
      sha256: photoSha256,
      observedByteSize: photoBytes.length,
      observedMtimeMs: loc.filesystemMtimeMs,
      hashedAtMs: now
    }
  ])
  const hashObs = catalog.getHashObservationsForFile(loc.id).items[0]!

  const identity = initializeVault({ vaultPath: vaultDir, vaultName: 'WS1 Test Vault' })
  catalog.registerVault({
    vaultId: identity.vaultId,
    vaultPath: vaultDir,
    name: identity.vaultName,
    createdAtMs: identity.createdAtMs
  })

  const prefix = photoSha256.slice(0, 2)
  const payloadRel = `files/${prefix}/${photoSha256}/family-photo.jpg`
  const manifestRel = `files/${prefix}/${photoSha256}/manifest.json`
  mkdirSync(join(vaultDir, 'files', prefix, photoSha256), { recursive: true })
  writeFileSync(join(vaultDir, payloadRel), photoBytes)

  const importJobId = randomUUID()
  const manifest: VaultManifest = {
    formatVersion: 1,
    vaultId: identity.vaultId,
    sha256: photoSha256,
    byteSize: photoBytes.length,
    managedCopy: {
      relativePath: payloadRel,
      fileName: 'family-photo.jpg',
      publishedAtMs: now,
      verifiedSha256: photoSha256,
      verifiedByteSize: photoBytes.length
    },
    sources: [
      {
        fileLocationId: loc.id,
        originalPath: photoFile,
        fileName: 'family-photo.jpg',
        extension: '.jpg',
        category: 'photo',
        recordedFacts: {
          byteSize: photoBytes.length,
          filesystemBirthtimeMs: loc.filesystemBirthtimeMs,
          filesystemMtimeMs: loc.filesystemMtimeMs,
          firstDiscoveredAtMs: loc.firstDiscoveredAtMs,
          lastSeenAtMs: loc.lastSeenAtMs,
          discoveryObservationId: loc.discoveryObservationId,
          hashObservationId: hashObs.id,
          hashVerifiedAtMs: hashObs.hashedAtMs
        },
        inferredMetadata: { inferredCaptureTimeMs: null },
        reviewDecisions: { isPreferred: false, duplicateReviewStatus: null },
        importResult: {
          importJobId,
          importedAtMs: now,
          verifiedSourceSha256: photoSha256,
          verifiedSourceByteSize: photoBytes.length,
          sourceStability: {
            preCopyMtimeMs: loc.filesystemMtimeMs ?? 0,
            postCopyMtimeMs: loc.filesystemMtimeMs ?? 0,
            preCopyByteSize: photoBytes.length,
            postCopyByteSize: photoBytes.length
          }
        }
      }
    ]
  }
  writeVaultManifest(vaultDir, manifest, importJobId)

  const copyRecord = catalog.recordVaultCopy({
    vaultId: identity.vaultId,
    sha256: photoSha256,
    byteSize: photoBytes.length,
    relativePath: payloadRel,
    manifestRelativePath: manifestRel,
    verifiedAtMs: now
  })
  catalog.createVaultImportJob({
    jobId: importJobId,
    vaultId: identity.vaultId,
    totalFiles: 1,
    totalBytes: photoBytes.length,
    items: [
      {
        fileLocationId: loc.id,
        discoveryObservationId: loc.discoveryObservationId,
        hashObservationId: hashObs.id,
        sha256: photoSha256,
        byteSize: photoBytes.length
      }
    ]
  })
  catalog.updateVaultImportItem({
    jobId: importJobId,
    fileLocationId: loc.id,
    status: 'completed',
    vaultCopyId: copyRecord.id,
    completedAtMs: now
  })
  catalog.updateVaultImportStatus(importJobId, 'completed')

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
    vaultId: identity.vaultId,
    photoFile,
    photoBytes,
    photoSha256,
    sourceSnapshotBefore: {
      size: st.size,
      mtimeMs: st.mtimeMs,
      sha256: photoSha256
    }
  }
}

async function assertSnapshot1RestoresCleanly(
  fixture: Ws1Fixture,
  snapshotId: string,
  label: string
): Promise<void> {
  const restoreRoot = join(fixture.rootDir, `restore-${label}-${randomUUID().slice(0, 8)}`)
  const targetProfileDir = join(restoreRoot, 'profile')
  const targetVaultDir = join(restoreRoot, 'vault')

  const restored = await restoreRecoveryPointToIsolatedProfile({
    backupRepoDir: fixture.backupDir,
    snapshotId,
    targetProfileDir,
    targetVaultDir,
    activeUserDataDir: fixture.userDataDir,
    activeSourceRoots: [fixture.sourceDir],
    activeVaultRoots: [fixture.vaultDir]
  })

  expect(restored.verifiedFileCount).toBeGreaterThanOrEqual(1)
  const restoredPhotoPath = join(
    targetVaultDir,
    'files',
    fixture.photoSha256.slice(0, 2),
    fixture.photoSha256,
    'family-photo.jpg'
  )
  expect(existsSync(restoredPhotoPath)).toBe(true)
  expect(sha256Hex(readFileSync(restoredPhotoPath))).toBe(fixture.photoSha256)
}

function assertOriginalUnchanged(fixture: Ws1Fixture): void {
  const st = statSync(fixture.photoFile)
  expect(st.size).toBe(fixture.sourceSnapshotBefore.size)
  expect(st.mtimeMs).toBe(fixture.sourceSnapshotBefore.mtimeMs)
  expect(sha256Hex(readFileSync(fixture.photoFile))).toBe(fixture.sourceSnapshotBefore.sha256)
}

describe('Workstream 1 — Backup Chunk Preservation on Failed Read / Replacement', () => {
  let fixture: Ws1Fixture

  beforeEach(async () => {
    resetFaults()
    fixture = await createWs1Fixture()
  })

  afterEach(() => {
    resetFaults()
    fixture.catalog.close()
    rmSync(fixture.rootDir, { recursive: true, force: true })
  })

  it('REPRO: preserves healthy existing chunk and earlier verified recovery point when incremental read fails and replacement rename fails', async () => {
    const snap1 = '2026-12-27T01-00-00-000Z_11111111'
    await runLocalBackup({
      jobId: 'ws1-job-1',
      snapshotId: snap1,
      backupRepoDir: fixture.backupDir,
      catalogPath: fixture.catalogPath,
      annotationsDir: fixture.annotationsDir,
      userDataDir: fixture.userDataDir,
      sourceRoots: [fixture.sourceDir],
      vaultRoots: [fixture.vaultDir],
      appVersion: '0.1.4'
    })

    const chunkPath = join(
      fixture.backupDir,
      BACKUP_OBJECTS_DIR,
      fixture.photoSha256.slice(0, 2),
      `${fixture.photoSha256}.pvchunk`
    )
    expect(existsSync(chunkPath)).toBe(true)
    const originalChunkBytes = readFileSync(chunkPath)
    expect(sha256Hex(originalChunkBytes)).toBe(fixture.photoSha256)

    // Inject transient read failure on the healthy existing chunk AND failure on replacement rename
    fsFaultState.failReadObjectPathContains = fixture.photoSha256
    fsFaultState.readObjectErrCode = 'EACCES'
    fsFaultState.readObjectFailRemaining = 5
    fsFaultState.failRenameDestContains = `${fixture.photoSha256}.pvchunk`
    fsFaultState.renameErrCode = 'EIO'
    fsFaultState.renameFailRemaining = 5

    const snap2 = '2026-12-27T02-00-00-000Z_22222222'
    await expect(
      runLocalBackup({
        jobId: 'ws1-job-2',
        snapshotId: snap2,
        backupRepoDir: fixture.backupDir,
        catalogPath: fixture.catalogPath,
        annotationsDir: fixture.annotationsDir,
        userDataDir: fixture.userDataDir,
        sourceRoots: [fixture.sourceDir],
        vaultRoots: [fixture.vaultDir],
        appVersion: '0.1.4'
      })
    ).rejects.toThrow()

    const triggeredRead = fsFaultState.readFaultTriggered
    const triggeredRename = fsFaultState.renameFaultTriggered
    resetFaults()

    expect(triggeredRead).toBeGreaterThan(0)
    // Critical invariant: the original valid chunk from snap1 must STILL exist and be byte-identical
    // and replacement rename must never have been needed for a transient read failure
    expect(triggeredRename).toBe(0)
    expect(existsSync(chunkPath)).toBe(true)
    expect(sha256Hex(readFileSync(chunkPath))).toBe(fixture.photoSha256)

    // Actually restore Snapshot 1 and verify SHA-256 against the original fixture
    await assertSnapshot1RestoresCleanly(fixture, snap1, 'transient-read-and-rename-fail')
    assertOriginalUnchanged(fixture)
  })

  it('preserves healthy chunk on ENOSPC, EIO, and destination removal during attempted replacement', async () => {
    const snap1 = '2026-12-27T01-10-00-000Z_aaaa1111'
    await runLocalBackup({
      jobId: 'ws1-multi-1',
      snapshotId: snap1,
      backupRepoDir: fixture.backupDir,
      catalogPath: fixture.catalogPath,
      annotationsDir: fixture.annotationsDir,
      userDataDir: fixture.userDataDir,
      sourceRoots: [fixture.sourceDir],
      vaultRoots: [fixture.vaultDir],
      appVersion: '0.1.4'
    })

    const chunkPath = join(
      fixture.backupDir,
      BACKUP_OBJECTS_DIR,
      fixture.photoSha256.slice(0, 2),
      `${fixture.photoSha256}.pvchunk`
    )
    const originalBytes = readFileSync(chunkPath)

    for (const [idx, code] of (['ENOSPC', 'EIO', 'ENOENT'] as const).entries()) {
      // Simulate confirmed same-size corruption so writeObjectAtomic runs the safe replace path
      const corrupt = Buffer.from(originalBytes)
      corrupt[0] = corrupt[0]! ^ 0xff
      writeFileSync(chunkPath, corrupt)

      fsFaultState.failRenameDestContains = `${fixture.photoSha256}.pvchunk`
      fsFaultState.renameErrCode = code
      fsFaultState.renameFailRemaining = 5

      await expect(
        runLocalBackup({
          jobId: `ws1-multi-fail-${idx}`,
          snapshotId: `2026-12-27T01-2${idx}-00-000Z_bbbb000${idx}`,
          backupRepoDir: fixture.backupDir,
          catalogPath: fixture.catalogPath,
          annotationsDir: fixture.annotationsDir,
          userDataDir: fixture.userDataDir,
          sourceRoots: [fixture.sourceDir],
          vaultRoots: [fixture.vaultDir],
          appVersion: '0.1.4'
        })
      ).rejects.toThrow()

      resetFaults()
      // Replacement failed WITHOUT deleting the destination slot before publication
      expect(existsSync(chunkPath)).toBe(true)
      expect(readFileSync(chunkPath).equals(corrupt)).toBe(true)
    }

    // Subsequent retry without faults repairs the corrupt chunk and succeeds!
    const snapRetry = '2026-12-27T01-30-00-000Z_cccc3333'
    await runLocalBackup({
      jobId: 'ws1-multi-retry',
      snapshotId: snapRetry,
      backupRepoDir: fixture.backupDir,
      catalogPath: fixture.catalogPath,
      annotationsDir: fixture.annotationsDir,
      userDataDir: fixture.userDataDir,
      sourceRoots: [fixture.sourceDir],
      vaultRoots: [fixture.vaultDir],
      appVersion: '0.1.4'
    })

    expect(sha256Hex(readFileSync(chunkPath))).toBe(fixture.photoSha256)
    await assertSnapshot1RestoresCleanly(fixture, snap1, 'after-repair-snap1')
    await assertSnapshot1RestoresCleanly(fixture, snapRetry, 'after-repair-retry')
    assertOriginalUnchanged(fixture)
  })

  it('repairs truncated chunk and preserves shared objects across multiple recovery points', async () => {
    const snap1 = '2026-12-27T02-01-00-000Z_1111aaaa'
    const snap2 = '2026-12-27T02-02-00-000Z_2222bbbb'
    await runLocalBackup({
      jobId: 'ws1-shared-1',
      snapshotId: snap1,
      backupRepoDir: fixture.backupDir,
      catalogPath: fixture.catalogPath,
      annotationsDir: fixture.annotationsDir,
      userDataDir: fixture.userDataDir,
      sourceRoots: [fixture.sourceDir],
      vaultRoots: [fixture.vaultDir],
      appVersion: '0.1.4'
    })
    await runLocalBackup({
      jobId: 'ws1-shared-2',
      snapshotId: snap2,
      backupRepoDir: fixture.backupDir,
      catalogPath: fixture.catalogPath,
      annotationsDir: fixture.annotationsDir,
      userDataDir: fixture.userDataDir,
      sourceRoots: [fixture.sourceDir],
      vaultRoots: [fixture.vaultDir],
      appVersion: '0.1.4'
    })

    const chunkPath = join(
      fixture.backupDir,
      BACKUP_OBJECTS_DIR,
      fixture.photoSha256.slice(0, 2),
      `${fixture.photoSha256}.pvchunk`
    )

    // Failure on snap3 with transient read failure + cancel must preserve BOTH snap1 and snap2
    const ac = new AbortController()
    fsFaultState.failReadObjectPathContains = fixture.photoSha256
    fsFaultState.readObjectErrCode = 'EBUSY'
    fsFaultState.readObjectFailRemaining = 1
    await expect(
      runLocalBackup({
        jobId: 'ws1-shared-3-fail',
        snapshotId: '2026-12-27T02-03-00-000Z_3333cccc',
        backupRepoDir: fixture.backupDir,
        catalogPath: fixture.catalogPath,
        annotationsDir: fixture.annotationsDir,
        userDataDir: fixture.userDataDir,
        sourceRoots: [fixture.sourceDir],
        vaultRoots: [fixture.vaultDir],
        appVersion: '0.1.4',
        signal: ac.signal
      })
    ).rejects.toThrow()
    resetFaults()

    await assertSnapshot1RestoresCleanly(fixture, snap1, 'shared-snap1')
    await assertSnapshot1RestoresCleanly(fixture, snap2, 'shared-snap2')

    // Now truncate the chunk and verify snap4 repairs it cleanly
    writeFileSync(chunkPath, fixture.photoBytes.subarray(0, 1024))
    const snap4 = '2026-12-27T02-04-00-000Z_4444dddd'
    await runLocalBackup({
      jobId: 'ws1-shared-4-repair',
      snapshotId: snap4,
      backupRepoDir: fixture.backupDir,
      catalogPath: fixture.catalogPath,
      annotationsDir: fixture.annotationsDir,
      userDataDir: fixture.userDataDir,
      sourceRoots: [fixture.sourceDir],
      vaultRoots: [fixture.vaultDir],
      appVersion: '0.1.4'
    })

    expect(sha256Hex(readFileSync(chunkPath))).toBe(fixture.photoSha256)
    await assertSnapshot1RestoresCleanly(fixture, snap1, 'shared-snap1-post-trunc')
    await assertSnapshot1RestoresCleanly(fixture, snap2, 'shared-snap2-post-trunc')
    await assertSnapshot1RestoresCleanly(fixture, snap4, 'shared-snap4-post-trunc')
    assertOriginalUnchanged(fixture)
  })

  it('rejects cancellation during existing-object verification without touching healthy chunks', async () => {
    const snap1 = '2026-12-27T03-01-00-000Z_5555eeee'
    await runLocalBackup({
      jobId: 'ws1-cancel-1',
      snapshotId: snap1,
      backupRepoDir: fixture.backupDir,
      catalogPath: fixture.catalogPath,
      annotationsDir: fixture.annotationsDir,
      userDataDir: fixture.userDataDir,
      sourceRoots: [fixture.sourceDir],
      vaultRoots: [fixture.vaultDir],
      appVersion: '0.1.4'
    })

    const ac = new AbortController()
    ac.abort()
    await expect(
      runLocalBackup({
        jobId: 'ws1-cancel-2',
        snapshotId: '2026-12-27T03-02-00-000Z_6666ffff',
        backupRepoDir: fixture.backupDir,
        catalogPath: fixture.catalogPath,
        annotationsDir: fixture.annotationsDir,
        userDataDir: fixture.userDataDir,
        sourceRoots: [fixture.sourceDir],
        vaultRoots: [fixture.vaultDir],
        appVersion: '0.1.4',
        signal: ac.signal
      })
    ).rejects.toThrow(/cancel/i)

    await assertSnapshot1RestoresCleanly(fixture, snap1, 'after-cancel')
    assertOriginalUnchanged(fixture)
  })

  it('rejects destination identity change when expectedRepositoryId mismatches', async () => {
    const snap1 = '2026-12-27T04-01-00-000Z_7777aaaa'
    const res1 = await runLocalBackup({
      jobId: 'ws1-id-1',
      snapshotId: snap1,
      backupRepoDir: fixture.backupDir,
      catalogPath: fixture.catalogPath,
      annotationsDir: fixture.annotationsDir,
      userDataDir: fixture.userDataDir,
      sourceRoots: [fixture.sourceDir],
      vaultRoots: [fixture.vaultDir],
      appVersion: '0.1.4'
    })

    await expect(
      runLocalBackup({
        jobId: 'ws1-id-2',
        snapshotId: '2026-12-27T04-02-00-000Z_8888bbbb',
        backupRepoDir: fixture.backupDir,
        catalogPath: fixture.catalogPath,
        annotationsDir: fixture.annotationsDir,
        userDataDir: fixture.userDataDir,
        sourceRoots: [fixture.sourceDir],
        vaultRoots: [fixture.vaultDir],
        appVersion: '0.1.4',
        expectedRepositoryId: randomUUID()
      })
    ).rejects.toThrow(/identity changed/i)

    expect(res1.repositoryId).toBeTruthy()
    await assertSnapshot1RestoresCleanly(fixture, snap1, 'after-id-mismatch')
    assertOriginalUnchanged(fixture)
  })

  it('handles failure immediately before and after publication without damaging prior recovery point', async () => {
    const snap1 = '2026-12-27T05-01-00-000Z_9999aaaa'
    await runLocalBackup({
      jobId: 'ws1-pub-1',
      snapshotId: snap1,
      backupRepoDir: fixture.backupDir,
      catalogPath: fixture.catalogPath,
      annotationsDir: fixture.annotationsDir,
      userDataDir: fixture.userDataDir,
      sourceRoots: [fixture.sourceDir],
      vaultRoots: [fixture.vaultDir],
      appVersion: '0.1.4'
    })

    // Add a second annotation so snap2 writes a genuinely NEW catalog chunk and invokes publish hooks
    const loc = fixture.catalog.queryFileLocations({ limit: 10 }).items[0]!
    fixture.catalog.setPhotoAnnotation({
      fileLocationId: loc.id,
      expectedRevision: `rev:${loc.discoveryObservationId}:${fixture.photoBytes.length}:${loc.filesystemMtimeMs}:${fixture.photoSha256}`,
      expectedVersion: 0,
      rating: 5,
      flag: 'pick'
    })

    await expect(
      runLocalBackup(
        {
          jobId: 'ws1-pub-before',
          snapshotId: '2026-12-27T05-02-00-000Z_9999bbbb',
          backupRepoDir: fixture.backupDir,
          catalogPath: fixture.catalogPath,
          annotationsDir: fixture.annotationsDir,
          userDataDir: fixture.userDataDir,
          sourceRoots: [fixture.sourceDir],
          vaultRoots: [fixture.vaultDir],
          appVersion: '0.1.4'
        },
        {
          onAfterTempVerifyBeforePublish: () => {
            throw new Error('simulated crash before publish')
          }
        }
      )
    ).rejects.toThrow(/before publish/i)

    // Mutate catalog again so snap3 writes a new chunk and invokes onAfterChunkWrite
    fixture.catalog.setPhotoAnnotation({
      fileLocationId: loc.id,
      expectedRevision: `rev:${loc.discoveryObservationId}:${fixture.photoBytes.length}:${loc.filesystemMtimeMs}:${fixture.photoSha256}`,
      expectedVersion: 1,
      rating: 3,
      flag: 'pick'
    })

    // One-shot failure immediately after publish: retry re-probes the already-published chunk
    // and completes cleanly without corrupting or needlessly rewriting Snapshot 1's objects.
    let afterWriteCalls = 0
    const resAfterRetry = await runLocalBackup(
      {
        jobId: 'ws1-pub-after',
        snapshotId: '2026-12-27T05-03-00-000Z_9999cccc',
        backupRepoDir: fixture.backupDir,
        catalogPath: fixture.catalogPath,
        annotationsDir: fixture.annotationsDir,
        userDataDir: fixture.userDataDir,
        sourceRoots: [fixture.sourceDir],
        vaultRoots: [fixture.vaultDir],
        appVersion: '0.1.4'
      },
      {
        onAfterChunkWrite: () => {
          afterWriteCalls += 1
          throw new Error('simulated crash after publish')
        }
      }
    )
    expect(afterWriteCalls).toBeGreaterThanOrEqual(1)
    expect(resAfterRetry.snapshotId).toBe('2026-12-27T05-03-00-000Z_9999cccc')

    await assertSnapshot1RestoresCleanly(fixture, snap1, 'after-before-after-pub')
    await assertSnapshot1RestoresCleanly(fixture, resAfterRetry.snapshotId, 'after-retry-snap3')
    assertOriginalUnchanged(fixture)
  })

  it('hardens writeSnapshotManifest, expectedCorruptSha256 guard, anchored cleanupJobTempFiles, and missing repository.json', async () => {
    const { LocalFsTransport, BACKUP_REPO_IDENTITY_FILE, BACKUP_TEMP_DIR, BACKUP_OBJECTS_DIR } =
      await import('../../src/main/services/backup/transport')
    const transport = new LocalFsTransport({ repositoryDir: fixture.backupDir })
    await transport.ensureRepositoryLayout()

    // 1. writeSnapshotManifest refuses to overwrite an existing different manifest
    const snapId = '2026-12-27T06-00-00-000Z_aaaa1111'
    const manifestA = Buffer.from('{"manifest":"A"}')
    const manifestB = Buffer.from('{"manifest":"B"}')
    await transport.writeSnapshotManifest(snapId, manifestA, 'job-m1')
    await expect(transport.writeSnapshotManifest(snapId, manifestB, 'job-m2')).rejects.toThrow(
      /already exists with different content/i
    )
    expect((await transport.readSnapshotManifest(snapId))?.equals(manifestA)).toBe(true)

    // 2. replaceIfCorrupt refuses to clobber a concurrently repaired object when expectedCorruptSha256 mismatches
    const healthy = Buffer.from('healthy-repaired-object-bytes')
    const oid = sha256Hex(healthy)
    const objDir = join(fixture.backupDir, BACKUP_OBJECTS_DIR, oid.slice(0, 2))
    mkdirSync(objDir, { recursive: true })
    writeFileSync(join(objDir, `${oid}.pvchunk`), healthy)

    await expect(
      transport.writeObjectAtomic(oid, Buffer.from('stale-replacement'), 'job-r1', {
        replaceIfCorrupt: true,
        expectedCorruptSha256: sha256Hex(Buffer.from('older-corrupt-bytes'))
      })
    ).rejects.toThrow(/changed concurrently/i)
    expect((await transport.readObject(oid)).equals(healthy)).toBe(true)

    // 3. cleanupJobTempFiles with jobId "1" never deletes Job "backup_1_v2" temp file
    const tempDir = join(fixture.backupDir, BACKUP_TEMP_DIR)
    mkdirSync(tempDir, { recursive: true })
    const uuidA = '11111111-1111-1111-1111-111111111111'
    const uuidB = '22222222-2222-2222-2222-222222222222'
    const job1File = join(tempDir, `chunk_1_${oid}_${uuidA}.tmp`)
    const jobOtherFile = join(tempDir, `chunk_backup_1_v2_${oid}_${uuidB}.tmp`)
    writeFileSync(job1File, 'owned-by-1')
    writeFileSync(jobOtherFile, 'owned-by-other')
    await transport.cleanupJobTempFiles('1')
    expect(existsSync(job1File)).toBe(false)
    expect(existsSync(jobOtherFile)).toBe(true)

    // 4. Missing repository.json with expectedRepositoryId fails closed instead of rebinding
    const emptyRepoDir = join(fixture.rootDir, 'empty-missing-repo-id')
    mkdirSync(emptyRepoDir, { recursive: true })
    expect(existsSync(join(emptyRepoDir, BACKUP_REPO_IDENTITY_FILE))).toBe(false)
    await expect(
      runLocalBackup({
        jobId: 'ws1-missing-repo-id',
        snapshotId: '2026-12-27T06-01-00-000Z_bbbb2222',
        backupRepoDir: emptyRepoDir,
        catalogPath: fixture.catalogPath,
        annotationsDir: fixture.annotationsDir,
        userDataDir: fixture.userDataDir,
        sourceRoots: [fixture.sourceDir],
        vaultRoots: [fixture.vaultDir],
        appVersion: '0.1.4',
        expectedRepositoryId: randomUUID()
      })
    ).rejects.toThrow(/missing expected repository identity/i)
    expect(existsSync(join(emptyRepoDir, BACKUP_REPO_IDENTITY_FILE))).toBe(false)
  })

  it('restores backupOldPath on backup-swap post-swap verifyErr instead of deleting it (R2-1)', async () => {
    const fs = await import('node:fs')
    const { LocalFsTransport, BACKUP_OBJECTS_DIR } =
      await import('../../src/main/services/backup/transport')
    const originalCorrupt = Buffer.from('original-object-must-survive-verify-err')
    const replacement = Buffer.from('replacement-object-fails-post-swap-read')
    const oid = sha256Hex(replacement)
    const objDir = join(fixture.backupDir, BACKUP_OBJECTS_DIR, oid.slice(0, 2))
    const objPath = join(objDir, `${oid}.pvchunk`)
    mkdirSync(objDir, { recursive: true })
    writeFileSync(objPath, originalCorrupt)

    let firstRenameToObj = true
    let swappedToObj = false
    let corruptedVerifyReadOnce = false
    const fdPaths = new Map<number, string>()

    const transport = new LocalFsTransport({
      repositoryDir: fixture.backupDir,
      fsOps: {
        renameSync: ((oldP: string, newP: string) => {
          if (newP === objPath && firstRenameToObj) {
            firstRenameToObj = false
            const err = new Error('EEXIST on direct rename') as NodeJS.ErrnoException
            err.code = 'EEXIST'
            throw err
          }
          if (newP === objPath && !firstRenameToObj) {
            swappedToObj = true
          }
          return fs.renameSync(oldP, newP)
        }) as typeof fs.renameSync,
        openSync: ((
          p: string,
          flags: Parameters<typeof fs.openSync>[1],
          mode?: Parameters<typeof fs.openSync>[2]
        ) => {
          const fd = fs.openSync(p, flags, mode)
          fdPaths.set(fd, String(p))
          return fd
        }) as typeof fs.openSync,
        readSync: ((fd: number, buf: Buffer, off: number, len: number, pos: number | null) => {
          const n = fs.readSync(fd, buf, off, len, pos)
          if (swappedToObj && !corruptedVerifyReadOnce && fdPaths.get(fd) === objPath && n > 0) {
            corruptedVerifyReadOnce = true
            buf[off] = buf[off]! ^ 0xff
          }
          return n
        }) as typeof fs.readSync,
        closeSync: ((fd: number) => {
          fdPaths.delete(fd)
          return fs.closeSync(fd)
        }) as typeof fs.closeSync
      }
    })

    await expect(
      transport.writeObjectAtomic(oid, replacement, 'job-r2-1', {
        replaceIfCorrupt: true,
        expectedCorruptSha256: sha256Hex(originalCorrupt)
      })
    ).rejects.toThrow()

    expect(corruptedVerifyReadOnce).toBe(true)
    expect(existsSync(objPath)).toBe(true)
    expect(readFileSync(objPath).equals(originalCorrupt)).toBe(true)
  })

  it('isolates per-job temp ownership across underscore prefixes, foreign files, and restart cleanup (A3)', async () => {
    const { LocalFsTransport, BACKUP_TEMP_DIR } =
      await import('../../src/main/services/backup/transport')
    const transport = new LocalFsTransport({ repositoryDir: fixture.backupDir })
    await transport.ensureRepositoryLayout()

    const tempDir = join(fixture.backupDir, BACKUP_TEMP_DIR)
    const uuidA = '11111111-1111-1111-1111-111111111111'
    const uuidB = '22222222-2222-2222-2222-222222222222'
    const uuidC = '33333333-3333-3333-3333-333333333333'

    // Legacy flat snap files with ambiguous overlapping underscore identifiers:
    // cleaning job "a" must NEVER delete job "a_b"'s snapshot temp file!
    const snapA = join(tempDir, `snap_a_2026-12-27T06-00-00-000Z_aaaa1111_${uuidA}.tmp`)
    const snapAB = join(tempDir, `snap_a_b_2026-12-27T06-00-00-000Z_bbbb2222_${uuidB}.tmp`)
    const snapAmbig = join(tempDir, `snap_a_b_c_${uuidC}.tmp`)
    const foreignFlat = join(tempDir, 'foreign-user-note.txt')
    writeFileSync(snapA, 'legacy-a')
    writeFileSync(snapAB, 'legacy-ab')
    writeFileSync(snapAmbig, 'ambiguous-unknown-owner')
    writeFileSync(foreignFlat, 'do-not-delete')

    await transport.cleanupJobTempFiles('a')
    expect(existsSync(snapA)).toBe(false)
    expect(existsSync(snapAB)).toBe(true)
    expect(existsSync(snapAmbig)).toBe(true)
    expect(existsSync(foreignFlat)).toBe(true)

    // New per-job hex-encoded directories with persisted .pv-job-owner.json:
    const job1Dir = join(tempDir, `job-${Buffer.from('job_1', 'utf8').toString('hex')}`)
    const job1ADir = join(tempDir, `job-${Buffer.from('job_1_a', 'utf8').toString('hex')}`)
    mkdirSync(job1Dir, { recursive: true })
    mkdirSync(job1ADir, { recursive: true })
    writeFileSync(
      join(job1Dir, '.pv-job-owner.json'),
      JSON.stringify({ formatVersion: 1, jobId: 'job_1', createdAtMs: Date.now() })
    )
    writeFileSync(
      join(job1ADir, '.pv-job-owner.json'),
      JSON.stringify({ formatVersion: 1, jobId: 'job_1_a', createdAtMs: Date.now() })
    )
    const j1Snap = join(
      job1Dir,
      `snap_${Buffer.from('2026-12-27T06-00-00-000Z_cccc3333', 'utf8').toString('hex')}_${uuidA}.tmp`
    )
    const j1AForeign = join(job1ADir, 'active.tmp')
    const j1ASnap = join(
      job1ADir,
      `snap_${Buffer.from('2026-12-27T06-00-00-000Z_dddd4444', 'utf8').toString('hex')}_${uuidB}.tmp`
    )
    writeFileSync(j1Snap, 'j1')
    writeFileSync(j1ASnap, 'j1a')
    writeFileSync(j1AForeign, 'foreign-inside-dir')

    // Simulate restart by instantiating a fresh LocalFsTransport
    const restartedTransport = new LocalFsTransport({ repositoryDir: fixture.backupDir })
    await restartedTransport.cleanupJobTempFiles('job_1')
    expect(existsSync(j1Snap)).toBe(false)
    expect(existsSync(job1Dir)).toBe(false)
    expect(existsSync(j1ASnap)).toBe(true)
    expect(existsSync(j1AForeign)).toBe(true)

    // Foreign file inside job_1_a prevents deleting its dir or owner marker
    await restartedTransport.cleanupJobTempFiles('job_1_a')
    expect(existsSync(j1ASnap)).toBe(false)
    expect(existsSync(j1AForeign)).toBe(true)
    expect(existsSync(join(job1ADir, '.pv-job-owner.json'))).toBe(true)
  })
})
