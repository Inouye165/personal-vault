/**
 * Personal Vault — Stage 8B Sub-slice 1A-2: Backup Transport & LocalFsTransport
 */

import { randomUUID } from 'node:crypto'
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeSync
} from 'node:fs'
import { join } from 'node:path'
import {
  BackupRepositoryIdentityV1Schema,
  BackupSnapshotCompleteMarkerV1Schema,
  BackupSnapshotInProgressMarkerV1Schema,
  isValidBackupSnapshotId,
  type BackupRepositoryIdentityV1,
  type BackupSnapshotCompleteMarkerV1,
  type BackupSnapshotInProgressMarkerV1
} from '../../../shared/validation/backup-schemas'
import { assertContainedBackupReadPath, resolveValidatedLocalBackupRepoDir } from './containment'
import {
  BackupContainmentError,
  BackupSnapshotError,
  classifyBackupDestinationFsError
} from './errors'
import { RATE_LIMIT_SLICE_BYTES, TransferRateLimiter } from './rate-limiter'

export const BACKUP_REPO_IDENTITY_FILE = 'repository.json'
export const BACKUP_TEMP_DIR = '.pv-backup-temp'
export const BACKUP_OBJECTS_DIR = 'objects'
export const BACKUP_SNAPSHOTS_DIR = 'snapshots'
export const BACKUP_SNAPSHOT_IN_PROGRESS_FILE = '.pv-snapshot-in-progress.json'
export const BACKUP_SNAPSHOT_MANIFEST_FILE = 'snapshot.json'
export const BACKUP_SNAPSHOT_ENCRYPTED_MANIFEST_FILE = 'snapshot.pvenc'
export const BACKUP_SNAPSHOT_COMPLETE_FILE = 'complete.json'

export interface LocalBackupTestHooks {
  readonly onAfterSnapshotCapture?: (snapshotId: string) => Promise<void> | void
  readonly onBeforeChunkWrite?: (objectId: string) => Promise<void> | void
  readonly onAfterChunkWrite?: (objectId: string) => Promise<void> | void
  readonly onBeforeSnapshotManifest?: (snapshotId: string) => Promise<void> | void
  readonly onBeforeCompleteMarker?: (snapshotId: string) => Promise<void> | void
}

export interface BackupTransport {
  readonly requiresEncryption?: boolean
  ensureRepositoryLayout(): Promise<void>
  rollbackEmptyRepositoryLayout?(): Promise<void>
  readRepositoryIdentity(): Promise<BackupRepositoryIdentityV1 | null>
  writeRepositoryIdentity(identity: BackupRepositoryIdentityV1, signal?: AbortSignal): Promise<void>
  statObject(objectId: string): Promise<{ exists: boolean; byteSize: number }>
  readObject(objectId: string, signal?: AbortSignal): Promise<Buffer>
  writeObjectAtomic(
    objectId: string,
    data: Buffer,
    jobId: string,
    options?: { readonly replaceIfCorrupt?: boolean; readonly signal?: AbortSignal }
  ): Promise<void>
  writeSnapshotInProgress(
    snapshotId: string,
    marker: BackupSnapshotInProgressMarkerV1,
    signal?: AbortSignal
  ): Promise<void>
  claimOrResumeSnapshotInProgress(
    snapshotId: string,
    marker: BackupSnapshotInProgressMarkerV1,
    signal?: AbortSignal
  ): Promise<void>
  removeSnapshotInProgress(snapshotId: string): Promise<void>
  writeSnapshotManifest(
    snapshotId: string,
    manifestBytes: Buffer,
    jobId: string,
    signal?: AbortSignal,
    fileName?: string
  ): Promise<void>
  readSnapshotManifest(
    snapshotId: string,
    signal?: AbortSignal,
    fileName?: string
  ): Promise<Buffer | null>
  hasSnapshotInProgress?(snapshotId: string, signal?: AbortSignal): Promise<boolean>
  readSnapshotInProgressMarker?(
    snapshotId: string,
    signal?: AbortSignal
  ): Promise<BackupSnapshotInProgressMarkerV1 | null>
  readSnapshotCompleteMarker?(
    snapshotId: string,
    signal?: AbortSignal
  ): Promise<BackupSnapshotCompleteMarkerV1 | null>
  writeSnapshotCompleteMarker(
    snapshotId: string,
    marker: BackupSnapshotCompleteMarkerV1,
    signal?: AbortSignal
  ): Promise<void>
  listSnapshotIds(): Promise<string[]>
  cleanupTempDir(): Promise<void>
}

