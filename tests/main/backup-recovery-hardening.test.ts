// @vitest-environment node
/**
 * Personal Vault — Audit Batch 1 Workstream 3:
 * Hardening tests for catalog recovery O_EXCL fallback, ownership cleanup,
 * SQLite sidecar preservation, preflight free-space checks, and restore safety.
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
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AnnotationJournal } from '../../src/main/services/annotations/journal'
import {
  cleanupInterruptedCatalogRecoveryTarget,
  inspectRecoveredProfileStatus,
  recoverCatalogFromVaultManifests,
  RECOVERY_IN_PROGRESS_MARKER
} from '../../src/main/services/backup/catalog-recovery'
import { runLocalBackup } from '../../src/main/services/backup/engine'
import {
  restoreRecoveryPointToIsolatedProfile,
  verifyRecoveryPoint
} from '../../src/main/services/backup/restore'
import { CatalogDatabase } from '../../src/main/services/catalog/database'
import { initializeVault } from '../../src/main/services/vault/identity'
import { writeVaultManifest } from '../../src/main/services/vault/manifest'
import type { VaultManifest } from '../../src/main/services/vault/types'

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex')
}

describe('Workstream 3 — Catalog Recovery & Restore Hardening', () => {
  let rootDir: string
  let userDataDir: string
  let catalogPath: string
  let annotationsDir: string
  let sourceDir: string
  let vaultDir: string
  let backupDir: string
  let photoBytes: Buffer
  let photoSha256: string
  let catalog: CatalogDatabase

  beforeEach(async () => {
    rootDir = mkdtempSync(join(tmpdir(), 'pv-batch1-ws3-'))
    userDataDir = join(rootDir, 'userData')
    catalogPath = join(userDataDir, 'vault-catalog.db')
    annotationsDir = join(userDataDir, 'annotations')
    sourceDir = join(rootDir, 'sources')
    vaultDir = join(rootDir, 'vault')
    backupDir = join(rootDir, 'backup-repo')
    mkdirSync(userDataDir, { recursive: true })
    mkdirSync(sourceDir, { recursive: true })
    mkdirSync(backupDir, { recursive: true })

    photoBytes = Buffer.from('synthetic-ws3-photo-payload-bytes-0123456789')
    photoSha256 = sha256Hex(photoBytes)
    const photoFile = join(sourceDir, 'sample.jpg')
    writeFileSync(photoFile, photoBytes)
    const st = statSync(photoFile)

    const journal = new AnnotationJournal({
      storageDir: annotationsDir,
      sourceRoots: () => [sourceDir],
      vaultPath: () => vaultDir
    })
    await journal.initialize()
    catalog = CatalogDatabase.open({ catalogPath, journal })
    const now = Date.now()
    catalog.persistDiscoveryBatch(sourceDir, [
      {
        originalPath: photoFile,
        fileName: 'sample.jpg',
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
    const identity = initializeVault({ vaultPath: vaultDir, vaultName: 'WS3 Vault' })
    catalog.registerVault({
      vaultId: identity.vaultId,
      vaultPath: vaultDir,
      name: identity.vaultName,
      createdAtMs: identity.createdAtMs
    })
    const prefix = photoSha256.slice(0, 2)
    const payloadRel = `files/${prefix}/${photoSha256}/sample.jpg`
    const manifestRel = `files/${prefix}/${photoSha256}/manifest.json`
    mkdirSync(join(vaultDir, 'files', prefix, photoSha256), { recursive: true })
    writeFileSync(join(vaultDir, payloadRel), photoBytes)
    const jobId = randomUUID()
    const manifest: VaultManifest = {
      formatVersion: 1,
      vaultId: identity.vaultId,
      sha256: photoSha256,
      byteSize: photoBytes.length,
      managedCopy: {
        relativePath: payloadRel,
        fileName: 'sample.jpg',
        publishedAtMs: now,
        verifiedSha256: photoSha256,
        verifiedByteSize: photoBytes.length
      },
      sources: [
        {
          fileLocationId: loc.id,
          originalPath: photoFile,
          fileName: 'sample.jpg',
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
            importJobId: jobId,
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
    writeVaultManifest(vaultDir, manifest, jobId)
    catalog.recordVaultCopy({
      vaultId: identity.vaultId,
      sha256: photoSha256,
      byteSize: photoBytes.length,
      relativePath: payloadRel,
      manifestRelativePath: manifestRel,
      verifiedAtMs: now
    })
  })

  afterEach(() => {
    catalog.close()
    rmSync(rootDir, { recursive: true, force: true })
  })

  it('falls back cleanly to exclusive O_EXCL copy when linkSync is denied (EPERM/EACCES/ENOTSUP) and reports progress', async () => {
    for (const [idx, code] of (['EPERM', 'EACCES', 'ENOTSUP'] as const).entries()) {
      const targetProfileDir = join(rootDir, `recovered-fallback-${idx}`)
      const phases: string[] = []

      const report = await recoverCatalogFromVaultManifests({
        sourceVaultDir: vaultDir,
        targetProfileDir,
        activeUserDataDir: userDataDir,
        activeSourceRoots: [sourceDir],
        activeVaultPaths: [vaultDir],
        onProgress: (p) => phases.push(p.phase),
        publishOps: {
          linkSync: () => {
            const err = new Error(`${code}: hard links denied`) as NodeJS.ErrnoException
            err.code = code
            throw err
          }
        }
      })

      expect(report.recoveredVaultCopies).toBe(1)
      expect(existsSync(join(targetProfileDir, 'vault-catalog.db'))).toBe(true)
      expect(sha256Hex(readFileSync(join(targetProfileDir, 'vault-catalog.db')))).toBe(
        report.catalogSha256
      )
      expect(inspectRecoveredProfileStatus(targetProfileDir).status).toBe('complete')
      expect(phases).toContain('publishing')
      expect(phases).toContain('completed')
    }
  })

  it('preserves foreign catalog & SQLite sidecar during exclusive_copy fallback failure and cleanup', async () => {
    const targetProfileDir = join(rootDir, 'recovered-foreign-sidecar')
    const jobId = 'ws3-sidecar-job'
    const foreignDb = Buffer.from('FOREIGN-DATABASE-BYTES')
    const foreignWal = Buffer.from('FOREIGN-WAL-BYTES')

    await expect(
      recoverCatalogFromVaultManifests({
        sourceVaultDir: vaultDir,
        targetProfileDir,
        activeUserDataDir: userDataDir,
        activeSourceRoots: [sourceDir],
        activeVaultPaths: [vaultDir],
        recoveryJobId: jobId,
        onPhase: (phase) => {
          if (phase === 'after_record_staged_hash') {
            writeFileSync(join(targetProfileDir, 'vault-catalog.db'), foreignDb)
            writeFileSync(join(targetProfileDir, 'vault-catalog.db-wal'), foreignWal)
          }
        },
        publishOps: {
          linkSync: () => {
            const err = new Error('EPERM: hard link denied') as NodeJS.ErrnoException
            err.code = 'EPERM'
            throw err
          }
        }
      })
    ).rejects.toThrow(/already exists|appeared before publication/i)

    expect(existsSync(join(targetProfileDir, RECOVERY_IN_PROGRESS_MARKER))).toBe(true)
    await cleanupInterruptedCatalogRecoveryTarget({
      targetProfileDir,
      expectedRecoveryJobId: jobId
    })
    expect(readFileSync(join(targetProfileDir, 'vault-catalog.db')).equals(foreignDb)).toBe(true)
    expect(readFileSync(join(targetProfileDir, 'vault-catalog.db-wal')).equals(foreignWal)).toBe(
      true
    )
  })

  it('fails closed with insufficient_space before creating restore target dirs when statfs reports low space', async () => {
    const snapId = '2026-12-27T06-00-00-000Z_1234abcd'
    await runLocalBackup({
      jobId: 'ws3-backup-1',
      snapshotId: snapId,
      backupRepoDir: backupDir,
      catalogPath,
      annotationsDir,
      userDataDir,
      sourceRoots: [sourceDir],
      vaultRoots: [vaultDir],
      appVersion: '0.1.4'
    })

    const targetProfileDir = join(rootDir, 'restore-low-space', 'profile')
    const targetVaultDir = join(rootDir, 'restore-low-space', 'vault')

    await expect(
      restoreRecoveryPointToIsolatedProfile({
        backupRepoDir: backupDir,
        snapshotId: snapId,
        targetProfileDir,
        targetVaultDir,
        activeUserDataDir: userDataDir,
        activeSourceRoots: [sourceDir],
        activeVaultRoots: [vaultDir],
        hooks: {
          statfsSync: (() => ({
            type: 0,
            bsize: 4096,
            blocks: 1000,
            bfree: 1,
            bavail: 1,
            files: 100,
            ffree: 100
          })) as unknown as typeof import('node:fs').statfsSync
        }
      })
    ).rejects.toMatchObject({ code: 'insufficient_space' })

    expect(existsSync(targetProfileDir)).toBe(false)
    expect(existsSync(targetVaultDir)).toBe(false)

    // Verify recovery point still passes full in-memory streaming verification & restores cleanly
    const verified = await verifyRecoveryPoint({
      backupRepoDir: backupDir,
      snapshotId: snapId
    })
    expect(verified.verifiedFileCount).toBeGreaterThanOrEqual(1)

    const phases: string[] = []
    const restored = await restoreRecoveryPointToIsolatedProfile({
      backupRepoDir: backupDir,
      snapshotId: snapId,
      targetProfileDir,
      targetVaultDir,
      activeUserDataDir: userDataDir,
      activeSourceRoots: [sourceDir],
      activeVaultRoots: [vaultDir],
      onProgress: (p) => phases.push(p.phase)
    })
    expect(restored.verifiedFileCount).toBeGreaterThanOrEqual(1)
    expect(phases).toContain('checking_space')
    expect(phases).toContain('restoring_files')
    expect(phases).toContain('restoring_catalog')
    expect(phases).toContain('completed')
  })

  it('fails closed on exclusive_copy cleanup when publishedFileIdentity is missing (preserves 0-byte and foreign catalogs)', async () => {
    const targetDir = join(rootDir, 'rec-no-identity')
    mkdirSync(join(targetDir, '.pv-recovery-temp'), { recursive: true })
    const foreignDbPath = join(targetDir, 'vault-catalog.db')
    writeFileSync(foreignDbPath, Buffer.alloc(0))
    writeFileSync(
      join(targetDir, RECOVERY_IN_PROGRESS_MARKER),
      JSON.stringify({
        formatVersion: 1,
        schema: 'pv_recovery_in_progress_v1',
        recoveryJobId: 'job-no-id',
        vaultId: randomUUID(),
        sourceVaultDir: vaultDir,
        targetProfileDir: targetDir,
        stagedCatalogSha256: sha256Hex('staged-db'),
        publishMethod: 'exclusive_copy',
        publishedFileIdentity: null,
        startedAtMs: Date.now()
      })
    )

    await cleanupInterruptedCatalogRecoveryTarget({
      targetProfileDir: targetDir,
      expectedRecoveryJobId: 'job-no-id'
    })
    expect(existsSync(foreignDbPath)).toBe(true)

    // Same fail-closed check when foreign catalog happens to share the same SHA-256 without inode proof
    const matchingContent = Buffer.from('foreign-catalog-same-bytes')
    const targetDir2 = join(rootDir, 'rec-same-sha-no-id')
    mkdirSync(join(targetDir2, '.pv-recovery-temp'), { recursive: true })
    const foreignDbPath2 = join(targetDir2, 'vault-catalog.db')
    writeFileSync(foreignDbPath2, matchingContent)
    writeFileSync(
      join(targetDir2, RECOVERY_IN_PROGRESS_MARKER),
      JSON.stringify({
        formatVersion: 1,
        schema: 'pv_recovery_in_progress_v1',
        recoveryJobId: 'job-same-sha',
        vaultId: randomUUID(),
        sourceVaultDir: vaultDir,
        targetProfileDir: targetDir2,
        stagedCatalogSha256: sha256Hex(matchingContent),
        publishMethod: 'exclusive_copy',
        publishedFileIdentity: null,
        startedAtMs: Date.now()
      })
    )

    await cleanupInterruptedCatalogRecoveryTarget({
      targetProfileDir: targetDir2,
      expectedRecoveryJobId: 'job-same-sha'
    })
    expect(existsSync(foreignDbPath2)).toBe(true)
    expect(readFileSync(foreignDbPath2).equals(matchingContent)).toBe(true)
  })

  it('refuses to overwrite a competing .pv-recovery-complete.json and emits totalCount: null for empty vault progress', async () => {
    const emptyVaultDir = join(rootDir, 'empty-vault')
    initializeVault({ vaultPath: emptyVaultDir, vaultName: 'Empty Vault' })
    const targetDir = join(rootDir, 'rec-empty')
    const totalCounts: Array<number | null> = []

    const report = await recoverCatalogFromVaultManifests({
      sourceVaultDir: emptyVaultDir,
      targetProfileDir: targetDir,
      activeUserDataDir: userDataDir,
      activeSourceRoots: [sourceDir],
      activeVaultPaths: [vaultDir],
      onProgress: (p) => totalCounts.push(p.totalCount)
    })
    expect(report.recoveredVaultCopies).toBe(0)
    expect(totalCounts.every((c) => c === null)).toBe(true)
    expect(inspectRecoveredProfileStatus(targetDir).status).toBe('complete')

    // Pre-existing competing complete marker must not be overwritten
    const competingDir = join(rootDir, 'rec-competing-complete')
    mkdirSync(competingDir, { recursive: true })
    const competingComplete = join(competingDir, '.pv-recovery-complete.json')
    const sentinel = JSON.stringify({ sentinel: 'do-not-overwrite' })
    writeFileSync(competingComplete, sentinel)

    await expect(
      recoverCatalogFromVaultManifests({
        sourceVaultDir: emptyVaultDir,
        targetProfileDir: competingDir,
        activeUserDataDir: userDataDir,
        activeSourceRoots: [sourceDir],
        activeVaultPaths: [vaultDir]
      })
    ).rejects.toThrow()
    expect(readFileSync(competingComplete, 'utf8')).toBe(sentinel)
  })
})
