/**
 * Personal Vault — Stage 8B Sub-slice 1A-2: Backup Transport & LocalFsTransport
 */

import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  constants as fsConstants,
  copyFileSync,
  existsSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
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
import {
  assertContainedBackupReadPath,
  createValidatedLocalBackupReadContext,
  resolveValidatedLocalBackupRepoDir,
  type ValidatedLocalBackupReadContext
} from './containment'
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
  readonly onAfterTempVerifyBeforePublish?: (objectId: string) => Promise<void> | void
  readonly onBeforeReplacePublish?: (objectId: string) => Promise<void> | void
  readonly onBeforeSnapshotManifest?: (snapshotId: string) => Promise<void> | void
  readonly onBeforeCompleteMarker?: (snapshotId: string) => Promise<void> | void
}

export interface LocalFsTransportFsOps {
  readonly statSync?: typeof statSync
  readonly lstatSync?: typeof lstatSync
  readonly openSync?: typeof openSync
  readonly readSync?: typeof readSync
  readonly writeSync?: typeof writeSync
  readonly fsyncSync?: typeof fsyncSync
  readonly closeSync?: typeof closeSync
  readonly linkSync?: typeof linkSync
  readonly copyFileSync?: typeof copyFileSync
  readonly renameSync?: typeof renameSync
  readonly unlinkSync?: typeof unlinkSync
}