export interface LocalFsTransportOptions {
  readonly repositoryDir: string
  readonly rateLimiter?: TransferRateLimiter
  readonly hooks?: LocalBackupTestHooks
}

export class LocalFsTransport implements BackupTransport {
  private readonly repositoryDir: string
  private readonly rateLimiter: TransferRateLimiter
  private readonly hooks?: LocalBackupTestHooks

  public constructor(options: LocalFsTransportOptions) {
    this.repositoryDir = options.repositoryDir
    this.rateLimiter = options.rateLimiter ?? new TransferRateLimiter({ maxBytesPerSecond: null })
    this.hooks = options.hooks
  }

  private getTempDir(): string {
    return join(this.repositoryDir, BACKUP_TEMP_DIR)
  }

  private getObjectPath(objectId: string): string {
    const lower = objectId.toLowerCase()
    return join(this.repositoryDir, BACKUP_OBJECTS_DIR, lower.slice(0, 2), `${lower}.pvchunk`)
  }

  private assertSafeSnapshotId(snapshotId: string): void {
    if (!isValidBackupSnapshotId(snapshotId)) {
      throw new BackupSnapshotError(
        'snapshot_id_invalid',
        'Snapshot identifier is invalid and cannot be accessed safely'
      )
    }
  }

  private assertSafeObjectId(objectId: string): string {
    if (!objectId || typeof objectId !== 'string' || !/^[0-9a-f]{64}$/i.test(objectId)) {
      throw new BackupContainmentError(
        'Backup object identifier must be a valid SHA-256 hex digest'
      )
    }
    return objectId.toLowerCase()
  }

  private assertSafeContainedTarget(
    relativeSegments: readonly string[],
    expectedKind: 'file' | 'dir'
  ): void {
    this.resolveContainedPath(relativeSegments, expectedKind, { allowMissing: true })
  }

  private resolveContainedRepoRoot(options?: { readonly allowMissing?: boolean }): string | null {
    const validated = resolveValidatedLocalBackupRepoDir(this.repositoryDir)
    if (!validated.exists) {
      if (options?.allowMissing) return null
      throw new BackupContainmentError('Backup repository directory does not exist')
    }
    return validated.canonicalDir
  }

  private resolveContainedPath(
    relativeSegments: readonly string[],
    expectedKind: 'file' | 'dir',
    options?: { readonly allowMissing?: boolean }
  ): string | null {
    const canonicalRepo = this.resolveContainedRepoRoot({ allowMissing: options?.allowMissing })
    if (!canonicalRepo) return null
    return assertContainedBackupReadPath(canonicalRepo, relativeSegments, expectedKind, options)
  }

  private getSnapshotDir(snapshotId: string): string {
    this.assertSafeSnapshotId(snapshotId)
    return join(this.repositoryDir, BACKUP_SNAPSHOTS_DIR, snapshotId)
  }

  private wrapFsError(err: unknown): never {
    if (err instanceof BackupSnapshotError || err instanceof BackupContainmentError) {
      throw err
    }
    const code = classifyBackupDestinationFsError(err)
    throw new BackupSnapshotError(
      code,
      err instanceof Error ? err.message : `Destination I/O error: ${String(err)}`
    )
  }

  private async writePacedFileFsync(
    targetPath: string,
    data: Buffer,
    flag: 'wx' | 'w',
    signal?: AbortSignal
  ): Promise<void> {
    let fd: number | null = null
    try {
      fd = openSync(targetPath, flag)
      let offset = 0
      while (offset < data.length) {
        if (signal?.aborted) {
          throw new BackupSnapshotError('backup_cancelled', 'Transfer cancelled')
        }
        const sliceLen = Math.min(RATE_LIMIT_SLICE_BYTES, data.length - offset)
        await this.rateLimiter.consume(sliceLen, signal)
        const written = writeSync(fd, data, offset, sliceLen)
        if (written <= 0) {
          throw new Error('Zero bytes written to destination file')
        }
        offset += written
      }
      fsyncSync(fd)
    } catch (err) {
      return this.wrapFsError(err)
    } finally {
      if (fd !== null) {
        try {
          closeSync(fd)
        } catch {
          // ignore close error
        }
      }
    }
  }

