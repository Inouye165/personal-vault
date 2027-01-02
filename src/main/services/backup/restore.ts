/**
 * Personal Vault — Stage 8B Sub-slice 1A-3: Cross-Drive Isolated Profile Restore
 *
 * Restores a verified `pv-backup-v1` recovery point into fresh, isolated
 * `targetProfileDir` and `targetVaultDir` directories using paired two-drive
 * `.pv-restore-in-progress.json` / `.pv-restore-complete.json` markers,
 * transactional vault-path rebinding, and scoped retry cleanup.
 */

import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  createReadStream,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statfsSync,
  unlinkSync,
  writeSync
} from 'node:fs'
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Worker } from 'node:worker_threads'
import { globalBackupWorkerLimiter } from '../subprocess-budget'
import {
  BACKUP_FORMAT_VERSION,
  BackupRepositoryIdentityV1Schema,
  BackupRestoreCompleteMarkerV1Schema,
  BackupRestoreInProgressMarkerV1Schema,
  BackupSnapshotCompleteMarkerV1Schema,
  BackupSnapshotManifestV1Schema,
  EMPTY_SHA256_HEX,
  isValidBackupSnapshotId,
  type BackupFileEntry,
  type BackupRepositoryIdentityV1,
  type BackupRestoreCompleteMarkerV1,
  type BackupRestoreInProgressMarkerV1,
  type BackupSnapshotCompleteMarkerV1,
  type BackupSnapshotManifestV1
} from '../../../shared/validation/backup-schemas'
import type {
  BackupCheckRecoveryKeyReasonCode,
  BackupCheckRecoveryKeyResponse,
  BackupListRecoveryPointsResponse,
  BackupRecoveryPointSummary
} from '../../../shared/validation/backup-ipc-schemas'
import {
  AnnotationJournalEntrySchema,
  VaultIdentitySchema
} from '../../../shared/validation/ipc-schemas'
import { AnnotationJournal } from '../annotations/journal'
import { CatalogDatabase } from '../catalog/database'
import { CURRENT_SCHEMA_VERSION } from '../catalog/migrations'
import { normalizePathForLookup } from '../catalog/path-normalization'
import { assertPathContainedInVault } from '../vault/containment'
import { VaultManifestSchema } from '../vault/manifest-schema'
import { resolveMainWorkerScriptPath } from '../worker-path'
import { acquireOsProfileLock, computeProfileLockKey } from './catalog-recovery'
import { Aes256GcmObjectCodec, PlaintextObjectCodec, type BackupObjectCodec } from './codec'
import {
  assertContainedBackupReadPath,
  createValidatedLocalBackupReadContext,
  resolveValidatedLocalBackupRepoDir,
  validateRestoreTargetPaths
} from './containment'
import {
  inspectRecoveryPointStatus,
  inspectRecoveryPointStatusAsync,
  type RecoveryPointIncompleteReason,
  type RecoveryPointInspectionResult,
  type RecoveryPointIntegrityStatus
} from './engine'
import { BackupContainmentError, BackupRestoreError, BackupSnapshotError } from './errors'
import {
  readCatalogMediaCountsSync,
  rebindCatalogSqliteSync,
  type CatalogMediaCounts,
  type RestoreRebindVaultInfo,
  type RestoreRebindWorkerRequest,
  type RestoreRebindWorkerResponse
} from './restore-rebind-worker'
import {
  findSymlinkOrJunctionInChain,
  safeRemoveContainedEntry,
  safeRemoveContainedEntryAsync
} from './staging-cleanup'
import {
  BACKUP_OBJECTS_DIR,
  BACKUP_REPO_IDENTITY_FILE,
  BACKUP_SNAPSHOT_COMPLETE_FILE,
  BACKUP_SNAPSHOT_ENCRYPTED_MANIFEST_FILE,
  BACKUP_SNAPSHOT_IN_PROGRESS_FILE,
  BACKUP_SNAPSHOT_MANIFEST_FILE,
  BACKUP_SNAPSHOTS_DIR,
  type BackupTransport
} from './transport'

export const RESTORE_IN_PROGRESS_FILE = '.pv-restore-in-progress.json'
export const RESTORE_COMPLETE_FILE = '.pv-restore-complete.json'
export const RESTORE_TEMP_DIR = '.pv-restore-temp'

export interface LocalRestoreTestHooks {
  readonly onDuringVaultStaging?: () => Promise<void> | void
  readonly onAfterVaultPublish?: () => Promise<void> | void
  readonly onAfterProfilePublish?: () => Promise<void> | void
  readonly onAfterProfileCompleteMarker?: () => Promise<void> | void
  readonly statfsSync?: typeof statfsSync
}

export interface BackupRestoreProgress {
  readonly snapshotId: string
  readonly phase:
    | 'preparing'
    | 'checking_space'
    | 'restoring_files'
    | 'restoring_catalog'
    | 'restoring_annotations'
    | 'verifying'
    | 'publishing'
    | 'completed'
    | 'cancelled'
    | 'failed'
  readonly statusText: string
  readonly completedCount: number
  readonly totalCount: number | null
  readonly restoredBytes: number
  readonly totalBytes: number | null
}

export interface BackupVerifyProgress {
  readonly snapshotId: string
  readonly phase:
    | 'preparing'
    | 'reading_index'
    | 'checking_catalog'
    | 'checking_files'
    | 'retrying'
    | 'completed'
    | 'failed'
  readonly statusText: string
  readonly unit: 'unknown' | 'photos' | 'items' | 'bytes'
  readonly completedCount: number
  readonly totalCount: number | null
  readonly verifiedBytes: number
  readonly totalBytes: number | null
  readonly retryAttempt?: number | null
  readonly retryDelayMs?: number | null
}

export interface VerifyRecoveryPointOptions {
  readonly backupRepoDir: string
  readonly snapshotId: string
  readonly expectedRepositoryId?: string
  readonly codec?: BackupObjectCodec
  readonly recoverySecret?: string
  readonly allowInProgressMarker?: boolean
  readonly signal?: AbortSignal
  readonly onProgress?: (progress: BackupVerifyProgress) => void
}

export interface VerifyRemoteRecoveryPointOptions {
  readonly transport: BackupTransport
  readonly snapshotId: string
  readonly expectedRepositoryId?: string
  readonly codec?: BackupObjectCodec
  readonly recoverySecret?: string
  readonly allowInProgressMarker?: boolean
  readonly signal?: AbortSignal
  readonly onProgress?: (progress: BackupVerifyProgress) => void
}

export interface VerifyRecoveryPointResult {
  readonly repositoryId: string
  readonly snapshotId: string
  readonly schemaVersion: number
  readonly verifiedObjectCount: number
  readonly verifiedFileCount: number
  readonly hasVault: boolean
  readonly hasAnnotations: boolean
  readonly verifiedPhotoCount?: number
  readonly verifiedVideoCount?: number
  readonly verifiedDocumentCount?: number
}

export interface VerifiedRecoveryPointWithManifest {
  readonly verification: VerifyRecoveryPointResult
  readonly repository: BackupRepositoryIdentityV1
  readonly completeMarker: BackupSnapshotCompleteMarkerV1
  readonly manifest: BackupSnapshotManifestV1
}

export interface RestoreRecoveryPointOptions {
  readonly backupRepoDir: string
  readonly snapshotId: string
  readonly expectedRepositoryId?: string
  readonly targetProfileDir: string
  readonly targetVaultDir: string | null
  readonly activeUserDataDir?: string
  readonly activeSourceRoots?: readonly string[]
  readonly activeVaultRoots?: readonly string[]
  readonly restoreJobId?: string
  readonly codec?: BackupObjectCodec
  readonly recoverySecret?: string
  readonly signal?: AbortSignal
  readonly hooks?: LocalRestoreTestHooks
  readonly sourceLabel?: string | null
  readonly backupDateMs?: number | null
  readonly onProgress?: (progress: BackupRestoreProgress) => void
}

export interface RestoreRemoteRecoveryPointOptions extends Omit<
  RestoreRecoveryPointOptions,
  'backupRepoDir'
> {
  readonly transport: BackupTransport
}

export interface RestoreRecoveryPointResult {
  readonly restoreJobId: string
  readonly repositoryId: string
  readonly snapshotId: string
  readonly restoredProfilePath: string
  readonly restoredVaultPath: string | null
  readonly catalogSha256: string
  readonly verifiedFileCount: number
  readonly restoredAtMs: number
  readonly backupDateMs?: number | null
  readonly sourceLabel?: string | null
}

export type RestoredProfileStatus = 'complete' | 'interrupted' | 'not_restored' | 'corrupt'

export interface RestoredProfileInspectionResult {
  readonly status: RestoredProfileStatus
  readonly reason?: string
  readonly restoreJobId?: string
  readonly restoredVaultPath?: string | null
  readonly backupDateMs?: number | null
  readonly sourceLabel?: string | null
}

export interface CleanupInterruptedRestoreOptions {
  readonly targetProfileDir: string
  readonly targetVaultDir: string | null
  readonly expectedRestoreJobId?: string
}

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

async function hashFileSha256(filePath: string, signal?: AbortSignal): Promise<string> {
  checkCancelled(signal)
  const hash = createHash('sha256')
  const stream = createReadStream(filePath, { highWaterMark: 64 * 1024 })
  try {
    for await (const chunk of stream) {
      checkCancelled(signal)
      hash.update(chunk as Buffer)
    }
  } finally {
    stream.destroy()
  }
  return hash.digest('hex')
}

function isUnavailableFsErrno(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code
  if (
    code === 'EIO' ||
    code === 'ENOTCONN' ||
    code === 'ENXIO' ||
    code === 'EBUSY' ||
    code === 'ENETUNREACH' ||
    code === 'EHOSTUNREACH' ||
    code === 'ECONNRESET' ||
    code === 'ETIMEDOUT' ||
    code === 'ERROR_BAD_NETPATH' ||
    code === 'ERROR_NETNAME_DELETED' ||
    code === 'ERROR_NOT_READY' ||
    code === 'ERROR_DEV_NOT_EXIST' ||
    code === 'ERROR_BAD_UNIT'
  ) {
    return true
  }
  const msg = (err as Error | null)?.message?.toLowerCase() ?? ''
  return (
    msg.includes('device is not ready') ||
    msg.includes('network path was not found') ||
    msg.includes('network name is no longer available') ||
    msg.includes('terminated') ||
    msg.includes('econnreset')
  )
}

function probeFsAvailability(
  targetPath: string,
  statfsFn: typeof statfsSync
): { dev: number | null; availableBytes: number | null } {
  let probe = resolve(targetPath)
  while (!existsSync(probe)) {
    const parent = dirname(probe)
    if (parent === probe) return { dev: null, availableBytes: null }
    probe = parent
  }
  let dev: number | null
  try {
    dev = lstatSync(probe).dev
  } catch {
    dev = null
  }
  try {
    const stats = statfsFn(probe)
    if (typeof stats.bavail === 'bigint' && typeof stats.bsize === 'bigint') {
      return { dev, availableBytes: Number(stats.bavail * stats.bsize) }
    }
    if (typeof stats.bavail === 'number' && typeof stats.bsize === 'number') {
      return { dev, availableBytes: stats.bavail * stats.bsize }
    }
  } catch {
    // ignore statfs failure on unsupported filesystems
  }
  return { dev, availableBytes: null }
}

async function acquireSortedRestoreLocks(
  targetProfileDir: string,
  targetVaultDir: string | null
): Promise<() => Promise<void>> {
  const dirs = [targetProfileDir]
  if (targetVaultDir) {
    dirs.push(targetVaultDir)
  }
  const uniqueByKey = new Map<string, string>()
  for (const dir of dirs) {
    uniqueByKey.set(computeProfileLockKey(dir), dir)
  }
  const ordered = Array.from(uniqueByKey.entries()).sort(([keyA], [keyB]) =>
    keyA < keyB ? -1 : keyA > keyB ? 1 : 0
  )
  const releases: Array<() => Promise<void>> = []
  try {
    for (const [, dir] of ordered) {
      const release = await acquireOsProfileLock(
        dir,
        (msg) => new BackupRestoreError('restore_target_invalid', msg)
      )
      releases.push(release)
    }
  } catch (err) {
    for (let i = releases.length - 1; i >= 0; i--) {
      await releases[i]!()
    }
    throw err
  }
  return async () => {
    for (let i = releases.length - 1; i >= 0; i--) {
      await releases[i]!()
    }
  }
}

function computeManifestRequiredBytes(manifest: BackupSnapshotManifestV1): {
  profileBytes: number
  vaultBytes: number
} {
  let profileBytes = manifest.catalogFile.byteSize
  if (manifest.annotations) {
    profileBytes +=
      manifest.annotations.ownerMarkerFile.byteSize + manifest.annotations.journalFile.byteSize
  }
  let vaultBytes = 0
  if (manifest.vault) {
    vaultBytes += manifest.vault.identityFile.byteSize
    for (const copy of manifest.vault.copies) {
      vaultBytes += copy.payloadFile.byteSize + copy.manifestFile.byteSize
    }
  }
  return { profileBytes, vaultBytes }
}

function checkRestoreDiskSpace(
  targetProfileDir: string,
  targetVaultDir: string | null,
  manifest: BackupSnapshotManifestV1,
  statfsFn: typeof statfsSync
): void {
  const { profileBytes, vaultBytes } = computeManifestRequiredBytes(manifest)
  const headroom = 1024 * 1024 // 1 MiB headroom for markers/metadata
  const profileProbe = probeFsAvailability(targetProfileDir, statfsFn)
  if (!targetVaultDir || vaultBytes === 0) {
    const needed = profileBytes + headroom
    if (profileProbe.availableBytes !== null && profileProbe.availableBytes < needed) {
      throw new BackupRestoreError(
        'insufficient_space',
        `Not enough free space to restore (${needed} bytes needed, ${profileProbe.availableBytes} bytes available).`
      )
    }
    return
  }

  const vaultProbe = probeFsAvailability(targetVaultDir, statfsFn)
  if (profileProbe.dev !== null && vaultProbe.dev !== null && profileProbe.dev === vaultProbe.dev) {
    const combinedNeeded = profileBytes + vaultBytes + headroom
    if (profileProbe.availableBytes !== null && profileProbe.availableBytes < combinedNeeded) {
      throw new BackupRestoreError(
        'insufficient_space',
        `Not enough free space to restore your library and vault (${combinedNeeded} bytes needed, ${profileProbe.availableBytes} bytes available).`
      )
    }
    return
  }

  const profileNeeded = profileBytes + headroom
  if (profileProbe.availableBytes !== null && profileProbe.availableBytes < profileNeeded) {
    throw new BackupRestoreError(
      'insufficient_space',
      `Not enough free space in the library restore folder (${profileNeeded} bytes needed, ${profileProbe.availableBytes} bytes available).`
    )
  }
  const vaultNeeded = vaultBytes + headroom
  if (vaultProbe.availableBytes !== null && vaultProbe.availableBytes < vaultNeeded) {
    throw new BackupRestoreError(
      'insufficient_space',
      `Not enough free space in the vault restore folder (${vaultNeeded} bytes needed, ${vaultProbe.availableBytes} bytes available).`
    )
  }
}

function checkCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new BackupRestoreError('restore_cancelled', 'Restore operation cancelled')
  }
}

