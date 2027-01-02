// @vitest-environment node
/**
 * Batch 4 Parts C & H — Targeted regression tests:
 * 1. `codec.computeObjectId` matches `encodeChunk().objectId` for plaintext & AES-256-GCM codecs.
 * 2. Incremental backup skips `encodeChunk` for valid reused chunks while keeping 100% read-back verification.
 * 3. `safeRemoveDirectoryTreeBottomUpAsync` refuses symlinks/junctions and foreign/outside directories.
 * 4. `SimulatedGoogleDriveService` + `GoogleDriveTransport` incremental roundtrip preserves 100% SHA-256 integrity.
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AnnotationJournal } from '../../src/main/services/annotations/journal'
import { Aes256GcmObjectCodec, PlaintextObjectCodec } from '../../src/main/services/backup/codec'
import { runBackupWithTransport } from '../../src/main/services/backup/engine'
import { GoogleDriveTransport } from '../../src/main/services/backup/google-drive-transport'
import {
  validateCatalogSqliteFileAsync,
  verifyRemoteRecoveryPoint
} from '../../src/main/services/backup/restore'
import {
  SIMULATED_DRIVE_API_BASE_URL,
  SIMULATED_DRIVE_UPLOAD_BASE_URL,
  SimulatedGoogleDriveService
} from '../../src/main/services/backup/simulated-google-drive'
import { safeRemoveDirectoryTreeBottomUpAsync } from '../../src/main/services/backup/staging-cleanup'
import { CatalogDatabase } from '../../src/main/services/catalog/database'
import { initializeVault } from '../../src/main/services/vault/identity'
import { writeVaultManifest } from '../../src/main/services/vault/manifest'
import type { VaultManifest } from '../../src/main/services/vault/types'
import type { EnabledTestModeConfig } from '../../src/main/test-mode'

const cleanupDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)))
  cleanupDirs.push(dir)
  return dir
}

function sha256Hex(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

function makeTestModeConfig(rootDir: string): EnabledTestModeConfig {
  return {
    enabled: true,
    label: 'TEST MODE',
    appName: 'Personal Vault TEST',
    rootDir,
    userDataDir: join(rootDir, 'profile'),
    updatesDisabled: true,
    assertPathAllowed(targetPath: string, purpose: string): string {
      const abs = resolve(targetPath)
      const normRoot = process.platform === 'win32' ? rootDir.toLowerCase() : rootDir
      const normTarget = process.platform === 'win32' ? abs.toLowerCase() : abs
      if (
        normTarget !== normRoot &&
        !normTarget.startsWith(`${normRoot}${process.platform === 'win32' ? '\\' : '/'}`)
      ) {
        throw new Error(`TEST MODE blocked ${purpose}: outside sandbox`)
      }
      return abs
    }
  }
}

afterEach(() => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()!
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore cleanup errors
    }
  }
})

describe('Batch 4 Parts C & H safety & efficiency checks', () => {
  it('computeObjectId matches encodeChunk().objectId for plaintext and AES-256-GCM codecs', async () => {
    const sample = randomBytes(64 * 1024)
    const sampleSha = sha256Hex(sample)

    const plainCodec = new PlaintextObjectCodec()
    const plainEncoded = await plainCodec.encodeChunk(sample, sampleSha)
    expect(plainCodec.computeObjectId(sample, sampleSha)).toBe(plainEncoded.objectId)

    const { codec: encCodec } = await Aes256GcmObjectCodec.createForNewRepository({
      repositoryId: randomUUID(),
      recoverySecret: 'BATCH4-TEST-SECRET-KEY',
      kdfParams: { N: 1024, r: 8, p: 1, keyLenBytes: 32 }
    })
    try {
      const encEncoded = await encCodec.encodeChunk(sample)
      expect(encCodec.computeObjectId(sample)).toBe(encEncoded.objectId)
      const decoded = await encCodec.decodeChunk(
        encEncoded.storedBytes,
        encEncoded.objectId,
        sampleSha
      )
      expect(decoded.equals(sample)).toBe(true)
    } finally {
      encCodec.dispose()
    }
  })

  it('safeRemoveDirectoryTreeBottomUpAsync preserves symlink/junction targets and foreign directories', async () => {
    const root = makeTempDir('pv-batch4-async-cleanup-')
    const stagingParent = join(root, 'staging')
    const foreignDir = join(root, 'foreign')
    mkdirSync(stagingParent, { recursive: true })
    mkdirSync(foreignDir, { recursive: true })
    writeFileSync(join(foreignDir, 'precious.txt'), 'keep-me', 'utf8')

    // 1. Refuse cleanup when target is outside expectedCanonicalParent
    const outsideRes = await safeRemoveDirectoryTreeBottomUpAsync({
      targetDir: foreignDir,
      expectedCanonicalParent: stagingParent,
      jobId: 'job-outside'
    })
    expect(outsideRes.status).toBe('refused')
    expect(outsideRes.reason).toBe('outside_staging_root')
    expect(existsSync(join(foreignDir, 'precious.txt'))).toBe(true)

    // 2. Refuse cleanup when a nested junction/symlink points to foreignDir
    const ownedDir = join(stagingParent, 'job-owned')
    mkdirSync(ownedDir, { recursive: true })
    writeFileSync(join(ownedDir, 'safe-file.txt'), 'temp', 'utf8')
    const nestedLink = join(ownedDir, 'escape-link')
    try {
      symlinkSync(foreignDir, nestedLink, process.platform === 'win32' ? 'junction' : 'dir')
    } catch {
      return
    }

    const linkRes = await safeRemoveDirectoryTreeBottomUpAsync({
      targetDir: ownedDir,
      expectedCanonicalParent: stagingParent,
      jobId: 'job-owned'
    })
    expect(linkRes.status).toBe('refused')
    expect(linkRes.reason).toBe('nested_symlink_or_junction')
    expect(existsSync(join(ownedDir, 'safe-file.txt'))).toBe(true)
    expect(existsSync(join(foreignDir, 'precious.txt'))).toBe(true)

    // 3. Clean regular directory safely after removing the link itself
    rmSync(nestedLink, { recursive: true, force: true })
    const cleanRes = await safeRemoveDirectoryTreeBottomUpAsync({
      targetDir: ownedDir,
      expectedCanonicalParent: stagingParent,
      jobId: 'job-owned'
    })
    expect(cleanRes.status).toBe('cleaned')
    expect(existsSync(ownedDir)).toBe(false)
    expect(existsSync(join(foreignDir, 'precious.txt'))).toBe(true)
  })

  it('SimulatedGoogleDriveService incremental backup skips re-encryption on reused chunks and preserves 100% SHA-256 integrity', async () => {
    const root = makeTempDir('pv-batch4-sim-drive-')
    const userDataDir = join(root, 'profile')
    const catalogPath = join(userDataDir, 'vault-catalog.db')
    const annotationsDir = join(userDataDir, 'annotations')
    const sourceDir = join(root, 'sources')
    const vaultDir = join(root, 'vault')
    mkdirSync(userDataDir, { recursive: true })
    mkdirSync(sourceDir, { recursive: true })

    const fileBytes = randomBytes(128 * 1024)
    const fileSha = sha256Hex(fileBytes)
    const sourcePath = join(sourceDir, 'sample.bin')
    writeFileSync(sourcePath, fileBytes)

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
          originalPath: sourcePath,
          fileName: 'sample.bin',
          extension: '.bin',
          category: 'document',
          byteSize: fileBytes.length,
          birthtimeMs: now - 1000,
          mtimeMs: now - 1000,
          discoveredAtMs: now
        }
      ])
      const loc = catalog.queryFileLocations({ limit: 10 }).items[0]!
      catalog.recordHashObservationsBatch([
        {
          originalPath: sourcePath,
          sha256: fileSha,
          observedByteSize: fileBytes.length,
          observedMtimeMs: loc.filesystemMtimeMs,
          hashedAtMs: now
        }
      ])
      const hashObs = catalog.getHashObservationsForFile(loc.id).items[0]!

      const identity = initializeVault({ vaultPath: vaultDir, vaultName: 'Sim Drive Vault' })
      catalog.registerVault({
        vaultId: identity.vaultId,
        vaultPath: vaultDir,
        name: identity.vaultName,
        createdAtMs: identity.createdAtMs
      })
      const prefix = fileSha.slice(0, 2)
      const payloadRel = `files/${prefix}/${fileSha}/sample.bin`
      const manifestRel = `files/${prefix}/${fileSha}/manifest.json`
      mkdirSync(join(vaultDir, 'files', prefix, fileSha), { recursive: true })
      writeFileSync(join(vaultDir, payloadRel), fileBytes)

      const importJobId = randomUUID()
      catalog.createVaultImportJob({
        jobId: importJobId,
        vaultId: identity.vaultId,
        totalFiles: 1,
        totalBytes: fileBytes.length,
        items: [
          {
            fileLocationId: loc.id,
            discoveryObservationId: loc.discoveryObservationId!,
            hashObservationId: hashObs.id,
            sha256: fileSha,
            byteSize: fileBytes.length
          }
        ]
      })
      const copy = catalog.recordVaultCopy({
        vaultId: identity.vaultId,
        sha256: fileSha,
        byteSize: fileBytes.length,
        relativePath: payloadRel,
        manifestRelativePath: manifestRel,
        verifiedAtMs: now
      })
      const manifest: VaultManifest = {
        formatVersion: 1,
        vaultId: identity.vaultId,
        sha256: fileSha,
        byteSize: fileBytes.length,
        managedCopy: {
          relativePath: payloadRel,
          fileName: 'sample.bin',
          publishedAtMs: now,
          verifiedSha256: fileSha,
          verifiedByteSize: fileBytes.length
        },
        sources: [
          {
            fileLocationId: loc.id,
            originalPath: sourcePath,
            fileName: 'sample.bin',
            extension: '.bin',
            category: 'document',
            recordedFacts: {
              byteSize: fileBytes.length,
              filesystemBirthtimeMs: loc.filesystemBirthtimeMs,
              filesystemMtimeMs: loc.filesystemMtimeMs,
              firstDiscoveredAtMs: loc.firstDiscoveredAtMs,
              lastSeenAtMs: loc.lastSeenAtMs,
              discoveryObservationId: loc.discoveryObservationId!,
              hashObservationId: hashObs.id,
              hashVerifiedAtMs: hashObs.hashedAtMs
            },
            inferredMetadata: { inferredCaptureTimeMs: null },
            reviewDecisions: { isPreferred: true, duplicateReviewStatus: 'reviewed' },
            importResult: {
              importJobId,
              importedAtMs: now,
              verifiedSourceSha256: fileSha,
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
      writeVaultManifest(vaultDir, manifest, importJobId)
      catalog.updateVaultImportItem({
        jobId: importJobId,
        fileLocationId: loc.id,
        status: 'completed',
        vaultCopyId: copy.id,
        completedAtMs: now
      })
      catalog.updateVaultImportStatus(importJobId, 'completed')

      const simConfig = makeTestModeConfig(root)
      const sim = new SimulatedGoogleDriveService({ testModeConfig: simConfig })
      await sim.connect()
      const folder = await sim.createFolder('PV Backup')
      const recoverySecret = 'BATCH4-DRIVE-ROUNDTRIP-KEY'
      const fastKdf = { N: 1024, r: 8, p: 1, keyLenBytes: 32 as const }

      const transport1 = new GoogleDriveTransport({
        rootFolderId: folder.id,
        getAccessToken: () => sim.getAccessToken(),
        fetchFn: sim.createFetch(),
        apiBaseUrl: SIMULATED_DRIVE_API_BASE_URL,
        uploadBaseUrl: SIMULATED_DRIVE_UPLOAD_BASE_URL,
        retryDelaysMs: [0]
      })

      const snap1 = await runBackupWithTransport({
        jobId: 'job-sim-1',
        snapshotId: '2026-12-29T01-00-00Z_sim1',
        transport: transport1,
        catalogPath,
        annotationsDir,
        userDataDir,
        sourceRoots: [sourceDir],
        vaultRoots: [vaultDir],
        appVersion: '0.1.0',
        encryptionMode: 'aes-256-gcm-v1',
        recoverySecret,
        kdfParams: fastKdf
      })
      sim.flushState()
      expect(snap1.writtenChunkCount).toBeGreaterThan(0)

      // Incremental second backup with a spy proving encodeChunk is skipped on reused chunks
      const repoIdentity = await transport1.readRepositoryIdentity()
      const codec = await Aes256GcmObjectCodec.unlockFromRepository({
        repositoryId: repoIdentity!.repositoryId,
        encryption: repoIdentity!.encryption,
        recoverySecret,
        errorDomain: 'backup'
      })
      const encodeSpy = vi.spyOn(codec, 'encodeChunk')
      const decodeSpy = vi.spyOn(codec, 'decodeChunk')
      try {
        const transport2 = new GoogleDriveTransport({
          rootFolderId: folder.id,
          getAccessToken: () => sim.getAccessToken(),
          fetchFn: sim.createFetch(),
          apiBaseUrl: SIMULATED_DRIVE_API_BASE_URL,
          uploadBaseUrl: SIMULATED_DRIVE_UPLOAD_BASE_URL,
          retryDelaysMs: [0]
        })
        const snap2 = await runBackupWithTransport({
          jobId: 'job-sim-2',
          snapshotId: '2026-12-29T02-00-00Z_sim2',
          transport: transport2,
          catalogPath,
          annotationsDir,
          userDataDir,
          sourceRoots: [sourceDir],
          vaultRoots: [vaultDir],
          appVersion: '0.1.0',
          expectedRepositoryId: snap1.repositoryId,
          codec
        })
        sim.flushState()
        expect(snap2.reusedChunkCount).toBeGreaterThan(0)
        // Reused chunks were cryptographically verified (decodeChunk called) without re-encrypting!
        expect(decodeSpy.mock.calls.length).toBeGreaterThanOrEqual(snap2.reusedChunkCount)
        expect(encodeSpy.mock.calls.length).toBe(snap2.writtenChunkCount)

        const verified = await verifyRemoteRecoveryPoint({
          transport: transport2,
          snapshotId: snap2.snapshotId,
          expectedRepositoryId: snap1.repositoryId,
          recoverySecret
        })
        expect(verified.verifiedObjectCount).toBe(snap2.totalObjectCount)
      } finally {
        encodeSpy.mockRestore()
        decodeSpy.mockRestore()
        codec.dispose()
      }
    } finally {
      catalog.close()
    }
  })

  it('validateCatalogSqliteFileAsync runs in worker thread without SyntaxError or sync fallback', async () => {
    const root = makeTempDir('pv-batch4-worker-validate-')
    const catalogPath = join(root, 'vault-catalog.db')
    const catalog = CatalogDatabase.open({ catalogPath })
    catalog.close()

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await expect(validateCatalogSqliteFileAsync(catalogPath)).resolves.toBeUndefined()
      expect(warnSpy).not.toHaveBeenCalled()

      // Corrupt catalog should be rejected directly by the worker without falling back
      const corruptPath = join(root, 'corrupt.db')
      writeFileSync(corruptPath, 'not a sqlite database', 'utf8')
      await expect(validateCatalogSqliteFileAsync(corruptPath)).rejects.toThrow(
        /Failed to open or validate restored SQLite catalog/i
      )
      expect(warnSpy).not.toHaveBeenCalled()
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('GoogleDriveTransport replaceIfCorrupt updates existing file without creating duplicate after prefixListingCache is populated', async () => {
    const root = makeTempDir('pv-batch4-drive-replace-')
    const sim = new SimulatedGoogleDriveService({ testModeConfig: makeTestModeConfig(root) })
    await sim.connect()
    const folder = await sim.createFolder('PV Replace Test')

    const transport = new GoogleDriveTransport({
      rootFolderId: folder.id,
      getAccessToken: () => sim.getAccessToken(),
      fetchFn: sim.createFetch(),
      apiBaseUrl: SIMULATED_DRIVE_API_BASE_URL,
      uploadBaseUrl: SIMULATED_DRIVE_UPLOAD_BASE_URL,
      retryDelaysMs: [0]
    })

    const objectIdA = sha256Hex(Buffer.from('chunk-a'))
    const objectIdB = 'aa' + sha256Hex(Buffer.from('chunk-b')).slice(2)
    const idA = 'aa' + objectIdA.slice(2)
    const initialData = Buffer.from('corrupt-bytes')
    const fixedData = Buffer.from('repaired-bytes-12345')

    await transport.ensureRepositoryLayout()
    await transport.writeObjectAtomic(idA, initialData, 'job-1')
    await transport.writeObjectAtomic(objectIdB, Buffer.from('sibling'), 'job-1')

    // Populate prefixListingCache for prefix "aa" by triggering two statObject calls
    expect((await transport.statObject(idA)).exists).toBe(true)
    expect((await transport.statObject(objectIdB)).exists).toBe(true)

    // Replace idA as corrupt — must PATCH existing file instead of uploading a duplicate
    await transport.writeObjectAtomic(idA, fixedData, 'job-2', { replaceIfCorrupt: true })

    // Verify only 1 file exists for idA and its contents match fixedData
    const readBack = await transport.readObject(idA)
    expect(readBack.equals(fixedData)).toBe(true)

    // Fresh transport with empty cache confirms zero duplicate entries on Drive
    const freshTransport = new GoogleDriveTransport({
      rootFolderId: folder.id,
      getAccessToken: () => sim.getAccessToken(),
      fetchFn: sim.createFetch(),
      apiBaseUrl: SIMULATED_DRIVE_API_BASE_URL,
      uploadBaseUrl: SIMULATED_DRIVE_UPLOAD_BASE_URL,
      retryDelaysMs: [0]
    })
    const freshStat = await freshTransport.statObject(idA)
    expect(freshStat).toEqual({ exists: true, byteSize: fixedData.length })
    sim.flushState()
  })

  it('SimulatedGoogleDriveService persists state atomically with no leftover temp files', async () => {
    const root = makeTempDir('pv-batch4-sim-atomic-')
    const simConfig = makeTestModeConfig(root)
    const sim1 = new SimulatedGoogleDriveService({ testModeConfig: simConfig })
    await sim1.connect()
    const folder = await sim1.createFolder('Atomic Folder')

    const transport = new GoogleDriveTransport({
      rootFolderId: folder.id,
      getAccessToken: () => sim1.getAccessToken(),
      fetchFn: sim1.createFetch(),
      apiBaseUrl: SIMULATED_DRIVE_API_BASE_URL,
      uploadBaseUrl: SIMULATED_DRIVE_UPLOAD_BASE_URL,
      retryDelaysMs: [0]
    })
    const objId = sha256Hex(Buffer.from('atomic-payload'))
    await transport.writeObjectAtomic(objId, Buffer.from('atomic-payload'), 'job-atomic')

    // Wait for the non-unref'd setImmediate flush without calling flushState() manually
    await new Promise<void>((resolveImmediate) => setImmediate(resolveImmediate))
    await new Promise<void>((resolveImmediate) => setImmediate(resolveImmediate))

    const files = readdirSync(sim1.storageDir)
    expect(files.some((f) => f.endsWith('.tmp'))).toBe(false)
    expect(files).toContain('drive-index.json')

    const sim2 = new SimulatedGoogleDriveService({ testModeConfig: simConfig })
    const transport2 = new GoogleDriveTransport({
      rootFolderId: folder.id,
      getAccessToken: () => sim2.getAccessToken(),
      fetchFn: sim2.createFetch(),
      apiBaseUrl: SIMULATED_DRIVE_API_BASE_URL,
      uploadBaseUrl: SIMULATED_DRIVE_UPLOAD_BASE_URL,
      retryDelaysMs: [0]
    })
    const fetched = await transport2.readObject(objId)
    expect(fetched.toString('utf8')).toBe('atomic-payload')
  })
})