  private async readPacedFile(targetPath: string, signal?: AbortSignal): Promise<Buffer> {
    let fd: number | null = null
    try {
      const st = statSync(targetPath)
      const out = Buffer.allocUnsafe(st.size)
      fd = openSync(targetPath, 'r')
      let offset = 0
      while (offset < st.size) {
        if (signal?.aborted) {
          throw new BackupSnapshotError('backup_cancelled', 'Transfer cancelled')
        }
        const sliceLen = Math.min(RATE_LIMIT_SLICE_BYTES, st.size - offset)
        await this.rateLimiter.consume(sliceLen, signal)
        const bytesRead = readSync(fd, out, offset, sliceLen, offset)
        if (bytesRead <= 0) break
        offset += bytesRead
      }
      return offset === st.size ? out : out.subarray(0, offset)
    } catch (err) {
      return this.wrapFsError(err)
    } finally {
      if (fd !== null) {
        try {
          closeSync(fd)
        } catch {
          // ignore close error
        }
      }
    }
  }

  public async ensureRepositoryLayout(): Promise<void> {
    try {
      mkdirSync(this.repositoryDir, { recursive: true })
      mkdirSync(this.getTempDir(), { recursive: true })
      mkdirSync(join(this.repositoryDir, BACKUP_OBJECTS_DIR), { recursive: true })
      mkdirSync(join(this.repositoryDir, BACKUP_SNAPSHOTS_DIR), { recursive: true })
    } catch (err) {
      this.wrapFsError(err)
    }
  }

  public async rollbackEmptyRepositoryLayout(): Promise<void> {
    if (existsSync(join(this.repositoryDir, BACKUP_REPO_IDENTITY_FILE))) {
      return
    }
    for (const subdir of [BACKUP_TEMP_DIR, BACKUP_OBJECTS_DIR, BACKUP_SNAPSHOTS_DIR]) {
      const target = join(this.repositoryDir, subdir)
      try {
        if (existsSync(target) && readdirSync(target).length === 0) {
          rmdirSync(target)
        }
      } catch {
        // Best-effort cleanup of empty layout directories only
      }
    }
  }

  public async readRepositoryIdentity(): Promise<BackupRepositoryIdentityV1 | null> {
    const containedIdentityPath = this.resolveContainedPath([BACKUP_REPO_IDENTITY_FILE], 'file', {
      allowMissing: true
    })
    if (!containedIdentityPath) {
      return null
    }
    try {
      const raw = readFileSync(containedIdentityPath, 'utf8')
      return BackupRepositoryIdentityV1Schema.parse(JSON.parse(raw))
    } catch {
      throw new BackupSnapshotError(
        'destination_corrupt',
        'Backup repository metadata (repository.json) is damaged or unreadable.'
      )
    }
  }

  public async writeRepositoryIdentity(
    identity: BackupRepositoryIdentityV1,
    signal?: AbortSignal
  ): Promise<void> {
    const validated = BackupRepositoryIdentityV1Schema.parse(identity)
    this.assertSafeContainedTarget([BACKUP_TEMP_DIR], 'dir')
    this.assertSafeContainedTarget([BACKUP_REPO_IDENTITY_FILE], 'file')
    const identityPath = join(this.repositoryDir, BACKUP_REPO_IDENTITY_FILE)
    const tempPath = join(this.getTempDir(), `repo_${randomUUID()}.tmp`)
    const bytes = Buffer.from(JSON.stringify(validated, null, 2), 'utf8')
    try {
      await this.writePacedFileFsync(tempPath, bytes, 'wx', signal)
      renameSync(tempPath, identityPath)
    } catch (err) {
      try {
        if (existsSync(tempPath)) unlinkSync(tempPath)
      } catch {
        // ignore cleanup
      }
      this.wrapFsError(err)
    }
  }

  public async statObject(objectId: string): Promise<{ exists: boolean; byteSize: number }> {
    const lower = this.assertSafeObjectId(objectId)
    const containedObjPath = this.resolveContainedPath(
      [BACKUP_OBJECTS_DIR, lower.slice(0, 2), `${lower}.pvchunk`],
      'file',
      { allowMissing: true }
    )
    try {
      if (!containedObjPath) {
        return { exists: false, byteSize: 0 }
      }
      const st = statSync(containedObjPath)
      return { exists: true, byteSize: st.size }
    } catch (err) {
      this.wrapFsError(err)
    }
  }