function writeBufferSyncFsync(targetPath: string, data: Buffer, flag: 'wx' | 'w'): void {
  const fd = openSync(targetPath, flag)
  try {
    let offset = 0
    while (offset < data.length) {
      const written = writeSync(fd, data, offset, data.length - offset)
      if (written <= 0) {
        throw new Error(`Zero bytes written to "${targetPath}"`)
      }
      offset += written
    }
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

interface LoadedRecoveryPoint {
  readonly repository: BackupRepositoryIdentityV1
  readonly completeMarker: BackupSnapshotCompleteMarkerV1
  readonly manifest: BackupSnapshotManifestV1
  readonly codec: BackupObjectCodec
}

async function loadAndValidateRecoveryPointMetadata(
  backupRepoDir: string,
  snapshotId: string,
  options?: {
    readonly expectedRepositoryId?: string
    readonly codec?: BackupObjectCodec
    readonly recoverySecret?: string
    readonly allowInProgressMarker?: boolean
    readonly signal?: AbortSignal
  }
): Promise<LoadedRecoveryPoint> {
  checkCancelled(options?.signal)
  if (!isValidBackupSnapshotId(snapshotId)) {
    throw new BackupRestoreError(
      'snapshot_id_invalid',
      'Snapshot identifier is invalid and cannot be accessed safely'
    )
  }

  const readCtx = createValidatedLocalBackupReadContext(backupRepoDir, { cacheMissingDirs: true })
  if (!readCtx.exists) {
    throw new BackupRestoreError(
      'repository_missing',
      `Backup repository missing at "${readCtx.canonicalRepoDir}"`
    )
  }
  const canonicalRepoDir = readCtx.canonicalRepoDir

  const repoPath = await readCtx.assertContainedPathAsync([BACKUP_REPO_IDENTITY_FILE], 'file', {
    allowMissing: true
  })
  if (!repoPath) {
    throw new BackupRestoreError(
      'repository_missing',
      `Backup repository identity missing at "${canonicalRepoDir}"`
    )
  }

  let rawRepo: unknown
  try {
    rawRepo = JSON.parse(await readFile(repoPath, 'utf8'))
  } catch {
    throw new BackupRestoreError(
      'repository_invalid',
      'Backup repository metadata (repository.json) is damaged or unreadable. Existing backup files were left untouched.'
    )
  }

  if (
    typeof rawRepo === 'object' &&
    rawRepo !== null &&
    'formatVersion' in rawRepo &&
    (rawRepo as { formatVersion?: unknown }).formatVersion !== BACKUP_FORMAT_VERSION
  ) {
    throw new BackupRestoreError(
      'unsupported_format_version',
      `Unsupported backup repository formatVersion: ${String((rawRepo as { formatVersion?: unknown }).formatVersion)}`
    )
  }

  const repoParsed = BackupRepositoryIdentityV1Schema.safeParse(rawRepo)
  if (!repoParsed.success) {
    throw new BackupRestoreError(
      'repository_invalid',
      'Backup repository metadata (repository.json) is damaged or unreadable. Existing backup files were left untouched.'
    )
  }
  const repository = repoParsed.data
  if (options?.expectedRepositoryId && repository.repositoryId !== options.expectedRepositoryId) {
    throw new BackupRestoreError(
      'repository_mismatch',
      'This backup folder belongs to a different Personal Vault backup repository.'
    )
  }
  if (repository.encryptionMode !== 'none' && repository.encryptionMode !== 'aes-256-gcm-v1') {
    throw new BackupRestoreError(
      'unsupported_format_version',
      `Unsupported encryptionMode "${repository.encryptionMode}"`
    )
  }

  let codec: BackupObjectCodec
  if (repository.encryptionMode === 'aes-256-gcm-v1') {
    if (options?.codec) {
      if (
        !(options.codec instanceof Aes256GcmObjectCodec) ||
        !options.codec.matchesRepositoryEncryption(repository.repositoryId, repository.encryption)
      ) {
        throw new BackupRestoreError(
          'wrong_recovery_secret',
          `Provided codec is not bound to repository "${repository.repositoryId}"`
        )
      }
      codec = options.codec
    } else {
      codec = await Aes256GcmObjectCodec.unlockFromRepository({
        repositoryId: repository.repositoryId,
        encryption: repository.encryption,
        recoverySecret: options?.recoverySecret,
        errorDomain: 'restore'
      })
    }
  } else {
    codec = options?.codec ?? new PlaintextObjectCodec()
    if (codec.encryptionMode !== 'none') {
      throw new BackupRestoreError(
        'repository_invalid',
        `Provided codec encryptionMode "${codec.encryptionMode}" does not match repository "none"`
      )
    }
  }

  checkCancelled(options?.signal)
  const snapDir = await readCtx.assertContainedPathAsync(
    [BACKUP_SNAPSHOTS_DIR, snapshotId],
    'dir',
    {
      allowMissing: true
    }
  )
  if (!snapDir) {
    throw new BackupRestoreError(
      'recovery_point_incomplete',
      `Recovery point directory "${snapshotId}" does not exist`
    )
  }
  const inProgressPath = await readCtx.assertContainedPathAsync(
    [BACKUP_SNAPSHOTS_DIR, snapshotId, BACKUP_SNAPSHOT_IN_PROGRESS_FILE],
    'file',
    { allowMissing: true }
  )
  if (!options?.allowInProgressMarker && inProgressPath) {
    throw new BackupRestoreError(
      'recovery_point_incomplete',
      `Recovery point "${snapshotId}" is incomplete (.pv-snapshot-in-progress.json present)`
    )
  }

  const completePath = await readCtx.assertContainedPathAsync(
    [BACKUP_SNAPSHOTS_DIR, snapshotId, BACKUP_SNAPSHOT_COMPLETE_FILE],
    'file',
    { allowMissing: true }
  )
  if (!completePath) {
    throw new BackupRestoreError(
      'recovery_point_incomplete',
      `Recovery point "${snapshotId}" is incomplete (complete.json missing)`
    )
  }

  let completeMarker: BackupSnapshotCompleteMarkerV1
  try {
    completeMarker = BackupSnapshotCompleteMarkerV1Schema.parse(
      JSON.parse(await readFile(completePath, 'utf8'))
    )
  } catch {
    throw new BackupRestoreError(
      'recovery_point_incomplete',
      `Recovery point "${snapshotId}" has damaged completion metadata.`
    )
  }
  if (completeMarker.repositoryId !== repository.repositoryId) {
    throw new BackupRestoreError(
      'repository_mismatch',
      `Recovery point "${snapshotId}" does not belong to backup repository "${repository.repositoryId}".`
    )
  }
  if (
    completeMarker.snapshotId !== snapshotId ||
    completeMarker.encryptionMode !== repository.encryptionMode
  ) {
    throw new BackupRestoreError(
      'recovery_point_incomplete',
      `complete.json identity mismatch for "${snapshotId}"`
    )
  }

  const manifestFileName =
    repository.encryptionMode === 'aes-256-gcm-v1'
      ? BACKUP_SNAPSHOT_ENCRYPTED_MANIFEST_FILE
      : BACKUP_SNAPSHOT_MANIFEST_FILE
  const manifestPath = await readCtx.assertContainedPathAsync(
    [BACKUP_SNAPSHOTS_DIR, snapshotId, manifestFileName],
    'file',
    { allowMissing: true }
  )
  if (!manifestPath) {
    throw new BackupRestoreError(
      'manifest_missing',
      `${manifestFileName} missing for recovery point "${snapshotId}"`
    )
  }

  const storedManifestBytes = await readFile(manifestPath, { signal: options?.signal })
  const actualManifestSha = sha256Hex(storedManifestBytes)
  if (actualManifestSha.toLowerCase() !== completeMarker.manifestSha256.toLowerCase()) {
    throw new BackupRestoreError(
      'manifest_hash_mismatch',
      `${manifestFileName} SHA-256 mismatch for "${snapshotId}"`
    )
  }

  let plaintextManifestBytes: Buffer
  try {
    plaintextManifestBytes = await codec.decodeManifest(storedManifestBytes, snapshotId)
  } catch (err) {
    throw new BackupRestoreError(
      'manifest_invalid',
      `Failed to decrypt ${manifestFileName} for "${snapshotId}": ${(err as Error).message}`
    )
  }

  let manifest: BackupSnapshotManifestV1
  try {
    manifest = BackupSnapshotManifestV1Schema.parse(
      JSON.parse(plaintextManifestBytes.toString('utf8'))
    )
  } catch {
    throw new BackupRestoreError(
      'manifest_invalid',
      `Recovery point manifest ${manifestFileName} for "${snapshotId}" is damaged or unreadable.`
    )
  }
  if (manifest.repositoryId !== repository.repositoryId) {
    throw new BackupRestoreError(
      'repository_mismatch',
      `${manifestFileName} does not belong to backup repository "${repository.repositoryId}".`
    )
  }
  if (manifest.snapshotId !== snapshotId) {
    throw new BackupRestoreError(
      'manifest_invalid',
      `${manifestFileName} identity mismatch for "${snapshotId}"`
    )
  }
  if (manifest.schemaVersion > CURRENT_SCHEMA_VERSION) {
    throw new BackupRestoreError(
      'unsupported_schema_version',
      `Snapshot schemaVersion ${manifest.schemaVersion} exceeds supported version ${CURRENT_SCHEMA_VERSION}`
    )
  }

  const status = await inspectRecoveryPointStatusAsync(canonicalRepoDir, snapshotId, {
    repository,
    completeMarker,
    manifest,
    preverifiedManifestSha256: actualManifestSha,
    allowInProgressMarker: options?.allowInProgressMarker,
    expectedRepositoryId: options?.expectedRepositoryId,
    signal: options?.signal
  })
  if (
    !status.isComplete ||
    status.integrityStatus !== 'structurally_complete' ||
    !status.checked.completionMarker ||
    !status.checked.manifestChecksum ||
    !status.checked.objectPresenceAndSizes
  ) {
    throw new BackupRestoreError(
      'recovery_point_incomplete',
      `Recovery point "${snapshotId}" failed structural preflight check: ${status.reasons.join(', ')}`
    )
  }

  return { repository, completeMarker, manifest, codec }
}

interface BackupReadSource {
  readObjectBytes(
    objectId: string,
    expectedStoredByteSize: number,
    signal?: AbortSignal
  ): Promise<Buffer>
}

function createLocalReadSource(backupRepoDir: string): BackupReadSource {
  const readCtx = createValidatedLocalBackupReadContext(backupRepoDir, { cacheMissingDirs: true })
  if (!readCtx.exists) {
    throw new BackupRestoreError('repository_missing', 'Backup repository directory does not exist')
  }
  const canonicalRepoDir = readCtx.canonicalRepoDir
  return {
    async readObjectBytes(
      objectId: string,
      expectedStoredByteSize: number,
      signal?: AbortSignal
    ): Promise<Buffer> {
      checkCancelled(signal)
      const lower = objectId.toLowerCase()
      let objPath: string | null
      try {
        objPath = await readCtx.assertContainedPathAsync(
          [BACKUP_OBJECTS_DIR, lower.slice(0, 2), `${lower}.pvchunk`],
          'file',
          { allowMissing: true }
        )
      } catch (err) {
        if (err instanceof BackupRestoreError) throw err
        if (isUnavailableFsErrno(err) || !existsSync(canonicalRepoDir)) {
          throw new BackupRestoreError(
            'source_unavailable',
            `Personal Vault lost connection to your backup drive: ${(err as Error).message}`
          )
        }
        throw err
      }
      if (!objPath) {
        if (!existsSync(canonicalRepoDir)) {
          throw new BackupRestoreError(
            'source_unavailable',
            'Personal Vault lost connection to your backup drive. Reconnect it and choose Try again.'
          )
        }
        throw new BackupRestoreError('chunk_missing', `Missing backup chunk object ${lower}`)
      }
      let storedBytes: Buffer
      try {
        storedBytes = await readFile(objPath, { signal })
      } catch (err) {
        if (signal?.aborted) {
          throw new BackupRestoreError('restore_cancelled', 'Restore operation cancelled')
        }
        if (isUnavailableFsErrno(err) || !existsSync(canonicalRepoDir)) {
          throw new BackupRestoreError(
            'source_unavailable',
            `Personal Vault lost connection to your backup drive: ${(err as Error).message}`
          )
        }
        throw err
      }
      if (storedBytes.length !== expectedStoredByteSize) {
        throw new BackupRestoreError(
          'chunk_corrupt',
          `Chunk ${lower} stored size mismatch: expected ${expectedStoredByteSize}, got ${storedBytes.length}`
        )
      }
      return storedBytes
    }
  }
}

function createTransportReadSource(transport: BackupTransport): BackupReadSource {
  return {
    async readObjectBytes(
      objectId: string,
      expectedStoredByteSize: number,
      signal?: AbortSignal
    ): Promise<Buffer> {
      checkCancelled(signal)
      const lower = objectId.toLowerCase()
      let storedBytes: Buffer
      try {
        storedBytes = await transport.readObject(lower, signal)
      } catch (err) {
        if (err instanceof BackupRestoreError) throw err
        if (signal?.aborted) {
          throw new BackupRestoreError('restore_cancelled', 'Restore operation cancelled')
        }
        if (err instanceof BackupSnapshotError) {
          if (err.code === 'backup_cancelled') {
            throw new BackupRestoreError('restore_cancelled', 'Restore operation cancelled')
          }
          if (err.code === 'destination_rate_limited') {
            throw new BackupRestoreError('rate_limited', err.message)
          }
          if (err.code === 'destination_unavailable') {
            throw new BackupRestoreError('source_unavailable', err.message)
          }
          if (err.code === 'destination_access_denied') {
            throw err
          }
          if (err.code === 'destination_corrupt' && /missing backup object/i.test(err.message)) {
            throw new BackupRestoreError(
              'chunk_missing',
              `Missing remote backup chunk object ${lower}`
            )
          }
          throw new BackupRestoreError(
            'chunk_corrupt',
            `Failed to read remote chunk ${lower}: ${err.message}`
          )
        }
        if (isUnavailableFsErrno(err)) {
          throw new BackupRestoreError(
            'source_unavailable',
            `Lost connection while downloading backup chunk ${lower}: ${(err as Error).message}`
          )
        }
        throw new BackupRestoreError(
          'source_unavailable',
          `Failed to download remote chunk ${lower}: ${(err as Error).message}`
        )
      }
      if (storedBytes.length !== expectedStoredByteSize) {
        throw new BackupRestoreError(
          'chunk_corrupt',
          `Chunk ${lower} stored size mismatch: expected ${expectedStoredByteSize}, got ${storedBytes.length}`
        )
      }
      return storedBytes
    }
  }
}

async function decodeVerifiedChunk(
  source: BackupReadSource,
  objectId: string,
  expectedStoredByteSize: number,
  expectedPlaintextByteSize: number,
  expectedPlaintextSha256: string,
  codec: BackupObjectCodec,
  signal?: AbortSignal
): Promise<Buffer> {
  checkCancelled(signal)
  const lower = objectId.toLowerCase()
  const storedBytes = await source.readObjectBytes(lower, expectedStoredByteSize, signal)
  try {
    const plaintext = await codec.decodeChunk(storedBytes, objectId, expectedPlaintextSha256)
    if (plaintext.length !== expectedPlaintextByteSize) {
      throw new BackupRestoreError(
        'chunk_corrupt',
        `Chunk ${lower} plaintext size mismatch: expected ${expectedPlaintextByteSize}, got ${plaintext.length}`
      )
    }
    return plaintext
  } catch (err) {
    if (err instanceof BackupRestoreError) throw err
    if (err instanceof BackupSnapshotError && err.code === 'destination_corrupt') {
      throw new BackupRestoreError('chunk_corrupt', err.message)
    }
    throw new BackupRestoreError(
      'chunk_corrupt',
      `Failed to decode chunk ${lower}: ${(err as Error).message}`
    )
  }
}

async function reassembleFileEntryToPath(
  source: BackupReadSource,
  entry: BackupFileEntry,
  destPath: string,
  codec: BackupObjectCodec,
  signal?: AbortSignal,
  onChunkVerified?: (plaintextBytes: number) => void
): Promise<void> {
  checkCancelled(signal)
  mkdirSync(dirname(destPath), { recursive: true })

  if (entry.byteSize === 0) {
    if (entry.chunks.length !== 0 || entry.sha256.toLowerCase() !== EMPTY_SHA256_HEX) {
      throw new BackupRestoreError(
        'file_hash_mismatch',
        `Invalid empty file entry metadata for "${entry.logicalPath}"`
      )
    }
    writeBufferSyncFsync(destPath, Buffer.alloc(0), 'wx')
    return
  }

  const handle = await open(destPath, 'wx')
  const fileHash = createHash('sha256')
  let totalWritten = 0
  try {
    for (let i = 0; i < entry.chunks.length; i++) {
      checkCancelled(signal)
      const chunk = entry.chunks[i]!
      if (chunk.index !== i) {
        throw new BackupRestoreError(
          'manifest_invalid',
          `Non-contiguous chunk index ${chunk.index} for "${entry.logicalPath}"`
        )
      }
      const plaintext = await decodeVerifiedChunk(
        source,
        chunk.objectId,
        chunk.storedByteSize,
        chunk.plaintextByteSize,
        chunk.plaintextSha256,
        codec,
        signal
      )
      fileHash.update(plaintext)
      onChunkVerified?.(plaintext.length)
      let offset = 0
      while (offset < plaintext.length) {
        const { bytesWritten } = await handle.write(
          plaintext,
          offset,
          plaintext.length - offset,
          null
        )
        if (bytesWritten <= 0) {
          throw new Error(`Zero bytes written reconstructing "${entry.logicalPath}"`)
        }
        offset += bytesWritten
      }
      totalWritten += plaintext.length
    }
    await handle.sync()
  } catch (err) {
    if (err instanceof BackupRestoreError) throw err
    const code = (err as NodeJS.ErrnoException | null)?.code
    if (code === 'ENOSPC') {
      throw new BackupRestoreError(
        'insufficient_space',
        `Not enough free space while restoring "${entry.logicalPath}".`
      )
    }
    if (code === 'EROFS' || code === 'EACCES' || code === 'EPERM' || isUnavailableFsErrno(err)) {
      throw new BackupRestoreError(
        'destination_unavailable',
        `Restore folder is unavailable or not writable: ${(err as Error).message}`
      )
    }
    throw err
  } finally {
    await handle.close()
  }

  const actualSha = fileHash.digest('hex')
  if (totalWritten !== entry.byteSize || actualSha.toLowerCase() !== entry.sha256.toLowerCase()) {
    throw new BackupRestoreError(
      'file_hash_mismatch',
      `Reconstructed file "${entry.logicalPath}" failed integrity check`
    )
  }
}

async function verifyFileEntryChunks(
  source: BackupReadSource,
  entry: BackupFileEntry,
  codec: BackupObjectCodec,
  signal?: AbortSignal,
  onChunkVerified?: (plaintextBytes: number) => void
): Promise<void> {
  checkCancelled(signal)
  if (entry.byteSize === 0) {
    if (entry.chunks.length !== 0 || entry.sha256.toLowerCase() !== EMPTY_SHA256_HEX) {
      throw new BackupRestoreError(
        'file_hash_mismatch',
        `Invalid empty file entry metadata for "${entry.logicalPath}"`
      )
    }
    return
  }

  const fileHash = createHash('sha256')
  let totalRead = 0
  for (let i = 0; i < entry.chunks.length; i++) {
    checkCancelled(signal)
    const chunk = entry.chunks[i]!
    if (chunk.index !== i) {
      throw new BackupRestoreError(
        'manifest_invalid',
        `Non-contiguous chunk index ${chunk.index} for "${entry.logicalPath}"`
      )
    }
    const plaintext = await decodeVerifiedChunk(
      source,
      chunk.objectId,
      chunk.storedByteSize,
      chunk.plaintextByteSize,
      chunk.plaintextSha256,
      codec,
      signal
    )
    fileHash.update(plaintext)
    totalRead += plaintext.length
    onChunkVerified?.(plaintext.length)
  }

  const actualSha = fileHash.digest('hex')
  if (totalRead !== entry.byteSize || actualSha.toLowerCase() !== entry.sha256.toLowerCase()) {
    throw new BackupRestoreError(
      'file_hash_mismatch',
      `Verified file "${entry.logicalPath}" failed integrity check`
    )
  }
}

async function reassembleFileEntryToBuffer(
  source: BackupReadSource,
  entry: BackupFileEntry,
  codec: BackupObjectCodec,
  signal?: AbortSignal,
  onChunkVerified?: (plaintextBytes: number) => void
): Promise<Buffer> {
  checkCancelled(signal)
  if (entry.byteSize === 0) {
    if (entry.chunks.length !== 0 || entry.sha256.toLowerCase() !== EMPTY_SHA256_HEX) {
      throw new BackupRestoreError(
        'file_hash_mismatch',
        `Invalid empty file entry metadata for "${entry.logicalPath}"`
      )
    }
    return Buffer.alloc(0)
  }

  const parts: Buffer[] = []
  for (let i = 0; i < entry.chunks.length; i++) {
    const chunk = entry.chunks[i]!
    if (chunk.index !== i) {
      throw new BackupRestoreError(
        'manifest_invalid',
        `Non-contiguous chunk index ${chunk.index} for "${entry.logicalPath}"`
      )
    }
    const plaintext = await decodeVerifiedChunk(
      source,
      chunk.objectId,
      chunk.storedByteSize,
      chunk.plaintextByteSize,
      chunk.plaintextSha256,
      codec,
      signal
    )
    parts.push(plaintext)
    onChunkVerified?.(plaintext.length)
  }
  const combined = Buffer.concat(parts)
  if (
    combined.length !== entry.byteSize ||
    sha256Hex(combined).toLowerCase() !== entry.sha256.toLowerCase()
  ) {
    throw new BackupRestoreError(
      'file_hash_mismatch',
      `Reconstructed buffer "${entry.logicalPath}" failed integrity check`
    )
  }
  return combined
}

const VALIDATE_CATALOG_WORKER_SCRIPT = `
(() => {
  const { DatabaseSync } = require('node:sqlite');
  const { parentPort, workerData } = require('node:worker_threads');
  let db = null;
  let response;
  try {
    db = new DatabaseSync(workerData.dbPath, { readOnly: true });
    const integrity = db.prepare('PRAGMA integrity_check;').get();
    if (!integrity || integrity.integrity_check !== 'ok') {
      response = {
        ok: false,
        code: 'catalog_corrupt',
        message: 'Restored SQLite catalog failed integrity_check: ' + String(integrity && integrity.integrity_check)
      };
      return;
    }
    const fkRows = db.prepare('PRAGMA foreign_key_check;').all();
    if (fkRows.length > 0) {
      response = {
        ok: false,
        code: 'catalog_corrupt',
        message: 'Restored SQLite catalog has ' + fkRows.length + ' foreign key violation(s)'
      };
      return;
    }
    const migrationRow = db.prepare('SELECT MAX(version) AS max_version FROM schema_migrations;').get();
    const maxVersion = migrationRow && migrationRow.max_version != null ? migrationRow.max_version : 0;
    if (maxVersion < 1) {
      response = {
        ok: false,
        code: 'catalog_corrupt',
        message: 'Restored SQLite catalog has no schema_migrations'
      };
      return;
    }
    if (maxVersion > workerData.currentSchemaVersion) {
      response = {
        ok: false,
        code: 'unsupported_schema_version',
        message: 'Restored SQLite catalog schema version ' + maxVersion + ' exceeds supported version ' + workerData.currentSchemaVersion
      };
      return;
    }
    if (workerData.expectedSchemaVersion !== undefined && maxVersion !== workerData.expectedSchemaVersion) {
      response = {
        ok: false,
        code: 'catalog_corrupt',
        message: 'Restored SQLite catalog schema version ' + maxVersion + ' does not match manifest schemaVersion ' + workerData.expectedSchemaVersion
      };
      return;
    }
    response = { ok: true };
  } catch (err) {
    response = {
      ok: false,
      code: 'catalog_corrupt',
      message: 'Failed to open or validate restored SQLite catalog: ' + (err && err.message ? err.message : String(err))
    };
  } finally {
    if (db) {
      try { db.close(); } catch {}
      db = null;
    }
    parentPort.postMessage(response);
  }
})();
`

export async function validateCatalogSqliteFileAsync(
  dbPath: string,
  expectedSchemaVersion?: number,
  signal?: AbortSignal
): Promise<void> {
  checkCancelled(signal)
  let releaseLimiter: (() => void) | null = null
  try {
    releaseLimiter = await globalBackupWorkerLimiter.acquire('interactive', signal)
  } catch (err) {
    const isOverload =
      !signal?.aborted && (err as { code?: string })?.code === 'RESOURCE_LIMITER_OVERLOAD'
    throw new BackupRestoreError(
      isOverload ? 'rate_limited' : 'restore_cancelled',
      isOverload
        ? 'Restore is busy right now. Please try again in a moment.'
        : 'Restore operation cancelled'
    )
  }
  const releaseOnce = (): void => {
    releaseLimiter?.()
    releaseLimiter = null
  }
  let worker: Worker
  try {
    worker = new Worker(VALIDATE_CATALOG_WORKER_SCRIPT, {
      eval: true,
      workerData: {
        dbPath,
        expectedSchemaVersion,
        currentSchemaVersion: CURRENT_SCHEMA_VERSION
      }
    })
  } catch (err) {
    releaseOnce()
    console.warn(
      '[restore] Failed to start catalog validation worker; falling back to synchronous validation:',
      err
    )
    validateCatalogSqliteFile(dbPath, expectedSchemaVersion)
    return
  }
  worker.once('exit', releaseOnce)

  let fallbackToSync = false
  await new Promise<void>((resolvePromise, rejectPromise) => {
    let settled = false
    const cleanup = (): void => {
      if (signal) {
        signal.removeEventListener('abort', onAbort)
      }
    }
    const onAbort = (): void => {
      if (settled) return
      settled = true
      cleanup()
      void worker.terminate().finally(() => {
        releaseOnce()
        rejectPromise(new BackupRestoreError('restore_cancelled', 'Restore operation cancelled'))
      })
    }
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true })
    }
    worker.on(
      'message',
      (
        msg:
          | { ok: true }
          | { ok: false; code: 'catalog_corrupt' | 'unsupported_schema_version'; message: string }
      ) => {
        if (settled) return
        settled = true
        cleanup()
        if (msg.ok) {
          resolvePromise()
        } else {
          rejectPromise(new BackupRestoreError(msg.code, msg.message))
        }
      }
    )
    worker.on('error', (err) => {
      if (settled) return
      settled = true
      cleanup()
      console.warn(
        '[restore] Catalog validation worker error; falling back to synchronous validation:',
        err
      )
      fallbackToSync = true
      resolvePromise()
    })
    worker.on('exit', (code) => {
      if (settled) return
      settled = true
      cleanup()
      console.warn(
        `[restore] Catalog validation worker exited unexpectedly (code=${code}) without a result; falling back to synchronous validation`
      )
      fallbackToSync = true
      resolvePromise()
    })
  })

  if (fallbackToSync) {
    checkCancelled(signal)
    validateCatalogSqliteFile(dbPath, expectedSchemaVersion)
  }
}