export interface BackupTransport {
  readonly requiresEncryption?: boolean
  ensureRepositoryLayout(signal?: AbortSignal): Promise<void>
  rollbackEmptyRepositoryLayout?(): Promise<void>
  readRepositoryIdentity(signal?: AbortSignal): Promise<BackupRepositoryIdentityV1 | null>
  writeRepositoryIdentity(identity: BackupRepositoryIdentityV1, signal?: AbortSignal): Promise<void>
  statObject(objectId: string, signal?: AbortSignal): Promise<{ exists: boolean; byteSize: number }>
  readObject(objectId: string, signal?: AbortSignal): Promise<Buffer>
  writeObjectAtomic(
    objectId: string,
    data: Buffer,
    jobId: string,
    options?: {
      readonly replaceIfCorrupt?: boolean
      readonly expectedCorruptSha256?: string
      readonly signal?: AbortSignal
    }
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
  removeSnapshotInProgress(snapshotId: string, signal?: AbortSignal): Promise<void>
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
  listSnapshotIds(signal?: AbortSignal): Promise<string[]>
  cleanupTempDir(): Promise<void>
  cleanupJobTempFiles?(jobId: string): Promise<void>
}

export interface LocalFsTransportOptions {
  readonly repositoryDir: string
  readonly rateLimiter?: TransferRateLimiter
  readonly hooks?: LocalBackupTestHooks
  readonly fsOps?: LocalFsTransportFsOps
}

const LINK_CAPABILITY_FALLBACK_CODES = new Set([
  'EXDEV',
  'ENOTSUP',
  'ENOSYS',
  'EPERM',
  'EACCES',
  'EINVAL',
  'EMLINK'
])

function sha256Hex(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

export class LocalFsTransport implements BackupTransport {
  private readonly repositoryDir: string
  private readonly rateLimiter: TransferRateLimiter
  private readonly hooks?: LocalBackupTestHooks
  private readonly fs: Required<LocalFsTransportFsOps>
  private readonly customCopyFileProvided: boolean
  private readonly customLstatProvided: boolean
  private readContext: ValidatedLocalBackupReadContext | null = null

  public constructor(options: LocalFsTransportOptions) {
    this.repositoryDir = options.repositoryDir
    this.rateLimiter = options.rateLimiter ?? new TransferRateLimiter({ maxBytesPerSecond: null })
    this.hooks = options.hooks
    this.customCopyFileProvided = options.fsOps?.copyFileSync !== undefined
    this.customLstatProvided = options.fsOps?.lstatSync !== undefined
    this.fs = {
      statSync: options.fsOps?.statSync ?? statSync,
      lstatSync: options.fsOps?.lstatSync ?? lstatSync,
      openSync: options.fsOps?.openSync ?? openSync,
      readSync: options.fsOps?.readSync ?? readSync,
      writeSync: options.fsOps?.writeSync ?? writeSync,
      fsyncSync: options.fsOps?.fsyncSync ?? fsyncSync,
      closeSync: options.fsOps?.closeSync ?? closeSync,
      linkSync: options.fsOps?.linkSync ?? linkSync,
      copyFileSync: options.fsOps?.copyFileSync ?? copyFileSync,
      renameSync: options.fsOps?.renameSync ?? renameSync,
      unlinkSync: options.fsOps?.unlinkSync ?? unlinkSync
    }
  }

  private getTempDir(): string {
    return join(this.repositoryDir, BACKUP_TEMP_DIR)
  }

  private getJobTempDirName(jobId: string): string {
    return `job-${Buffer.from(jobId, 'utf8').toString('hex')}`
  }

  private getJobTempDir(jobId: string): string {
    return join(this.getTempDir(), this.getJobTempDirName(jobId))
  }

  private ensureOwnedJobTempDir(jobId: string): string {
    if (!jobId || !/^[a-zA-Z0-9._-]+$/.test(jobId)) {
      throw new BackupContainmentError('Backup job identifier contains unsupported characters')
    }
    const dirName = this.getJobTempDirName(jobId)
    this.assertSafeContainedTarget([BACKUP_TEMP_DIR], 'dir')
    this.assertSafeContainedTarget([BACKUP_TEMP_DIR, dirName], 'dir')
    const jobTempDir = join(this.getTempDir(), dirName)
    mkdirSync(jobTempDir, { recursive: true })
    const ownerRel = [BACKUP_TEMP_DIR, dirName, '.pv-job-owner.json'] as const
    this.assertSafeContainedTarget(ownerRel, 'file')
    const ownerPath = join(jobTempDir, '.pv-job-owner.json')
    const verifyExistingOwner = (): void => {
      this.assertSafeContainedTarget(ownerRel, 'file')
      const st = this.fs.lstatSync(ownerPath)
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new BackupContainmentError('Job temp ownership marker is not a regular file')
      }
      let parsed: { formatVersion?: unknown; jobId?: unknown }
      try {
        parsed = JSON.parse(readFileSync(ownerPath, 'utf8')) as {
          formatVersion?: unknown
          jobId?: unknown
        }
      } catch (parseErr) {
        throw new BackupSnapshotError(
          'destination_corrupt',
          `Backup temp ownership marker for job "${jobId}" is damaged: ${parseErr instanceof Error ? parseErr.message : String(parseErr)}`
        )
      }
      if (parsed.formatVersion !== 1 || parsed.jobId !== jobId) {
        throw new BackupSnapshotError(
          'destination_collision',
          `Backup temp directory for job "${jobId}" has mismatched ownership metadata.`
        )
      }
    }

    const existingStat = this.fs.lstatSync(ownerPath, { throwIfNoEntry: false })
    if (existingStat) {
      verifyExistingOwner()
      return jobTempDir
    }

    // Write ownership marker atomically via unique sibling temp + fsync + exclusive publication
    // so a partial write or ENOSPC never leaves a corrupt .pv-job-owner.json behind.
    const ownerTempRel = [BACKUP_TEMP_DIR, dirName, `.pv-job-owner.${randomUUID()}.tmp`] as const
    const ownerTempPath = join(jobTempDir, ownerTempRel[2])
    const ownerBytes = Buffer.from(
      JSON.stringify({ formatVersion: 1, jobId, createdAtMs: Date.now() }, null, 2),
      'utf8'
    )
    try {
      const fd = this.fs.openSync(
        ownerTempPath,
        fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
        0o600
      )
      try {
        let offset = 0
        while (offset < ownerBytes.length) {
          const written = this.fs.writeSync(fd, ownerBytes, offset, ownerBytes.length - offset)
          if (written <= 0) {
            throw new Error('Zero bytes written to job temp owner file')
          }
          offset += written
        }
        this.fs.fsyncSync(fd)
      } finally {
        this.fs.closeSync(fd)
      }
      const outcome = this.publishExclusiveNoOverwrite(ownerTempPath, ownerPath, ownerRel)
      this.safeUnlinkOwned(ownerTempPath)
      if (outcome === 'already_exists') {
        verifyExistingOwner()
      }
    } catch (err) {
      this.safeUnlinkOwned(ownerTempPath)
      throw err
    }
    return jobTempDir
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

  private getOrCreateReadContext(options?: {
    readonly allowMissing?: boolean
  }): ValidatedLocalBackupReadContext | null {
    if (this.readContext?.exists) {
      return this.readContext
    }
    const ctx = createValidatedLocalBackupReadContext(this.repositoryDir, {
      cacheMissingDirs: false,
      lstatSyncFn: this.customLstatProvided ? this.fs.lstatSync : undefined
    })
    if (!ctx.exists) {
      this.readContext = null
      if (options?.allowMissing) return null
      throw new BackupContainmentError('Backup repository directory does not exist')
    }
    this.readContext = ctx
    return ctx
  }

  private resolveContainedPath(
    relativeSegments: readonly string[],
    expectedKind: 'file' | 'dir',
    options?: { readonly allowMissing?: boolean }
  ): string | null {
    const ctx = this.getOrCreateReadContext({ allowMissing: options?.allowMissing })
    if (!ctx) return null
    return ctx.assertContainedPath(relativeSegments, expectedKind, options)
  }

  private getSnapshotDir(snapshotId: string): string {
    this.assertSafeSnapshotId(snapshotId)
    return join(this.repositoryDir, BACKUP_SNAPSHOTS_DIR, snapshotId)
  }

  private wrapFsError(err: unknown): never {
    this.readContext = null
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
      fd = this.fs.openSync(targetPath, flag)
      let offset = 0
      while (offset < data.length) {
        if (signal?.aborted) {
          throw new BackupSnapshotError('backup_cancelled', 'Transfer cancelled')
        }
        const sliceLen = Math.min(RATE_LIMIT_SLICE_BYTES, data.length - offset)
        await this.rateLimiter.consume(sliceLen, signal)
        const written = this.fs.writeSync(fd, data, offset, sliceLen)
        if (written <= 0) {
          throw new Error('Zero bytes written to destination file')
        }
        offset += written
      }
      this.fs.fsyncSync(fd)
    } catch (err) {
      return this.wrapFsError(err)
    } finally {
      if (fd !== null) {
        try {
          this.fs.closeSync(fd)
        } catch {
          // ignore close error
        }
      }
    }
  }

  private async readPacedFile(targetPath: string, signal?: AbortSignal): Promise<Buffer> {
    let fd: number | null = null
    try {
      const st = this.fs.statSync(targetPath)
      const out = Buffer.allocUnsafe(st.size)
      fd = this.fs.openSync(targetPath, 'r')
      let offset = 0
      while (offset < st.size) {
        if (signal?.aborted) {
          throw new BackupSnapshotError('backup_cancelled', 'Transfer cancelled')
        }
        const sliceLen = Math.min(RATE_LIMIT_SLICE_BYTES, st.size - offset)
        await this.rateLimiter.consume(sliceLen, signal)
        const bytesRead = this.fs.readSync(fd, out, offset, sliceLen, offset)
        if (bytesRead <= 0) break
        offset += bytesRead
      }
      return offset === st.size ? out : out.subarray(0, offset)
    } catch (err) {
      return this.wrapFsError(err)
    } finally {
      if (fd !== null) {
        try {
          this.fs.closeSync(fd)
        } catch {
          // ignore close error
        }
      }
    }
  }

  private verifyTempFileBytes(tempPath: string, expectedData: Buffer, label: string): void {
    let fd: number | null = null
    try {
      const st = this.fs.lstatSync(tempPath)
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new BackupContainmentError(
          `Refusing to verify non-regular staging file "${tempPath}"`
        )
      }
      if (st.size !== expectedData.length) {
        throw new BackupSnapshotError(
          'destination_write_failed',
          `${label} staging size mismatch: expected ${expectedData.length}, got ${st.size}`
        )
      }
      const expectedSha = sha256Hex(expectedData)
      const hash = createHash('sha256')
      fd = this.fs.openSync(tempPath, 'r')
      const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, Math.max(1, expectedData.length)))
      let total = 0
      while (total < st.size) {
        const bytesRead = this.fs.readSync(
          fd,
          chunk,
          0,
          Math.min(chunk.length, st.size - total),
          total
        )
        if (bytesRead <= 0) break
        hash.update(bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead))
        total += bytesRead
      }
      if (total !== expectedData.length || hash.digest('hex') !== expectedSha) {
        throw new BackupSnapshotError(
          'destination_write_failed',
          `${label} staging content verification failed before publication`
        )
      }
    } catch (err) {
      this.wrapFsError(err)
    } finally {
      if (fd !== null) {
        try {
          this.fs.closeSync(fd)
        } catch {
          // ignore close error
        }
      }
    }
  }

  private safeUnlinkOwned(targetPath: string | null): void {
    if (!targetPath) return
    try {
      if (existsSync(targetPath)) {
        this.fs.unlinkSync(targetPath)
      }
    } catch {
      // ignore owned temp cleanup error
    }
  }

  /**
   * Publishes an immutable temp file without overwriting an existing destination.
   * Returns `'created'` if newly published, or `'already_exists'` if another file was already there.
   */
  private publishExclusiveNoOverwrite(
    tempPath: string,
    targetPath: string,
    expectedRelativeSegments: readonly string[]
  ): 'created' | 'already_exists' {
    try {
      this.fs.linkSync(tempPath, targetPath)
      return 'created'
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code
      if (code === 'EEXIST') {
        this.assertSafeContainedTarget(expectedRelativeSegments, 'file')
        return 'already_exists'
      }
      if (!code || !LINK_CAPABILITY_FALLBACK_CODES.has(code)) {
        throw err
      }
    }

    // Filesystem denied or does not support hard links: check existence & use COPYFILE_EXCL.
    try {
      const st = this.fs.lstatSync(targetPath)
      if (st.isSymbolicLink()) {
        throw new BackupContainmentError(`Refusing to touch symlink at "${targetPath}"`)
      }
      if (!st.isFile()) {
        throw new BackupSnapshotError(
          'destination_collision',
          `Destination path "${targetPath}" exists and is not a regular file`
        )
      }
      this.assertSafeContainedTarget(expectedRelativeSegments, 'file')
      return 'already_exists'
    } catch (statErr) {
      const statCode = (statErr as NodeJS.ErrnoException | null)?.code
      if (statCode !== 'ENOENT') {
        throw statErr
      }
    }

    let destFd: number | null = null
    let srcFd: number | null = null
    let copiedIdentity: { dev: bigint; ino: bigint } | null = null
    let copyDone = false
    let copyError: unknown
    let shouldThrowCopyError: boolean
    try {
      if (this.customCopyFileProvided) {
        this.fs.copyFileSync(tempPath, targetPath, fsConstants.COPYFILE_EXCL)
        return 'created'
      }
      destFd = this.fs.openSync(
        targetPath,
        fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
        0o600
      )
      const st = fstatSync(destFd, { bigint: true })
      copiedIdentity = { dev: st.dev, ino: st.ino }
      srcFd = this.fs.openSync(tempPath, 'r')
      const buf = Buffer.allocUnsafe(64 * 1024)
      let offset = 0
      while (true) {
        const bytesRead = this.fs.readSync(srcFd, buf, 0, buf.length, offset)
        if (bytesRead <= 0) break
        let writtenTotal = 0
        while (writtenTotal < bytesRead) {
          const w = this.fs.writeSync(destFd, buf, writtenTotal, bytesRead - writtenTotal)
          if (w <= 0) {
            throw new BackupSnapshotError(
              'destination_write_failed',
              `Zero bytes written publishing "${targetPath}"`
            )
          }
          writtenTotal += w
        }
        offset += bytesRead
      }
      this.fs.fsyncSync(destFd)
      copyDone = true
      shouldThrowCopyError = false
      return 'created'
    } catch (copyErr) {
      copyError = copyErr
      shouldThrowCopyError = true
    } finally {
      if (srcFd !== null) {
        try {
          this.fs.closeSync(srcFd)
        } catch {
          // ignore
        }
      }
      if (destFd !== null) {
        try {
          this.fs.closeSync(destFd)
        } catch {
          // ignore
        }
      }
    }
    if (!copyDone && copiedIdentity && copiedIdentity.ino !== 0n) {
      try {
        const cur = this.fs.lstatSync(targetPath, { bigint: true })
        if (
          !cur.isSymbolicLink() &&
          cur.isFile() &&
          cur.dev === copiedIdentity.dev &&
          cur.ino === copiedIdentity.ino
        ) {
          this.fs.unlinkSync(targetPath)
        }
      } catch {
        // ignore partial cleanup failure
      }
    }
    if (shouldThrowCopyError) {
      const copyCode = (copyError as NodeJS.ErrnoException | null)?.code
      if (copyCode === 'EEXIST') {
        this.assertSafeContainedTarget(expectedRelativeSegments, 'file')
        return 'already_exists'
      }
      throw copyError
    }
    return 'created'
  }

  public async ensureRepositoryLayout(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      throw new BackupSnapshotError('backup_cancelled', 'Backup cancelled')
    }
    try {
      mkdirSync(this.repositoryDir, { recursive: true })
      mkdirSync(this.getTempDir(), { recursive: true })
      mkdirSync(join(this.repositoryDir, BACKUP_OBJECTS_DIR), { recursive: true })
      mkdirSync(join(this.repositoryDir, BACKUP_SNAPSHOTS_DIR), { recursive: true })
      this.readContext = null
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
    this.readContext = null
  }

  public async readRepositoryIdentity(
    signal?: AbortSignal
  ): Promise<BackupRepositoryIdentityV1 | null> {
    if (signal?.aborted) {
      throw new BackupSnapshotError('backup_cancelled', 'Backup cancelled')
    }
    const containedIdentityPath = this.resolveContainedPath([BACKUP_REPO_IDENTITY_FILE], 'file', {
      allowMissing: true
    })
    if (!containedIdentityPath) {
      return null
    }
    let raw: string
    try {
      raw = readFileSync(containedIdentityPath, 'utf8')
    } catch (err) {
      this.wrapFsError(err)
    }
    try {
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
      this.verifyTempFileBytes(tempPath, bytes, 'repository.json')
      if (signal?.aborted) {
        throw new BackupSnapshotError('backup_cancelled', 'Backup cancelled')
      }
      const outcome = this.publishExclusiveNoOverwrite(tempPath, identityPath, [
        BACKUP_REPO_IDENTITY_FILE
      ])
      this.safeUnlinkOwned(tempPath)
      this.readContext = null
      if (outcome === 'already_exists') {
        const existingBytes = readFileSync(identityPath)
        if (!existingBytes.equals(bytes)) {
          throw new BackupSnapshotError(
            'destination_collision',
            'Backup repository identity (repository.json) already exists with different content.'
          )
        }
      }
    } catch (err) {
      this.safeUnlinkOwned(tempPath)
      this.wrapFsError(err)
    }
  }

  public async statObject(
    objectId: string,
    signal?: AbortSignal
  ): Promise<{ exists: boolean; byteSize: number }> {
    if (signal?.aborted) {
      throw new BackupSnapshotError('backup_cancelled', 'Backup cancelled')
    }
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
      const st = this.fs.statSync(containedObjPath)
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
    options?: {
      readonly replaceIfCorrupt?: boolean
      readonly expectedCorruptSha256?: string
      readonly signal?: AbortSignal
    }
  ): Promise<void> {
    const lower = this.assertSafeObjectId(objectId)
    const relSegments = [BACKUP_OBJECTS_DIR, lower.slice(0, 2), `${lower}.pvchunk`] as const
    this.assertSafeContainedTarget([BACKUP_TEMP_DIR], 'dir')
    this.assertSafeContainedTarget(relSegments, 'file')
    const objPath = this.getObjectPath(lower)
    const objParent = join(this.repositoryDir, BACKUP_OBJECTS_DIR, lower.slice(0, 2))
    let tempPath: string | null = null
    let backupOldPath: string | null = null
    let movedOldAside = false

    try {
      await this.hooks?.onBeforeChunkWrite?.(lower)
      mkdirSync(objParent, { recursive: true })
      const jobTempDir = this.ensureOwnedJobTempDir(jobId)
      tempPath = join(jobTempDir, `chunk_${lower}_${randomUUID()}.tmp`)

      await this.writePacedFileFsync(tempPath, data, 'wx', options?.signal)
      this.verifyTempFileBytes(tempPath, data, `object ${lower}`)
      await this.hooks?.onAfterTempVerifyBeforePublish?.(lower)
      if (options?.signal?.aborted) {
        throw new BackupSnapshotError('backup_cancelled', 'Transfer cancelled')
      }

      if (!options?.replaceIfCorrupt) {
        // Exclusive publication for new immutable objects: NEVER overwrite an existing chunk.
        const outcome = this.publishExclusiveNoOverwrite(tempPath, objPath, relSegments)
        this.safeUnlinkOwned(tempPath)
        if (outcome === 'already_exists') {
          const existingBytes = readFileSync(objPath)
          if (!existingBytes.equals(data)) {
            throw new BackupSnapshotError(
              'destination_collision',
              `Backup object ${lower} already exists with different bytes; existing object was left untouched.`
            )
          }
        }
      } else {
        // Safe replacement of a confirmed-corrupt object:
        // NEVER unlinkSync(objPath) before publishing tempPath!
        await this.hooks?.onBeforeReplacePublish?.(lower)
        if (options?.signal?.aborted) {
          throw new BackupSnapshotError('backup_cancelled', 'Transfer cancelled')
        }

        const probeExistsSafe = (target: string): 'exists' | 'missing' | 'unknown' => {
          try {
            const st = this.fs.lstatSync(target, { throwIfNoEntry: false })
            return st ? 'exists' : 'missing'
          } catch {
            return 'unknown'
          }
        }

        // Verify the existing object hasn't already been repaired or concurrently replaced.
        if (options?.expectedCorruptSha256) {
          let currentBytes: Buffer | null = null
          try {
            const st = this.fs.lstatSync(objPath)
            if (st.isSymbolicLink() || !st.isFile()) {
              throw new BackupContainmentError(
                `Refusing to replace non-regular object path "${objPath}"`
              )
            }
            currentBytes = readFileSync(objPath)
          } catch (statErr) {
            if (statErr instanceof BackupContainmentError) {
              throw statErr
            }
            if ((statErr as NodeJS.ErrnoException | null)?.code !== 'ENOENT') {
              throw statErr
            }
          }
          if (currentBytes !== null) {
            if (currentBytes.equals(data)) {
              this.safeUnlinkOwned(tempPath)
              await this.hooks?.onAfterChunkWrite?.(lower)
              return
            }
            const currentSha = sha256Hex(currentBytes).toLowerCase()
            if (currentSha !== options.expectedCorruptSha256.toLowerCase()) {
              throw new BackupSnapshotError(
                'destination_collision',
                `Backup object ${lower} changed concurrently before replacement; existing object was left untouched.`
              )
            }
          }
        }

        const restoreBackupWithoutOverwrite = (bakPath: string): boolean => {
          try {
            this.fs.linkSync(bakPath, objPath)
            this.safeUnlinkOwned(bakPath)
            return true
          } catch (linkErr) {
            const lcode = (linkErr as NodeJS.ErrnoException | null)?.code
            if (lcode === 'EEXIST') {
              // Another writer published objPath while we were swapping; preserve their file!
              return false
            }
            if (!lcode || !LINK_CAPABILITY_FALLBACK_CODES.has(lcode)) {
              return false
            }
          }
          try {
            if (probeExistsSafe(objPath) === 'missing') {
              this.fs.renameSync(bakPath, objPath)
              return true
            }
          } catch {
            // Preserve bakPath for diagnostics/recovery.
          }
          return false
        }

        let replacedViaDirectRename = false
        try {
          this.fs.renameSync(tempPath, objPath)
          replacedViaDirectRename = true
        } catch (renameErr) {
          const code = (renameErr as NodeJS.ErrnoException | null)?.code
          // Only fall back to reversible backup-swap if atomic rename-over-existing is rejected
          // by the filesystem while objPath still exists as a regular file.
          const canTrySwap = code === 'EEXIST' || code === 'EPERM' || code === 'EACCES'
          if (!canTrySwap) {
            throw renameErr
          }
          let existingRegular = false
          try {
            const st = this.fs.lstatSync(objPath)
            existingRegular = !st.isSymbolicLink() && st.isFile()
          } catch {
            existingRegular = false
          }
          if (!existingRegular) {
            throw renameErr
          }

          // Capture tempPath identity BEFORE swap so verifyErr rollback only removes our own failed file.
          let tempIdentity: { dev: bigint; ino: bigint } | null = null
          try {
            const tst = this.fs.lstatSync(tempPath, { bigint: true })
            if (!tst.isSymbolicLink() && tst.isFile() && tst.ino !== 0n) {
              tempIdentity = { dev: tst.dev, ino: tst.ino }
            }
          } catch {
            tempIdentity = null
          }

          // Place backup in same directory (objParent) so rollback rename stays same-directory.
          backupOldPath = join(objParent, `.replace_old_${jobId}_${lower}_${randomUUID()}.bak`)
          this.fs.renameSync(objPath, backupOldPath)
          movedOldAside = true
          try {
            this.fs.renameSync(tempPath, objPath)
          } catch (swapErr) {
            const restored = restoreBackupWithoutOverwrite(backupOldPath)
            if (restored) {
              movedOldAside = false
              backupOldPath = null
            } else {
              const state = probeExistsSafe(objPath)
              if (state === 'exists') {
                movedOldAside = false
                this.safeUnlinkOwned(backupOldPath)
                backupOldPath = null
              } else {
                // Keep backupOldPath intact for recovery when objPath is missing or state is unknown!
                throw new BackupSnapshotError(
                  'destination_write_failed',
                  `Failed replacing object ${lower} and could not restore original backup at "${backupOldPath}": ${(swapErr as Error).message}`
                )
              }
            }
            throw swapErr
          }

          try {
            this.verifyTempFileBytes(objPath, data, `replaced object ${lower}`)
          } catch (verifyErr) {
            // Remove ONLY our own failed temp file before restoring backupOldPath (avoids EEXIST!).
            let objMatchesOurTemp = false
            let objState: 'exists' | 'missing' | 'unknown' = 'unknown'
            try {
              const cur = this.fs.lstatSync(objPath, { throwIfNoEntry: false, bigint: true })
              if (!cur) {
                objState = 'missing'
              } else {
                objState = 'exists'
                objMatchesOurTemp = Boolean(
                  tempIdentity &&
                  tempIdentity.ino !== 0n &&
                  cur.ino !== 0n &&
                  !cur.isSymbolicLink() &&
                  cur.isFile() &&
                  cur.dev === tempIdentity.dev &&
                  cur.ino === tempIdentity.ino
                )
              }
            } catch {
              objState = 'unknown'
            }

            if (objMatchesOurTemp) {
              this.safeUnlinkOwned(objPath)
              objState = probeExistsSafe(objPath)
            }

            if (objState === 'missing') {
              const restored = restoreBackupWithoutOverwrite(backupOldPath)
              if (restored) {
                movedOldAside = false
                backupOldPath = null
              } else {
                const postState = probeExistsSafe(objPath)
                if (postState === 'exists') {
                  movedOldAside = false
                  this.safeUnlinkOwned(backupOldPath)
                  backupOldPath = null
                } else {
                  throw new BackupSnapshotError(
                    'destination_write_failed',
                    `Replaced object ${lower} failed verification and original backup remains at "${backupOldPath}": ${(verifyErr as Error).message}`
                  )
                }
              }
            } else if (tempIdentity !== null && objState === 'exists' && !objMatchesOurTemp) {
              // Another writer replaced objPath concurrently; preserve their file and drop our backup.
              movedOldAside = false
              this.safeUnlinkOwned(backupOldPath)
              backupOldPath = null
            } else {
              // Unknown state or failed to unlink our bad file: preserve backupOldPath on disk!
              throw new BackupSnapshotError(
                'destination_write_failed',
                `Replaced object ${lower} failed verification and original backup remains at "${backupOldPath}": ${(verifyErr as Error).message}`
              )
            }
            throw verifyErr
          }
          this.safeUnlinkOwned(backupOldPath)
          movedOldAside = false
          backupOldPath = null
        }

        if (replacedViaDirectRename) {
          // tempPath was atomically moved into objPath.
        }
      }

      await this.hooks?.onAfterChunkWrite?.(lower)
      this.readContext = null
    } catch (err) {
      const bak = backupOldPath
      if (movedOldAside && bak) {
        let missing: boolean
        try {
          missing = !this.fs.lstatSync(objPath, { throwIfNoEntry: false })
        } catch {
          missing = false
        }
        if (missing) {
          try {
            this.fs.linkSync(bak, objPath)
            this.safeUnlinkOwned(bak)
            movedOldAside = false
            backupOldPath = null
          } catch {
            try {
              if (!this.fs.lstatSync(objPath, { throwIfNoEntry: false })) {
                this.fs.renameSync(bak, objPath)
                movedOldAside = false
                backupOldPath = null
              }
            } catch {
              // Preserve backupOldPath on disk if rollback fails.
            }
          }
        }
      }
      // ONLY unlink tempPath positively owned by this invocation; NEVER unlink objPath.
      this.safeUnlinkOwned(tempPath)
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
      this.readContext = null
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

  public async removeSnapshotInProgress(snapshotId: string, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      throw new BackupSnapshotError('backup_cancelled', 'Backup cancelled')
    }
    this.assertSafeSnapshotId(snapshotId)
    const markerPath = this.resolveContainedPath(
      [BACKUP_SNAPSHOTS_DIR, snapshotId, BACKUP_SNAPSHOT_IN_PROGRESS_FILE],
      'file',
      { allowMissing: true }
    )
    try {
      if (markerPath) {
        unlinkSync(markerPath)
        this.readContext = null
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
    const relSegments = [BACKUP_SNAPSHOTS_DIR, snapshotId, fileName] as const
    this.assertSafeContainedTarget(relSegments, 'file')
    const snapDir = this.getSnapshotDir(snapshotId)
    const manifestPath = join(snapDir, fileName)
    let tempPath: string | null = null
    try {
      await this.hooks?.onBeforeSnapshotManifest?.(snapshotId)
      mkdirSync(snapDir, { recursive: true })
      const jobTempDir = this.ensureOwnedJobTempDir(jobId)
      const encodedSnapId = Buffer.from(snapshotId, 'utf8').toString('hex')
      tempPath = join(jobTempDir, `snap_${encodedSnapId}_${randomUUID()}.tmp`)
      await this.writePacedFileFsync(tempPath, manifestBytes, 'wx', signal)
      this.verifyTempFileBytes(tempPath, manifestBytes, `snapshot manifest ${fileName}`)
      if (signal?.aborted) {
        throw new BackupSnapshotError('backup_cancelled', 'Backup cancelled')
      }
      const outcome = this.publishExclusiveNoOverwrite(tempPath, manifestPath, relSegments)
      this.safeUnlinkOwned(tempPath)
      this.readContext = null
      if (outcome === 'already_exists') {
        const existingBytes = readFileSync(manifestPath)
        if (!existingBytes.equals(manifestBytes)) {
          throw new BackupSnapshotError(
            'destination_collision',
            `Snapshot "${snapshotId}" manifest (${fileName}) already exists with different content`
          )
        }
      }
    } catch (err) {
      this.safeUnlinkOwned(tempPath)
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
    const relSegments = [BACKUP_SNAPSHOTS_DIR, snapshotId, BACKUP_SNAPSHOT_COMPLETE_FILE] as const
    this.assertSafeContainedTarget(relSegments, 'file')
    const snapDir = this.getSnapshotDir(snapshotId)
    const completePath = join(snapDir, BACKUP_SNAPSHOT_COMPLETE_FILE)
    const tempPath = join(this.getTempDir(), `complete_${snapshotId}_${randomUUID()}.tmp`)
    const bytes = Buffer.from(JSON.stringify(validated, null, 2), 'utf8')
    try {
      await this.hooks?.onBeforeCompleteMarker?.(snapshotId)
      await this.writePacedFileFsync(tempPath, bytes, 'wx', signal)
      this.verifyTempFileBytes(tempPath, bytes, 'complete.json')
      if (signal?.aborted) {
        throw new BackupSnapshotError('backup_cancelled', 'Backup cancelled')
      }
      const outcome = this.publishExclusiveNoOverwrite(tempPath, completePath, relSegments)
      this.safeUnlinkOwned(tempPath)
      this.readContext = null
      if (outcome === 'already_exists') {
        const existingBytes = readFileSync(completePath)
        if (!existingBytes.equals(bytes)) {
          throw new BackupSnapshotError(
            'destination_collision',
            `Snapshot "${snapshotId}" completion marker already exists with different content`
          )
        }
      }
    } catch (err) {
      this.safeUnlinkOwned(tempPath)
      this.wrapFsError(err)
    }
  }

  public async listSnapshotIds(signal?: AbortSignal): Promise<string[]> {
    if (signal?.aborted) {
      throw new BackupSnapshotError('backup_cancelled', 'Backup cancelled')
    }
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
        this.readContext = null
      }
    } catch {
      // best-effort temp dir cleanup
    }
  }

  public async cleanupJobTempFiles(jobId: string): Promise<void> {
    const tempDir = this.getTempDir()
    if (!jobId || !/^[a-zA-Z0-9._-]+$/.test(jobId) || !existsSync(tempDir)) {
      return
    }
    const uuidPattern =
      '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}'
    try {
      this.assertSafeContainedTarget([BACKUP_TEMP_DIR], 'dir')
      // 1. Primary path: unambiguous per-job hex-encoded temp directory verified by persisted .pv-job-owner.json.
      const dirName = this.getJobTempDirName(jobId)
      const jobTempDir = this.getJobTempDir(jobId)
      const jobDirStat = this.fs.lstatSync(jobTempDir, { throwIfNoEntry: false })
      if (jobDirStat && !jobDirStat.isSymbolicLink() && jobDirStat.isDirectory()) {
        this.assertSafeContainedTarget([BACKUP_TEMP_DIR, dirName], 'dir')
        const ownerPath = join(jobTempDir, '.pv-job-owner.json')
        const ownerStat = this.fs.lstatSync(ownerPath, { throwIfNoEntry: false })
        if (ownerStat && !ownerStat.isSymbolicLink() && ownerStat.isFile()) {
          let ownerMatches = false
          try {
            const parsed = JSON.parse(readFileSync(ownerPath, 'utf8')) as {
              formatVersion?: unknown
              jobId?: unknown
            }
            ownerMatches = parsed.formatVersion === 1 && parsed.jobId === jobId
          } catch {
            ownerMatches = false
          }
          if (ownerMatches) {
            const ownedChunkPattern = new RegExp(`^chunk_[0-9a-fA-F]{64}_${uuidPattern}\\.tmp$`)
            const ownedSnapPattern = new RegExp(`^snap_[0-9a-fA-F]+_${uuidPattern}\\.tmp$`)
            const jobEntries = readdirSync(jobTempDir)
            let hasForeignEntries = false
            for (const entry of jobEntries) {
              if (entry === '.pv-job-owner.json') continue
              if (ownedChunkPattern.test(entry) || ownedSnapPattern.test(entry)) {
                const full = join(jobTempDir, entry)
                try {
                  const st = this.fs.lstatSync(full)
                  if (!st.isSymbolicLink() && st.isFile()) {
                    this.safeUnlinkOwned(full)
                  } else {
                    hasForeignEntries = true
                  }
                } catch {
                  hasForeignEntries = true
                }
              } else {
                hasForeignEntries = true
              }
            }
            // Only remove the ownership marker and empty job directory when no foreign/unexpected files exist.
            if (!hasForeignEntries) {
              this.safeUnlinkOwned(ownerPath)
              try {
                if (readdirSync(jobTempDir).length === 0) {
                  rmdirSync(jobTempDir)
                  this.readContext = null
                }
              } catch {
                // ignore rmdir race
              }
            }
          }
        }
      }

      // 2. Legacy flat-file fallback for pre-upgrade interrupted jobs:
      //    NEVER match `.+` across underscores — only unambiguous fixed formats.
      const escapedJobId = jobId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const legacyChunkPattern = new RegExp(
        `^chunk_${escapedJobId}_[0-9a-fA-F]{64}_${uuidPattern}\\.tmp$`
      )
      // Real snapshot IDs follow strict ISO-8601-safe timestamp + hex suffix format: YYYY-MM-DDTHH-MM-SS-mmmZ_<hex>
      const legacySnapPattern = new RegExp(
        `^snap_${escapedJobId}_\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-\\d{3}Z_[0-9a-fA-F]+_${uuidPattern}\\.tmp$`
      )
      const entries = readdirSync(tempDir)
      for (const entry of entries) {
        if (legacyChunkPattern.test(entry) || legacySnapPattern.test(entry)) {
          const full = join(tempDir, entry)
          try {
            const st = this.fs.lstatSync(full)
            if (!st.isSymbolicLink() && st.isFile()) {
              this.safeUnlinkOwned(full)
            }
          } catch {
            // ignore vanished or inaccessible entry
          }
        }
      }
    } catch {
      // best-effort cleanup of job-owned temp files only
    }
  }
}