  public async readObject(objectId: string, signal?: AbortSignal): Promise<Buffer> {
    const lower = this.assertSafeObjectId(objectId)
    const containedObjPath = this.resolveContainedPath(
      [BACKUP_OBJECTS_DIR, lower.slice(0, 2), `${lower}.pvchunk`],
      'file',
      { allowMissing: true }
    )
    return this.readPacedFile(containedObjPath ?? this.getObjectPath(lower), signal)
  }

  public async writeObjectAtomic(
    objectId: string,
    data: Buffer,
    jobId: string,
    options?: { readonly replaceIfCorrupt?: boolean; readonly signal?: AbortSignal }
  ): Promise<void> {
    const lower = this.assertSafeObjectId(objectId)
    this.assertSafeContainedTarget([BACKUP_TEMP_DIR], 'dir')
    this.assertSafeContainedTarget(
      [BACKUP_OBJECTS_DIR, lower.slice(0, 2), `${lower}.pvchunk`],
      'file'
    )
    const objPath = this.getObjectPath(lower)
    const objParent = join(this.repositoryDir, BACKUP_OBJECTS_DIR, lower.slice(0, 2))
    const tempPath = join(this.getTempDir(), `chunk_${jobId}_${lower}_${randomUUID()}.tmp`)

    try {
      await this.hooks?.onBeforeChunkWrite?.(lower)
      mkdirSync(objParent, { recursive: true })
      mkdirSync(this.getTempDir(), { recursive: true })

      await this.writePacedFileFsync(tempPath, data, 'wx', options?.signal)

      if (existsSync(objPath) && options?.replaceIfCorrupt) {
        unlinkSync(objPath)
      }
      renameSync(tempPath, objPath)
      await this.hooks?.onAfterChunkWrite?.(lower)
    } catch (err) {
      try {
        if (existsSync(tempPath)) unlinkSync(tempPath)
      } catch {
        // ignore cleanup
      }
      this.wrapFsError(err)
    }
  }

  public async writeSnapshotInProgress(
    snapshotId: string,
    marker: BackupSnapshotInProgressMarkerV1,
    signal?: AbortSignal
  ): Promise<void> {
    if (signal?.aborted) {
      throw new BackupSnapshotError('backup_cancelled', 'Backup operation was cancelled')
    }
    this.assertSafeSnapshotId(snapshotId)
    this.assertSafeContainedTarget([BACKUP_SNAPSHOTS_DIR, snapshotId], 'dir')
    const snapDir = this.getSnapshotDir(snapshotId)
    const markerPath = join(snapDir, BACKUP_SNAPSHOT_IN_PROGRESS_FILE)
    let createdDir = false
    try {
      // Claim the new snapshot directory exclusively (fails with EEXIST -> destination_collision)
      mkdirSync(snapDir)
      createdDir = true
      const bytes = Buffer.from(JSON.stringify(marker, null, 2), 'utf8')
      await this.writePacedFileFsync(markerPath, bytes, 'wx', signal)
    } catch (err) {
      if (createdDir) {
        try {
          if (existsSync(markerPath)) unlinkSync(markerPath)
        } catch {
          // ignore cleanup
        }
        try {
          if (existsSync(snapDir)) rmdirSync(snapDir)
        } catch {
          // ignore cleanup
        }
      }
      this.wrapFsError(err)
    }
  }

  public async claimOrResumeSnapshotInProgress(
    snapshotId: string,
    marker: BackupSnapshotInProgressMarkerV1,
    signal?: AbortSignal
  ): Promise<void> {
    this.assertSafeSnapshotId(snapshotId)
    const containedSnapDir = this.resolveContainedPath([BACKUP_SNAPSHOTS_DIR, snapshotId], 'dir', {
      allowMissing: true
    })
    if (!containedSnapDir) {
      await this.writeSnapshotInProgress(snapshotId, marker, signal)
      return
    }

    const completePath = this.resolveContainedPath(
      [BACKUP_SNAPSHOTS_DIR, snapshotId, BACKUP_SNAPSHOT_COMPLETE_FILE],
      'file',
      { allowMissing: true }
    )
    if (completePath) {
      throw new BackupSnapshotError(
        'destination_collision',
        `Cannot resume snapshot "${snapshotId}": complete.json already exists`
      )
    }

    const markerPath = this.resolveContainedPath(
      [BACKUP_SNAPSHOTS_DIR, snapshotId, BACKUP_SNAPSHOT_IN_PROGRESS_FILE],
      'file',
      { allowMissing: true }
    )
    if (!markerPath) {
      throw new BackupSnapshotError(
        'destination_collision',
        `Cannot resume snapshot "${snapshotId}": missing ownership marker .pv-snapshot-in-progress.json`
      )
    }

    let existing: BackupSnapshotInProgressMarkerV1
    try {
      existing = BackupSnapshotInProgressMarkerV1Schema.parse(
        JSON.parse(readFileSync(markerPath, 'utf8'))
      )
    } catch (err) {
      if (err instanceof BackupSnapshotError) throw err
      throw new BackupSnapshotError(
        'destination_collision',
        `Cannot resume snapshot "${snapshotId}": invalid ownership marker`
      )
    }

    if (
      existing.jobId !== marker.jobId ||
      existing.snapshotId !== marker.snapshotId ||
      existing.repositoryId !== marker.repositoryId
    ) {
      throw new BackupSnapshotError(
        'destination_collision',
        `Cannot resume snapshot "${snapshotId}": snapshot directory is owned by another job/repository`
      )
    }
  }