function validateCatalogSqliteFile(dbPath: string, expectedSchemaVersion?: number): void {
  let db: DatabaseSync | null = null
  try {
    db = new DatabaseSync(dbPath, { readOnly: true })
    const integrity = db.prepare('PRAGMA integrity_check;').get() as
      { integrity_check?: string } | undefined
    if (!integrity || integrity.integrity_check !== 'ok') {
      throw new BackupRestoreError(
        'catalog_corrupt',
        `Restored SQLite catalog failed integrity_check: ${String(integrity?.integrity_check)}`
      )
    }
    const fkRows = db.prepare('PRAGMA foreign_key_check;').all()
    if (fkRows.length > 0) {
      throw new BackupRestoreError(
        'catalog_corrupt',
        `Restored SQLite catalog has ${fkRows.length} foreign key violation(s)`
      )
    }
    const migrationRow = db
      .prepare('SELECT MAX(version) AS max_version FROM schema_migrations;')
      .get() as { max_version?: number | null } | undefined
    const maxVersion = migrationRow?.max_version ?? 0
    if (maxVersion < 1) {
      throw new BackupRestoreError(
        'catalog_corrupt',
        'Restored SQLite catalog has no schema_migrations'
      )
    }
    if (maxVersion > CURRENT_SCHEMA_VERSION) {
      throw new BackupRestoreError(
        'unsupported_schema_version',
        `Restored SQLite catalog schema version ${maxVersion} exceeds supported version ${CURRENT_SCHEMA_VERSION}`
      )
    }
    if (expectedSchemaVersion !== undefined && maxVersion !== expectedSchemaVersion) {
      throw new BackupRestoreError(
        'catalog_corrupt',
        `Restored SQLite catalog schema version ${maxVersion} does not match manifest schemaVersion ${expectedSchemaVersion}`
      )
    }
  } catch (err) {
    if (err instanceof BackupRestoreError) throw err
    throw new BackupRestoreError(
      'catalog_corrupt',
      `Failed to open or validate restored SQLite catalog: ${(err as Error).message}`
    )
  } finally {
    if (db) {
      try {
        db.close()
      } catch {
        // ignore
      }
    }
  }
}

function validateAnnotationsContent(ownerBytes: Buffer, journalBytes: Buffer): void {
  let ownerJson: unknown
  try {
    ownerJson = JSON.parse(ownerBytes.toString('utf8'))
  } catch (err) {
    throw new BackupRestoreError(
      'journal_corrupt',
      `Invalid .pv_annotations_owner JSON: ${(err as Error).message}`
    )
  }
  if (
    typeof ownerJson !== 'object' ||
    ownerJson === null ||
    (ownerJson as Record<string, unknown>).app !== 'personal-vault' ||
    (ownerJson as Record<string, unknown>).format !== 'personal-vault-review-journal'
  ) {
    throw new BackupRestoreError('journal_corrupt', 'Invalid .pv_annotations_owner metadata')
  }

  const rawText = journalBytes.toString('utf8')
  const lines = rawText.split(/\r?\n/).filter((line) => line.length > 0)
  for (let i = 0; i < lines.length; i++) {
    let parsedObj: unknown
    try {
      parsedObj = JSON.parse(lines[i]!)
    } catch (err) {
      throw new BackupRestoreError(
        'journal_corrupt',
        `Corrupt JSONL at annotation journal line ${i + 1}: ${(err as Error).message}`
      )
    }
    const parsed = AnnotationJournalEntrySchema.safeParse(parsedObj)
    if (!parsed.success) {
      throw new BackupRestoreError(
        'journal_corrupt',
        `Schema-invalid annotation journal entry at line ${i + 1}: ${parsed.error.message}`
      )
    }
    if (parsed.data.entrySeq !== i + 1) {
      throw new BackupRestoreError(
        'journal_corrupt',
        `Annotation journal sequence gap at line ${i + 1}: expected ${i + 1}, got ${parsed.data.entrySeq}`
      )
    }
  }
}

function validateVaultIdentityBytes(bytes: Buffer, expectedVaultId: string): void {
  try {
    const parsed = VaultIdentitySchema.parse(JSON.parse(bytes.toString('utf8')))
    if (parsed.vaultId !== expectedVaultId) {
      throw new Error(`vaultId mismatch: expected ${expectedVaultId}, got ${parsed.vaultId}`)
    }
  } catch (err) {
    throw new BackupRestoreError(
      'vault_identity_invalid',
      `Invalid vault.json in backup: ${(err as Error).message}`
    )
  }
}

function validateVaultManifestBytes(
  bytes: Buffer,
  expectedVaultId: string,
  expectedSha256: string
): void {
  try {
    const parsed = VaultManifestSchema.parse(JSON.parse(bytes.toString('utf8')))
    if (parsed.vaultId !== expectedVaultId) {
      throw new Error(`vaultId mismatch: expected ${expectedVaultId}, got ${parsed.vaultId}`)
    }
    if (parsed.sha256.toLowerCase() !== expectedSha256.toLowerCase()) {
      throw new Error(`sha256 mismatch: expected ${expectedSha256}, got ${parsed.sha256}`)
    }
  } catch (err) {
    throw new BackupRestoreError(
      'vault_manifest_invalid',
      `Invalid vault manifest.json in backup: ${(err as Error).message}`
    )
  }
}

function resolveRestoreRebindWorkerPath(customPath?: string): string {
  return resolveMainWorkerScriptPath({
    workerFileName: 'backup_restore_rebind_worker.js',
    sourceEntryPath: resolve(__dirname, 'restore-rebind-worker.ts'),
    customPath,
    esbuildExternals: ['electron', 'esbuild']
  })
}

