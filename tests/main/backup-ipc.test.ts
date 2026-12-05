// @vitest-environment node
import { createHash, randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BrowserWindow } from 'electron'
import { IPC_CHANNELS } from '../../src/shared/contracts/channels'
import type { BackupVerifyProgressEvent } from '../../src/shared/validation/backup-ipc-schemas'
import { registerBackupIpcHandlers } from '../../src/main/ipc/backup-handlers'
import { registerIpcHandlers } from '../../src/main/ipc/handlers'
import { AnnotationJournal } from '../../src/main/services/annotations/journal'
import { BackupCoordinator } from '../../src/main/services/backup/coordinator'
import { BackupSnapshotError } from '../../src/main/services/backup/errors'
import { GoogleDriveAuthService } from '../../src/main/services/backup/google-drive-auth'
import { GoogleDriveTransport } from '../../src/main/services/backup/google-drive-transport'
import { inspectRestoredProfileStatus } from '../../src/main/services/backup/restore'
import { BACKUP_SNAPSHOT_ENCRYPTED_MANIFEST_FILE } from '../../src/main/services/backup/transport'
import { CatalogDatabase } from '../../src/main/services/catalog/database'
import { initializeVault } from '../../src/main/services/vault/identity'
import { writeVaultManifest } from '../../src/main/services/vault/manifest'
import type { VaultManifest } from '../../src/main/services/vault/types'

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

async function createPopulatedProfile(baseDir: string) {
  const userDataDir = join(baseDir, 'userData')
  const sourceDir = join(baseDir, 'source')
  const vaultDir = join(baseDir, 'vault')
  mkdirSync(userDataDir, { recursive: true })
  mkdirSync(sourceDir, { recursive: true })

  const photoBytes = Buffer.from('stage-8b-1c-ipc-test-photo-payload')
  const photoSha = createHash('sha256').update(photoBytes).digest('hex')
  const sourcePath = join(sourceDir, 'sample.jpg')
  writeFileSync(sourcePath, photoBytes)

  const journal = new AnnotationJournal({
    storageDir: join(userDataDir, 'annotations'),
    sourceRoots: () => [sourceDir],
    vaultPath: () => vaultDir
  })
  await journal.initialize()

  const catalog = CatalogDatabase.open({
    catalogPath: join(userDataDir, 'vault-catalog.db'),
    journal
  })

  const now = Date.now()
  catalog.persistDiscoveryBatch(sourceDir, [
    {
      originalPath: sourcePath,
      fileName: 'sample.jpg',
      extension: '.jpg',
      category: 'photo',
      byteSize: photoBytes.length,
      birthtimeMs: now - 5000,
      mtimeMs: now - 5000,
      discoveredAtMs: now
    }
  ])

  const importedLoc = catalog.queryFileLocations({ limit: 10 }).items[0]!
  catalog.recordHashObservationsBatch([
    {
      originalPath: sourcePath,
      sha256: photoSha,
      observedByteSize: photoBytes.length,
      observedMtimeMs: importedLoc.filesystemMtimeMs,
      hashedAtMs: now
    }
  ])
  const hashObs = catalog.getHashObservationsForFile(importedLoc.id).items[0]!

  const identity = initializeVault({ vaultPath: vaultDir, vaultName: 'Primary Vault' })
  const vaultId = identity.vaultId
  catalog.registerVault({
    vaultId,
    vaultPath: vaultDir,
    name: identity.vaultName,
    createdAtMs: identity.createdAtMs
  })

  const importJob = catalog.createVaultImportJob({
    jobId: randomUUID(),
    vaultId,
    totalFiles: 1,
    totalBytes: photoBytes.length,
    items: [
      {
        fileLocationId: importedLoc.id,
        discoveryObservationId: importedLoc.discoveryObservationId,
        hashObservationId: hashObs.id,
        sha256: photoSha,
        byteSize: photoBytes.length
      }
    ]
  })

  const prefix = photoSha.slice(0, 2)
  const payloadRel = `files/${prefix}/${photoSha}/sample.jpg`
  const manifestRel = `files/${prefix}/${photoSha}/manifest.json`
  mkdirSync(join(vaultDir, 'files', prefix, photoSha), { recursive: true })
  writeFileSync(join(vaultDir, payloadRel), photoBytes)

  const manifest: VaultManifest = {
    formatVersion: 1,
    vaultId,
    sha256: photoSha,
    byteSize: photoBytes.length,
    managedCopy: {
      relativePath: payloadRel,
      fileName: 'sample.jpg',
      publishedAtMs: now,
      verifiedSha256: photoSha,
      verifiedByteSize: photoBytes.length
    },
    sources: [
      {
        fileLocationId: importedLoc.id,
        originalPath: sourcePath,
        fileName: 'sample.jpg',
        extension: '.jpg',
        category: 'photo',
        recordedFacts: {
          byteSize: photoBytes.length,
          filesystemBirthtimeMs: importedLoc.filesystemBirthtimeMs,
          filesystemMtimeMs: importedLoc.filesystemMtimeMs,
          firstDiscoveredAtMs: importedLoc.firstDiscoveredAtMs,
          lastSeenAtMs: importedLoc.lastSeenAtMs,
          discoveryObservationId: importedLoc.discoveryObservationId,
          hashObservationId: hashObs.id,
          hashVerifiedAtMs: hashObs.hashedAtMs
        },
        inferredMetadata: { inferredCaptureTimeMs: null },
        reviewDecisions: { isPreferred: true, duplicateReviewStatus: null },
        importResult: {
          importJobId: importJob.id,
          importedAtMs: now,
          verifiedSourceSha256: photoSha,
          verifiedSourceByteSize: photoBytes.length,
          sourceStability: {
            preCopyMtimeMs: importedLoc.filesystemMtimeMs ?? 0,
            postCopyMtimeMs: importedLoc.filesystemMtimeMs ?? 0,
            preCopyByteSize: photoBytes.length,
            postCopyByteSize: photoBytes.length
          }
        }
      }
    ]
  }
  writeVaultManifest(vaultDir, manifest, importJob.id)

  const vaultCopy = catalog.recordVaultCopy({
    vaultId,
    sha256: photoSha,
    byteSize: photoBytes.length,
    relativePath: payloadRel,
    manifestRelativePath: manifestRel,
    verifiedAtMs: now
  })
  catalog.updateVaultImportItem({
    jobId: importJob.id,
    fileLocationId: importedLoc.id,
    status: 'completed',
    vaultCopyId: vaultCopy.id,
    completedAtMs: now
  })
  catalog.updateVaultImportStatus(importJob.id, 'completed')

  catalog.setPhotoAnnotation({
    fileLocationId: importedLoc.id,
    expectedRevision: `rev:${importedLoc.discoveryObservationId}:${photoBytes.length}:${importedLoc.filesystemMtimeMs}:${photoSha}`,
    expectedVersion: 0,
    rating: 5,
    flag: 'pick'
  })

  return { userDataDir, vaultDir, catalog, photoSha, photoBytes }
}