  public async removeSnapshotInProgress(snapshotId: string): Promise<void> {
    this.assertSafeSnapshotId(snapshotId)
    const markerPath = this.resolveContainedPath(
      [BACKUP_SNAPSHOTS_DIR, snapshotId, BACKUP_SNAPSHOT_IN_PROGRESS_FILE],
      'file',
      { allowMissing: true }
    )
    try {
      if (markerPath) {
        unlinkSync(markerPath)
      }
    } catch (err) {
      this.wrapFsError(err)
    }
  }

  public async writeSnapshotManifest(
    snapshotId: string,
    manifestBytes: Buffer,
    jobId: string,
    signal?: AbortSignal,
    fileName = BACKUP_SNAPSHOT_MANIFEST_FILE
  ): Promise<void> {
    this.assertSafeSnapshotId(snapshotId)
    this.assertSafeContainedTarget([BACKUP_TEMP_DIR], 'dir')
    this.assertSafeContainedTarget([BACKUP_SNAPSHOTS_DIR, snapshotId, fileName], 'file')
    const snapDir = this.getSnapshotDir(snapshotId)
    const manifestPath = join(snapDir, fileName)
    const tempPath = join(this.getTempDir(), `snap_${jobId}_${snapshotId}_${randomUUID()}.tmp`)
    try {
      await this.hooks?.onBeforeSnapshotManifest?.(snapshotId)
      mkdirSync(snapDir, { recursive: true })
      await this.writePacedFileFsync(tempPath, manifestBytes, 'wx', signal)
      renameSync(tempPath, manifestPath)
    } catch (err) {
      try {
        if (existsSync(tempPath)) unlinkSync(tempPath)
      } catch {
        // ignore cleanup
      }
      this.wrapFsError(err)
    }
  }

  public async readSnapshotManifest(
    snapshotId: string,
    signal?: AbortSignal,
    fileName = BACKUP_SNAPSHOT_MANIFEST_FILE
  ): Promise<Buffer | null> {
    this.assertSafeSnapshotId(snapshotId)
    const containedManifestPath = this.resolveContainedPath(
      [BACKUP_SNAPSHOTS_DIR, snapshotId, fileName],
      'file',
      { allowMissing: true }
    )
    if (!containedManifestPath) {
      return null
    }
    return this.readPacedFile(containedManifestPath, signal)
  }

  public async hasSnapshotInProgress(snapshotId: string): Promise<boolean> {
    this.assertSafeSnapshotId(snapshotId)
    const containedMarkerPath = this.resolveContainedPath(
      [BACKUP_SNAPSHOTS_DIR, snapshotId, BACKUP_SNAPSHOT_IN_PROGRESS_FILE],
      'file',
      { allowMissing: true }
    )
    return containedMarkerPath !== null
  }