async function runRestoreRebindWorker(
  request: RestoreRebindWorkerRequest,
  signal?: AbortSignal
): Promise<RestoreRebindWorkerResponse & { readonly ok: true }> {
  checkCancelled(signal)
  let releaseLimiter: (() => void) | null = null
  try {
    releaseLimiter = await globalBackupWorkerLimiter.acquire('interactive', signal)
  } catch (err) {
    const isOverload =
      !signal?.aborted && (err as { code?: string })?.code === 'RESOURCE_LIMITER_OVERLOAD'
    throw new BackupRestoreError(
      isOverload ? 'rate_limited' : 'restore_cancelled',
      isOverload
        ? 'Restore is busy right now. Please try again in a moment.'
        : 'Restore operation cancelled'
    )
  }
  const releaseOnce = (): void => {
    releaseLimiter?.()
    releaseLimiter = null
  }
  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false
    let hasExited = false
    let worker: Worker
    try {
      const workerScriptPath = resolveRestoreRebindWorkerPath()
      worker = new Worker(workerScriptPath)
    } catch (err) {
      releaseOnce()
      rejectPromise(
        new BackupRestoreError(
          'catalog_corrupt',
          `Failed to start restore rebind worker: ${err instanceof Error ? err.message : String(err)}`
        )
      )
      return
    }
    worker.once('exit', releaseOnce)

    const cleanupAbort = (): void => {
      if (signal) {
        signal.removeEventListener('abort', onAbort)
      }
    }

    const onAbort = (): void => {
      if (settled) return
      settled = true
      cleanupAbort()
      const exited = new Promise<void>((resolveExit) => {
        if (hasExited) {
          resolveExit()
          return
        }
        worker.once('exit', () => resolveExit())
      })
      try {
        worker.postMessage({ action: 'cancel' } satisfies RestoreRebindWorkerRequest)
      } catch {
        // worker may already be closing or exited
      }
      let terminateTimer: ReturnType<typeof setTimeout> | undefined
      const waitForGracefulExit = new Promise<boolean>((resolveGraceful) => {
        terminateTimer = setTimeout(() => resolveGraceful(false), 250)
        terminateTimer.unref?.()
        void exited.then(() => resolveGraceful(true))
      })
      void waitForGracefulExit
        .then((exitedGracefully) => {
          if (terminateTimer) {
            clearTimeout(terminateTimer)
            terminateTimer = undefined
          }
          if (exitedGracefully || hasExited) {
            return
          }
          return worker.terminate().then(
            () => exited,
            () => exited
          )
        })
        .finally(() => {
          rejectPromise(new BackupRestoreError('restore_cancelled', 'Restore operation cancelled'))
        })
    }

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true })
    }

    worker.on('message', (msg: RestoreRebindWorkerResponse) => {
      if (settled) return
      settled = true
      cleanupAbort()
      if (msg.ok) {
        resolvePromise(msg)
      } else if (msg.code === 'restore_cancelled') {
        rejectPromise(new BackupRestoreError('restore_cancelled', msg.message))
      } else {
        rejectPromise(new BackupRestoreError('catalog_corrupt', msg.message))
      }
    })

    worker.on('error', (err) => {
      if (settled) return
      settled = true
      cleanupAbort()
      rejectPromise(
        new BackupRestoreError(
          'catalog_corrupt',
          `Restore rebind worker error: ${err instanceof Error ? err.message : String(err)}`
        )
      )
    })

    worker.on('exit', (code) => {
      hasExited = true
      if (settled) return
      settled = true
      cleanupAbort()
      rejectPromise(
        new BackupRestoreError(
          'catalog_corrupt',
          `Restore rebind worker exited unexpectedly with code ${code}`
        )
      )
    })

    worker.postMessage(request)
  })
}

export function rebindRestoredCatalogSqlite(
  stagedDbPath: string,
  canonicalTargetVaultDir: string | null,
  expectedVaultId: string | null
): void {
  try {
    rebindCatalogSqliteSync(stagedDbPath, canonicalTargetVaultDir, expectedVaultId)
  } catch (err) {
    if (err instanceof BackupRestoreError) throw err
    throw new BackupRestoreError(
      'catalog_corrupt',
      err instanceof Error ? err.message : String(err)
    )
  }
}

export async function rebindRestoredCatalogSqliteAsync(
  stagedDbPath: string,
  canonicalTargetVaultDir: string | null,
  expectedVaultId: string | null,
  signal?: AbortSignal
): Promise<void> {
  await runRestoreRebindWorker(
    {
      action: 'rebind',
      stagedDbPath,
      canonicalTargetVaultDir,
      expectedVaultId
    },
    signal
  )
}

export function readCatalogMediaCounts(
  dbPath: string,
  vaultInfo: RestoreRebindVaultInfo | null
): CatalogMediaCounts {
  return readCatalogMediaCountsSync(dbPath, vaultInfo)
}

export async function readCatalogMediaCountsAsync(
  dbPath: string,
  vaultInfo: RestoreRebindVaultInfo | null,
  signal?: AbortSignal
): Promise<CatalogMediaCounts> {
  checkCancelled(signal)
  if (!vaultInfo) {
    return {
      verifiedPhotoCount: 0,
      verifiedVideoCount: 0,
      verifiedDocumentCount: 0,
      hasOnlyPhotos: false
    }
  }
  const response = await runRestoreRebindWorker(
    {
      action: 'count',
      dbPath,
      vaultInfo
    },
    signal
  )
  if (response.action !== 'count') {
    throw new BackupRestoreError(
      'catalog_corrupt',
      `Unexpected restore rebind worker response action: ${response.action}`
    )
  }
  return response.counts
}

export async function verifyLocalRecoveryPointWithManifest(
  options: VerifyRecoveryPointOptions
): Promise<VerifiedRecoveryPointWithManifest> {
  options.onProgress?.({
    snapshotId: options.snapshotId,
    phase: 'reading_index',
    statusText: 'Reading backup index…',
    unit: 'unknown',
    completedCount: 0,
    totalCount: null,
    verifiedBytes: 0,
    totalBytes: null
  })
  const loaded = await loadAndValidateRecoveryPointMetadata(
    options.backupRepoDir,
    options.snapshotId,
    {
      expectedRepositoryId: options.expectedRepositoryId,
      codec: options.codec,
      recoverySecret: options.recoverySecret,
      allowInProgressMarker: options.allowInProgressMarker,
      signal: options.signal
    }
  )
  const verification = await verifyRecoveryPointFromLoaded(
    createLocalReadSource(options.backupRepoDir),
    loaded,
    options.signal,
    options.onProgress
  )
  return {
    verification,
    repository: loaded.repository,
    completeMarker: loaded.completeMarker,
    manifest: loaded.manifest
  }
}

export async function verifyRecoveryPoint(
  options: VerifyRecoveryPointOptions
): Promise<VerifyRecoveryPointResult> {
  const verified = await verifyLocalRecoveryPointWithManifest(options)
  return verified.verification
}

async function verifyRecoveryPointFromLoaded(
  source: BackupReadSource,
  loaded: LoadedRecoveryPoint,
  signal?: AbortSignal,
  onProgress?: (progress: BackupVerifyProgress) => void
): Promise<VerifyRecoveryPointResult> {
  const { repository, manifest, codec } = loaded

  const totalBytesRaw =
    manifest.catalogFile.byteSize +
    (manifest.annotations
      ? manifest.annotations.ownerMarkerFile.byteSize + manifest.annotations.journalFile.byteSize
      : 0) +
    (manifest.vault
      ? manifest.vault.identityFile.byteSize +
        manifest.vault.copies.reduce(
          (sum, c) => sum + c.payloadFile.byteSize + c.manifestFile.byteSize,
          0
        )
      : 0)
  const totalBytes = totalBytesRaw > 0 ? totalBytesRaw : null
  const totalCopyCount = manifest.vault ? manifest.vault.copies.length : 0
  let verifiedBytes = 0
  let activeUnit: 'unknown' | 'photos' | 'items' | 'bytes' = 'bytes'
  let verifiedCopyCount = 0

  const emitProgress = (phase: BackupVerifyProgress['phase'], statusText: string): void => {
    onProgress?.({
      snapshotId: manifest.snapshotId,
      phase,
      statusText,
      unit:
        totalCopyCount > 0 && (activeUnit === 'photos' || activeUnit === 'items')
          ? activeUnit
          : 'bytes',
      completedCount:
        totalCopyCount > 0 && (activeUnit === 'photos' || activeUnit === 'items')
          ? verifiedCopyCount
          : verifiedBytes,
      totalCount:
        totalCopyCount > 0 && (activeUnit === 'photos' || activeUnit === 'items')
          ? totalCopyCount
          : totalBytes,
      verifiedBytes,
      totalBytes
    })
  }

  const tempDir = mkdtempSync(join(tmpdir(), 'pv-8b-verify-'))
  try {
    emitProgress('checking_catalog', 'Checking library database…')
    // 1. Reassemble and validate SQLite catalog
    const tempDbPath = join(tempDir, 'vault-catalog.db')
    await reassembleFileEntryToPath(
      source,
      manifest.catalogFile,
      tempDbPath,
      codec,
      signal,
      (b) => {
        verifiedBytes += b
        emitProgress('checking_catalog', 'Checking library database…')
      }
    )
    await validateCatalogSqliteFileAsync(tempDbPath, manifest.schemaVersion, signal)
    const mediaCounts = await readCatalogMediaCountsAsync(
      tempDbPath,
      manifest.vault
        ? { vaultId: manifest.vault.vaultId, copyCount: manifest.vault.copies.length }
        : null,
      signal
    )
    if (totalCopyCount > 0) {
      activeUnit = mediaCounts.hasOnlyPhotos ? 'photos' : 'items'
    } else {
      activeUnit = 'bytes'
    }

    let verifiedFileCount = 1

    // 2. Reassemble and validate annotations if present
    if (manifest.annotations) {
      const ownerBytes = await reassembleFileEntryToBuffer(
        source,
        manifest.annotations.ownerMarkerFile,
        codec,
        signal,
        (b) => {
          verifiedBytes += b
        }
      )
      const journalBytes = await reassembleFileEntryToBuffer(
        source,
        manifest.annotations.journalFile,
        codec,
        signal,
        (b) => {
          verifiedBytes += b
        }
      )
      validateAnnotationsContent(ownerBytes, journalBytes)
      verifiedFileCount += 2
    }

    // 3. Reassemble and validate vault identity, payload files, and manifest.json sidecars
    if (manifest.vault) {
      const identityBytes = await reassembleFileEntryToBuffer(
        source,
        manifest.vault.identityFile,
        codec,
        signal,
        (b) => {
          verifiedBytes += b
        }
      )
      validateVaultIdentityBytes(identityBytes, manifest.vault.vaultId)
      verifiedFileCount += 1

      const unitWord = activeUnit === 'photos' ? 'photos' : 'items'
      emitProgress(
        'checking_files',
        `Checking your backup — 0 of ${totalCopyCount} ${unitWord} verified`
      )

      for (const copy of manifest.vault.copies) {
        // Stream-verify chunks directly in memory without writing multi-GB payloads to tmpdir().
        await verifyFileEntryChunks(source, copy.payloadFile, codec, signal, (b) => {
          verifiedBytes += b
        })

        const manifestBytes = await reassembleFileEntryToBuffer(
          source,
          copy.manifestFile,
          codec,
          signal,
          (b) => {
            verifiedBytes += b
          }
        )
        validateVaultManifestBytes(manifestBytes, manifest.vault.vaultId, copy.sha256)
        verifiedFileCount += 2
        verifiedCopyCount += 1
        emitProgress(
          'checking_files',
          `Checking your backup — ${verifiedCopyCount} of ${totalCopyCount} ${unitWord} verified`
        )
      }
    } else {
      emitProgress('checking_files', 'Checking saved backup files…')
    }

    const seenObjects = new Set<string>()
    for (const chunk of manifest.catalogFile.chunks) seenObjects.add(chunk.objectId)
    if (manifest.annotations) {
      for (const c of manifest.annotations.ownerMarkerFile.chunks) seenObjects.add(c.objectId)
      for (const c of manifest.annotations.journalFile.chunks) seenObjects.add(c.objectId)
    }
    if (manifest.vault) {
      for (const c of manifest.vault.identityFile.chunks) seenObjects.add(c.objectId)
      for (const copy of manifest.vault.copies) {
        for (const c of copy.payloadFile.chunks) seenObjects.add(c.objectId)
        for (const c of copy.manifestFile.chunks) seenObjects.add(c.objectId)
      }
    }

    emitProgress('completed', 'Backup verified')

    return {
      repositoryId: repository.repositoryId,
      snapshotId: manifest.snapshotId,
      schemaVersion: manifest.schemaVersion,
      verifiedObjectCount: seenObjects.size,
      verifiedFileCount,
      hasVault: manifest.vault !== null,
      hasAnnotations: manifest.annotations !== null,
      verifiedPhotoCount: mediaCounts.verifiedPhotoCount,
      verifiedVideoCount: mediaCounts.verifiedVideoCount,
      verifiedDocumentCount: mediaCounts.verifiedDocumentCount
    }
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => {})
  }
}

export async function restoreRecoveryPointToIsolatedProfile(
  options: RestoreRecoveryPointOptions
): Promise<RestoreRecoveryPointResult> {
  checkCancelled(options.signal)

  if (!isValidBackupSnapshotId(options.snapshotId)) {
    throw new BackupRestoreError(
      'snapshot_id_invalid',
      'Snapshot identifier is invalid and cannot be accessed safely'
    )
  }

  // 1. Validate target paths (isolated, empty, symlink-free, disjoint)
  const validatedPaths = validateRestoreTargetPaths({
    targetProfileDir: options.targetProfileDir,
    targetVaultDir: options.targetVaultDir,
    backupRepoDir: options.backupRepoDir,
    activeUserDataDir: options.activeUserDataDir,
    activeSourceRoots: options.activeSourceRoots ?? [],
    activeVaultRoots: options.activeVaultRoots ?? []
  })

  // Acquire sorted OS locks across both targets BEFORE async metadata unlock/validation
  // so concurrent or partially overlapping restores can never collide or corrupt a shared target.
  const releaseLocks = await acquireSortedRestoreLocks(
    validatedPaths.targetProfileDir,
    validatedPaths.targetVaultDir
  )
  try {
    // 2. Pre-flight recovery point validation (including key unwrap & manifest decryption)
    // Must fail closed before creating any target profile/vault directories.
    const loaded = await loadAndValidateRecoveryPointMetadata(
      validatedPaths.backupRepoDir,
      options.snapshotId,
      {
        expectedRepositoryId: options.expectedRepositoryId,
        codec: options.codec,
        recoverySecret: options.recoverySecret,
        signal: options.signal
      }
    )

    return await restoreRecoveryPointFromLoaded(
      createLocalReadSource(validatedPaths.backupRepoDir),
      loaded,
      validatedPaths.targetProfileDir,
      validatedPaths.targetVaultDir,
      options
    )
  } finally {
    await releaseLocks()
  }
}