describe('Stage 8B Sub-slice 1C — Backup & Restore IPC handlers', () => {
  it('rejects untrusted senders and event-only channel invocations', async () => {
    const fakeHandlers = new Map<string, (...args: unknown[]) => Promise<unknown> | unknown>()
    registerBackupIpcHandlers({
      handle: (ch, fn) => {
        fakeHandlers.set(ch, async (event: unknown, ...rest: unknown[]) => {
          if (event === 'untrusted') {
            throw new Error(`Unauthorized IPC sender for ${ch}`)
          }
          return fn(...rest)
        })
      }
    })

    const startHandler = fakeHandlers.get(IPC_CHANNELS.BACKUP_START)!
    await expect(startHandler('untrusted', { destinationId: 'x' })).rejects.toThrow(
      /Unauthorized IPC sender/
    )

    const progressHandler = fakeHandlers.get(IPC_CHANNELS.BACKUP_PROGRESS_EVENT)!
    await expect(progressHandler('trusted')).rejects.toThrow(/Event-only channel/)
    expect(typeof registerIpcHandlers).toBe('function')
  })

  it('configures destination, runs backup, lists/verifies recovery point, and restores to isolated profile', async () => {
    const baseDir = makeTempDir('pv-1c-ipc-')
    const { userDataDir, catalog, photoSha, photoBytes } = await createPopulatedProfile(baseDir)
    const backupRepoDir = join(baseDir, 'backup-usb')
    const restoreProfileDir = join(baseDir, 'restored-profile')
    const restoreVaultDir = join(baseDir, 'restored-vault')
    mkdirSync(backupRepoDir, { recursive: true })

    const backupCoordinator = new BackupCoordinator({
      catalog,
      userDataDir,
      appVersion: '0.1.0'
    })
    backupCoordinator.initialize()

    try {
      const handlers = new Map<string, (...args: unknown[]) => Promise<unknown> | unknown>()
      registerBackupIpcHandlers({
        handle: (ch, fn) => handlers.set(ch, fn),
        backupCoordinator,
        catalog,
        userDataDir,
        selectBackupDirectory: async () => ({ canceled: false, directoryPath: backupRepoDir })
      })

      const listJobs = handlers.get(IPC_CHANNELS.BACKUP_LIST_JOBS)!
      expect(await listJobs({ limit: 20, offset: 0 })).toEqual({
        items: [],
        total: 0,
        limit: 20,
        offset: 0
      })

      const picked = (await handlers.get(IPC_CHANNELS.BACKUP_SELECT_DIRECTORY)!({
        title: 'Pick'
      })) as { canceled: boolean; directoryPath: string | null }
      expect(picked).toEqual({ canceled: false, directoryPath: backupRepoDir })

      const dest = (await handlers.get(IPC_CHANNELS.BACKUP_CONFIGURE_DESTINATION)!({
        name: 'Test USB',
        kind: 'local_fs',
        targetPath: backupRepoDir,
        maxBytesPerSecond: null
      })) as { id: string }

      const job = (await handlers.get(IPC_CHANNELS.BACKUP_START)!({
        destinationId: dest.id
      })) as { id: string; snapshotId: string }

      const deadline = Date.now() + 15_000
      let current = (await handlers.get(IPC_CHANNELS.BACKUP_GET_JOB)!({ jobId: job.id })) as {
        status: string
      }
      while (Date.now() < deadline) {
        if (current.status === 'completed' || current.status === 'failed') break
        await new Promise((r) => setTimeout(r, 50))
        current = (await handlers.get(IPC_CHANNELS.BACKUP_GET_JOB)!({ jobId: job.id })) as {
          status: string
        }
      }
      expect(current.status).toBe('completed')
      expect(await listJobs({})).toMatchObject({
        items: [{ id: job.id, status: 'completed' }],
        total: 1,
        limit: 50,
        offset: 0
      })
      expect(await listJobs({ limit: 1, offset: 1 })).toEqual({
        items: [],
        total: 1,
        limit: 1,
        offset: 1
      })

      const listRes = (await handlers.get(IPC_CHANNELS.BACKUP_LIST_RECOVERY_POINTS)!({
        backupRepoDir
      })) as { recoveryPoints: Array<{ snapshotId: string; isComplete: boolean }> }
      expect(listRes.recoveryPoints).toHaveLength(1)
      expect(listRes.recoveryPoints[0]!.isComplete).toBe(true)

      const verifyRes = (await handlers.get(IPC_CHANNELS.BACKUP_VERIFY_RECOVERY_POINT)!({
        backupRepoDir,
        snapshotId: job.snapshotId
      })) as { snapshotId: string; verifiedFileCount: number; hasVault: boolean }
      expect(verifyRes.snapshotId).toBe(job.snapshotId)
      expect(verifyRes.verifiedFileCount).toBeGreaterThanOrEqual(4)
      expect(verifyRes.hasVault).toBe(true)

      const restoreRes = (await handlers.get(IPC_CHANNELS.BACKUP_RESTORE_RECOVERY_POINT)!({
        backupRepoDir,
        snapshotId: job.snapshotId,
        targetProfileDir: restoreProfileDir,
        targetVaultDir: restoreVaultDir
      })) as { verifiedFileCount: number; restoredProfilePath: string }
      expect(restoreRes.verifiedFileCount).toBeGreaterThanOrEqual(4)
      expect(restoreRes.restoredProfilePath).toBe(restoreProfileDir)
      expect(inspectRestoredProfileStatus(restoreProfileDir, restoreVaultDir).status).toBe(
        'complete'
      )

      const restoredFile = join(
        restoreVaultDir,
        'files',
        photoSha.slice(0, 2),
        photoSha,
        'sample.jpg'
      )
      expect(readFileSync(restoredFile)).toEqual(photoBytes)

      // Recover catalog directly from the surviving vault via BACKUP_RECOVER_CATALOG_FROM_VAULT IPC
      const recoveredProfileDir = join(baseDir, 'recovered-from-vault-profile')
      const recoverRes = (await handlers.get(IPC_CHANNELS.BACKUP_RECOVER_CATALOG_FROM_VAULT)!({
        sourceVaultDir: restoreVaultDir,
        targetProfileDir: recoveredProfileDir
      })) as {
        recoveredVaultCopies: number
        recoveredFileLocations: number
        targetProfileDir: string
        currentVersionSelectionNote: string
      }
      expect(recoverRes.recoveredVaultCopies).toBe(1)
      expect(recoverRes.recoveredFileLocations).toBe(1)
      expect(recoverRes.targetProfileDir).toBe(recoveredProfileDir)
      expect(recoverRes.currentVersionSelectionNote).toBe('inferred_from_manifest_evidence')
    } finally {
      await backupCoordinator.shutdown()
      catalog.close()
    }
  })

  it('wires Google Drive auth, folder selection, expired-auth pause/reconnect/resume, and remote verify/restore IPC without leaking tokens or secrets', async () => {
    const baseDir = makeTempDir('pv-backup-gdrive-ipc-')
    const { catalog, userDataDir, photoBytes, photoSha } = await createPopulatedProfile(baseDir)

    const restoreRoot = join(baseDir, 'restored-gdrive')
    const restoreProfileDir = join(restoreRoot, 'profile')
    const restoreVaultDir = join(restoreRoot, 'vault')

    // In-memory Drive v3 mock supporting folders + resumable upload + download
    interface DriveEntry {
      id: string
      name: string
      mimeType: string
      parents: string[]
      bytes: Buffer
      trashed: boolean
    }
    const entries = new Map<string, DriveEntry>()
    const rootFolderId = 'gdrive-root-folder'
    entries.set(rootFolderId, {
      id: rootFolderId,
      name: 'PersonalVault Backups',
      mimeType: 'application/vnd.google-apps.folder',
      parents: ['root'],
      bytes: Buffer.alloc(0),
      trashed: false
    })
    const sessions = new Map<
      string,
      { fileId: string; name: string; parents: string[]; mimeType: string; chunks: Buffer[] }
    >()
    let sessionSeq = 0
    let idSeq = 0
    let activeToken = 'mock-access-token-1'
    let rejectUploadWith401 = false

    const driveFetch: typeof fetch = async (input, init) => {
      const urlStr =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const url = new URL(urlStr)
      const method = (init?.method ?? 'GET').toUpperCase()
      const headers = new Headers(init?.headers)

      if (!urlStr.includes('/upload/')) {
        const authHeader = headers.get('authorization') ?? ''
        if (authHeader !== `Bearer ${activeToken}`) {
          return new Response(JSON.stringify({ error: { code: 401, message: 'Unauthorized' } }), {
            status: 401,
            headers: { 'Content-Type': 'application/json' }
          })
        }
      }

      if (url.pathname.startsWith('/upload/drive/v3/files') && method === 'POST') {
        const authHeader = headers.get('authorization') ?? ''
        const uploadType = url.searchParams.get('uploadType')
        if (uploadType === 'multipart') {
          const rawBody = init?.body
          const buf =
            rawBody instanceof Uint8Array
              ? Buffer.from(rawBody)
              : Buffer.from(String(rawBody ?? ''), 'utf8')
          const text = buf.toString('utf8')
          const jsonMatch = text.match(/application\/json[^\r\n]*\r\n\r\n(\{[\s\S]*?\})\r\n--/)
          const meta = (jsonMatch ? JSON.parse(jsonMatch[1]!) : { name: 'unknown' }) as {
            id?: string
            name: string
            parents?: string[]
            mimeType?: string
          }
          if (
            (rejectUploadWith401 && meta.name !== 'repository.json') ||
            authHeader !== `Bearer ${activeToken}`
          ) {
            authService.markAuthorizationExpired('Token revoked')
            return new Response(JSON.stringify({ error: { code: 401, message: 'Unauthorized' } }), {
              status: 401,
              headers: { 'Content-Type': 'application/json' }
            })
          }
          const secondHeaderEnd = text.indexOf(
            '\r\n\r\n',
            (jsonMatch?.index ?? 0) + (jsonMatch?.[0]?.length ?? 0)
          )
          const endBoundary = buf.lastIndexOf(Buffer.from('\r\n--'))
          const mediaBytes =
            secondHeaderEnd !== -1 && endBoundary > secondHeaderEnd + 4
              ? buf.subarray(secondHeaderEnd + 4, endBoundary)
              : Buffer.alloc(0)
          const fileId = meta.id ?? `file-${++idSeq}`
          entries.set(fileId, {
            id: fileId,
            name: meta.name,
            mimeType: meta.mimeType ?? 'application/octet-stream',
            parents: meta.parents ?? ['root'],
            bytes: mediaBytes,
            trashed: false
          })
          return new Response(
            JSON.stringify({ id: fileId, name: meta.name, size: String(mediaBytes.length) }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        }
        const meta = JSON.parse(String(init?.body ?? '{}')) as {
          id?: string
          name: string
          parents?: string[]
          mimeType?: string
        }
        if (
          (rejectUploadWith401 && meta.name !== 'repository.json') ||
          authHeader !== `Bearer ${activeToken}`
        ) {
          authService.markAuthorizationExpired('Token revoked')
          return new Response(JSON.stringify({ error: { code: 401, message: 'Unauthorized' } }), {
            status: 401,
            headers: { 'Content-Type': 'application/json' }
          })
        }
        const fileId = meta.id ?? `file-${++idSeq}`
        const sessionUri = `https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=sess-${++sessionSeq}`
        sessions.set(sessionUri, {
          fileId,
          name: meta.name,
          parents: meta.parents ?? ['root'],
          mimeType: meta.mimeType ?? 'application/octet-stream',
          chunks: []
        })
        return new Response(null, { status: 200, headers: { Location: sessionUri } })
      }

      if (url.pathname.startsWith('/upload/drive/v3/files') && method === 'PUT') {
        const sess = sessions.get(urlStr)
        if (!sess) return new Response(null, { status: 404 })
        const rawBody = init?.body
        const buf =
          rawBody instanceof Uint8Array
            ? Buffer.from(rawBody)
            : typeof rawBody === 'string'
              ? Buffer.from(rawBody)
              : Buffer.alloc(0)
        const contentRange = headers.get('content-range')
        if (contentRange?.startsWith('bytes */')) {
          const uploaded = Buffer.concat(sess.chunks).length
          if (uploaded === 0) return new Response(null, { status: 308 })
          return new Response(null, {
            status: 308,
            headers: { Range: `bytes=0-${uploaded - 1}` }
          })
        }
        sess.chunks.push(buf)
        const full = Buffer.concat(sess.chunks)
        const totalMatch = contentRange?.match(/\/(\d+)$/)
        const total = totalMatch ? Number(totalMatch[1]) : full.length
        if (full.length < total) {
          return new Response(null, {
            status: 308,
            headers: { Range: `bytes=0-${full.length - 1}` }
          })
        }
        entries.set(sess.fileId, {
          id: sess.fileId,
          name: sess.name,
          mimeType: sess.mimeType,
          parents: sess.parents,
          bytes: full,
          trashed: false
        })
        return new Response(
          JSON.stringify({ id: sess.fileId, name: sess.name, size: String(full.length) }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }

      if (url.pathname === '/drive/v3/files/generateIds' && method === 'GET') {
        const count = Math.max(1, Number(url.searchParams.get('count') ?? '1'))
        const ids = Array.from({ length: count }, () => `gen-id-${++idSeq}`)
        return new Response(JSON.stringify({ ids }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        })
      }

      if (url.pathname === '/drive/v3/files' && method === 'GET') {
        const q = url.searchParams.get('q') ?? ''
        const parentMatch = q.match(/'([^']+)' in parents/)
        const parentId = parentMatch?.[1] ?? null
        const nameMatch = q.match(/name = '([^']+)'/)
        const targetName = nameMatch?.[1] ?? null
        const folderOnly = q.includes("mimeType = 'application/vnd.google-apps.folder'")
        const files = Array.from(entries.values())
          .filter((e) => !e.trashed)
          .filter((e) => (!parentId ? true : e.parents.includes(parentId)))
          .filter((e) => (!targetName ? true : e.name === targetName))
          .filter((e) => (!folderOnly ? true : e.mimeType === 'application/vnd.google-apps.folder'))
          .map((e) => ({
            id: e.id,
            name: e.name,
            mimeType: e.mimeType,
            size: String(e.bytes.length),
            parents: e.parents
          }))
        return new Response(JSON.stringify({ files }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        })
      }

      if (url.pathname === '/drive/v3/files' && method === 'POST') {
        const meta = JSON.parse(String(init?.body ?? '{}')) as {
          id?: string
          name: string
          mimeType?: string
          parents?: string[]
        }
        const fileId = meta.id ?? `folder-${++idSeq}`
        const entry: DriveEntry = {
          id: fileId,
          name: meta.name,
          mimeType: meta.mimeType ?? 'application/vnd.google-apps.folder',
          parents: meta.parents ?? ['root'],
          bytes: Buffer.alloc(0),
          trashed: false
        }
        entries.set(fileId, entry)
        return new Response(
          JSON.stringify({ id: entry.id, name: entry.name, mimeType: entry.mimeType }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }

      const fileGetMatch = url.pathname.match(/^\/drive\/v3\/files\/([^/]+)$/)
      if (fileGetMatch && method === 'GET') {
        const entry = entries.get(decodeURIComponent(fileGetMatch[1]!))
        if (!entry || entry.trashed) return new Response(null, { status: 404 })
        if (url.searchParams.get('alt') === 'media') {
          return new Response(new Uint8Array(entry.bytes), { status: 200 })
        }
        return new Response(
          JSON.stringify({
            id: entry.id,
            name: entry.name,
            mimeType: entry.mimeType,
            size: String(entry.bytes.length)
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }

      if (fileGetMatch && method === 'DELETE') {
        entries.delete(decodeURIComponent(fileGetMatch[1]!))
        return new Response(null, { status: 204 })
      }

      return new Response(null, { status: 404 })
    }

    let signInCount = 0
    const fakeSafeStorage = {
      isEncryptionAvailable: () => true,
      encryptString: (plainText: string) => Buffer.from(plainText, 'utf8'),
      decryptString: (encrypted: Buffer) => encrypted.toString('utf8')
    }
    const authService = new GoogleDriveAuthService({
      tokenFilePath: join(userDataDir, 'google-drive-auth.enc'),
      safeStorage: fakeSafeStorage,
      fetchFn: driveFetch,
      signInFlow: async () => {
        signInCount += 1
        activeToken = `mock-access-token-${signInCount}`
        return {
          accessToken: activeToken,
          refreshToken: `mock-refresh-token-${signInCount}`,
          expiresInSeconds: 3600,
          accountEmail: 'vault-owner@example.com',
          accountDisplayName: 'Vault Owner'
        }
      }
    })

    const backupCoordinator = new BackupCoordinator({
      catalog,
      userDataDir,
      appVersion: '0.1.0',
      googleDrive: {
        getAccessToken: () => authService.getAccessToken(),
        isAvailable: () => authService.getStatus().status === 'connected',
        fetchFn: driveFetch
      }
    })
    backupCoordinator.initialize()

    const handlers = new Map<string, (...args: unknown[]) => Promise<unknown> | unknown>()
    registerBackupIpcHandlers({
      handle: (ch, fn) => handlers.set(ch, fn),
      backupCoordinator,
      catalog,
      userDataDir,
      googleDriveAuth: authService,
      createGoogleDriveTransport: (folderId) =>
        new GoogleDriveTransport({
          rootFolderId: folderId,
          getAccessToken: () => authService.getAccessToken(),
          fetchFn: driveFetch
        }),
      selectBackupDirectory: async () => ({ canceled: true, directoryPath: null })
    })

    try {
      const initialAuth = await handlers.get(IPC_CHANNELS.BACKUP_GDRIVE_GET_STATUS)!()
      expect(initialAuth).toEqual({
        status: 'disconnected',
        accountEmail: null,
        accountDisplayName: null,
        lastError: null,
        isConfigured: true,
        isFeatureEnabled: true
      })

      const connectedAuth = (await handlers.get(IPC_CHANNELS.BACKUP_GDRIVE_CONNECT)!()) as {
        status: string
        accountEmail: string
      }
      expect(connectedAuth).toEqual({
        status: 'connected',
        accountEmail: 'vault-owner@example.com',
        accountDisplayName: 'Vault Owner',
        lastError: null,
        isConfigured: true,
        isFeatureEnabled: true
      })
      expect(JSON.stringify(connectedAuth)).not.toContain('mock-access-token')
      expect(JSON.stringify(connectedAuth)).not.toContain('mock-refresh-token')

      const folderList = (await handlers.get(IPC_CHANNELS.BACKUP_GDRIVE_LIST_FOLDERS)!(
        {}
      )) as Array<{
        id: string
        name: string
      }>
      expect(folderList.some((f) => f.id === rootFolderId)).toBe(true)

      const createdFolder = (await handlers.get(IPC_CHANNELS.BACKUP_GDRIVE_CREATE_FOLDER)!({
        name: 'My Cloud Vault'
      })) as { id: string; name: string }
      expect(createdFolder.name).toBe('My Cloud Vault')

      const recoverySecret = 'super-secret-passphrase-never-logged'
      const dest = (await handlers.get(IPC_CHANNELS.BACKUP_CONFIGURE_DESTINATION)!({
        name: 'Google Drive Backup',
        kind: 'google_drive',
        targetPath: createdFolder.id,
        encryptionMode: 'aes-256-gcm-v1',
        maxBytesPerSecond: null,
        dailyBudgetBytes: 64 * 1024 * 1024
      })) as { id: string; kind: string }
      expect(dest.kind).toBe('google_drive')

      // Simulate expired authorization during upload -> pauses with destination_access_denied
      rejectUploadWith401 = true
      const pausedJob = (await handlers.get(IPC_CHANNELS.BACKUP_START)!({
        destinationId: dest.id,
        recoverySecret
      })) as { id: string }

      const deadline1 = Date.now() + 10_000
      let current = (await handlers.get(IPC_CHANNELS.BACKUP_GET_JOB)!({ jobId: pausedJob.id })) as {
        status: string
        errorCode: string | null
      }
      while (Date.now() < deadline1) {
        if (
          current.status === 'paused' ||
          current.status === 'queued_destination_unavailable' ||
          current.status === 'failed'
        ) {
          break
        }
        await new Promise((r) => setTimeout(r, 30))
        current = (await handlers.get(IPC_CHANNELS.BACKUP_GET_JOB)!({ jobId: pausedJob.id })) as {
          status: string
          errorCode: string | null
        }
      }
      expect(current.status).toBe('paused')
      expect(current.errorCode).toBe('destination_access_denied')
      expect(JSON.stringify(current)).not.toContain(recoverySecret)
      expect(JSON.stringify(current)).not.toContain('mock-access-token')

      const expiredStatus = (await handlers.get(IPC_CHANNELS.BACKUP_GDRIVE_GET_STATUS)!()) as {
        status: string
      }
      expect(expiredStatus.status).toBe('expired')

      // Reconnect and resume
      rejectUploadWith401 = false
      await handlers.get(IPC_CHANNELS.BACKUP_GDRIVE_CONNECT)!()
      const resumed = (await handlers.get(IPC_CHANNELS.BACKUP_RESUME)!({
        jobId: pausedJob.id
      })) as { id: string; snapshotId: string }

      const deadline2 = Date.now() + 15_000
      let finished = (await handlers.get(IPC_CHANNELS.BACKUP_GET_JOB)!({ jobId: resumed.id })) as {
        status: string
        snapshotId: string
      }
      while (Date.now() < deadline2) {
        if (finished.status === 'completed' || finished.status === 'failed') break
        await new Promise((r) => setTimeout(r, 30))
        finished = (await handlers.get(IPC_CHANNELS.BACKUP_GET_JOB)!({ jobId: resumed.id })) as {
          status: string
          snapshotId: string
        }
      }
      expect(finished.status).toBe('completed')

      const remoteList = (await handlers.get(IPC_CHANNELS.BACKUP_LIST_RECOVERY_POINTS)!({
        destinationKind: 'google_drive',
        driveFolderId: createdFolder.id
      })) as { recoveryPoints: Array<{ snapshotId: string; isComplete: boolean }> }
      expect(remoteList.recoveryPoints).toHaveLength(1)
      expect(remoteList.recoveryPoints[0]!.isComplete).toBe(true)

      const verified = (await handlers.get(IPC_CHANNELS.BACKUP_VERIFY_RECOVERY_POINT)!({
        destinationKind: 'google_drive',
        driveFolderId: createdFolder.id,
        snapshotId: finished.snapshotId,
        recoverySecret
      })) as { snapshotId: string; verifiedFileCount: number; hasVault: boolean }
      expect(verified.snapshotId).toBe(finished.snapshotId)
      expect(verified.verifiedFileCount).toBeGreaterThanOrEqual(4)

      const restored = (await handlers.get(IPC_CHANNELS.BACKUP_RESTORE_RECOVERY_POINT)!({
        destinationKind: 'google_drive',
        driveFolderId: createdFolder.id,
        snapshotId: finished.snapshotId,
        targetProfileDir: restoreProfileDir,
        targetVaultDir: restoreVaultDir,
        recoverySecret
      })) as { verifiedFileCount: number; restoredProfilePath: string }
      expect(restored.verifiedFileCount).toBeGreaterThanOrEqual(4)
      expect(inspectRestoredProfileStatus(restoreProfileDir, restoreVaultDir).status).toBe(
        'complete'
      )
      expect(
        readFileSync(join(restoreVaultDir, 'files', photoSha.slice(0, 2), photoSha, 'sample.jpg'))
      ).toEqual(photoBytes)

      // Disconnect removes account status
      const disconnected = await handlers.get(IPC_CHANNELS.BACKUP_GDRIVE_DISCONNECT)!()
      expect(disconnected).toEqual({
        status: 'disconnected',
        accountEmail: null,
        accountDisplayName: null,
        lastError: null,
        isConfigured: true,
        isFeatureEnabled: true
      })
    } finally {
      await backupCoordinator.shutdown()
      catalog.close()
    }
  })

  it('prevents stale token refresh from saving credentials after disconnect', async () => {
    const baseDir = makeTempDir('pv-backup-gdrive-refresh-race-')
    const tokenFilePath = join(baseDir, 'google-drive-auth.enc')
    const fakeSafeStorage = {
      isEncryptionAvailable: () => true,
      encryptString: (plainText: string) => Buffer.from(plainText, 'utf8'),
      decryptString: (encrypted: Buffer) => encrypted.toString('utf8')
    }

    let currentNowMs = 1_000_000
    let resolveRefresh!: (val: {
      accessToken: string
      expiresInSeconds: number
      refreshToken: string
    }) => void
    const refreshPending = new Promise<{
      accessToken: string
      expiresInSeconds: number
      refreshToken: string
    }>((resolve) => {
      resolveRefresh = resolve
    })

    const authService = new GoogleDriveAuthService({
      tokenFilePath,
      safeStorage: fakeSafeStorage,
      nowMs: () => currentNowMs,
      signInFlow: async () => ({
        accessToken: 'initial-access-token',
        refreshToken: 'initial-refresh-token',
        expiresInSeconds: 120,
        accountEmail: 'race-test@example.com',
        accountDisplayName: 'Race Test'
      }),
      refreshFlow: async () => refreshPending
    })

    const connected = await authService.connect()
    expect(connected.status).toBe('connected')

    // Advance clock so access token is within refresh window (<60s remaining)
    currentNowMs += 90_000

    // Start refresh (now awaiting refreshFlow)
    const tokenPromise = authService.getAccessToken()

    // Disconnect while refresh is still in-flight
    const disconnected = authService.disconnect()
    expect(disconnected.status).toBe('disconnected')

    // Now let the in-flight refresh resolve with fresh credentials
    resolveRefresh({
      accessToken: 'stale-refreshed-access-token',
      expiresInSeconds: 3600,
      refreshToken: 'stale-refreshed-refresh-token'
    })

    await expect(tokenPromise).rejects.toThrow(/disconnected|superseded/i)
    expect(authService.getStatus()).toEqual({
      status: 'disconnected',
      accountEmail: null,
      accountDisplayName: null,
      lastError: null,
      isConfigured: true,
      isFeatureEnabled: true
    })

    // Re-instantiating from disk confirms no stale credentials were persisted
    const reloadedService = new GoogleDriveAuthService({
      tokenFilePath,
      safeStorage: fakeSafeStorage
    })
    expect(reloadedService.getStatus().status).toBe('disconnected')
  })

  it('serves BACKUP_GET_SUMMARY and rejects overlapping destinations via BACKUP_CONFIGURE_DESTINATION', async () => {
    const baseDir = makeTempDir('pv-backup-summary-ipc-')
    const { userDataDir, vaultDir, catalog, photoBytes } = await createPopulatedProfile(baseDir)

    const backupCoordinator = new BackupCoordinator({
      catalog,
      userDataDir,
      appVersion: '0.1.0'
    })
    backupCoordinator.initialize()

    try {
      const handlers = new Map<string, (...args: unknown[]) => Promise<unknown> | unknown>()
      registerBackupIpcHandlers({
        handle: (ch, fn) => {
          handlers.set(ch, async (event: unknown, ...rest: unknown[]) => {
            if (event === 'untrusted') {
              throw new Error(`Unauthorized IPC sender for ${ch}`)
            }
            return fn(...rest)
          })
        },
        backupCoordinator,
        catalog,
        userDataDir
      })

      expect(IPC_CHANNELS.BACKUP_GET_SUMMARY).toBe('backup:get-summary')
      const summaryHandler = handlers.get(IPC_CHANNELS.BACKUP_GET_SUMMARY)!
      await expect(summaryHandler('untrusted')).rejects.toThrow(/Unauthorized IPC sender/)

      const summary = (await summaryHandler('trusted')) as {
        hasActiveVault: boolean
        vaultFileCount: number
        vaultLogicalBytes: number
        excludedScannedOnlyCount: number
        isCatalogOnly: boolean
      }
      expect(summary.hasActiveVault).toBe(true)
      expect(summary.vaultFileCount).toBe(1)
      expect(summary.vaultLogicalBytes).toBe(photoBytes.length)
      expect(summary.excludedScannedOnlyCount).toBe(0)
      expect(summary.isCatalogOnly).toBe(false)

      await expect(
        handlers.get(IPC_CHANNELS.BACKUP_CONFIGURE_DESTINATION)!('trusted', {
          name: 'Overlap Vault',
          kind: 'local_fs',
          targetPath: vaultDir,
          maxBytesPerSecond: null
        })
      ).rejects.toThrow(/overlaps/i)
    } finally {
      await backupCoordinator.shutdown()
      catalog.close()
    }
  })

  it('prepares default Google Drive destination with write check, reuses on retry, preserves existing destinations, and reports unconfigured OAuth cleanly', async () => {
    const baseDir = makeTempDir('pv-backup-gdrive-default-')
    const { userDataDir, catalog } = await createPopulatedProfile(baseDir)

    let backupCoordinator: BackupCoordinator | null = null
    try {
      const unconfiguredAuth = new GoogleDriveAuthService({
        tokenFilePath: join(userDataDir, 'unconfigured-auth.enc'),
        safeStorage: {
          isEncryptionAvailable: () => true,
          encryptString: (s: string) => Buffer.from(s, 'utf8'),
          decryptString: (b: Buffer) => b.toString('utf8')
        }
      })
      expect(unconfiguredAuth.getStatus()).toMatchObject({
        status: 'disconnected',
        isConfigured: false
      })
      await expect(unconfiguredAuth.connect()).rejects.toThrow(/not configured/i)
      await expect(unconfiguredAuth.connect()).rejects.not.toThrow(/PV_GOOGLE_CLIENT_ID/)

      const entries = new Map<
        string,
        { id: string; name: string; mimeType: string; parents: string[]; canAddChildren: boolean }
      >([
        [
          'existing-folder-1',
          {
            id: 'existing-folder-1',
            name: 'Personal Vault Backup',
            mimeType: 'application/vnd.google-apps.folder',
            parents: ['root'],
            canAddChildren: true
          }
        ]
      ])
      let folderCreates = 0

      const driveFetch: typeof fetch = async (input, init) => {
        const urlStr =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        const url = new URL(urlStr)
        const method = (init?.method ?? 'GET').toUpperCase()
        if (url.pathname === '/drive/v3/files' && method === 'GET') {
          const files = Array.from(entries.values()).map((e) => ({
            id: e.id,
            name: e.name,
            mimeType: e.mimeType
          }))
          return new Response(JSON.stringify({ files }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          })
        }
        if (url.pathname === '/drive/v3/files' && method === 'POST') {
          folderCreates += 1
          const body = JSON.parse(String(init?.body ?? '{}')) as { name: string }
          const created = {
            id: `created-folder-${folderCreates}`,
            name: body.name,
            mimeType: 'application/vnd.google-apps.folder',
            parents: ['root'],
            canAddChildren: true
          }
          entries.set(created.id, created)
          return new Response(JSON.stringify({ id: created.id, name: created.name }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          })
        }
        const match = url.pathname.match(/^\/drive\/v3\/files\/([^/]+)$/)
        if (match && method === 'GET') {
          const entry = entries.get(decodeURIComponent(match[1]!))
          if (!entry) return new Response(null, { status: 404 })
          return new Response(
            JSON.stringify({
              id: entry.id,
              name: entry.name,
              trashed: false,
              capabilities: { canAddChildren: entry.canAddChildren }
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        }
        return new Response(null, { status: 404 })
      }

      const authService = new GoogleDriveAuthService({
        tokenFilePath: join(userDataDir, 'google-drive-auth.enc'),
        safeStorage: {
          isEncryptionAvailable: () => true,
          encryptString: (s: string) => Buffer.from(s, 'utf8'),
          decryptString: (b: Buffer) => b.toString('utf8')
        },
        fetchFn: driveFetch,
        signInFlow: async () => ({
          accessToken: 'dummy-access-token',
          refreshToken: 'dummy-refresh-token',
          expiresInSeconds: 3600,
          accountEmail: 'tester@example.com',
          accountDisplayName: 'Tester'
        })
      })
      await authService.connect()

      backupCoordinator = new BackupCoordinator({
        catalog,
        userDataDir,
        appVersion: '0.1.0',
        googleDrive: {
          getAccessToken: () => authService.getAccessToken(),
          isAvailable: () => authService.getStatus().status === 'connected',
          fetchFn: driveFetch
        }
      })
      backupCoordinator.initialize()

      const handlers = new Map<string, (...args: unknown[]) => Promise<unknown> | unknown>()
      registerBackupIpcHandlers({
        handle: (ch, fn) => handlers.set(ch, fn),
        backupCoordinator,
        catalog,
        userDataDir,
        googleDriveAuth: authService
      })

      const prepareFn = handlers.get(IPC_CHANNELS.BACKUP_GDRIVE_PREPARE_DEFAULT_DESTINATION)!
      const first = (await prepareFn()) as {
        destination: { id: string; targetPath: string }
        reusedExisting: boolean
        writeCheckPassed: boolean
      }
      expect(first.writeCheckPassed).toBe(true)
      expect(first.reusedExisting).toBe(true)
      expect(first.destination.targetPath).toBe('existing-folder-1')
      expect(folderCreates).toBe(0)

      // Retry preserves the same destination and does not duplicate
      const second = (await prepareFn()) as {
        destination: { id: string; targetPath: string }
        reusedExisting: boolean
        writeCheckPassed: boolean
      }
      expect(second.destination.id).toBe(first.destination.id)
      expect(second.reusedExisting).toBe(true)
      expect(backupCoordinator.listDestinations()).toHaveLength(1)

      // Non-writable folder fails cleanly
      entries.get('existing-folder-1')!.canAddChildren = false
      await expect(prepareFn()).rejects.toThrow(/cannot save|permission|writable/i)
    } finally {
      if (backupCoordinator) await backupCoordinator.shutdown()
      catalog.close()
    }
  })

  it('emits capturing then running progress with exact totalObjectCount, defaults restore target to app-managed folder, saves key file, and opens recovered library only when complete', async () => {
    const baseDir = makeTempDir('pv-backup-ux-ipc-')
    const { userDataDir, catalog } = await createPopulatedProfile(baseDir)
    const backupRepoDir = join(baseDir, 'backup-usb')
    const keySavePath = join(baseDir, 'saved-recovery-key.txt')
    mkdirSync(backupRepoDir, { recursive: true })

    const backupCoordinator = new BackupCoordinator({
      catalog,
      userDataDir,
      appVersion: '0.1.0'
    })
    backupCoordinator.initialize()

    const progressEvents: Array<{
      status: string
      totalObjectCount: number
      completedObjectCount: number
    }> = []
    const unsub = backupCoordinator.onProgress((job) => {
      progressEvents.push({
        status: job.status,
        totalObjectCount: job.totalObjectCount,
        completedObjectCount: job.completedObjectCount
      })
    })

    const launchedProfiles: string[] = []
    const handlers = new Map<string, (...args: unknown[]) => Promise<unknown> | unknown>()
    registerBackupIpcHandlers({
      handle: (ch, fn) => handlers.set(ch, fn),
      backupCoordinator,
      catalog,
      userDataDir,
      saveRecoveryKeyFile: async () => ({ canceled: false, filePath: keySavePath }),
      launchRecoveredProfile: async (profilePath) => {
        launchedProfiles.push(profilePath)
      }
    })

    try {
      const saveKeyFn = handlers.get(
        (IPC_CHANNELS as Record<string, string>).BACKUP_SAVE_RECOVERY_KEY_FILE!
      )!
      const savedKeyRes = (await saveKeyFn({
        recoveryKey: 'PVK-DUMMY-1111-2222-3333',
        destinationName: 'Google Drive Backup'
      })) as { canceled: boolean; filePath: string | null; warnings?: string[] }
      expect(savedKeyRes.canceled).toBe(false)
      expect(savedKeyRes.filePath).toBe(keySavePath)
      expect(readFileSync(keySavePath, 'utf8')).toContain('PVK-DUMMY-1111-2222-3333')

      const dest = (await handlers.get(IPC_CHANNELS.BACKUP_CONFIGURE_DESTINATION)!({
        name: 'USB Drive',
        kind: 'local_fs',
        targetPath: backupRepoDir
      })) as { id: string }

      const job = (await handlers.get(IPC_CHANNELS.BACKUP_START)!({
        destinationId: dest.id
      })) as { id: string; snapshotId: string }

      const deadline = Date.now() + 15_000
      let current = (await handlers.get(IPC_CHANNELS.BACKUP_GET_JOB)!({ jobId: job.id })) as {
        status: string
      }
      while (Date.now() < deadline) {
        if (current.status === 'completed' || current.status === 'failed') break
        await new Promise((r) => setTimeout(r, 50))
        current = (await handlers.get(IPC_CHANNELS.BACKUP_GET_JOB)!({ jobId: job.id })) as {
          status: string
        }
      }
      expect(current.status).toBe('completed')

      // Must emit capturing first, then running with known totalObjectCount > 0
      expect(progressEvents[0]?.status).toBe('capturing')
      const runningWithTotal = progressEvents.find(
        (e) => e.status === 'running' && e.totalObjectCount > 0
      )
      expect(runningWithTotal).toBeDefined()

      // Restore omitting targetProfileDir uses app-managed default location disjoint from userDataDir
      const restored = (await handlers.get(IPC_CHANNELS.BACKUP_RESTORE_RECOVERY_POINT)!({
        backupRepoDir,
        snapshotId: job.snapshotId
      })) as { restoredProfilePath: string; restoredVaultPath: string | null }
      expect(restored.restoredProfilePath).toBeTruthy()
      expect(restored.restoredProfilePath).not.toContain(userDataDir)
      expect(
        inspectRestoredProfileStatus(restored.restoredProfilePath, restored.restoredVaultPath)
          .status
      ).toBe('complete')

      const openFn = handlers.get(
        (IPC_CHANNELS as Record<string, string>).BACKUP_OPEN_RECOVERED_LIBRARY!
      )!
      const openRes = (await openFn({ restoredProfilePath: restored.restoredProfilePath })) as {
        launched: boolean
        restoredProfilePath: string
      }
      expect(openRes.launched).toBe(true)
      expect(launchedProfiles).toEqual([restored.restoredProfilePath])

      // Reject launching an incomplete/non-restored directory
      const nonRestoredDir = join(baseDir, 'not-restored')
      mkdirSync(nonRestoredDir, { recursive: true })
      await expect(openFn({ restoredProfilePath: nonRestoredDir })).rejects.toThrow()
    } finally {
      unsub()
      await backupCoordinator.shutdown()
      catalog.close()
    }
  })

  it('reports media-type summary counts, Drive feature-flag gating, copy-folder validation warnings, recovery key save warnings, and Show me the file', async () => {
    const baseDir = makeTempDir('pv-backup-ux-v2-ipc-')
    const { userDataDir, catalog, vaultDir } = await createPopulatedProfile(baseDir)
    const sourceDir = catalog.getAllSourceRoots()[0]!

    // Add one unimported video and one unimported document to catalog
    const now = Date.now()
    const videoPath = join(sourceDir, 'clip.mp4')
    const docPath = join(sourceDir, 'receipt.pdf')
    writeFileSync(videoPath, Buffer.alloc(2048, 0x33))
    writeFileSync(docPath, Buffer.alloc(1024, 0x44))
    catalog.persistDiscoveryBatch(sourceDir, [
      {
        originalPath: videoPath,
        fileName: 'clip.mp4',
        extension: '.mp4',
        category: 'photo',
        mediaKind: 'video',
        byteSize: 2048,
        birthtimeMs: now - 1000,
        mtimeMs: now - 1000,
        discoveredAtMs: now
      },
      {
        originalPath: docPath,
        fileName: 'receipt.pdf',
        extension: '.pdf',
        category: 'document',
        mediaKind: 'document',
        byteSize: 1024,
        birthtimeMs: now - 1000,
        mtimeMs: now - 1000,
        discoveredAtMs: now
      }
    ])

    const backupCoordinator = new BackupCoordinator({
      catalog,
      userDataDir,
      appVersion: '0.1.0'
    })
    backupCoordinator.initialize()

    const shownPaths: string[] = []
    const scannedKeyPath = join(sourceDir, 'key-inside-scanned.txt')
    const vaultedKeyPath = join(vaultDir, 'key-inside-library.txt')
    const safeKeyPath = join(baseDir, 'recovery-keys', 'recovery-key.txt')
    const defaultKeyDirectory = join(baseDir, 'recovery-keys')
    mkdirSync(defaultKeyDirectory)
    const selectedKeyPaths = [scannedKeyPath, vaultedKeyPath, safeKeyPath, safeKeyPath]
    const selectKeyFile = vi.fn(async (input: { defaultPath?: string }) => {
      expect(input.defaultPath).toBeDefined()
      return { canceled: false, filePath: selectedKeyPaths.shift()! }
    })
    writeFileSync(scannedKeyPath, 'previous recovery document', 'utf8')
    const authConfigured = new GoogleDriveAuthService({
      clientId: 'test-client-id'
    })

    const handlers = new Map<string, (...args: unknown[]) => Promise<unknown> | unknown>()
    registerBackupIpcHandlers({
      handle: (ch, fn) => handlers.set(ch, fn),
      backupCoordinator,
      googleDriveAuth: authConfigured,
      catalog,
      userDataDir,
      saveRecoveryKeyFile: selectKeyFile,
      showItemInFolder: (filePath) => {
        shownPaths.push(filePath)
      }
    })

    const prevFlag = process.env.PV_ENABLE_GOOGLE_DRIVE_BACKUP
    try {
      const summary = (await handlers.get(IPC_CHANNELS.BACKUP_GET_SUMMARY)!()) as {
        photoCount?: number
        videoCount?: number
        documentCount?: number
        unimportedPhotoCount?: number
        unimportedVideoCount?: number
        unimportedDocumentCount?: number
      }
      expect(summary.photoCount).toBe(1)
      expect(summary.videoCount).toBe(1)
      expect(summary.documentCount).toBe(1)
      expect(summary.unimportedPhotoCount).toBe(0)
      expect(summary.unimportedVideoCount).toBe(1)
      expect(summary.unimportedDocumentCount).toBe(1)

      // Drive feature flag enabled when OAuth configured unless PV_ENABLE_GOOGLE_DRIVE_BACKUP=0
      delete process.env.PV_ENABLE_GOOGLE_DRIVE_BACKUP
      const enabledStatus = (await handlers.get(IPC_CHANNELS.BACKUP_GDRIVE_GET_STATUS)!()) as {
        isConfigured?: boolean
        isFeatureEnabled?: boolean
      }
      expect(enabledStatus.isConfigured).toBe(true)
      expect(enabledStatus.isFeatureEnabled).toBe(true)

      process.env.PV_ENABLE_GOOGLE_DRIVE_BACKUP = '0'
      const disabledStatus = (await handlers.get(IPC_CHANNELS.BACKUP_GDRIVE_GET_STATUS)!()) as {
        isFeatureEnabled?: boolean
      }
      expect(disabledStatus.isFeatureEnabled).toBe(false)

      // Inspect copy folder inside scanned source -> blocked cleanly
      const inspectFn = handlers.get(
        (IPC_CHANNELS as Record<string, string>).BACKUP_INSPECT_COPY_FOLDER!
      )!
      const insideSourceRes = (await inspectFn({ folderPath: sourceDir })) as {
        isInsideSourceFolder: boolean
        blockingReason: string | null
      }
      expect(insideSourceRes.isInsideSourceFolder).toBe(true)
      expect(insideSourceRes.blockingReason).toBeTruthy()

      // Inspect valid empty folder -> writable & reports disk space / default recommendation
      const goodCopyFolder = join(baseDir, 'photo-copies')
      mkdirSync(goodCopyFolder, { recursive: true })
      const okRes = (await inspectFn({
        folderPath: goodCopyFolder,
        estimatedBytes: 1024
      })) as {
        recommendedFolderPath: string
        isWritable: boolean
        fitsEstimatedBytes: boolean
        availableBytes: number | null
        blockingReason: string | null
        samePhysicalDriveAsOriginals: string
      }
      expect(okRes.recommendedFolderPath.length).toBeGreaterThan(0)
      expect(okRes.isWritable).toBe(true)
      expect(okRes.fitsEstimatedBytes).toBe(true)
      expect(typeof okRes.availableBytes).toBe('number')
      expect(okRes.blockingReason).toBeNull()
      expect(['yes', 'no', 'unknown']).toContain(okRes.samePhysicalDriveAsOriginals)

      const saveKeyFn = handlers.get(IPC_CHANNELS.BACKUP_SAVE_RECOVERY_KEY_FILE)!
      const keyRequest = {
        recoveryKey: 'PVK-DUMMY-ABCD-1234',
        destinationName: 'Google Drive Backup'
      }
      const scannedResult = await saveKeyFn(keyRequest)
      expect(scannedResult).toEqual({
        canceled: true,
        filePath: null,
        warnings: ['scanned_folder']
      })
      expect(readFileSync(scannedKeyPath, 'utf8')).toBe('previous recovery document')
      expect(selectKeyFile.mock.calls[0]?.[0].defaultPath).toBe(
        join(defaultKeyDirectory, 'personal-vault-recovery-key.txt')
      )
      expect(await saveKeyFn(keyRequest)).toEqual(scannedResult)
      expect(existsSync(vaultedKeyPath)).toBe(false)

      expect(await saveKeyFn(keyRequest)).toEqual({
        canceled: false,
        filePath: safeKeyPath,
        warnings: expect.arrayContaining(['temporary_location', 'same_computer'])
      })
      expect(await saveKeyFn({ ...keyRequest, recoveryKey: 'PVK-OTHER-TEST' })).toEqual({
        canceled: true,
        filePath: null,
        warnings: ['file_already_exists']
      })
      expect(readFileSync(safeKeyPath, 'utf8')).toContain(keyRequest.recoveryKey)
      const showItemFn = handlers.get(
        (IPC_CHANNELS as Record<string, string>).BACKUP_SHOW_ITEM_IN_FOLDER!
      )!
      expect(await showItemFn({ filePath: safeKeyPath })).toEqual({ shown: true })
      expect(shownPaths).toEqual([safeKeyPath])

      // Verify paused Google Drive destination access distinguishes not_connected vs ok vs access_denied vs rate_limited
      const verifyAccessFn = handlers.get(
        (IPC_CHANNELS as Record<string, string>).BACKUP_GDRIVE_VERIFY_DESTINATION_ACCESS!
      )!
      const notConnectedRes = (await verifyAccessFn({ folderId: 'folder-existing' })) as {
        accessible: boolean
        reasonCode?: string
      }
      expect(notConnectedRes.accessible).toBe(false)
      expect(notConnectedRes.reasonCode).toBe('not_connected')

      vi.spyOn(authConfigured, 'getStatus').mockReturnValue({
        status: 'connected',
        accountEmail: 'ron@example.com',
        accountDisplayName: 'Ron',
        lastError: null,
        isConfigured: true,
        isFeatureEnabled: true
      })
      vi.spyOn(authConfigured, 'verifyFolderWritable').mockResolvedValueOnce({
        id: 'folder-existing',
        name: 'Personal Vault Backup',
        writable: true
      })
      const accessOk = (await verifyAccessFn({ folderId: 'folder-existing' })) as {
        accessible: boolean
        reasonCode?: string
      }
      expect(accessOk.accessible).toBe(true)
      expect(accessOk.reasonCode).toBe('ok')

      vi.spyOn(authConfigured, 'verifyFolderWritable').mockRejectedValueOnce(
        new Error('HTTP 403 insufficient permissions')
      )
      const accessDenied = (await verifyAccessFn({ folderId: 'folder-wrong-account' })) as {
        accessible: boolean
        reasonCode?: string
      }
      expect(accessDenied.accessible).toBe(false)
      expect(accessDenied.reasonCode).toBe('access_denied')

      vi.spyOn(authConfigured, 'verifyFolderWritable').mockRejectedValueOnce(
        new BackupSnapshotError('destination_rate_limited', 'Google Drive 429 rateLimitExceeded')
      )
      const accessRateLimited = (await verifyAccessFn({ folderId: 'folder-rate-limited' })) as {
        accessible: boolean
        reasonCode?: string
      }
      expect(accessRateLimited.accessible).toBe(false)
      expect(accessRateLimited.reasonCode).toBe('rate_limited')

      // Destination statuses & vault copy exclusion IPC round-trip
      const localDir = join(baseDir, 'usb-backup')
      mkdirSync(localDir, { recursive: true })
      const configured = (await handlers.get(IPC_CHANNELS.BACKUP_CONFIGURE_DESTINATION)!({
        name: 'USB Backup',
        kind: 'local_fs',
        targetPath: localDir
      })) as { id: string }

      const statusesFn = handlers.get(IPC_CHANNELS.BACKUP_GET_DESTINATION_STATUSES)!
      const statuses = (await statusesFn()) as Array<{
        destinationId: string
        freshnessStatus: string
        displayLabel: string
      }>
      expect(Array.isArray(statuses)).toBe(true)
      expect(statuses.some((s) => s.destinationId === configured.id)).toBe(true)

      const exclFn = handlers.get(IPC_CHANNELS.BACKUP_SET_VAULT_COPY_EXCLUSION)!
      const dummySha = 'e'.repeat(64)
      const exclOn = (await exclFn({
        sha256: dummySha,
        excluded: true,
        fileName: 'personal-vault-recovery-key.txt'
      })) as { excluded: boolean; sha256: string }
      expect(exclOn).toEqual({ excluded: true, sha256: dummySha })

      const exclOff = (await exclFn({
        sha256: dummySha,
        excluded: false
      })) as { excluded: boolean; sha256: string }
      expect(exclOff).toEqual({ excluded: false, sha256: dummySha })
    } finally {
      if (prevFlag === undefined) delete process.env.PV_ENABLE_GOOGLE_DRIVE_BACKUP
      else process.env.PV_ENABLE_GOOGLE_DRIVE_BACKUP = prevFlag
      await backupCoordinator.shutdown()
      catalog.close()
    }
  })

  it('checks recovery keys via BACKUP_CHECK_RECOVERY_KEY without reading payload chunks and distinguishes wrong key, damaged backup, unavailable storage, custom phrase, and missing file exclusions', async () => {
    const baseDir = makeTempDir('pv-8b-keycheck-ipc-')
    const { userDataDir, catalog } = await createPopulatedProfile(baseDir)
    const sourceDir = join(baseDir, 'source')
    const encryptedBackupDir = join(baseDir, 'encrypted-backup')
    mkdirSync(encryptedBackupDir, { recursive: true })

    const now = Date.now()
    const missingPhotoPath = join(sourceDir, 'missing-later.jpg')
    const missingBytes = Buffer.from('missing-later-payload')
    writeFileSync(missingPhotoPath, missingBytes)
    catalog.persistDiscoveryBatch(sourceDir, [
      {
        originalPath: missingPhotoPath,
        fileName: 'missing-later.jpg',
        extension: '.jpg',
        category: 'photo',
        byteSize: missingBytes.length,
        birthtimeMs: now,
        mtimeMs: now,
        discoveredAtMs: now
      }
    ])
    const missingLoc = catalog
      .queryFileLocations({ limit: 10 })
      .items.find((l) => l.fileName === 'missing-later.jpg')!
    // Remove the unimported original file so BACKUP_GET_SUMMARY exposes its ID for partial-backup exclusion
    rmSync(missingPhotoPath, { force: true })

    const coordinator = new BackupCoordinator({
      catalog,
      userDataDir,
      appVersion: '0.1.0'
    })
    coordinator.initialize()

    const handlers = new Map<string, (payload?: unknown) => Promise<unknown> | unknown>()
    registerBackupIpcHandlers({
      handle: (ch, fn) => {
        handlers.set(ch, fn)
      },
      backupCoordinator: coordinator,
      catalog,
      userDataDir
    })

    try {
      const summary = (await handlers.get(IPC_CHANNELS.BACKUP_GET_SUMMARY)!()) as {
        unavailableCount?: number
        unavailableFileLocationIds?: string[]
      }
      expect(summary.unavailableCount).toBe(1)
      expect(summary.unavailableFileLocationIds).toEqual([String(missingLoc.id)])

      const dest = (await handlers.get(IPC_CHANNELS.BACKUP_CONFIGURE_DESTINATION)!({
        name: 'Encrypted Local',
        kind: 'local_fs',
        targetPath: encryptedBackupDir,
        encryptionMode: 'aes-256-gcm-v1'
      })) as { id: string }

      const customPhrase = 'summer coffee mug on oak table'
      await handlers.get(IPC_CHANNELS.BACKUP_START)!({
        destinationId: dest.id,
        recoverySecret: customPhrase
      })
      const job = await coordinator.waitForCompletion()
      expect(job?.status).toBe('completed')

      // Before final verification check, IPC reports job.verifiedAtMs === null and destination unverified
      const jobsBeforeVerify = (await handlers.get(IPC_CHANNELS.BACKUP_LIST_JOBS)!({
        destinationId: dest.id
      })) as { items: Array<{ id: string; verifiedAtMs?: number | null }> }
      const destsBeforeVerify = (await handlers.get(
        IPC_CHANNELS.BACKUP_LIST_DESTINATIONS
      )!()) as Array<{
        id: string
        lastVerifiedSnapshotId: string | null
        lastVerifiedAtMs: number | null
        verifiedSnapshots?: Record<string, number>
      }>
      expect(jobsBeforeVerify.items.find((j) => j.id === job!.id)?.verifiedAtMs ?? null).toBeNull()
      expect(destsBeforeVerify.find((d) => d.id === dest.id)?.lastVerifiedSnapshotId).toBeNull()
      expect(destsBeforeVerify.find((d) => d.id === dest.id)?.lastVerifiedAtMs).toBeNull()
      expect(destsBeforeVerify.find((d) => d.id === dest.id)?.verifiedSnapshots).toEqual({})

      // Verify media count separates 1 photo from internal catalog + manifest + vault sidecar files (> 1)
      const verified = (await handlers.get(IPC_CHANNELS.BACKUP_VERIFY_RECOVERY_POINT)!({
        backupRepoDir: encryptedBackupDir,
        snapshotId: job!.snapshotId,
        recoverySecret: customPhrase
      })) as {
        verifiedFileCount: number
        verifiedPhotoCount?: number
        verifiedVideoCount?: number
        verifiedDocumentCount?: number
        verifiedAtMs?: number
      }
      expect(verified.verifiedFileCount).toBeGreaterThan(1)
      expect(verified.verifiedPhotoCount).toBe(1)
      expect(verified.verifiedVideoCount).toBe(0)
      expect(verified.verifiedDocumentCount).toBe(0)
      expect(typeof verified.verifiedAtMs).toBe('number')
      expect(verified.verifiedAtMs!).toBeGreaterThanOrEqual(job!.completedAtMs ?? 0)

      const jobsAfterVerify = (await handlers.get(IPC_CHANNELS.BACKUP_LIST_JOBS)!({
        destinationId: dest.id
      })) as { items: Array<{ id: string; verifiedAtMs?: number | null }> }
      const destinationsAfterVerify = (await handlers.get(
        IPC_CHANNELS.BACKUP_LIST_DESTINATIONS
      )!()) as Array<{
        id: string
        lastVerifiedSnapshotId: string | null
        lastVerifiedAtMs: number | null
        verifiedSnapshots?: Record<string, number>
      }>
      const statusesAfterVerify = (await handlers.get(
        IPC_CHANNELS.BACKUP_GET_DESTINATION_STATUSES
      )!()) as Array<{
        destinationId: string
        lastVerifiedAtMs: number | null
      }>
      expect(jobsAfterVerify.items.find((j) => j.id === job!.id)?.verifiedAtMs).toBe(
        verified.verifiedAtMs
      )
      expect(destinationsAfterVerify.find((d) => d.id === dest.id)?.lastVerifiedAtMs).toBe(
        verified.verifiedAtMs
      )
      expect(destinationsAfterVerify.find((d) => d.id === dest.id)?.verifiedSnapshots).toEqual({
        [job!.snapshotId]: verified.verifiedAtMs
      })
      expect(statusesAfterVerify.find((s) => s.destinationId === dest.id)?.lastVerifiedAtMs).toBe(
        verified.verifiedAtMs
      )

      // Temporarily delete payload chunks directory to prove key checking only uses small authenticated manifest metadata
      const objectsBackupDir = join(encryptedBackupDir, 'objects')
      const stashedObjectsDir = join(baseDir, 'objects-stashed')
      renameSync(objectsBackupDir, stashedObjectsDir)

      const checkKeyFn = handlers.get(IPC_CHANNELS.BACKUP_CHECK_RECOVERY_KEY)!
      const okCheck = (await checkKeyFn({
        backupRepoDir: encryptedBackupDir,
        snapshotId: job!.snapshotId,
        recoverySecret: customPhrase
      })) as {
        valid: boolean
        reasonCode: string
        vaultName: string | null
        vaultCopyCount: number | null
      }
      expect(okCheck.valid).toBe(true)
      expect(okCheck.reasonCode).toBe('ok')
      expect(okCheck.vaultName).toBe('Primary Vault')
      expect(okCheck.vaultCopyCount).toBe(1)

      const wrongCheck = (await checkKeyFn({
        backupRepoDir: encryptedBackupDir,
        snapshotId: job!.snapshotId,
        recoverySecret: 'PVK-WRONG-WRONG-WRONG-WRONG-WRONG'
      })) as {
        valid: boolean
        reasonCode: string
        message: string | null
      }
      expect(wrongCheck.valid).toBe(false)
      expect(wrongCheck.reasonCode).toBe('wrong_key')
      expect(wrongCheck.message).toBe(
        'That key doesn’t match this backup. Check for typos and try again. Your current library is unchanged.'
      )

      const missingRepoCheck = (await checkKeyFn({
        backupRepoDir: join(baseDir, 'missing-drive-folder'),
        snapshotId: job!.snapshotId,
        recoverySecret: customPhrase
      })) as { valid: boolean; reasonCode: string }
      expect(missingRepoCheck.valid).toBe(false)
      expect(missingRepoCheck.reasonCode).toBe('storage_unavailable')

      // Damage encrypted manifest -> classified as backup_damaged
      const encManifestPath = join(
        encryptedBackupDir,
        'snapshots',
        job!.snapshotId,
        BACKUP_SNAPSHOT_ENCRYPTED_MANIFEST_FILE
      )
      writeFileSync(encManifestPath, Buffer.from('corrupted-manifest-bytes'))
      const damagedCheck = (await checkKeyFn({
        backupRepoDir: encryptedBackupDir,
        snapshotId: job!.snapshotId,
        recoverySecret: customPhrase
      })) as { valid: boolean; reasonCode: string }
      expect(damagedCheck.valid).toBe(false)
      expect(damagedCheck.reasonCode).toBe('backup_damaged')
    } finally {
      await coordinator.shutdown()
      catalog.close()
    }
  })

  it('lists USB drives, persists folder creation + volume-serial binding against swapped drives, and records recovered library metadata for history listing', async () => {
    const baseDir = makeTempDir('pv-backup-polish-ipc-')
    const { userDataDir, catalog } = await createPopulatedProfile(baseDir)
    const usbRootDir = join(baseDir, 'mock-usb')
    mkdirSync(usbRootDir, { recursive: true })
    const suggestedFolder = join(usbRootDir, 'Personal Vault Backup')
    const restoreBaseDir = join(baseDir, 'restored-output')

    let currentAttachedDrives = [
      {
        driveLetter: 'E:',
        volumeLabel: 'MY_FLASH',
        friendlyName: 'USB drive (E: MY_FLASH)',
        busType: 'Removable' as const,
        totalBytes: 32 * 1024 * 1024 * 1024,
        availableBytes: 24 * 1024 * 1024 * 1024,
        volumeSerial: 'SERIAL-AAA-111',
        suggestedFolderPath: suggestedFolder,
        suggestedFolderExists: false
      }
    ]
    let currentUsbSerial = 'SERIAL-AAA-111'

    const coordinator = new BackupCoordinator({
      catalog,
      userDataDir,
      appVersion: '0.1.0',
      detectDriveInfo: () => ({
        driveLetter: 'C:',
        driveType: 'Removable',
        volumeLabel: 'MY_FLASH',
        isReady: true,
        isUsbBus: true,
        volumeSerial: currentUsbSerial
      })
    })
    coordinator.initialize()

    const handlers = new Map<string, (...args: unknown[]) => Promise<unknown> | unknown>()
    registerBackupIpcHandlers({
      handle: (ch, fn) => handlers.set(ch, fn),
      backupCoordinator: coordinator,
      catalog,
      userDataDir,
      listUsbDrives: async () => currentAttachedDrives,
      detectDriveInfo: () => ({
        driveLetter: 'C:',
        driveType: 'Removable',
        volumeLabel: 'MY_FLASH',
        isReady: true,
        isUsbBus: true,
        volumeSerial: currentUsbSerial
      })
    })

    try {
      const usbListRes = (await handlers.get(IPC_CHANNELS.BACKUP_LIST_USB_DRIVES)!()) as {
        drives: Array<{ driveLetter: string; volumeLabel: string; volumeSerial: string | null }>
      }
      expect(usbListRes.drives).toHaveLength(1)
      expect(usbListRes.drives[0]!.volumeLabel).toBe('MY_FLASH')
      expect(usbListRes.drives[0]!.volumeSerial).toBe('SERIAL-AAA-111')

      // Suggested folder is NOT created until explicit confirmation
      expect(existsSync(suggestedFolder)).toBe(false)

      const dest = (await handlers.get(IPC_CHANNELS.BACKUP_CONFIGURE_DESTINATION)!({
        name: 'MY_FLASH Backup',
        kind: 'local_fs',
        targetPath: suggestedFolder,
        createFolderIfMissing: true,
        expectedVolumeSerial: 'SERIAL-AAA-111'
      })) as { id: string; targetPath: string }
      expect(existsSync(suggestedFolder)).toBe(true)

      // Back up before swap
      const job = (await handlers.get(IPC_CHANNELS.BACKUP_START)!({
        destinationId: dest.id
      })) as { id: string; snapshotId: string }

      const deadline = Date.now() + 15_000
      let current = (await handlers.get(IPC_CHANNELS.BACKUP_GET_JOB)!({ jobId: job.id })) as {
        status: string
        completedAtMs?: number | null
      }
      while (Date.now() < deadline) {
        if (current.status === 'completed' || current.status === 'failed') break
        await new Promise((r) => setTimeout(r, 30))
        current = (await handlers.get(IPC_CHANNELS.BACKUP_GET_JOB)!({ jobId: job.id })) as {
          status: string
          completedAtMs?: number | null
        }
      }
      expect(current.status).toBe('completed')

      // Swap USB drive at same path/drive letter -> status reports mismatch & BACKUP_START refuses
      currentUsbSerial = 'SERIAL-BBB-999'
      currentAttachedDrives = [
        {
          ...currentAttachedDrives[0]!,
          volumeSerial: 'SERIAL-BBB-999',
          volumeLabel: 'OTHER_USB'
        }
      ]
      const swappedStatuses = (await handlers.get(
        IPC_CHANNELS.BACKUP_GET_DESTINATION_STATUSES
      )!()) as Array<{
        destinationId: string
        deviceMismatchReason?: string | null
      }>
      expect(
        swappedStatuses.find((s) => s.destinationId === dest.id)?.deviceMismatchReason
      ).toMatch(/different USB drive/i)
      await expect(
        handlers.get(IPC_CHANNELS.BACKUP_START)!({ destinationId: dest.id })
      ).rejects.toThrow(/different USB drive/i)

      // Swap original drive back and restore -> persists sourceLabel + backupDateMs and lists in BACKUP_LIST_RECOVERED_LIBRARIES
      currentUsbSerial = 'SERIAL-AAA-111'
      const restored = (await handlers.get(IPC_CHANNELS.BACKUP_RESTORE_RECOVERY_POINT)!({
        backupRepoDir: suggestedFolder,
        snapshotId: job.snapshotId,
        targetProfileDir: join(restoreBaseDir, 'profile'),
        targetVaultDir: join(restoreBaseDir, 'vault')
      })) as {
        restoredProfilePath: string
        sourceLabel?: string | null
        backupDateMs?: number | null
      }
      expect(restored.sourceLabel).toBeTruthy()
      expect(restored.backupDateMs).toEqual(expect.any(Number))

      const marker = JSON.parse(
        readFileSync(join(restored.restoredProfilePath, '.pv-restore-complete.json'), 'utf8')
      ) as { sourceLabel?: string; backupDateMs?: number }
      expect(marker.sourceLabel).toBe(restored.sourceLabel)
      expect(marker.backupDateMs).toBe(restored.backupDateMs)

      const recoveredList = (await handlers.get(
        IPC_CHANNELS.BACKUP_LIST_RECOVERED_LIBRARIES
      )!()) as {
        libraries: Array<{
          restoredProfilePath: string
          recoveredLibraryLabel: string
          sourceLabel: string | null
        }>
      }
      expect(recoveredList.libraries).toHaveLength(1)
      expect(recoveredList.libraries[0]!.restoredProfilePath).toBe(restored.restoredProfilePath)
      expect(recoveredList.libraries[0]!.recoveredLibraryLabel).toMatch(/^Recovered library · /)
    } finally {
      await coordinator.shutdown()
      catalog.close()
    }
  })

  it('emits ordered BACKUP_VERIFY_PROGRESS_EVENT phases for local verification and retains measured progress across transient Drive 503 retries', async () => {
    const baseDir = makeTempDir('pv-verify-progress-ipc-')
    const { userDataDir, vaultDir, catalog } = await createPopulatedProfile(baseDir)
    const localBackupDir = join(baseDir, 'local-backup-target')
    mkdirSync(localBackupDir, { recursive: true })

    // In-memory Google Drive backend with injectable single 503 during chunk media download
    interface DriveEntry {
      id: string
      name: string
      mimeType: string
      parents: string[]
      bytes: Buffer
      trashed: boolean
    }
    const entries = new Map<string, DriveEntry>()
    const uploadSessions = new Map<
      string,
      { fileId: string; name: string; mimeType: string; parents: string[]; chunks: Buffer[] }
    >()
    let idSeq = 0
    let sessionSeq = 0
    let injectChunkDownload503 = false
    let injectedChunkDownload503 = false

    entries.set('root', {
      id: 'root',
      name: 'My Drive',
      mimeType: 'application/vnd.google-apps.folder',
      parents: [],
      bytes: Buffer.alloc(0),
      trashed: false
    })

    const driveFetch: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input.toString())
      const method = (init?.method ?? 'GET').toUpperCase()

      if (url.pathname === '/upload/drive/v3/files' && method === 'POST') {
        if (url.searchParams.get('uploadType') === 'multipart') {
          const rawBody = init?.body
          const buf =
            rawBody instanceof Uint8Array
              ? Buffer.from(rawBody)
              : Buffer.from(String(rawBody ?? ''), 'utf8')
          const text = buf.toString('utf8')
          const jsonMatch = text.match(/application\/json[^\r\n]*\r\n\r\n(\{[\s\S]*?\})\r\n--/)
          const meta = (jsonMatch ? JSON.parse(jsonMatch[1]!) : { name: 'unknown' }) as {
            id?: string
            name: string
            parents?: string[]
            mimeType?: string
          }
          const secondHeaderEnd = text.indexOf(
            '\r\n\r\n',
            (jsonMatch?.index ?? 0) + (jsonMatch?.[0]?.length ?? 0)
          )
          const endBoundary = buf.lastIndexOf(Buffer.from('\r\n--'))
          const mediaBytes =
            secondHeaderEnd !== -1 && endBoundary > secondHeaderEnd + 4
              ? buf.subarray(secondHeaderEnd + 4, endBoundary)
              : Buffer.alloc(0)
          const fileId = meta.id ?? `gd-file-${++idSeq}`
          entries.set(fileId, {
            id: fileId,
            name: meta.name,
            mimeType: meta.mimeType ?? 'application/octet-stream',
            parents: meta.parents ?? ['root'],
            bytes: mediaBytes,
            trashed: false
          })
          return new Response(
            JSON.stringify({ id: fileId, name: meta.name, size: String(mediaBytes.length) }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        }
        const meta = JSON.parse(String(init?.body ?? '{}')) as {
          id?: string
          name: string
          mimeType?: string
          parents?: string[]
        }
        const fileId = meta.id ?? `gd-file-${++idSeq}`
        const sessionId = `sess-${++sessionSeq}`
        uploadSessions.set(sessionId, {
          fileId,
          name: meta.name,
          mimeType: meta.mimeType ?? 'application/octet-stream',
          parents: meta.parents ?? ['root'],
          chunks: []
        })
        return new Response(null, {
          status: 200,
          headers: {
            Location: `https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=${sessionId}`
          }
        })
      }

      if (url.pathname === '/upload/drive/v3/files' && method === 'PUT') {
        const sessionId = url.searchParams.get('upload_id') ?? ''
        const sess = uploadSessions.get(sessionId)
        if (!sess) return new Response(null, { status: 404 })
        const rawBody = init?.body
        const buf =
          typeof rawBody === 'string'
            ? Buffer.from(rawBody)
            : rawBody instanceof Uint8Array
              ? Buffer.from(rawBody)
              : Buffer.alloc(0)
        sess.chunks.push(buf)
        const full = Buffer.concat(sess.chunks)
        entries.set(sess.fileId, {
          id: sess.fileId,
          name: sess.name,
          mimeType: sess.mimeType,
          parents: sess.parents,
          bytes: full,
          trashed: false
        })
        return new Response(
          JSON.stringify({ id: sess.fileId, name: sess.name, size: String(full.length) }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }

      if (url.pathname === '/drive/v3/files/generateIds' && method === 'GET') {
        const count = Math.max(1, Number(url.searchParams.get('count') ?? '1'))
        const ids = Array.from({ length: count }, () => `gen-id-${++idSeq}`)
        return new Response(JSON.stringify({ ids }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        })
      }

      if (url.pathname === '/drive/v3/files' && method === 'GET') {
        const q = url.searchParams.get('q') ?? ''
        const parentMatch = q.match(/'([^']+)' in parents/)
        const parentId = parentMatch?.[1] ?? null
        const nameMatch = q.match(/name = '([^']+)'/)
        const targetName = nameMatch?.[1] ?? null
        const folderOnly = q.includes("mimeType = 'application/vnd.google-apps.folder'")
        const files = Array.from(entries.values())
          .filter((e) => !e.trashed)
          .filter((e) => (!parentId ? true : e.parents.includes(parentId)))
          .filter((e) => (!targetName ? true : e.name === targetName))
          .filter((e) => (!folderOnly ? true : e.mimeType === 'application/vnd.google-apps.folder'))
          .map((e) => ({
            id: e.id,
            name: e.name,
            mimeType: e.mimeType,
            size: String(e.bytes.length),
            parents: e.parents
          }))
        return new Response(JSON.stringify({ files }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        })
      }

      if (url.pathname === '/drive/v3/files' && method === 'POST') {
        const meta = JSON.parse(String(init?.body ?? '{}')) as {
          id?: string
          name: string
          mimeType?: string
          parents?: string[]
        }
        const fileId = meta.id ?? `folder-${++idSeq}`
        const entry: DriveEntry = {
          id: fileId,
          name: meta.name,
          mimeType: meta.mimeType ?? 'application/vnd.google-apps.folder',
          parents: meta.parents ?? ['root'],
          bytes: Buffer.alloc(0),
          trashed: false
        }
        entries.set(fileId, entry)
        return new Response(
          JSON.stringify({ id: entry.id, name: entry.name, mimeType: entry.mimeType }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }

      const fileGetMatch = url.pathname.match(/^\/drive\/v3\/files\/([^/]+)$/)
      if (fileGetMatch && method === 'GET') {
        const entry = entries.get(decodeURIComponent(fileGetMatch[1]!))
        if (!entry || entry.trashed) return new Response(null, { status: 404 })
        if (url.searchParams.get('alt') === 'media') {
          if (
            injectChunkDownload503 &&
            !injectedChunkDownload503 &&
            entry.name.endsWith('.pvchunk')
          ) {
            injectedChunkDownload503 = true
            return new Response('transient 503', { status: 503 })
          }
          return new Response(new Uint8Array(entry.bytes), { status: 200 })
        }
        return new Response(
          JSON.stringify({
            id: entry.id,
            name: entry.name,
            mimeType: entry.mimeType,
            size: String(entry.bytes.length)
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }

      if (fileGetMatch && method === 'DELETE') {
        entries.delete(decodeURIComponent(fileGetMatch[1]!))
        return new Response(null, { status: 204 })
      }

      if (fileGetMatch && method === 'PATCH') {
        const entry = entries.get(decodeURIComponent(fileGetMatch[1]!))
        if (!entry) return new Response(null, { status: 404 })
        entry.trashed = true
        return new Response(JSON.stringify({ id: entry.id, name: entry.name }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        })
      }

      return new Response(null, { status: 404 })
    }

    const fakeSafeStorage = {
      isEncryptionAvailable: () => true,
      encryptString: (plainText: string) => Buffer.from(plainText, 'utf8'),
      decryptString: (encrypted: Buffer) => encrypted.toString('utf8')
    }
    const authService = new GoogleDriveAuthService({
      tokenFilePath: join(userDataDir, 'google-drive-auth.enc'),
      safeStorage: fakeSafeStorage,
      fetchFn: driveFetch,
      signInFlow: async () => ({
        accessToken: 'verify-progress-token',
        refreshToken: 'verify-progress-refresh',
        expiresInSeconds: 3600,
        accountEmail: 'verify-test@example.com',
        accountDisplayName: 'Verify Tester'
      })
    })
    const coordinator = new BackupCoordinator({
      catalog,
      userDataDir,
      appVersion: '0.1.0',
      googleDrive: {
        getAccessToken: () => authService.getAccessToken(),
        isAvailable: () => authService.getStatus().status === 'connected',
        fetchFn: driveFetch,
        retryDelaysMs: [1, 1]
      }
    })
    coordinator.initialize()

    const sentVerifyEvents: BackupVerifyProgressEvent[] = []
    const mockWindow = {
      isDestroyed: () => false,
      webContents: {
        isDestroyed: () => false,
        send: (channel: string, payload: unknown) => {
          if (channel === IPC_CHANNELS.BACKUP_VERIFY_PROGRESS_EVENT) {
            sentVerifyEvents.push(payload as BackupVerifyProgressEvent)
          }
        }
      }
    } as unknown as BrowserWindow

    const handlers = new Map<string, (...args: unknown[]) => Promise<unknown> | unknown>()
    registerBackupIpcHandlers({
      handle: (ch, fn) => handlers.set(ch, fn),
      backupCoordinator: coordinator,
      catalog,
      userDataDir,
      getMainWindow: () => mockWindow,
      googleDriveAuth: authService,
      createGoogleDriveTransport: (folderId, options) =>
        new GoogleDriveTransport({
          rootFolderId: folderId,
          getAccessToken: () => authService.getAccessToken(),
          fetchFn: driveFetch,
          retryDelaysMs: [1, 1],
          onRetry: options?.onRetry
        }),
      selectBackupDirectory: async () => ({ canceled: true, directoryPath: null })
    })

    try {
      // 1. Local verification emits ordered reading_index -> checking_catalog -> checking_files -> completed
      const localDest = (await handlers.get(IPC_CHANNELS.BACKUP_CONFIGURE_DESTINATION)!({
        name: 'Local Verify Progress',
        kind: 'local_fs',
        targetPath: localBackupDir,
        encryptionMode: 'none'
      })) as { id: string }

      const localJob = (await handlers.get(IPC_CHANNELS.BACKUP_START)!({
        destinationId: localDest.id
      })) as { id: string; snapshotId: string }

      const deadline1 = Date.now() + 15_000
      while (Date.now() < deadline1) {
        const cur = (await handlers.get(IPC_CHANNELS.BACKUP_GET_JOB)!({
          jobId: localJob.id
        })) as { status: string }
        if (cur.status === 'completed' || cur.status === 'failed') {
          expect(cur.status).toBe('completed')
          break
        }
        await new Promise((r) => setTimeout(r, 25))
      }

      sentVerifyEvents.length = 0
      const localVerified = (await handlers.get(IPC_CHANNELS.BACKUP_VERIFY_RECOVERY_POINT)!({
        backupRepoDir: localBackupDir,
        snapshotId: localJob.snapshotId
      })) as { verifiedFileCount: number }
      expect(localVerified.verifiedFileCount).toBeGreaterThanOrEqual(2)

      const localPhases = sentVerifyEvents.map((e) => e.phase)
      expect(localPhases).toContain('reading_index')
      expect(localPhases).toContain('checking_catalog')
      expect(localPhases).toContain('checking_files')
      expect(localPhases.at(-1)).toBe('completed')
      expect(localPhases.indexOf('reading_index')).toBeLessThan(
        localPhases.indexOf('checking_catalog')
      )
      expect(localPhases.indexOf('checking_catalog')).toBeLessThan(
        localPhases.indexOf('checking_files')
      )
      const localCheckingPhoto = sentVerifyEvents.filter(
        (e) => e.phase === 'checking_files' && e.unit === 'photos' && (e.totalCount ?? 0) > 0
      )
      expect(localCheckingPhoto.length).toBeGreaterThan(0)
      expect(localCheckingPhoto.at(-1)).toMatchObject({
        completedCount: 1,
        totalCount: 1
      })
      expect(sentVerifyEvents.at(-1)!.totalBytes).toBeGreaterThan(0)
      expect(sentVerifyEvents.at(-1)!.verifiedBytes).toBe(sentVerifyEvents.at(-1)!.totalBytes)

      // 2. Google Drive verification retains measured totals/counts across transient HTTP 503 retry
      await handlers.get(IPC_CHANNELS.BACKUP_GDRIVE_CONNECT)!()
      const folder = (await handlers.get(IPC_CHANNELS.BACKUP_GDRIVE_CREATE_FOLDER)!({
        name: 'Verify Progress Drive'
      })) as { id: string }
      const driveDest = (await handlers.get(IPC_CHANNELS.BACKUP_CONFIGURE_DESTINATION)!({
        name: 'Verify Progress Drive',
        kind: 'google_drive',
        targetPath: folder.id,
        encryptionMode: 'aes-256-gcm-v1'
      })) as { id: string }

      const driveJob = (await handlers.get(IPC_CHANNELS.BACKUP_START)!({
        destinationId: driveDest.id,
        recoverySecret: 'verify-progress-secret-phrase'
      })) as { id: string; snapshotId: string }

      const deadline2 = Date.now() + 15_000
      while (Date.now() < deadline2) {
        const cur = (await handlers.get(IPC_CHANNELS.BACKUP_GET_JOB)!({
          jobId: driveJob.id
        })) as { status: string }
        if (cur.status === 'completed' || cur.status === 'failed') {
          expect(cur.status).toBe('completed')
          break
        }
        await new Promise((r) => setTimeout(r, 25))
      }

      sentVerifyEvents.length = 0
      injectChunkDownload503 = true
      const driveVerified = (await handlers.get(IPC_CHANNELS.BACKUP_VERIFY_RECOVERY_POINT)!({
        destinationKind: 'google_drive',
        driveFolderId: folder.id,
        snapshotId: driveJob.snapshotId,
        recoverySecret: 'verify-progress-secret-phrase'
      })) as { verifiedFileCount: number }

      expect(driveVerified.verifiedFileCount).toBeGreaterThanOrEqual(2)
      expect(injectedChunkDownload503).toBe(true)
      const retryingEvent = sentVerifyEvents.find((e) => e.phase === 'retrying')
      expect(retryingEvent).toBeDefined()
      expect(retryingEvent!.retryAttempt).toBe(1)
      expect(retryingEvent!.totalBytes).toBeGreaterThan(0)
      expect(sentVerifyEvents.at(-1)!.phase).toBe('completed')
      expect(sentVerifyEvents.at(-1)!.snapshotId).toBe(driveJob.snapshotId)
      void vaultDir
    } finally {
      await coordinator.shutdown()
      catalog.close()
    }
  })
})
