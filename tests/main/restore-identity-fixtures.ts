import { createHash, randomUUID } from 'node:crypto'
import { copyFileSync, mkdirSync, readFileSync, renameSync, statSync } from 'node:fs'
import { extname, join } from 'node:path'
import { expect } from 'vitest'
import { AnnotationJournal } from '../../src/main/services/annotations/journal'
import { CatalogDatabase } from '../../src/main/services/catalog/database'
import { runLocalBackup } from '../../src/main/services/backup/engine'
import { restoreRecoveryPointToIsolatedProfile } from '../../src/main/services/backup/restore'
import { copyAndVerifyFileToVault } from '../../src/main/services/vault/copier'
import { initializeVault } from '../../src/main/services/vault/identity'

function digest(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

// Only source copies within the caller's disposable test root are taken offline.
export async function restoreIdentityFixtures(
  root: string,
  fixtureDir: string,
  files: string[]
): Promise<(name: string) => string> {
  const userDataDir = join(root, 'profile')
  const annotationsDir = join(userDataDir, 'annotations')
  const sourceDir = join(root, 'sources')
  const vaultPath = join(root, 'vault')
  const backupRepoDir = join(root, 'backup')
  for (const dir of [userDataDir, sourceDir, backupRepoDir]) mkdirSync(dir)
  const catalogPath = join(userDataDir, 'vault-catalog.db')
  const journal = new AnnotationJournal({
    storageDir: annotationsDir,
    sourceRoots: () => [sourceDir],
    vaultPath: () => vaultPath
  })
  await journal.initialize()
  const catalog = CatalogDatabase.open({ catalogPath, journal })
  const manifest = new Map<string, { relativePath: string; sha256: string }>()
  try {
    const vault = initializeVault({ vaultPath, vaultName: 'Offline identity acceptance' })
    const { vaultId } = vault
    catalog.registerVault({
      vaultId,
      vaultPath,
      name: vault.vaultName,
      createdAtMs: vault.createdAtMs
    })
    for (const fileName of files) {
      const originalPath = join(sourceDir, fileName)
      copyFileSync(join(fixtureDir, fileName), originalPath)
      const { size: byteSize, birthtimeMs, mtimeMs } = statSync(originalPath)
      const sha256 = digest(originalPath)
      const extension = extname(fileName)
      const now = Date.now()
      catalog.persistDiscoveryBatch(sourceDir, [
        {
          originalPath,
          fileName,
          extension,
          category: 'photo',
          byteSize,
          birthtimeMs,
          mtimeMs,
          discoveredAtMs: now
        }
      ])
      catalog.recordHashObservationsBatch([
        {
          originalPath,
          sha256,
          observedByteSize: byteSize,
          observedMtimeMs: mtimeMs,
          hashedAtMs: now
        }
      ])
      const loc = catalog.getFileLocationByPath(originalPath)!
      const hash = catalog.getHashObservationsForFile(loc.id).items[0]!
      const copied = await copyAndVerifyFileToVault({
        vaultPath,
        vaultId,
        importJobId: 'restored-identity',
        source: {
          fileLocationId: loc.id,
          discoveryObservationId: loc.discoveryObservationId!,
          originalPath,
          fileName,
          extension,
          category: 'photo',
          recordedFacts: {
            byteSize,
            filesystemBirthtimeMs: birthtimeMs,
            filesystemMtimeMs: mtimeMs,
            firstDiscoveredAtMs: loc.firstDiscoveredAtMs,
            lastSeenAtMs: loc.lastSeenAtMs,
            hashObservationId: hash.id,
            hashVerifiedAtMs: hash.hashedAtMs
          },
          inferredMetadata: { inferredCaptureTimeMs: null },
          reviewDecisions: { isPreferred: false, duplicateReviewStatus: null },
          expectedSha256: sha256,
          expectedByteSize: byteSize
        }
      })
      if (copied.status !== 'success')
        throw new Error('Fixture copy failed for ' + fileName + ': ' + copied.status)
      const { relativePath, manifestRelativePath } = copied
      catalog.recordVaultCopy({
        vaultId,
        sha256,
        byteSize,
        relativePath,
        manifestRelativePath,
        verifiedAtMs: now
      })
      manifest.set(fileName, { relativePath, sha256 })
    }
    // Earlier synchronous journals have no pending queue.
    if ('drainPendingWrites' in journal && typeof journal.drainPendingWrites === 'function') {
      await journal.drainPendingWrites()
    }
  } finally {
    catalog.close()
  }
  const recoverySecret = randomUUID()
  const snapshotId = '2026-12-28T00-00-00-000Z_abc12345'
  await runLocalBackup({
    jobId: 'identity-backup',
    snapshotId,
    backupRepoDir,
    catalogPath,
    annotationsDir,
    userDataDir,
    sourceRoots: [sourceDir],
    vaultRoots: [vaultPath],
    appVersion: '0.1.4',
    encryptionMode: 'aes-256-gcm-v1',
    recoverySecret
  })
  for (const dir of [sourceDir, vaultPath, userDataDir]) renameSync(dir, dir + '-offline')
  const targetVaultDir = join(root, 'restored-vault')
  const targetProfileDir = join(root, 'restored-profile')
  await restoreRecoveryPointToIsolatedProfile({
    restoreJobId: 'identity-restore',
    snapshotId,
    backupRepoDir,
    recoverySecret,
    targetProfileDir,
    targetVaultDir
  })
  const restored = CatalogDatabase.open({ catalogPath: join(targetProfileDir, 'vault-catalog.db') })
  try {
    expect(restored.queryFileLocations({ limit: 100 }).items).toHaveLength(files.length)
    for (const [name, entry] of manifest) {
      expect(digest(join(targetVaultDir, entry.relativePath))).toBe(entry.sha256)
      expect(digest(join(fixtureDir, name))).toBe(entry.sha256)
    }
  } finally {
    restored.close()
  }
  return (name) => {
    const entry = manifest.get(name)
    if (!entry) throw new Error('Missing restored fixture ' + name)
    return join(targetVaultDir, entry.relativePath)
  }
}