async function restoreRecoveryPointFromLoaded(
  source: BackupReadSource,
  loaded: LoadedRecoveryPoint,
  validatedTargetProfileDir: string,
  validatedTargetVaultDir: string | null,
  options: Pick<
    RestoreRecoveryPointOptions,
    'restoreJobId' | 'signal' | 'hooks' | 'backupDateMs' | 'sourceLabel' | 'onProgress'
  >
): Promise<RestoreRecoveryPointResult> {
  const { repository, manifest, codec } = loaded

  if (manifest.vault !== null && validatedTargetVaultDir === null) {
    throw new BackupRestoreError(
      'restore_target_invalid',
      'targetVaultDir is required when restoring a recovery point that includes a vault'
    )
  }

  const restoreJobId = options.restoreJobId ?? randomUUID()
  const startedAtMs = Date.now()
  const targetProfileDir = validatedTargetProfileDir
  const targetVaultDir = manifest.vault !== null ? validatedTargetVaultDir : null

  const { profileBytes, vaultBytes } = computeManifestRequiredBytes(manifest)
  const totalBytes = profileBytes + vaultBytes
  const totalCopyCount = manifest.vault?.copies.length ?? 0
  let restoredBytes = 0
  let restoredCopyCount = 0

  const emitProgress = (phase: BackupRestoreProgress['phase'], statusText: string): void => {
    options.onProgress?.({
      snapshotId: manifest.snapshotId,
      phase,
      statusText,
      completedCount: restoredCopyCount,
      totalCount: totalCopyCount > 0 ? totalCopyCount : null,
      restoredBytes,
      totalBytes
    })
  }

  emitProgress('checking_space', 'Checking available disk space…')
  const statfsFn = options.hooks?.statfsSync ?? statfsSync
  checkRestoreDiskSpace(targetProfileDir, targetVaultDir, manifest, statfsFn)
  checkCancelled(options.signal)

  mkdirSync(targetProfileDir, { recursive: true })
  if (targetVaultDir !== null) {
    mkdirSync(targetVaultDir, { recursive: true })
  }

  // Phase A — In-progress markers & staging directories
  const inProgressMarker: BackupRestoreInProgressMarkerV1 =
    BackupRestoreInProgressMarkerV1Schema.parse({
      formatVersion: BACKUP_FORMAT_VERSION,
      schema: 'pv_restore_in_progress_v1',
      restoreJobId,
      repositoryId: repository.repositoryId,
      snapshotId: manifest.snapshotId,
      targetProfileDir,
      targetVaultDir,
      startedAtMs
    })
  const inProgressBytes = Buffer.from(JSON.stringify(inProgressMarker, null, 2), 'utf8')
  writeBufferSyncFsync(join(targetProfileDir, RESTORE_IN_PROGRESS_FILE), inProgressBytes, 'wx')
  if (targetVaultDir !== null) {
    writeBufferSyncFsync(join(targetVaultDir, RESTORE_IN_PROGRESS_FILE), inProgressBytes, 'wx')
  }

  const profileTempDir = join(targetProfileDir, RESTORE_TEMP_DIR)
  mkdirSync(profileTempDir, { recursive: true })
  const vaultTempDir = targetVaultDir !== null ? join(targetVaultDir, RESTORE_TEMP_DIR) : null
  if (vaultTempDir !== null) {
    mkdirSync(vaultTempDir, { recursive: true })
  }

  let verifiedFileCount = 0

  // Phase B — Vault staging, verification & vault publish
  if (manifest.vault !== null && targetVaultDir !== null && vaultTempDir !== null) {
    emitProgress(
      'restoring_files',
      `Restoring your files — 0 of ${totalCopyCount} ${totalCopyCount === 1 ? 'file' : 'files'}`
    )
    const stagedVaultIdentityPath = join(vaultTempDir, 'vault.json')
    await reassembleFileEntryToPath(
      source,
      manifest.vault.identityFile,
      stagedVaultIdentityPath,
      codec,
      options.signal,
      (b) => {
        restoredBytes += b
      }
    )
    validateVaultIdentityBytes(
      await readFile(stagedVaultIdentityPath, { signal: options.signal }),
      manifest.vault.vaultId
    )
    verifiedFileCount += 1

    const stagedCopies: Array<{
      stagedPayloadPath: string
      targetPayloadPath: string
      stagedManifestPath: string
      targetManifestPath: string
    }> = []

    for (const copy of manifest.vault.copies) {
      const targetPayloadPath = join(targetVaultDir, copy.payloadRelativePath)
      const targetManifestPath = join(targetVaultDir, copy.manifestRelativePath)
      assertPathContainedInVault(targetVaultDir, targetPayloadPath, 'restored vault payload')
      assertPathContainedInVault(targetVaultDir, targetManifestPath, 'restored vault manifest')

      const stagedPayloadPath = join(vaultTempDir, copy.payloadRelativePath)
      await reassembleFileEntryToPath(
        source,
        copy.payloadFile,
        stagedPayloadPath,
        codec,
        options.signal,
        (b) => {
          restoredBytes += b
        }
      )
      verifiedFileCount += 1

      const stagedManifestPath = join(vaultTempDir, copy.manifestRelativePath)
      await reassembleFileEntryToPath(
        source,
        copy.manifestFile,
        stagedManifestPath,
        codec,
        options.signal,
        (b) => {
          restoredBytes += b
        }
      )
      validateVaultManifestBytes(
        await readFile(stagedManifestPath, { signal: options.signal }),
        manifest.vault.vaultId,
        copy.sha256
      )
      verifiedFileCount += 1
      restoredCopyCount += 1
      emitProgress(
        'restoring_files',
        `Restoring your files — ${restoredCopyCount} of ${totalCopyCount} ${totalCopyCount === 1 ? 'file' : 'files'}`
      )

      stagedCopies.push({
        stagedPayloadPath,
        targetPayloadPath,
        stagedManifestPath,
        targetManifestPath
      })
    }

    await options.hooks?.onDuringVaultStaging?.()
    checkCancelled(options.signal)

    emitProgress('publishing', 'Finishing restored files…')
    // Publish vault files into targetVaultDir (no overwrite)
    await rename(stagedVaultIdentityPath, join(targetVaultDir, 'vault.json'))
    const createdParentDirs = new Set<string>()
    for (let i = 0; i < stagedCopies.length; i++) {
      if (i > 0 && i % 32 === 0) {
        checkCancelled(options.signal)
        await new Promise<void>((resolveYield) => setImmediate(resolveYield))
      }
      const item = stagedCopies[i]!
      const payloadParent = dirname(item.targetPayloadPath)
      if (!createdParentDirs.has(payloadParent)) {
        await mkdir(payloadParent, { recursive: true })
        createdParentDirs.add(payloadParent)
      }
      await rename(item.stagedPayloadPath, item.targetPayloadPath)
      const manifestParent = dirname(item.targetManifestPath)
      if (!createdParentDirs.has(manifestParent)) {
        await mkdir(manifestParent, { recursive: true })
        createdParentDirs.add(manifestParent)
      }
      await rename(item.stagedManifestPath, item.targetManifestPath)
    }

    await options.hooks?.onAfterVaultPublish?.()
    checkCancelled(options.signal)
  }

  // Phase C — Catalog & journal staging, rebinding & verification
  emitProgress('restoring_catalog', 'Restoring your library catalog…')
  const stagedCatalogPath = join(profileTempDir, 'vault-catalog.db')
  await reassembleFileEntryToPath(
    source,
    manifest.catalogFile,
    stagedCatalogPath,
    codec,
    options.signal,
    (b) => {
      restoredBytes += b
    }
  )
  await validateCatalogSqliteFileAsync(stagedCatalogPath, manifest.schemaVersion, options.signal)
  await rebindRestoredCatalogSqliteAsync(
    stagedCatalogPath,
    targetVaultDir,
    manifest.vault?.vaultId ?? null,
    options.signal
  )
  verifiedFileCount += 1

  let stagedAnnotationsDir: string | null = null
  if (manifest.annotations !== null) {
    emitProgress('restoring_annotations', 'Restoring your favorites, ratings, and albums…')
    stagedAnnotationsDir = join(profileTempDir, 'annotations')
    await mkdir(stagedAnnotationsDir, { recursive: true })
    const stagedOwnerPath = join(stagedAnnotationsDir, '.pv_annotations_owner')
    const stagedJournalPath = join(stagedAnnotationsDir, 'review-journal.jsonl')

    await reassembleFileEntryToPath(
      source,
      manifest.annotations.ownerMarkerFile,
      stagedOwnerPath,
      codec,
      options.signal,
      (b) => {
        restoredBytes += b
      }
    )
    await reassembleFileEntryToPath(
      source,
      manifest.annotations.journalFile,
      stagedJournalPath,
      codec,
      options.signal,
      (b) => {
        restoredBytes += b
      }
    )
    const [ownerBytes, journalBytes] = await Promise.all([
      readFile(stagedOwnerPath, { signal: options.signal }),
      readFile(stagedJournalPath, { signal: options.signal })
    ])
    validateAnnotationsContent(ownerBytes, journalBytes)
    verifiedFileCount += 2
  }

  // Phase D — Profile publish & post-restore runtime verification
  emitProgress('verifying', 'Verifying restored library…')
  const publishedCatalogPath = join(targetProfileDir, 'vault-catalog.db')
  renameSync(stagedCatalogPath, publishedCatalogPath)

  const publishedAnnotationsDir = join(targetProfileDir, 'annotations')
  if (stagedAnnotationsDir !== null) {
    renameSync(stagedAnnotationsDir, publishedAnnotationsDir)
  }

  await options.hooks?.onAfterProfilePublish?.()
  checkCancelled(options.signal)

  let runtimeJournal: AnnotationJournal | undefined
  if (manifest.annotations !== null) {
    runtimeJournal = new AnnotationJournal({
      storageDir: publishedAnnotationsDir,
      sourceRoots: () => [],
      vaultPath: () => targetVaultDir
    })
    await runtimeJournal.initialize()
  }

  const runtimeCatalog = CatalogDatabase.open({
    catalogPath: publishedCatalogPath,
    journal: runtimeJournal
  })
  try {
    if (manifest.vault !== null && targetVaultDir !== null) {
      const activeVault = runtimeCatalog.getActiveVault()
      if (!activeVault || activeVault.vaultId !== manifest.vault.vaultId) {
        throw new BackupRestoreError(
          'catalog_corrupt',
          'Post-restore runtime verification failed: active vault identity mismatch'
        )
      }
      if (activeVault.normalizedVaultPath !== normalizePathForLookup(targetVaultDir)) {
        throw new BackupRestoreError(
          'catalog_corrupt',
          'Post-restore runtime verification failed: vault path rebinding mismatch'
        )
      }
      const copyCount = runtimeCatalog.getVaultCopiesForVault(manifest.vault.vaultId).length
      if (copyCount !== manifest.vault.copies.length) {
        throw new BackupRestoreError(
          'catalog_corrupt',
          `Post-restore vault_copies count mismatch: expected ${manifest.vault.copies.length}, got ${copyCount}`
        )
      }
    }
  } finally {
    runtimeCatalog.close()
  }

  const catalogSha256 = await hashFileSha256(publishedCatalogPath, options.signal)
  const restoredAtMs = Date.now()
  const resolvedBackupDateMs = options.backupDateMs ?? manifest.createdAtMs ?? null
  const resolvedSourceLabel = options.sourceLabel?.trim() || null

  // Phase E — Paired two-drive completion commit
  const completeMarker: BackupRestoreCompleteMarkerV1 = BackupRestoreCompleteMarkerV1Schema.parse({
    formatVersion: BACKUP_FORMAT_VERSION,
    schema: 'pv_restore_complete_v1',
    restoreJobId,
    repositoryId: repository.repositoryId,
    snapshotId: manifest.snapshotId,
    restoredProfilePath: targetProfileDir,
    restoredVaultPath: targetVaultDir,
    catalogSha256,
    verifiedFileCount,
    restoredAtMs,
    backupDateMs: resolvedBackupDateMs,
    sourceLabel: resolvedSourceLabel
  })
  const completeBytes = Buffer.from(JSON.stringify(completeMarker, null, 2), 'utf8')

  writeBufferSyncFsync(join(targetProfileDir, RESTORE_COMPLETE_FILE), completeBytes, 'wx')
  await options.hooks?.onAfterProfileCompleteMarker?.()
  checkCancelled(options.signal)

  if (targetVaultDir !== null) {
    writeBufferSyncFsync(join(targetVaultDir, RESTORE_COMPLETE_FILE), completeBytes, 'wx')
    const vaultInProgPath = join(targetVaultDir, RESTORE_IN_PROGRESS_FILE)
    if (existsSync(vaultInProgPath)) {
      unlinkSync(vaultInProgPath)
    }
    if (vaultTempDir !== null) {
      await safeRemoveContainedEntryAsync({
        parentDir: targetVaultDir,
        entryName: RESTORE_TEMP_DIR,
        jobId: restoreJobId
      })
    }
  }

  const profileInProgPath = join(targetProfileDir, RESTORE_IN_PROGRESS_FILE)
  if (existsSync(profileInProgPath)) {
    unlinkSync(profileInProgPath)
  }
  await safeRemoveContainedEntryAsync({
    parentDir: targetProfileDir,
    entryName: RESTORE_TEMP_DIR,
    jobId: restoreJobId
  })

  emitProgress('completed', 'Restore complete')

  return {
    restoreJobId,
    repositoryId: repository.repositoryId,
    snapshotId: manifest.snapshotId,
    restoredProfilePath: targetProfileDir,
    restoredVaultPath: targetVaultDir,
    catalogSha256,
    verifiedFileCount,
    restoredAtMs,
    backupDateMs: resolvedBackupDateMs,
    sourceLabel: resolvedSourceLabel
  }
}

export function inspectRestoredProfileStatus(
  targetProfileDir: string,
  targetVaultDir?: string | null
): RestoredProfileInspectionResult {
  const profileInProgPath = join(targetProfileDir, RESTORE_IN_PROGRESS_FILE)
  const profileCompletePath = join(targetProfileDir, RESTORE_COMPLETE_FILE)

  if (existsSync(profileInProgPath)) {
    let restoreJobId: string | undefined
    try {
      const parsed = BackupRestoreInProgressMarkerV1Schema.parse(
        JSON.parse(readFileSync(profileInProgPath, 'utf8'))
      )
      restoreJobId = parsed.restoreJobId
    } catch {
      // ignore parse failure, still interrupted
    }
    return {
      status: 'interrupted',
      reason: 'Profile .pv-restore-in-progress.json is present',
      restoreJobId
    }
  }

  if (targetVaultDir && existsSync(join(targetVaultDir, RESTORE_IN_PROGRESS_FILE))) {
    return {
      status: 'interrupted',
      reason: 'Vault .pv-restore-in-progress.json is present'
    }
  }

  if (!existsSync(profileCompletePath)) {
    return { status: 'not_restored' }
  }

  let completeMarker: BackupRestoreCompleteMarkerV1
  try {
    completeMarker = BackupRestoreCompleteMarkerV1Schema.parse(
      JSON.parse(readFileSync(profileCompletePath, 'utf8'))
    )
  } catch (err) {
    return {
      status: 'corrupt',
      reason: `Invalid profile .pv-restore-complete.json: ${(err as Error).message}`
    }
  }

  const vaultToCheck = targetVaultDir ?? completeMarker.restoredVaultPath
  if (vaultToCheck !== null) {
    if (existsSync(join(vaultToCheck, RESTORE_IN_PROGRESS_FILE))) {
      return {
        status: 'interrupted',
        reason: 'Paired vault .pv-restore-in-progress.json is still present',
        restoreJobId: completeMarker.restoreJobId,
        restoredVaultPath: vaultToCheck
      }
    }
    const vaultCompletePath = join(vaultToCheck, RESTORE_COMPLETE_FILE)
    if (!existsSync(vaultCompletePath)) {
      return {
        status: 'interrupted',
        reason: 'Paired vault .pv-restore-complete.json is missing',
        restoreJobId: completeMarker.restoreJobId,
        restoredVaultPath: vaultToCheck
      }
    }
    try {
      const vaultMarker = BackupRestoreCompleteMarkerV1Schema.parse(
        JSON.parse(readFileSync(vaultCompletePath, 'utf8'))
      )
      if (vaultMarker.restoreJobId !== completeMarker.restoreJobId) {
        return {
          status: 'corrupt',
          reason: 'Paired vault .pv-restore-complete.json restoreJobId mismatch'
        }
      }
    } catch (err) {
      return {
        status: 'corrupt',
        reason: `Invalid vault .pv-restore-complete.json: ${(err as Error).message}`
      }
    }
  }

  return {
    status: 'complete',
    restoreJobId: completeMarker.restoreJobId,
    restoredVaultPath: completeMarker.restoredVaultPath,
    backupDateMs: completeMarker.backupDateMs ?? null,
    sourceLabel: completeMarker.sourceLabel ?? null
  }
}

function tryReadInProgressMarker(dir: string): BackupRestoreInProgressMarkerV1 | null {
  const linkSegment = findSymlinkOrJunctionInChain(dir)
  if (linkSegment) {
    throw new BackupRestoreError(
      'restore_cleanup_refused',
      `Refusing restore cleanup: symbolic link or junction detected at "${linkSegment}"`
    )
  }
  const markerPath = join(dir, RESTORE_IN_PROGRESS_FILE)
  const st = lstatSync(markerPath, { throwIfNoEntry: false })
  if (!st) return null
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new BackupRestoreError(
      'restore_cleanup_refused',
      `Refusing restore cleanup: "${markerPath}" is not a regular file`
    )
  }
  try {
    return BackupRestoreInProgressMarkerV1Schema.parse(JSON.parse(readFileSync(markerPath, 'utf8')))
  } catch {
    throw new BackupRestoreError(
      'restore_cleanup_refused',
      'Cannot safely clean up the restore folder because its status metadata is damaged or unreadable. Existing files were left untouched.'
    )
  }
}