  public async readSnapshotInProgressMarker(
    snapshotId: string,
    signal?: AbortSignal
  ): Promise<BackupSnapshotInProgressMarkerV1 | null> {
    this.assertSafeSnapshotId(snapshotId)
    const containedMarkerPath = this.resolveContainedPath(
      [BACKUP_SNAPSHOTS_DIR, snapshotId, BACKUP_SNAPSHOT_IN_PROGRESS_FILE],
      'file',
      { allowMissing: true }
    )
    if (!containedMarkerPath) {
      return null
    }
    try {
      const bytes = await this.readPacedFile(containedMarkerPath, signal)
      return BackupSnapshotInProgressMarkerV1Schema.parse(JSON.parse(bytes.toString('utf8')))
    } catch (err) {
      if (
        err instanceof BackupSnapshotError &&
        (err.code === 'backup_cancelled' || err.code === 'destination_unavailable')
      ) {
        throw err
      }
      if (classifyBackupDestinationFsError(err) === 'destination_unavailable') {
        throw new BackupSnapshotError(
          'destination_unavailable',
          err instanceof Error ? err.message : String(err)
        )
      }
      return null
    }
  }

  public async readSnapshotCompleteMarker(
    snapshotId: string,
    signal?: AbortSignal
  ): Promise<BackupSnapshotCompleteMarkerV1 | null> {
    this.assertSafeSnapshotId(snapshotId)
    const containedCompletePath = this.resolveContainedPath(
      [BACKUP_SNAPSHOTS_DIR, snapshotId, BACKUP_SNAPSHOT_COMPLETE_FILE],
      'file',
      { allowMissing: true }
    )
    if (!containedCompletePath) {
      return null
    }
    const bytes = await this.readPacedFile(containedCompletePath, signal)
    try {
      return BackupSnapshotCompleteMarkerV1Schema.parse(JSON.parse(bytes.toString('utf8')))
    } catch {
      throw new BackupSnapshotError(
        'destination_corrupt',
        'Snapshot completion metadata (complete.json) is damaged or unreadable.'
      )
    }
  }

  public async writeSnapshotCompleteMarker(
    snapshotId: string,
    marker: BackupSnapshotCompleteMarkerV1,
    signal?: AbortSignal
  ): Promise<void> {
    const validated = BackupSnapshotCompleteMarkerV1Schema.parse(marker)
    this.assertSafeSnapshotId(snapshotId)
    this.assertSafeContainedTarget([BACKUP_TEMP_DIR], 'dir')
    this.assertSafeContainedTarget(
      [BACKUP_SNAPSHOTS_DIR, snapshotId, BACKUP_SNAPSHOT_COMPLETE_FILE],
      'file'
    )
    const snapDir = this.getSnapshotDir(snapshotId)
    const completePath = join(snapDir, BACKUP_SNAPSHOT_COMPLETE_FILE)
    const tempPath = join(this.getTempDir(), `complete_${snapshotId}_${randomUUID()}.tmp`)
    const bytes = Buffer.from(JSON.stringify(validated, null, 2), 'utf8')
    try {
      await this.hooks?.onBeforeCompleteMarker?.(snapshotId)
      await this.writePacedFileFsync(tempPath, bytes, 'wx', signal)
      renameSync(tempPath, completePath)
    } catch (err) {
      try {
        if (existsSync(tempPath)) unlinkSync(tempPath)
      } catch {
        // ignore cleanup
      }
      this.wrapFsError(err)
    }
  }

  public async listSnapshotIds(): Promise<string[]> {
    const canonicalRepo = this.resolveContainedRepoRoot({ allowMissing: true })
    if (!canonicalRepo) return []
    const snapsDir = assertContainedBackupReadPath(canonicalRepo, [BACKUP_SNAPSHOTS_DIR], 'dir', {
      allowMissing: true
    })
    if (!snapsDir) return []
    try {
      const entries = readdirSync(snapsDir, { withFileTypes: true })
      const validIds: string[] = []
      for (const entry of entries) {
        if (entry.isSymbolicLink() || !entry.isDirectory()) continue
        if (!isValidBackupSnapshotId(entry.name)) continue
        try {
          const containedSnapDir = assertContainedBackupReadPath(
            canonicalRepo,
            [BACKUP_SNAPSHOTS_DIR, entry.name],
            'dir',
            { allowMissing: true }
          )
          if (containedSnapDir) {
            validIds.push(entry.name)
          }
        } catch (err) {
          if (err instanceof BackupContainmentError) {
            continue
          }
          throw err
        }
      }
      return validIds
    } catch (err) {
      this.wrapFsError(err)
    }
  }

  public async cleanupTempDir(): Promise<void> {
    const tempDir = this.getTempDir()
    try {
      if (existsSync(tempDir) && readdirSync(tempDir).length === 0) {
        rmdirSync(tempDir)
      }
    } catch {
      // best-effort temp dir cleanup
    }
  }
}