export function cleanupInterruptedRestoreTarget(options: CleanupInterruptedRestoreOptions): void {
  const profileMarker = tryReadInProgressMarker(options.targetProfileDir)
  const vaultMarker = options.targetVaultDir
    ? tryReadInProgressMarker(options.targetVaultDir)
    : null

  const activeMarker = profileMarker ?? vaultMarker
  if (!activeMarker) {
    throw new BackupRestoreError(
      'restore_cleanup_refused',
      'Refusing restore cleanup: no .pv-restore-in-progress.json marker found'
    )
  }

  if (profileMarker && vaultMarker && profileMarker.restoreJobId !== vaultMarker.restoreJobId) {
    throw new BackupRestoreError(
      'restore_cleanup_refused',
      'Refusing restore cleanup: profile and vault in-progress markers have mismatched restoreJobId'
    )
  }

  if (options.expectedRestoreJobId && activeMarker.restoreJobId !== options.expectedRestoreJobId) {
    throw new BackupRestoreError(
      'restore_cleanup_refused',
      `Refusing restore cleanup: expected restoreJobId "${options.expectedRestoreJobId}", found "${activeMarker.restoreJobId}"`
    )
  }

  if (!existsSync(options.targetProfileDir)) {
    throw new BackupRestoreError(
      'restore_cleanup_refused',
      `Refusing restore cleanup: profile target directory "${options.targetProfileDir}" does not exist`
    )
  }

  const canonicalProfileDir = realpathSync(options.targetProfileDir)
  const canonicalVaultDir =
    options.targetVaultDir !== null && existsSync(options.targetVaultDir)
      ? realpathSync(options.targetVaultDir)
      : options.targetVaultDir
        ? resolve(options.targetVaultDir)
        : null

  if (
    normalizePathForLookup(activeMarker.targetProfileDir) !==
      normalizePathForLookup(canonicalProfileDir) ||
    (canonicalVaultDir !== null &&
      (activeMarker.targetVaultDir === null ||
        normalizePathForLookup(activeMarker.targetVaultDir) !==
          normalizePathForLookup(canonicalVaultDir)))
  ) {
    throw new BackupRestoreError(
      'restore_cleanup_refused',
      'Refusing restore cleanup: marker target paths do not match cleanup target directories'
    )
  }

  // Verify any .pv-restore-complete.json being removed belongs to this same restoreJobId
  for (const dir of [canonicalProfileDir, canonicalVaultDir]) {
    if (!dir) continue
    const completePath = join(dir, RESTORE_COMPLETE_FILE)
    const completeStat = lstatSync(completePath, { throwIfNoEntry: false })
    if (completeStat) {
      if (completeStat.isSymbolicLink() || !completeStat.isFile()) {
        throw new BackupRestoreError(
          'restore_cleanup_refused',
          `Refusing restore cleanup: "${completePath}" is not a regular file`
        )
      }
      let parsed: ReturnType<typeof BackupRestoreCompleteMarkerV1Schema.safeParse>
      try {
        parsed = BackupRestoreCompleteMarkerV1Schema.safeParse(
          JSON.parse(readFileSync(completePath, 'utf8'))
        )
      } catch {
        throw new BackupRestoreError(
          'restore_cleanup_refused',
          'Cannot safely clean up the restore folder because its completion metadata is damaged or unreadable. Existing files were left untouched.'
        )
      }
      if (!parsed.success || parsed.data.restoreJobId !== activeMarker.restoreJobId) {
        throw new BackupRestoreError(
          'restore_cleanup_refused',
          `Refusing restore cleanup: .pv-restore-complete.json in "${dir}" does not match restoreJobId`
        )
      }
    }
  }

  // Scoped cleanup: remove ONLY restore-owned regular files/directories, refusing any symlink or junction
  const profileOwnedEntries = [
    RESTORE_TEMP_DIR,
    'vault-catalog.db',
    'vault-catalog.db-wal',
    'vault-catalog.db-shm',
    'vault-catalog.db-journal',
    'annotations',
    RESTORE_COMPLETE_FILE,
    RESTORE_IN_PROGRESS_FILE
  ]
  for (const rel of profileOwnedEntries) {
    const res = safeRemoveContainedEntry({
      parentDir: canonicalProfileDir,
      entryName: rel,
      jobId: activeMarker.restoreJobId
    })
    if (res.status === 'refused' || res.status === 'failed') {
      throw new BackupRestoreError('restore_cleanup_refused', res.diagnostic)
    }
  }

  if (canonicalVaultDir && existsSync(canonicalVaultDir)) {
    const vaultOwnedEntries = [
      RESTORE_TEMP_DIR,
      'vault.json',
      'files',
      RESTORE_COMPLETE_FILE,
      RESTORE_IN_PROGRESS_FILE
    ]
    for (const rel of vaultOwnedEntries) {
      const res = safeRemoveContainedEntry({
        parentDir: canonicalVaultDir,
        entryName: rel,
        jobId: activeMarker.restoreJobId
      })
      if (res.status === 'refused' || res.status === 'failed') {
        throw new BackupRestoreError('restore_cleanup_refused', res.diagnostic)
      }
    }
  }
}

export async function cleanupInterruptedRestoreTargetAsync(
  options: CleanupInterruptedRestoreOptions
): Promise<void> {
  const profileMarker = tryReadInProgressMarker(options.targetProfileDir)
  const vaultMarker = options.targetVaultDir
    ? tryReadInProgressMarker(options.targetVaultDir)
    : null

  const activeMarker = profileMarker ?? vaultMarker
  if (!activeMarker) {
    throw new BackupRestoreError(
      'restore_cleanup_refused',
      'Refusing restore cleanup: no .pv-restore-in-progress.json marker found'
    )
  }

  if (profileMarker && vaultMarker && profileMarker.restoreJobId !== vaultMarker.restoreJobId) {
    throw new BackupRestoreError(
      'restore_cleanup_refused',
      'Refusing restore cleanup: profile and vault in-progress markers have mismatched restoreJobId'
    )
  }

  if (options.expectedRestoreJobId && activeMarker.restoreJobId !== options.expectedRestoreJobId) {
    throw new BackupRestoreError(
      'restore_cleanup_refused',
      `Refusing restore cleanup: expected restoreJobId "${options.expectedRestoreJobId}", found "${activeMarker.restoreJobId}"`
    )
  }

  if (!existsSync(options.targetProfileDir)) {
    throw new BackupRestoreError(
      'restore_cleanup_refused',
      `Refusing restore cleanup: profile target directory "${options.targetProfileDir}" does not exist`
    )
  }

  const canonicalProfileDir = realpathSync(options.targetProfileDir)
  const canonicalVaultDir =
    options.targetVaultDir !== null && existsSync(options.targetVaultDir)
      ? realpathSync(options.targetVaultDir)
      : options.targetVaultDir
        ? resolve(options.targetVaultDir)
        : null

  if (
    normalizePathForLookup(activeMarker.targetProfileDir) !==
      normalizePathForLookup(canonicalProfileDir) ||
    (canonicalVaultDir !== null &&
      (activeMarker.targetVaultDir === null ||
        normalizePathForLookup(activeMarker.targetVaultDir) !==
          normalizePathForLookup(canonicalVaultDir)))
  ) {
    throw new BackupRestoreError(
      'restore_cleanup_refused',
      'Refusing restore cleanup: marker target paths do not match cleanup target directories'
    )
  }

  for (const dir of [canonicalProfileDir, canonicalVaultDir]) {
    if (!dir) continue
    const completePath = join(dir, RESTORE_COMPLETE_FILE)
    const completeStat = lstatSync(completePath, { throwIfNoEntry: false })
    if (completeStat) {
      if (completeStat.isSymbolicLink() || !completeStat.isFile()) {
        throw new BackupRestoreError(
          'restore_cleanup_refused',
          `Refusing restore cleanup: "${completePath}" is not a regular file`
        )
      }
      let parsed: ReturnType<typeof BackupRestoreCompleteMarkerV1Schema.safeParse>
      try {
        parsed = BackupRestoreCompleteMarkerV1Schema.safeParse(
          JSON.parse(await readFile(completePath, 'utf8'))
        )
      } catch {
        throw new BackupRestoreError(
          'restore_cleanup_refused',
          'Cannot safely clean up the restore folder because its completion metadata is damaged or unreadable. Existing files were left untouched.'
        )
      }
      if (!parsed.success || parsed.data.restoreJobId !== activeMarker.restoreJobId) {
        throw new BackupRestoreError(
          'restore_cleanup_refused',
          `Refusing restore cleanup: .pv-restore-complete.json in "${dir}" does not match restoreJobId`
        )
      }
    }
  }

  const profileOwnedEntries = [
    RESTORE_TEMP_DIR,
    'vault-catalog.db',
    'vault-catalog.db-wal',
    'vault-catalog.db-shm',
    'vault-catalog.db-journal',
    'annotations',
    RESTORE_COMPLETE_FILE,
    RESTORE_IN_PROGRESS_FILE
  ]
  for (const rel of profileOwnedEntries) {
    const res = await safeRemoveContainedEntryAsync({
      parentDir: canonicalProfileDir,
      entryName: rel,
      jobId: activeMarker.restoreJobId
    })
    if (res.status === 'refused' || res.status === 'failed') {
      throw new BackupRestoreError('restore_cleanup_refused', res.diagnostic)
    }
  }

  if (canonicalVaultDir && existsSync(canonicalVaultDir)) {
    const vaultOwnedEntries = [
      RESTORE_TEMP_DIR,
      'vault.json',
      'files',
      RESTORE_COMPLETE_FILE,
      RESTORE_IN_PROGRESS_FILE
    ]
    for (const rel of vaultOwnedEntries) {
      const res = await safeRemoveContainedEntryAsync({
        parentDir: canonicalVaultDir,
        entryName: rel,
        jobId: activeMarker.restoreJobId
      })
      if (res.status === 'refused' || res.status === 'failed') {
        throw new BackupRestoreError('restore_cleanup_refused', res.diagnostic)
      }
    }
  }
}

export function listRecoveryPoints(
  backupRepoDir: string,
  options?: { readonly expectedRepositoryId?: string }
): BackupListRecoveryPointsResponse {
  const validatedRepo = resolveValidatedLocalBackupRepoDir(backupRepoDir)
  const canonicalRepoDir = validatedRepo.canonicalDir
  if (!validatedRepo.exists) {
    return { backupRepoDir: canonicalRepoDir, repositoryId: null, recoveryPoints: [] }
  }

  let repositoryId: string | null = null
  let repoEncryptionMode: 'none' | 'aes-256-gcm-v1' = 'none'
  const repoPath = assertContainedBackupReadPath(
    canonicalRepoDir,
    [BACKUP_REPO_IDENTITY_FILE],
    'file',
    { allowMissing: true }
  )
  if (repoPath) {
    try {
      const parsedRepo = BackupRepositoryIdentityV1Schema.parse(
        JSON.parse(readFileSync(repoPath, 'utf8'))
      )
      repositoryId = parsedRepo.repositoryId
      repoEncryptionMode = parsedRepo.encryptionMode
    } catch {
      throw new BackupRestoreError(
        'repository_invalid',
        'Backup repository metadata (repository.json) is damaged or unreadable. Existing backup files were left untouched.'
      )
    }
  }

  if (
    options?.expectedRepositoryId &&
    repositoryId &&
    repositoryId !== options.expectedRepositoryId
  ) {
    throw new BackupRestoreError(
      'repository_mismatch',
      'This backup folder belongs to a different Personal Vault backup repository.'
    )
  }

  const snapshotsDir = assertContainedBackupReadPath(
    canonicalRepoDir,
    [BACKUP_SNAPSHOTS_DIR],
    'dir',
    { allowMissing: true }
  )
  if (!snapshotsDir) {
    if (options?.expectedRepositoryId && repositoryId === null) {
      throw new BackupRestoreError(
        'repository_mismatch',
        'This folder does not match the selected Personal Vault backup repository.'
      )
    }
    return { backupRepoDir: canonicalRepoDir, repositoryId, recoveryPoints: [] }
  }

  const entries = readdirSync(snapshotsDir, { withFileTypes: true }).filter(
    (d) => !d.isSymbolicLink() && d.isDirectory()
  )
  if (
    options?.expectedRepositoryId &&
    repositoryId === null &&
    entries.some((entry) => isValidBackupSnapshotId(entry.name))
  ) {
    throw new BackupRestoreError(
      'repository_mismatch',
      'This backup folder is missing repository identity matching the selected destination.'
    )
  }

  const summaries: BackupRecoveryPointSummary[] = []

  for (const entry of entries) {
    const snapshotId = entry.name
    if (!isValidBackupSnapshotId(snapshotId)) {
      continue
    }
    let containedSnapDir: string | null
    try {
      containedSnapDir = assertContainedBackupReadPath(
        canonicalRepoDir,
        [BACKUP_SNAPSHOTS_DIR, snapshotId],
        'dir',
        { allowMissing: true }
      )
    } catch (err) {
      if (err instanceof BackupContainmentError) {
        continue
      }
      throw err
    }
    if (!containedSnapDir) {
      continue
    }

    const inspection = inspectRecoveryPointStatus(canonicalRepoDir, snapshotId, {
      expectedRepositoryId: options?.expectedRepositoryId
    })
    let createdAtMs: number | null = null
    let vaultName: string | null = null
    let vaultCopyCount: number | null = null
    const snapshotEncryptionMode = inspection.completeMarker?.encryptionMode ?? repoEncryptionMode
    let manifestPath: string | null = null
    if (snapshotEncryptionMode === 'none') {
      try {
        manifestPath = assertContainedBackupReadPath(
          canonicalRepoDir,
          [BACKUP_SNAPSHOTS_DIR, snapshotId, BACKUP_SNAPSHOT_MANIFEST_FILE],
          'file',
          { allowMissing: true }
        )
      } catch {
        manifestPath = null
      }
    }
    if (snapshotEncryptionMode === 'none' && manifestPath) {
      try {
        const manifest = BackupSnapshotManifestV1Schema.parse(
          JSON.parse(readFileSync(manifestPath, 'utf8'))
        )
        createdAtMs = manifest.createdAtMs
        vaultName = manifest.vault?.vaultName ?? null
        vaultCopyCount = manifest.vault ? manifest.vault.copies.length : 0
      } catch {
        // Leave manifest fields null when unreadable/corrupt
      }
    }

    summaries.push({
      snapshotId,
      isComplete: inspection.isComplete,
      integrityStatus: inspection.integrityStatus,
      reasons: [...inspection.reasons],
      repositoryId: inspection.completeMarker?.repositoryId ?? repositoryId,
      createdAtMs,
      completedAtMs: inspection.completeMarker?.completedAtMs ?? null,
      verificationScope: inspection.completeMarker?.verificationScope ?? null,
      totalObjectCount: inspection.completeMarker?.totalObjectCount ?? null,
      totalLogicalBytes: inspection.completeMarker?.totalLogicalBytes ?? null,
      totalStoredBytes: inspection.completeMarker?.totalStoredBytes ?? null,
      vaultName,
      vaultCopyCount
    })
  }

  summaries.sort((a, b) => {
    const timeA = a.completedAtMs ?? a.createdAtMs ?? 0
    const timeB = b.completedAtMs ?? b.createdAtMs ?? 0
    if (timeB !== timeA) return timeB - timeA
    return b.snapshotId.localeCompare(a.snapshotId)
  })

  return {
    backupRepoDir: canonicalRepoDir,
    repositoryId,
    recoveryPoints: summaries
  }
}

export async function inspectRemoteRecoveryPointStatus(
  transport: BackupTransport,
  snapshotId: string,
  options?: {
    readonly manifest?: BackupSnapshotManifestV1
    readonly allowInProgressMarker?: boolean
    readonly expectedRepositoryId?: string
    readonly signal?: AbortSignal
  }
): Promise<RecoveryPointInspectionResult> {
  if (!isValidBackupSnapshotId(snapshotId)) {
    return {
      isComplete: false,
      integrityStatus: 'incomplete',
      checked: {
        completionMarker: false,
        manifestChecksum: false,
        objectPresenceAndSizes: false
      },
      reasons: ['snapshot_id_invalid'],
      completeMarker: null
    }
  }

  const reasons: RecoveryPointIncompleteReason[] = []
  let repoIdentity: BackupRepositoryIdentityV1 | null = null
  try {
    repoIdentity = await transport.readRepositoryIdentity()
    if (!repoIdentity) {
      reasons.push('repository_missing')
    } else if (
      options?.expectedRepositoryId &&
      repoIdentity.repositoryId !== options.expectedRepositoryId
    ) {
      reasons.push('repository_mismatch')
    }
  } catch {
    reasons.push('repository_invalid')
  }

  const inProgress = transport.hasSnapshotInProgress
    ? await transport.hasSnapshotInProgress(snapshotId, options?.signal)
    : false
  if (inProgress && !options?.allowInProgressMarker) {
    reasons.push('in_progress_marker_present')
  }

  let completeMarker: BackupSnapshotCompleteMarkerV1 | null = null
  let completionMarkerChecked = false
  try {
    completeMarker = transport.readSnapshotCompleteMarker
      ? await transport.readSnapshotCompleteMarker(snapshotId, options?.signal)
      : null
    if (!completeMarker) {
      reasons.push('completion_marker_missing')
    } else {
      completionMarkerChecked = true
      if (completeMarker.snapshotId !== snapshotId) {
        reasons.push('completion_marker_invalid')
      }
      if (
        repoIdentity &&
        (completeMarker.repositoryId !== repoIdentity.repositoryId ||
          completeMarker.encryptionMode !== repoIdentity.encryptionMode)
      ) {
        reasons.push('completion_marker_invalid')
      }
    }
  } catch {
    reasons.push('completion_marker_invalid')
  }

  const encryptionMode = repoIdentity?.encryptionMode ?? completeMarker?.encryptionMode ?? 'none'
  const manifestFileName =
    encryptionMode === 'aes-256-gcm-v1'
      ? BACKUP_SNAPSHOT_ENCRYPTED_MANIFEST_FILE
      : BACKUP_SNAPSHOT_MANIFEST_FILE
  const rawManifestBytes = await transport.readSnapshotManifest(
    snapshotId,
    options?.signal,
    manifestFileName
  )
  let manifest: BackupSnapshotManifestV1 | null = options?.manifest ?? null
  let manifestChecksumChecked = false
  if (!rawManifestBytes) {
    reasons.push('manifest_missing')
  } else {
    manifestChecksumChecked = completeMarker !== null
    try {
      const actualSha = sha256Hex(rawManifestBytes)
      if (
        completeMarker &&
        actualSha.toLowerCase() !== completeMarker.manifestSha256.toLowerCase()
      ) {
        reasons.push('manifest_hash_mismatch')
      }
      if (encryptionMode === 'none') {
        manifest = BackupSnapshotManifestV1Schema.parse(
          JSON.parse(rawManifestBytes.toString('utf8'))
        )
        if (manifest.snapshotId !== snapshotId) {
          reasons.push('manifest_invalid')
        }
      } else if (rawManifestBytes.length < 28) {
        reasons.push('manifest_invalid')
      }
    } catch {
      reasons.push('manifest_invalid')
    }
  }

  let objectsChecked = false
  if (manifest) {
    objectsChecked = true
    const seen = new Set<string>()
    const refs = [
      ...manifest.catalogFile.chunks,
      ...(manifest.annotations
        ? [
            ...manifest.annotations.ownerMarkerFile.chunks,
            ...manifest.annotations.journalFile.chunks
          ]
        : []),
      ...(manifest.vault
        ? [
            ...manifest.vault.identityFile.chunks,
            ...manifest.vault.copies.flatMap((c) => [
              ...c.payloadFile.chunks,
              ...c.manifestFile.chunks
            ])
          ]
        : [])
    ]
    for (const chunk of refs) {
      const lower = chunk.objectId.toLowerCase()
      if (seen.has(lower)) continue
      seen.add(lower)
      const st = await transport.statObject(lower)
      if (!st.exists) {
        if (!reasons.includes('missing_object')) reasons.push('missing_object')
      } else if (st.byteSize !== chunk.storedByteSize) {
        if (!reasons.includes('object_size_mismatch')) reasons.push('object_size_mismatch')
      }
    }
  }

  const isComplete = reasons.length === 0
  const integrityStatus: RecoveryPointIntegrityStatus = !isComplete
    ? 'incomplete'
    : objectsChecked
      ? 'structurally_complete'
      : 'sealed_unverified'

  return {
    isComplete,
    integrityStatus,
    checked: {
      completionMarker: completionMarkerChecked,
      manifestChecksum: manifestChecksumChecked,
      objectPresenceAndSizes: objectsChecked
    },
    reasons,
    completeMarker
  }
}

export async function listRemoteRecoveryPoints(
  transport: BackupTransport,
  repoLabel = 'google-drive://backup',
  options?: { readonly expectedRepositoryId?: string }
): Promise<BackupListRecoveryPointsResponse> {
  let repositoryId: string | null
  try {
    const repo = await transport.readRepositoryIdentity()
    repositoryId = repo?.repositoryId ?? null
  } catch (err) {
    if (err instanceof BackupContainmentError) {
      throw err
    }
    throw new BackupRestoreError(
      'repository_invalid',
      'Backup repository metadata (repository.json) is damaged or unreadable. Existing backup files were left untouched.'
    )
  }

  if (
    options?.expectedRepositoryId &&
    repositoryId &&
    repositoryId !== options.expectedRepositoryId
  ) {
    throw new BackupRestoreError(
      'repository_mismatch',
      'This backup location belongs to a different Personal Vault backup repository.'
    )
  }

  const snapshotIds = await transport.listSnapshotIds()
  if (options?.expectedRepositoryId && repositoryId === null && snapshotIds.length > 0) {
    throw new BackupRestoreError(
      'repository_mismatch',
      'This backup location does not match the selected Personal Vault backup repository.'
    )
  }
  const summaries: BackupRecoveryPointSummary[] = []
  for (const snapshotId of snapshotIds) {
    if (!isValidBackupSnapshotId(snapshotId)) continue
    const inspection = await inspectRemoteRecoveryPointStatus(transport, snapshotId, {
      expectedRepositoryId: options?.expectedRepositoryId
    })
    summaries.push({
      snapshotId,
      isComplete: inspection.isComplete,
      integrityStatus: inspection.integrityStatus,
      reasons: [...inspection.reasons],
      repositoryId: inspection.completeMarker?.repositoryId ?? repositoryId,
      createdAtMs: null,
      completedAtMs: inspection.completeMarker?.completedAtMs ?? null,
      verificationScope: inspection.completeMarker?.verificationScope ?? null,
      totalObjectCount: inspection.completeMarker?.totalObjectCount ?? null,
      totalLogicalBytes: inspection.completeMarker?.totalLogicalBytes ?? null,
      totalStoredBytes: inspection.completeMarker?.totalStoredBytes ?? null,
      vaultName: null,
      vaultCopyCount: null
    })
  }

  summaries.sort((a, b) => {
    const timeA = a.completedAtMs ?? a.createdAtMs ?? 0
    const timeB = b.completedAtMs ?? b.createdAtMs ?? 0
    if (timeB !== timeA) return timeB - timeA
    return b.snapshotId.localeCompare(a.snapshotId)
  })

  return {
    backupRepoDir: repoLabel,
    repositoryId,
    recoveryPoints: summaries
  }
}

async function loadAndValidateRemoteRecoveryPointMetadata(
  transport: BackupTransport,
  snapshotId: string,
  options?: {
    readonly expectedRepositoryId?: string
    readonly codec?: BackupObjectCodec
    readonly recoverySecret?: string
    readonly allowInProgressMarker?: boolean
    readonly signal?: AbortSignal
  }
): Promise<LoadedRecoveryPoint> {
  if (!isValidBackupSnapshotId(snapshotId)) {
    throw new BackupRestoreError(
      'snapshot_id_invalid',
      'Snapshot identifier is invalid and cannot be accessed safely'
    )
  }

  let repository: BackupRepositoryIdentityV1 | null
  try {
    repository = await transport.readRepositoryIdentity(options?.signal)
  } catch (err) {
    if (err instanceof BackupContainmentError || err instanceof BackupRestoreError) {
      throw err
    }
    if (err instanceof BackupSnapshotError && /unsupported.*formatversion/i.test(err.message)) {
      throw new BackupRestoreError('unsupported_format_version', err.message)
    }
    if (err instanceof BackupSnapshotError && err.code === 'destination_rate_limited') {
      throw new BackupRestoreError('rate_limited', err.message)
    }
    if (err instanceof BackupSnapshotError && err.code === 'destination_unavailable') {
      throw new BackupRestoreError('source_unavailable', err.message)
    }
    if (err instanceof BackupSnapshotError && err.code === 'backup_cancelled') {
      throw new BackupRestoreError('restore_cancelled', err.message)
    }
    if (err instanceof BackupSnapshotError && err.code === 'destination_access_denied') {
      throw err
    }
    throw new BackupRestoreError(
      'repository_invalid',
      'Backup repository metadata (repository.json) is damaged or unreadable. Existing backup files were left untouched.'
    )
  }
  if (!repository) {
    throw new BackupRestoreError('repository_missing', 'Remote repository.json missing')
  }
  if (options?.expectedRepositoryId && repository.repositoryId !== options.expectedRepositoryId) {
    throw new BackupRestoreError(
      'repository_mismatch',
      'This backup location belongs to a different Personal Vault backup repository.'
    )
  }

  let codec: BackupObjectCodec
  if (repository.encryptionMode === 'aes-256-gcm-v1') {
    if (options?.codec) {
      if (
        !(options.codec instanceof Aes256GcmObjectCodec) ||
        !options.codec.matchesRepositoryEncryption(repository.repositoryId, repository.encryption)
      ) {
        throw new BackupRestoreError(
          'wrong_recovery_secret',
          `Provided codec is not bound to repository "${repository.repositoryId}"`
        )
      }
      codec = options.codec
    } else {
      codec = await Aes256GcmObjectCodec.unlockFromRepository({
        repositoryId: repository.repositoryId,
        encryption: repository.encryption,
        recoverySecret: options?.recoverySecret,
        errorDomain: 'restore'
      })
    }
  } else {
    codec = options?.codec ?? new PlaintextObjectCodec()
  }

  const inProgress = transport.hasSnapshotInProgress
    ? await transport.hasSnapshotInProgress(snapshotId, options?.signal)
    : false
  if (inProgress && !options?.allowInProgressMarker) {
    throw new BackupRestoreError(
      'recovery_point_incomplete',
      `Remote recovery point "${snapshotId}" is incomplete (.pv-snapshot-in-progress.json present)`
    )
  }

  let completeMarker: BackupSnapshotCompleteMarkerV1 | null = null
  if (transport.readSnapshotCompleteMarker) {
    try {
      completeMarker = await transport.readSnapshotCompleteMarker(snapshotId, options?.signal)
    } catch (err) {
      if (err instanceof BackupContainmentError || err instanceof BackupRestoreError) {
        throw err
      }
      if (err instanceof BackupSnapshotError) {
        if (err.code === 'backup_cancelled') {
          throw new BackupRestoreError('restore_cancelled', err.message)
        }
        if (err.code === 'destination_rate_limited') {
          throw new BackupRestoreError('rate_limited', err.message)
        }
        if (err.code === 'destination_unavailable') {
          throw new BackupRestoreError('source_unavailable', err.message)
        }
        if (err.code === 'destination_access_denied') {
          throw err
        }
      }
      throw new BackupRestoreError(
        'recovery_point_incomplete',
        `Remote recovery point "${snapshotId}" has damaged completion metadata.`
      )
    }
  }
  if (!completeMarker) {
    throw new BackupRestoreError(
      'recovery_point_incomplete',
      `Remote recovery point "${snapshotId}" is incomplete (complete.json missing)`
    )
  }
  if (
    completeMarker.snapshotId !== snapshotId ||
    completeMarker.repositoryId !== repository.repositoryId ||
    completeMarker.encryptionMode !== repository.encryptionMode
  ) {
    throw new BackupRestoreError(
      'recovery_point_incomplete',
      `Remote complete.json identity mismatch for "${snapshotId}"`
    )
  }

  const manifestFileName =
    repository.encryptionMode === 'aes-256-gcm-v1'
      ? BACKUP_SNAPSHOT_ENCRYPTED_MANIFEST_FILE
      : BACKUP_SNAPSHOT_MANIFEST_FILE
  const storedManifestBytes = await transport.readSnapshotManifest(
    snapshotId,
    options?.signal,
    manifestFileName
  )
  if (!storedManifestBytes) {
    throw new BackupRestoreError(
      'manifest_missing',
      `Remote ${manifestFileName} missing for recovery point "${snapshotId}"`
    )
  }
  if (
    sha256Hex(storedManifestBytes).toLowerCase() !== completeMarker.manifestSha256.toLowerCase()
  ) {
    throw new BackupRestoreError(
      'manifest_hash_mismatch',
      `Remote ${manifestFileName} SHA-256 mismatch for "${snapshotId}"`
    )
  }

  let plaintextManifestBytes: Buffer
  try {
    plaintextManifestBytes = await codec.decodeManifest(storedManifestBytes, snapshotId)
  } catch (err) {
    throw new BackupRestoreError(
      'manifest_invalid',
      `Failed to decrypt remote ${manifestFileName} for "${snapshotId}": ${(err as Error).message}`
    )
  }

  let manifest: BackupSnapshotManifestV1
  try {
    manifest = BackupSnapshotManifestV1Schema.parse(
      JSON.parse(plaintextManifestBytes.toString('utf8'))
    )
  } catch {
    throw new BackupRestoreError(
      'manifest_invalid',
      `Remote ${manifestFileName} for recovery point "${snapshotId}" is damaged or unreadable.`
    )
  }
  if (manifest.snapshotId !== snapshotId || manifest.repositoryId !== repository.repositoryId) {
    throw new BackupRestoreError(
      'manifest_invalid',
      `Remote ${manifestFileName} identity mismatch for "${snapshotId}"`
    )
  }
  if (manifest.schemaVersion > CURRENT_SCHEMA_VERSION) {
    throw new BackupRestoreError(
      'unsupported_schema_version',
      `Snapshot schemaVersion ${manifest.schemaVersion} exceeds supported version ${CURRENT_SCHEMA_VERSION}`
    )
  }

  const status = await inspectRemoteRecoveryPointStatus(transport, snapshotId, {
    manifest,
    allowInProgressMarker: options?.allowInProgressMarker,
    signal: options?.signal
  })
  if (
    !status.isComplete ||
    status.integrityStatus !== 'structurally_complete' ||
    !status.checked.completionMarker ||
    !status.checked.manifestChecksum ||
    !status.checked.objectPresenceAndSizes
  ) {
    throw new BackupRestoreError(
      'recovery_point_incomplete',
      `Remote recovery point "${snapshotId}" failed structural preflight check: ${status.reasons.join(', ')}`
    )
  }

  return { repository, completeMarker, manifest, codec }
}

export async function verifyRemoteRecoveryPointWithManifest(
  options: VerifyRemoteRecoveryPointOptions
): Promise<VerifiedRecoveryPointWithManifest> {
  options.onProgress?.({
    snapshotId: options.snapshotId,
    phase: 'reading_index',
    statusText: 'Reading backup index…',
    unit: 'unknown',
    completedCount: 0,
    totalCount: null,
    verifiedBytes: 0,
    totalBytes: null
  })
  const loaded = await loadAndValidateRemoteRecoveryPointMetadata(
    options.transport,
    options.snapshotId,
    {
      expectedRepositoryId: options.expectedRepositoryId,
      codec: options.codec,
      recoverySecret: options.recoverySecret,
      allowInProgressMarker: options.allowInProgressMarker,
      signal: options.signal
    }
  )
  const verification = await verifyRecoveryPointFromLoaded(
    createTransportReadSource(options.transport),
    loaded,
    options.signal,
    options.onProgress
  )
  return {
    verification,
    repository: loaded.repository,
    completeMarker: loaded.completeMarker,
    manifest: loaded.manifest
  }
}

export async function verifyRemoteRecoveryPoint(
  options: VerifyRemoteRecoveryPointOptions
): Promise<VerifyRecoveryPointResult> {
  const verified = await verifyRemoteRecoveryPointWithManifest(options)
  return verified.verification
}

export async function restoreRemoteRecoveryPointToIsolatedProfile(
  options: RestoreRemoteRecoveryPointOptions
): Promise<RestoreRecoveryPointResult> {
  checkCancelled(options.signal)

  if (!isValidBackupSnapshotId(options.snapshotId)) {
    throw new BackupRestoreError(
      'snapshot_id_invalid',
      'Snapshot identifier is invalid and cannot be accessed safely'
    )
  }

  const validatedPaths = validateRestoreTargetPaths({
    targetProfileDir: options.targetProfileDir,
    targetVaultDir: options.targetVaultDir,
    backupRepoDir: join(tmpdir(), 'pv-remote-drive-placeholder'),
    activeUserDataDir: options.activeUserDataDir,
    activeSourceRoots: options.activeSourceRoots ?? [],
    activeVaultRoots: options.activeVaultRoots ?? []
  })

  const releaseLocks = await acquireSortedRestoreLocks(
    validatedPaths.targetProfileDir,
    validatedPaths.targetVaultDir
  )
  try {
    const loaded = await loadAndValidateRemoteRecoveryPointMetadata(
      options.transport,
      options.snapshotId,
      {
        expectedRepositoryId: options.expectedRepositoryId,
        codec: options.codec,
        recoverySecret: options.recoverySecret,
        signal: options.signal
      }
    )

    return await restoreRecoveryPointFromLoaded(
      createTransportReadSource(options.transport),
      loaded,
      validatedPaths.targetProfileDir,
      validatedPaths.targetVaultDir,
      options
    )
  } finally {
    await releaseLocks()
  }
}

const WRONG_KEY_USER_MESSAGE =
  'That key doesn’t match this backup. Check for typos and try again. Your current library is unchanged.'

function classifyCheckKeyError(err: unknown): {
  readonly reasonCode: BackupCheckRecoveryKeyReasonCode
  readonly message: string
  readonly diagnosticDetail: string
} {
  const detail = err instanceof Error ? err.message : String(err)
  if (err instanceof BackupRestoreError) {
    if (err.code === 'wrong_recovery_secret') {
      return {
        reasonCode: 'wrong_key',
        message: WRONG_KEY_USER_MESSAGE,
        diagnosticDetail: detail
      }
    }
    if (err.code === 'repository_missing') {
      return {
        reasonCode: 'storage_unavailable',
        message:
          'Personal Vault could not find this backup location right now. Check that the folder or drive is connected and try again.',
        diagnosticDetail: detail
      }
    }
    if (
      err.code === 'recovery_point_incomplete' ||
      err.code === 'manifest_missing' ||
      err.code === 'manifest_hash_mismatch' ||
      err.code === 'manifest_invalid' ||
      err.code === 'repository_invalid' ||
      err.code === 'repository_mismatch' ||
      err.code === 'unsupported_format_version' ||
      err.code === 'unsupported_schema_version'
    ) {
      return {
        reasonCode: 'backup_damaged',
        message:
          'This backup appears incomplete or damaged, so Personal Vault could not check your key against it.',
        diagnosticDetail: detail
      }
    }
  }
  if (err instanceof BackupSnapshotError) {
    if (err.code === 'wrong_recovery_secret' || err.code === 'recovery_secret_required') {
      return {
        reasonCode: 'wrong_key',
        message: WRONG_KEY_USER_MESSAGE,
        diagnosticDetail: detail
      }
    }
    if (err.code === 'destination_rate_limited') {
      return {
        reasonCode: 'storage_unavailable',
        message: 'Google Drive is temporarily limiting requests. Wait a moment and try again.',
        diagnosticDetail: detail
      }
    }
    if (err.code === 'destination_access_denied' || err.code === 'destination_unavailable') {
      return {
        reasonCode: 'storage_unavailable',
        message:
          'Could not reach this backup location right now. Check your connection or sign in again, then try again.',
        diagnosticDetail: detail
      }
    }
    if (err.code === 'destination_corrupt') {
      return {
        reasonCode: 'backup_damaged',
        message:
          'This backup appears incomplete or damaged, so Personal Vault could not check your key against it.',
        diagnosticDetail: detail
      }
    }
  }
  if (
    /ENOENT|ENOTDIR|EACCES|EPERM|ETIMEDOUT|ECONNRESET|ENOTFOUND|network|offline|not connected|rate.?limit|429|permission|sign in/i.test(
      detail
    )
  ) {
    return {
      reasonCode: 'storage_unavailable',
      message:
        'Could not reach this backup location right now. Check that the drive or connection is available, then try again.',
      diagnosticDetail: detail
    }
  }
  return {
    reasonCode: 'unknown',
    message: 'Personal Vault could not check your recovery key right now. Please try again.',
    diagnosticDetail: detail
  }
}

interface RecoveryKeyMetadataReader {
  readRepository(): Promise<BackupRepositoryIdentityV1>
  hasInProgressMarker(snapshotId: string): Promise<boolean>
  readCompleteMarker(snapshotId: string): Promise<BackupSnapshotCompleteMarkerV1>
  readManifestBytes(snapshotId: string, manifestFileName: string): Promise<Buffer>
}

async function checkRecoveryPointKeyWithReader(
  reader: RecoveryKeyMetadataReader,
  snapshotId: string,
  options?: {
    readonly expectedRepositoryId?: string
    readonly codec?: BackupObjectCodec
    readonly recoverySecret?: string
  }
): Promise<BackupCheckRecoveryKeyResponse> {
  if (!isValidBackupSnapshotId(snapshotId)) {
    return {
      valid: false,
      encryptionMode: null,
      vaultName: null,
      vaultCopyCount: null,
      reasonCode: 'backup_damaged',
      message: 'This backup identifier is invalid and cannot be read safely.',
      diagnosticDetail: 'snapshot_id_invalid'
    }
  }

  let detectedEncryptionMode: BackupRepositoryIdentityV1['encryptionMode'] | null = null
  try {
    const repository = await reader.readRepository()
    detectedEncryptionMode = repository.encryptionMode

    if (options?.expectedRepositoryId && repository.repositoryId !== options.expectedRepositoryId) {
      throw new BackupRestoreError(
        'repository_mismatch',
        `Backup repository "${repository.repositoryId}" does not match expected "${options.expectedRepositoryId}"`
      )
    }

    if (repository.encryptionMode !== 'none' && repository.encryptionMode !== 'aes-256-gcm-v1') {
      throw new BackupRestoreError(
        'unsupported_format_version',
        `Unsupported encryptionMode "${repository.encryptionMode}"`
      )
    }

    if (await reader.hasInProgressMarker(snapshotId)) {
      throw new BackupRestoreError(
        'recovery_point_incomplete',
        `Recovery point "${snapshotId}" is incomplete (.pv-snapshot-in-progress.json present)`
      )
    }

    const completeMarker = await reader.readCompleteMarker(snapshotId)
    if (
      completeMarker.snapshotId !== snapshotId ||
      completeMarker.repositoryId !== repository.repositoryId ||
      completeMarker.encryptionMode !== repository.encryptionMode
    ) {
      throw new BackupRestoreError(
        'recovery_point_incomplete',
        `complete.json identity mismatch for "${snapshotId}"`
      )
    }

    const manifestFileName =
      repository.encryptionMode === 'aes-256-gcm-v1'
        ? BACKUP_SNAPSHOT_ENCRYPTED_MANIFEST_FILE
        : BACKUP_SNAPSHOT_MANIFEST_FILE
    const storedManifestBytes = await reader.readManifestBytes(snapshotId, manifestFileName)
    if (
      sha256Hex(storedManifestBytes).toLowerCase() !== completeMarker.manifestSha256.toLowerCase()
    ) {
      throw new BackupRestoreError(
        'manifest_hash_mismatch',
        `${manifestFileName} SHA-256 mismatch for "${snapshotId}"`
      )
    }

    let codec: BackupObjectCodec
    if (repository.encryptionMode === 'aes-256-gcm-v1') {
      if (options?.codec) {
        if (
          !(options.codec instanceof Aes256GcmObjectCodec) ||
          !options.codec.matchesRepositoryEncryption(repository.repositoryId, repository.encryption)
        ) {
          throw new BackupRestoreError(
            'wrong_recovery_secret',
            `Provided codec is not bound to repository "${repository.repositoryId}"`
          )
        }
        codec = options.codec
      } else {
        codec = await Aes256GcmObjectCodec.unlockFromRepository({
          repositoryId: repository.repositoryId,
          encryption: repository.encryption,
          recoverySecret: options?.recoverySecret,
          errorDomain: 'restore'
        })
      }
    } else {
      codec = options?.codec ?? new PlaintextObjectCodec()
    }

    let plaintextManifestBytes: Buffer
    try {
      plaintextManifestBytes = await codec.decodeManifest(storedManifestBytes, snapshotId)
    } catch (err) {
      throw new BackupRestoreError(
        'manifest_invalid',
        `Failed to decode ${manifestFileName} for "${snapshotId}": ${(err as Error).message}`
      )
    }

    let manifest: BackupSnapshotManifestV1
    try {
      manifest = BackupSnapshotManifestV1Schema.parse(
        JSON.parse(plaintextManifestBytes.toString('utf8'))
      )
    } catch (err) {
      throw new BackupRestoreError(
        'manifest_invalid',
        `Invalid ${manifestFileName} for "${snapshotId}": ${(err as Error).message}`
      )
    }

    if (manifest.snapshotId !== snapshotId || manifest.repositoryId !== repository.repositoryId) {
      throw new BackupRestoreError(
        'manifest_invalid',
        `${manifestFileName} identity mismatch for "${snapshotId}"`
      )
    }
    if (manifest.schemaVersion > CURRENT_SCHEMA_VERSION) {
      throw new BackupRestoreError(
        'unsupported_schema_version',
        `Snapshot schemaVersion ${manifest.schemaVersion} exceeds supported version ${CURRENT_SCHEMA_VERSION}`
      )
    }

    return {
      valid: true,
      encryptionMode: repository.encryptionMode,
      vaultName: manifest.vault?.vaultName ?? null,
      vaultCopyCount: manifest.vault ? manifest.vault.copies.length : 0,
      reasonCode: 'ok',
      message: null,
      diagnosticDetail: null
    }
  } catch (err) {
    const classified = classifyCheckKeyError(err)
    return {
      valid: false,
      encryptionMode: detectedEncryptionMode,
      vaultName: null,
      vaultCopyCount: null,
      reasonCode: classified.reasonCode,
      message: classified.message,
      diagnosticDetail: classified.diagnosticDetail
    }
  }
}

export async function checkLocalRecoveryPointKey(options: {
  readonly backupRepoDir: string
  readonly snapshotId: string
  readonly expectedRepositoryId?: string
  readonly recoverySecret?: string
  readonly codec?: BackupObjectCodec
}): Promise<BackupCheckRecoveryKeyResponse> {
  if (!isValidBackupSnapshotId(options.snapshotId)) {
    return {
      valid: false,
      encryptionMode: null,
      vaultName: null,
      vaultCopyCount: null,
      reasonCode: 'backup_damaged',
      message: 'This backup identifier is invalid and cannot be read safely.',
      diagnosticDetail: 'snapshot_id_invalid'
    }
  }

  let validatedRepoDir: string
  try {
    const validated = resolveValidatedLocalBackupRepoDir(options.backupRepoDir)
    if (!validated.exists) {
      throw new BackupRestoreError(
        'repository_missing',
        `Backup repository directory missing at "${options.backupRepoDir}"`
      )
    }
    validatedRepoDir = validated.canonicalDir
  } catch (err) {
    const classified = classifyCheckKeyError(err)
    return {
      valid: false,
      encryptionMode: null,
      vaultName: null,
      vaultCopyCount: null,
      reasonCode: classified.reasonCode,
      message: classified.message,
      diagnosticDetail: classified.diagnosticDetail
    }
  }

  const reader: RecoveryKeyMetadataReader = {
    async readRepository(): Promise<BackupRepositoryIdentityV1> {
      const repoPath = assertContainedBackupReadPath(
        validatedRepoDir,
        [BACKUP_REPO_IDENTITY_FILE],
        'file',
        { allowMissing: true }
      )
      if (!repoPath || !existsSync(repoPath)) {
        throw new BackupRestoreError(
          'repository_missing',
          `Backup repository identity missing at "${join(validatedRepoDir, BACKUP_REPO_IDENTITY_FILE)}"`
        )
      }
      let rawRepo: unknown
      try {
        rawRepo = JSON.parse(readFileSync(repoPath, 'utf8'))
      } catch (err) {
        throw new BackupRestoreError(
          'repository_invalid',
          `Backup repository identity unreadable: ${(err as Error).message}`
        )
      }
      if (
        typeof rawRepo === 'object' &&
        rawRepo !== null &&
        'formatVersion' in rawRepo &&
        (rawRepo as { formatVersion?: unknown }).formatVersion !== BACKUP_FORMAT_VERSION
      ) {
        throw new BackupRestoreError(
          'unsupported_format_version',
          `Unsupported backup repository formatVersion: ${String((rawRepo as { formatVersion?: unknown }).formatVersion)}`
        )
      }
      const parsed = BackupRepositoryIdentityV1Schema.safeParse(rawRepo)
      if (!parsed.success) {
        throw new BackupRestoreError(
          'repository_invalid',
          `Invalid repository.json: ${parsed.error.message}`
        )
      }
      return parsed.data
    },
    async hasInProgressMarker(snapshotId: string): Promise<boolean> {
      const snapDir = assertContainedBackupReadPath(
        validatedRepoDir,
        [BACKUP_SNAPSHOTS_DIR, snapshotId],
        'dir',
        { allowMissing: true }
      )
      if (!snapDir || !existsSync(snapDir)) {
        throw new BackupRestoreError(
          'recovery_point_incomplete',
          `Recovery point directory "${snapshotId}" does not exist`
        )
      }
      const inProgPath = assertContainedBackupReadPath(
        validatedRepoDir,
        [BACKUP_SNAPSHOTS_DIR, snapshotId, BACKUP_SNAPSHOT_IN_PROGRESS_FILE],
        'file',
        { allowMissing: true }
      )
      return Boolean(inProgPath && existsSync(inProgPath))
    },
    async readCompleteMarker(snapshotId: string): Promise<BackupSnapshotCompleteMarkerV1> {
      const completePath = assertContainedBackupReadPath(
        validatedRepoDir,
        [BACKUP_SNAPSHOTS_DIR, snapshotId, BACKUP_SNAPSHOT_COMPLETE_FILE],
        'file',
        { allowMissing: true }
      )
      if (!completePath || !existsSync(completePath)) {
        throw new BackupRestoreError(
          'recovery_point_incomplete',
          `Recovery point "${snapshotId}" is incomplete (complete.json missing)`
        )
      }
      try {
        return BackupSnapshotCompleteMarkerV1Schema.parse(
          JSON.parse(readFileSync(completePath, 'utf8'))
        )
      } catch (err) {
        throw new BackupRestoreError(
          'recovery_point_incomplete',
          `Invalid complete.json for "${snapshotId}": ${(err as Error).message}`
        )
      }
    },
    async readManifestBytes(snapshotId: string, manifestFileName: string): Promise<Buffer> {
      const manifestPath = assertContainedBackupReadPath(
        validatedRepoDir,
        [BACKUP_SNAPSHOTS_DIR, snapshotId, manifestFileName],
        'file',
        { allowMissing: true }
      )
      if (!manifestPath || !existsSync(manifestPath)) {
        throw new BackupRestoreError(
          'manifest_missing',
          `${manifestFileName} missing for recovery point "${snapshotId}"`
        )
      }
      return readFileSync(manifestPath)
    }
  }
  return checkRecoveryPointKeyWithReader(reader, options.snapshotId, {
    expectedRepositoryId: options.expectedRepositoryId,
    codec: options.codec,
    recoverySecret: options.recoverySecret
  })
}

export async function checkRemoteRecoveryPointKey(options: {
  readonly transport: BackupTransport
  readonly snapshotId: string
  readonly expectedRepositoryId?: string
  readonly recoverySecret?: string
  readonly codec?: BackupObjectCodec
  readonly signal?: AbortSignal
}): Promise<BackupCheckRecoveryKeyResponse> {
  const reader: RecoveryKeyMetadataReader = {
    async readRepository(): Promise<BackupRepositoryIdentityV1> {
      const repository = await options.transport.readRepositoryIdentity()
      if (!repository) {
        throw new BackupRestoreError('repository_missing', 'Remote repository.json missing')
      }
      return repository
    },
    async hasInProgressMarker(snapshotId: string): Promise<boolean> {
      return options.transport.hasSnapshotInProgress
        ? await options.transport.hasSnapshotInProgress(snapshotId, options.signal)
        : false
    },
    async readCompleteMarker(snapshotId: string): Promise<BackupSnapshotCompleteMarkerV1> {
      const marker = options.transport.readSnapshotCompleteMarker
        ? await options.transport.readSnapshotCompleteMarker(snapshotId, options.signal)
        : null
      if (!marker) {
        throw new BackupRestoreError(
          'recovery_point_incomplete',
          `Remote recovery point "${snapshotId}" is incomplete (complete.json missing)`
        )
      }
      return marker
    },
    async readManifestBytes(snapshotId: string, manifestFileName: string): Promise<Buffer> {
      const bytes = await options.transport.readSnapshotManifest(
        snapshotId,
        options.signal,
        manifestFileName
      )
      if (!bytes) {
        throw new BackupRestoreError(
          'manifest_missing',
          `Remote ${manifestFileName} missing for recovery point "${snapshotId}"`
        )
      }
      return bytes
    }
  }
  return checkRecoveryPointKeyWithReader(reader, options.snapshotId, {
    expectedRepositoryId: options.expectedRepositoryId,
    codec: options.codec,
    recoverySecret: options.recoverySecret
  })
}
