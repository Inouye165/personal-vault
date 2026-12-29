/**
 * Personal Vault — Stage 8B Sub-slice 1A-2: Verified Local Backup Engine
 *
 * Reuses `captureConsistentBackupSnapshot` (1A-1) and publishes 4 MiB
 * content-addressed chunks, self-contained `snapshot.json`, and `complete.json`
 * via `BackupObjectCodec` and `BackupTransport` with read-back verification.
 */

import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { open, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  BACKUP_CHUNK_SIZE_BYTES,
  BACKUP_FORMAT_VERSION,
  BackupRepositoryIdentityV1Schema,
  BackupSnapshotCompleteMarkerV1Schema,
  BackupSnapshotManifestV1Schema,
  BackupStagingManifestV1Schema,
  EMPTY_SHA256_HEX,
  isValidBackupSnapshotId,
  type BackupChunkRef,
  type BackupEncryptionKdfParams,
  type BackupEncryptionMode,
  type BackupFileEntry,
  type BackupRepositoryIdentityV1,
  type BackupSnapshotCompleteMarkerV1,
  type BackupSnapshotInProgressMarkerV1,
  type BackupSnapshotManifestV1,
  type BackupStagingManifestV1,
  type BackupVerificationScope
} from '../../../shared/validation/backup-schemas'
import { Aes256GcmObjectCodec, PlaintextObjectCodec, type BackupObjectCodec } from './codec'
import type { BackupCaptureGuard } from './capture-guard'
import {
  assertContainedBackupReadPath,
  createValidatedLocalBackupReadContext,
  resolveValidatedLocalBackupRepoDir,
  validateBackupDestinationPath,
  validateBackupStagingDir
} from './containment'
import { BackupContainmentError, BackupRestoreError, BackupSnapshotError } from './errors'
import { safeCleanupJobStagingDir } from './staging-cleanup'
import { TransferRateLimiter } from './rate-limiter'
import {
  captureConsistentBackupSnapshot,
  type CaptureConsistentBackupSnapshotResult
} from './snapshot-capture'
import {
  BACKUP_OBJECTS_DIR,
  BACKUP_REPO_IDENTITY_FILE,
  BACKUP_SNAPSHOT_COMPLETE_FILE,
  BACKUP_SNAPSHOT_ENCRYPTED_MANIFEST_FILE,
  BACKUP_SNAPSHOT_IN_PROGRESS_FILE,
  BACKUP_SNAPSHOT_MANIFEST_FILE,
  BACKUP_SNAPSHOTS_DIR,
  LocalFsTransport,
  type BackupTransport,
  type LocalBackupTestHooks,
  type LocalFsTransportFsOps
} from './transport'

export interface RunLocalBackupOptions {
  readonly jobId: string
  readonly snapshotId: string
  readonly backupRepoDir: string
  readonly catalogPath: string
  readonly annotationsDir: string
  readonly userDataDir: string
  readonly sourceRoots: readonly string[]
  readonly vaultRoots: readonly string[]
  readonly appVersion: string
  readonly expectedRepositoryId?: string | null
  readonly verifyAllChunks?: boolean
  readonly rateLimiter?: TransferRateLimiter
  readonly codec?: BackupObjectCodec
  readonly encryptionMode?: BackupEncryptionMode
  readonly recoverySecret?: string
  readonly kdfParams?: BackupEncryptionKdfParams
  readonly signal?: AbortSignal
  readonly workerScriptPath?: string
  readonly appPath?: string | null
  readonly isPackaged?: boolean
  readonly fsOps?: LocalFsTransportFsOps
  readonly captureGuard?: BackupCaptureGuard
  readonly onRepositoryResolved?: (repositoryId: string) => void
  readonly onPlanReady?: (plan: {
    readonly totalObjectCount: number
    readonly totalLogicalBytes: number
  }) => void
  readonly onChunkVerified?: (chunk: BackupChunkRef, action: 'written' | 'reused') => void
  readonly onCleanupDiagnostic?: (result: import('./staging-cleanup').StagingCleanupResult) => void
}

export interface RunBackupWithTransportOptions extends Omit<
  RunLocalBackupOptions,
  'backupRepoDir'
> {
  readonly transport: BackupTransport
}

export interface RunLocalBackupResult {
  readonly repositoryId: string
  readonly snapshotId: string
  readonly verificationScope: BackupVerificationScope
  readonly writtenChunkCount: number
  readonly reusedChunkCount: number
  readonly totalObjectCount: number
  readonly totalLogicalBytes: number
  readonly totalStoredBytes: number
  readonly manifestSha256: string
}

export type RecoveryPointIncompleteReason =
  | 'snapshot_id_invalid'
  | 'containment_violation'
  | 'repository_missing'
  | 'repository_invalid'
  | 'repository_mismatch'
  | 'snapshot_dir_missing'
  | 'in_progress_marker_present'
  | 'completion_marker_missing'
  | 'completion_marker_invalid'
  | 'manifest_missing'
  | 'manifest_invalid'
  | 'manifest_hash_mismatch'
  | 'missing_object'
  | 'object_size_mismatch'

export type RecoveryPointIntegrityStatus =
  'structurally_complete' | 'sealed_unverified' | 'incomplete'

export interface RecoveryPointCheckedStages {
  readonly completionMarker: boolean
  readonly manifestChecksum: boolean
  readonly objectPresenceAndSizes: boolean
}

export interface RecoveryPointInspectionResult {
  readonly isComplete: boolean
  readonly integrityStatus: RecoveryPointIntegrityStatus
  readonly checked: RecoveryPointCheckedStages
  readonly reasons: readonly RecoveryPointIncompleteReason[]
  readonly completeMarker: BackupSnapshotCompleteMarkerV1 | null
}

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

function collectManifestChunks(manifest: BackupSnapshotManifestV1): BackupChunkRef[] {
  const refs: BackupChunkRef[] = [...manifest.catalogFile.chunks]
  if (manifest.annotations) {
    refs.push(...manifest.annotations.ownerMarkerFile.chunks)
    refs.push(...manifest.annotations.journalFile.chunks)
  }
  if (manifest.vault) {
    refs.push(...manifest.vault.identityFile.chunks)
    for (const copy of manifest.vault.copies) {
      refs.push(...copy.payloadFile.chunks)
      refs.push(...copy.manifestFile.chunks)
    }
  }
  return refs
}

export function inspectRecoveryPointStatus(
  backupRepoDir: string,
  snapshotId: string,
  options?: {
    readonly manifest?: BackupSnapshotManifestV1
    readonly allowInProgressMarker?: boolean
    readonly expectedRepositoryId?: string
  }
): RecoveryPointInspectionResult {
  const emptyResult = (
    reasons: readonly RecoveryPointIncompleteReason[],
    completeMarker: BackupSnapshotCompleteMarkerV1 | null = null,
    completionMarker = false
  ): RecoveryPointInspectionResult => ({
    isComplete: false,
    integrityStatus: 'incomplete',
    checked: {
      completionMarker,
      manifestChecksum: false,
      objectPresenceAndSizes: false
    },
    reasons,
    completeMarker
  })

  if (!isValidBackupSnapshotId(snapshotId)) {
    return emptyResult(['snapshot_id_invalid'])
  }

  let canonicalRepoDir: string
  try {
    const validatedRepo = resolveValidatedLocalBackupRepoDir(backupRepoDir)
    if (!validatedRepo.exists) {
      return emptyResult(['repository_missing'])
    }
    canonicalRepoDir = validatedRepo.canonicalDir
  } catch {
    return emptyResult(['containment_violation'])
  }

  const reasons: RecoveryPointIncompleteReason[] = []

  let repoIdentity: BackupRepositoryIdentityV1 | null = null
  let repoPath: string | null = null
  try {
    repoPath = assertContainedBackupReadPath(
      canonicalRepoDir,
      [BACKUP_REPO_IDENTITY_FILE],
      'file',
      {
        allowMissing: true
      }
    )
  } catch {
    reasons.push('containment_violation')
  }
  if (!repoPath) {
    if (!reasons.includes('containment_violation')) {
      reasons.push('repository_missing')
    }
  } else {
    try {
      repoIdentity = BackupRepositoryIdentityV1Schema.parse(
        JSON.parse(readFileSync(repoPath, 'utf8'))
      )
    } catch {
      reasons.push('repository_invalid')
    }
  }

  if (
    options?.expectedRepositoryId &&
    repoIdentity &&
    repoIdentity.repositoryId !== options.expectedRepositoryId
  ) {
    reasons.push('repository_mismatch')
  }

  let snapDir: string | null
  try {
    snapDir = assertContainedBackupReadPath(
      canonicalRepoDir,
      [BACKUP_SNAPSHOTS_DIR, snapshotId],
      'dir',
      { allowMissing: true }
    )
  } catch {
    if (!reasons.includes('containment_violation')) {
      reasons.push('containment_violation')
    }
    return emptyResult(reasons)
  }
  if (!snapDir) {
    reasons.push('snapshot_dir_missing')
    return emptyResult(reasons)
  }

  let inProgressPath: string | null = null
  try {
    inProgressPath = assertContainedBackupReadPath(
      canonicalRepoDir,
      [BACKUP_SNAPSHOTS_DIR, snapshotId, BACKUP_SNAPSHOT_IN_PROGRESS_FILE],
      'file',
      { allowMissing: true }
    )
  } catch {
    if (!reasons.includes('containment_violation')) {
      reasons.push('containment_violation')
    }
  }
  if (!options?.allowInProgressMarker && inProgressPath) {
    reasons.push('in_progress_marker_present')
  }

  let completePath: string | null = null
  try {
    completePath = assertContainedBackupReadPath(
      canonicalRepoDir,
      [BACKUP_SNAPSHOTS_DIR, snapshotId, BACKUP_SNAPSHOT_COMPLETE_FILE],
      'file',
      { allowMissing: true }
    )
  } catch {
    if (!reasons.includes('containment_violation')) {
      reasons.push('containment_violation')
    }
  }
  let completeMarker: BackupSnapshotCompleteMarkerV1 | null = null
  if (!completePath) {
    reasons.push('completion_marker_missing')
  } else {
    try {
      completeMarker = BackupSnapshotCompleteMarkerV1Schema.parse(
        JSON.parse(readFileSync(completePath, 'utf8'))
      )
      if (completeMarker.snapshotId !== snapshotId) {
        reasons.push('completion_marker_invalid')
      }
      if (
        options?.expectedRepositoryId &&
        completeMarker.repositoryId !== options.expectedRepositoryId &&
        !reasons.includes('repository_mismatch')
      ) {
        reasons.push('repository_mismatch')
      }
      if (
        repoIdentity &&
        (completeMarker.repositoryId !== repoIdentity.repositoryId ||
          completeMarker.encryptionMode !== repoIdentity.encryptionMode)
      ) {
        if (
          completeMarker.repositoryId !== repoIdentity.repositoryId &&
          !reasons.includes('repository_mismatch')
        ) {
          reasons.push('repository_mismatch')
        }
        reasons.push('completion_marker_invalid')
      }
    } catch {
      reasons.push('completion_marker_invalid')
    }
  }

  const encryptionMode: BackupEncryptionMode =
    repoIdentity?.encryptionMode ?? completeMarker?.encryptionMode ?? 'none'
  const manifestFileName =
    encryptionMode === 'aes-256-gcm-v1'
      ? BACKUP_SNAPSHOT_ENCRYPTED_MANIFEST_FILE
      : BACKUP_SNAPSHOT_MANIFEST_FILE
  let manifestPath: string | null = null
  try {
    manifestPath = assertContainedBackupReadPath(
      canonicalRepoDir,
      [BACKUP_SNAPSHOTS_DIR, snapshotId, manifestFileName],
      'file',
      { allowMissing: true }
    )
  } catch {
    if (!reasons.includes('containment_violation')) {
      reasons.push('containment_violation')
    }
  }
  let manifest: BackupSnapshotManifestV1 | null = options?.manifest ?? null
  if (!manifestPath) {
    reasons.push('manifest_missing')
  } else {
    try {
      const rawBytes = readFileSync(manifestPath)
      const actualSha = sha256Hex(rawBytes)
      if (
        completeMarker &&
        actualSha.toLowerCase() !== completeMarker.manifestSha256.toLowerCase()
      ) {
        reasons.push('manifest_hash_mismatch')
      }
      if (encryptionMode === 'none') {
        manifest = BackupSnapshotManifestV1Schema.parse(JSON.parse(rawBytes.toString('utf8')))
        if (manifest.snapshotId !== snapshotId) {
          reasons.push('manifest_invalid')
        }
        if (
          options?.expectedRepositoryId &&
          manifest.repositoryId !== options.expectedRepositoryId &&
          !reasons.includes('repository_mismatch')
        ) {
          reasons.push('repository_mismatch')
        }
        if (repoIdentity && manifest.repositoryId !== repoIdentity.repositoryId) {
          if (!reasons.includes('repository_mismatch')) {
            reasons.push('repository_mismatch')
          }
          reasons.push('manifest_invalid')
        }
      } else {
        if (rawBytes.length < 28) {
          reasons.push('manifest_invalid')
        }
        if (
          manifest &&
          (manifest.snapshotId !== snapshotId ||
            (repoIdentity && manifest.repositoryId !== repoIdentity.repositoryId))
        ) {
          reasons.push('manifest_invalid')
        }
        if (
          manifest &&
          options?.expectedRepositoryId &&
          manifest.repositoryId !== options.expectedRepositoryId &&
          !reasons.includes('repository_mismatch')
        ) {
          reasons.push('repository_mismatch')
        }
      }
    } catch {
      reasons.push('manifest_invalid')
    }
  }

  const manifestChecksumChecked = completeMarker !== null && manifestPath !== null
  let objectsChecked = false
  if (manifest) {
    objectsChecked = true
    const seenObjectIds = new Set<string>()
    for (const chunk of collectManifestChunks(manifest)) {
      const lower = chunk.objectId.toLowerCase()
      if (seenObjectIds.has(lower)) continue
      seenObjectIds.add(lower)
      let objPath: string | null
      try {
        objPath = assertContainedBackupReadPath(
          canonicalRepoDir,
          [BACKUP_OBJECTS_DIR, lower.slice(0, 2), `${lower}.pvchunk`],
          'file',
          { allowMissing: true }
        )
      } catch (err) {
        if (err instanceof BackupContainmentError) {
          if (!reasons.includes('containment_violation')) {
            reasons.push('containment_violation')
          }
          continue
        }
        throw err
      }
      if (!objPath) {
        if (!reasons.includes('missing_object')) {
          reasons.push('missing_object')
        }
      } else if (statSync(objPath).size !== chunk.storedByteSize) {
        if (!reasons.includes('object_size_mismatch')) {
          reasons.push('object_size_mismatch')
        }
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
      completionMarker: completePath !== null,
      manifestChecksum: manifestChecksumChecked,
      objectPresenceAndSizes: objectsChecked
    },
    reasons,
    completeMarker
  }
}

async function yieldToEventLoop(): Promise<void> {
  await new Promise<void>((resolveYield) => setImmediate(resolveYield))
}

export async function inspectRecoveryPointStatusAsync(
  backupRepoDir: string,
  snapshotId: string,
  options?: {
    readonly repository?: BackupRepositoryIdentityV1
    readonly completeMarker?: BackupSnapshotCompleteMarkerV1
    readonly manifest?: BackupSnapshotManifestV1
    readonly preverifiedManifestSha256?: string
    readonly allowInProgressMarker?: boolean
    readonly expectedRepositoryId?: string
    readonly signal?: AbortSignal
  }
): Promise<RecoveryPointInspectionResult> {
  if (options?.signal?.aborted) {
    throw new BackupRestoreError('restore_cancelled', 'Restore operation cancelled')
  }

  const emptyResult = (
    reasons: readonly RecoveryPointIncompleteReason[],
    completeMarker: BackupSnapshotCompleteMarkerV1 | null = null,
    completionMarker = false
  ): RecoveryPointInspectionResult => ({
    isComplete: false,
    integrityStatus: 'incomplete',
    checked: {
      completionMarker,
      manifestChecksum: false,
      objectPresenceAndSizes: false
    },
    reasons,
    completeMarker
  })

  if (!isValidBackupSnapshotId(snapshotId)) {
    return emptyResult(['snapshot_id_invalid'])
  }

  let readCtx: ReturnType<typeof createValidatedLocalBackupReadContext>
  try {
    readCtx = createValidatedLocalBackupReadContext(backupRepoDir, { cacheMissingDirs: true })
    if (!readCtx.exists) {
      return emptyResult(['repository_missing'])
    }
  } catch {
    return emptyResult(['containment_violation'])
  }

  const reasons: RecoveryPointIncompleteReason[] = []

  let repoIdentity: BackupRepositoryIdentityV1 | null = options?.repository ?? null
  let repoPathPresent = options?.repository !== undefined
  if (!repoIdentity) {
    let repoPath: string | null = null
    try {
      repoPath = await readCtx.assertContainedPathAsync([BACKUP_REPO_IDENTITY_FILE], 'file', {
        allowMissing: true
      })
    } catch {
      reasons.push('containment_violation')
    }
    if (!repoPath) {
      if (!reasons.includes('containment_violation')) {
        reasons.push('repository_missing')
      }
    } else {
      repoPathPresent = true
      try {
        repoIdentity = BackupRepositoryIdentityV1Schema.parse(
          JSON.parse(await readFile(repoPath, 'utf8'))
        )
      } catch {
        reasons.push('repository_invalid')
      }
    }
  }

  if (
    repoPathPresent &&
    options?.expectedRepositoryId &&
    repoIdentity &&
    repoIdentity.repositoryId !== options.expectedRepositoryId
  ) {
    reasons.push('repository_mismatch')
  }

  if (options?.signal?.aborted) {
    throw new BackupRestoreError('restore_cancelled', 'Restore operation cancelled')
  }

  let snapDir: string | null
  try {
    snapDir = await readCtx.assertContainedPathAsync([BACKUP_SNAPSHOTS_DIR, snapshotId], 'dir', {
      allowMissing: true
    })
  } catch {
    if (!reasons.includes('containment_violation')) {
      reasons.push('containment_violation')
    }
    return emptyResult(reasons)
  }
  if (!snapDir) {
    reasons.push('snapshot_dir_missing')
    return emptyResult(reasons)
  }

  let inProgressPath: string | null = null
  try {
    inProgressPath = await readCtx.assertContainedPathAsync(
      [BACKUP_SNAPSHOTS_DIR, snapshotId, BACKUP_SNAPSHOT_IN_PROGRESS_FILE],
      'file',
      { allowMissing: true }
    )
  } catch {
    if (!reasons.includes('containment_violation')) {
      reasons.push('containment_violation')
    }
  }
  if (!options?.allowInProgressMarker && inProgressPath) {
    reasons.push('in_progress_marker_present')
  }

  let completeMarker: BackupSnapshotCompleteMarkerV1 | null = options?.completeMarker ?? null
  let completePathPresent = options?.completeMarker !== undefined
  if (!completeMarker) {
    let completePath: string | null = null
    try {
      completePath = await readCtx.assertContainedPathAsync(
        [BACKUP_SNAPSHOTS_DIR, snapshotId, BACKUP_SNAPSHOT_COMPLETE_FILE],
        'file',
        { allowMissing: true }
      )
    } catch {
      if (!reasons.includes('containment_violation')) {
        reasons.push('containment_violation')
      }
    }
    if (!completePath) {
      reasons.push('completion_marker_missing')
    } else {
      completePathPresent = true
      try {
        completeMarker = BackupSnapshotCompleteMarkerV1Schema.parse(
          JSON.parse(await readFile(completePath, 'utf8'))
        )
      } catch {
        reasons.push('completion_marker_invalid')
      }
    }
  }

  if (completeMarker) {
    if (completeMarker.snapshotId !== snapshotId) {
      reasons.push('completion_marker_invalid')
    }
    if (
      options?.expectedRepositoryId &&
      completeMarker.repositoryId !== options.expectedRepositoryId &&
      !reasons.includes('repository_mismatch')
    ) {
      reasons.push('repository_mismatch')
    }
    if (
      repoIdentity &&
      (completeMarker.repositoryId !== repoIdentity.repositoryId ||
        completeMarker.encryptionMode !== repoIdentity.encryptionMode)
    ) {
      if (
        completeMarker.repositoryId !== repoIdentity.repositoryId &&
        !reasons.includes('repository_mismatch')
      ) {
        reasons.push('repository_mismatch')
      }
      reasons.push('completion_marker_invalid')
    }
  }

  const encryptionMode: BackupEncryptionMode =
    repoIdentity?.encryptionMode ?? completeMarker?.encryptionMode ?? 'none'
  const manifestFileName =
    encryptionMode === 'aes-256-gcm-v1'
      ? BACKUP_SNAPSHOT_ENCRYPTED_MANIFEST_FILE
      : BACKUP_SNAPSHOT_MANIFEST_FILE

  let manifest: BackupSnapshotManifestV1 | null = options?.manifest ?? null
  let manifestPathPresent =
    options?.manifest !== undefined &&
    options?.completeMarker !== undefined &&
    typeof options?.preverifiedManifestSha256 === 'string' &&
    options.preverifiedManifestSha256.length > 0 &&
    options.preverifiedManifestSha256.toLowerCase() ===
      options.completeMarker.manifestSha256.toLowerCase()

  if (!manifestPathPresent) {
    let manifestPath: string | null = null
    try {
      manifestPath = await readCtx.assertContainedPathAsync(
        [BACKUP_SNAPSHOTS_DIR, snapshotId, manifestFileName],
        'file',
        { allowMissing: true }
      )
    } catch {
      if (!reasons.includes('containment_violation')) {
        reasons.push('containment_violation')
      }
    }
    if (!manifestPath) {
      reasons.push('manifest_missing')
    } else {
      manifestPathPresent = true
      try {
        const rawBytes = await readFile(manifestPath)
        const actualSha = sha256Hex(rawBytes)
        if (
          completeMarker &&
          actualSha.toLowerCase() !== completeMarker.manifestSha256.toLowerCase()
        ) {
          reasons.push('manifest_hash_mismatch')
        }
        if (encryptionMode === 'none') {
          manifest = BackupSnapshotManifestV1Schema.parse(JSON.parse(rawBytes.toString('utf8')))
          if (manifest.snapshotId !== snapshotId) {
            reasons.push('manifest_invalid')
          }
          if (
            options?.expectedRepositoryId &&
            manifest.repositoryId !== options.expectedRepositoryId &&
            !reasons.includes('repository_mismatch')
          ) {
            reasons.push('repository_mismatch')
          }
          if (repoIdentity && manifest.repositoryId !== repoIdentity.repositoryId) {
            if (!reasons.includes('repository_mismatch')) {
              reasons.push('repository_mismatch')
            }
            reasons.push('manifest_invalid')
          }
        } else {
          if (rawBytes.length < 28) {
            reasons.push('manifest_invalid')
          }
          if (
            manifest &&
            (manifest.snapshotId !== snapshotId ||
              (repoIdentity && manifest.repositoryId !== repoIdentity.repositoryId))
          ) {
            reasons.push('manifest_invalid')
          }
          if (
            manifest &&
            options?.expectedRepositoryId &&
            manifest.repositoryId !== options.expectedRepositoryId &&
            !reasons.includes('repository_mismatch')
          ) {
            reasons.push('repository_mismatch')
          }
        }
      } catch {
        reasons.push('manifest_invalid')
      }
    }
  } else if (manifest) {
    if (
      manifest.snapshotId !== snapshotId ||
      (repoIdentity && manifest.repositoryId !== repoIdentity.repositoryId)
    ) {
      reasons.push('manifest_invalid')
    }
    if (
      options?.expectedRepositoryId &&
      manifest.repositoryId !== options.expectedRepositoryId &&
      !reasons.includes('repository_mismatch')
    ) {
      reasons.push('repository_mismatch')
    }
  }

  const manifestChecksumChecked = completeMarker !== null && manifestPathPresent
  let objectsChecked = false
  if (manifest) {
    objectsChecked = true
    const seenObjectIds = new Set<string>()
    let inspectedCount = 0
    for (const chunk of collectManifestChunks(manifest)) {
      const lower = chunk.objectId.toLowerCase()
      if (seenObjectIds.has(lower)) continue
      seenObjectIds.add(lower)
      inspectedCount++
      if (inspectedCount % 64 === 0) {
        if (options?.signal?.aborted) {
          throw new BackupRestoreError('restore_cancelled', 'Restore operation cancelled')
        }
        await yieldToEventLoop()
      }
      let objPath: string | null
      try {
        objPath = await readCtx.assertContainedPathAsync(
          [BACKUP_OBJECTS_DIR, lower.slice(0, 2), `${lower}.pvchunk`],
          'file',
          { allowMissing: true }
        )
      } catch (err) {
        if (err instanceof BackupContainmentError) {
          if (!reasons.includes('containment_violation')) {
            reasons.push('containment_violation')
          }
          continue
        }
        throw err
      }
      if (!objPath) {
        if (!reasons.includes('missing_object')) {
          reasons.push('missing_object')
        }
      } else {
        const st = await stat(objPath)
        if (st.size !== chunk.storedByteSize) {
          if (!reasons.includes('object_size_mismatch')) {
            reasons.push('object_size_mismatch')
          }
        }
      }
    }
  }

  if (options?.signal?.aborted) {
    throw new BackupRestoreError('restore_cancelled', 'Restore operation cancelled')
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
      completionMarker: completePathPresent,
      manifestChecksum: manifestChecksumChecked,
      objectPresenceAndSizes: objectsChecked
    },
    reasons,
    completeMarker
  }
}

const CHUNK_TRANSFER_CONCURRENCY = 4

interface AsyncSemaphore {
  acquire(): Promise<void>
  release(): void
}

function createAsyncSemaphore(maxConcurrent: number): AsyncSemaphore {
  let active = 0
  const queue: Array<() => void> = []
  return {
    async acquire(): Promise<void> {
      if (active < maxConcurrent) {
        active++
        return
      }
      await new Promise<void>((resolveWait) => {
        queue.push(() => {
          active++
          resolveWait()
        })
      })
    },
    release(): void {
      active--
      const next = queue.shift()
      if (next) {
        next()
      }
    }
  }
}

interface TransferChunkContext {
  readonly jobId: string
  readonly transport: BackupTransport
  readonly codec: BackupObjectCodec
  readonly signal?: AbortSignal
  readonly uploadedInThisRun: Map<string, BackupChunkRef>
  readonly inFlightByObjectId: Map<string, Promise<BackupChunkRef>>
  readonly slotLimiter: AsyncSemaphore
  readonly onChunkVerified?: (chunk: BackupChunkRef, action: 'written' | 'reused') => void
  writtenChunkCount: number
  reusedChunkCount: number
}

function isConfirmedChunkCorruptionError(err: unknown): boolean {
  return err instanceof BackupSnapshotError && err.code === 'destination_corrupt'
}

function isRetryableChunkTransferError(err: unknown): boolean {
  if (!(err instanceof BackupSnapshotError)) {
    return false
  }
  return err.code === 'destination_unavailable' || err.code === 'destination_write_failed'
}

async function writeAndVerifyChunkWithRetry(
  ctx: TransferChunkContext,
  objectId: string,
  storedBytes: Buffer,
  plaintextSha256: string,
  replaceIfCorrupt: boolean,
  expectedCorruptSha256?: string
): Promise<void> {
  const maxAttempts = 2
  let shouldReplaceCorrupt = replaceIfCorrupt
  let observedCorruptSha = expectedCorruptSha256
  let lastErr: unknown
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (ctx.signal?.aborted) {
      throw new BackupSnapshotError('backup_cancelled', 'Backup cancelled')
    }
    try {
      // On retry, re-inspect the destination before writing so a transient read error
      // after a successful publication never triggers an unnecessary replacement.
      if (attempt > 1) {
        const currentStat = await ctx.transport.statObject(objectId, ctx.signal)
        if (currentStat.exists) {
          let readBack: Buffer | null = null
          try {
            readBack = await ctx.transport.readObject(objectId, ctx.signal)
          } catch (probeErr) {
            if (isConfirmedChunkCorruptionError(probeErr)) {
              // Confirmed missing/corrupt on read-back; retry write safely without destructive replace.
              shouldReplaceCorrupt = false
              observedCorruptSha = undefined
            } else {
              throw probeErr
            }
          }
          if (readBack !== null) {
            if (readBack.length !== storedBytes.length) {
              shouldReplaceCorrupt = true
              observedCorruptSha = sha256Hex(readBack)
            } else {
              try {
                await ctx.codec.decodeChunk(readBack, objectId, plaintextSha256)
                return
              } catch (decodeErr) {
                if (isConfirmedChunkCorruptionError(decodeErr)) {
                  shouldReplaceCorrupt = true
                  observedCorruptSha = sha256Hex(readBack)
                } else {
                  throw decodeErr
                }
              }
            }
          }
        } else {
          shouldReplaceCorrupt = false
          observedCorruptSha = undefined
        }
      }

      await ctx.transport.writeObjectAtomic(objectId, storedBytes, ctx.jobId, {
        replaceIfCorrupt: shouldReplaceCorrupt,
        expectedCorruptSha256: shouldReplaceCorrupt ? observedCorruptSha : undefined,
        signal: ctx.signal
      })
      const readBack = await ctx.transport.readObject(objectId, ctx.signal)
      await ctx.codec.decodeChunk(readBack, objectId, plaintextSha256)
      return
    } catch (err) {
      lastErr = err
      if (ctx.signal?.aborted) throw err
      if (!isRetryableChunkTransferError(err)) {
        throw err
      }
    }
  }
  throw lastErr
}

async function transferSingleChunk(
  ctx: TransferChunkContext,
  buf: Buffer,
  chunkLen: number,
  chunkIndex: number,
  plaintextSha256: string
): Promise<BackupChunkRef> {
  const objectId = ctx.codec.computeObjectId(buf, plaintextSha256).toLowerCase()

  const cachedInRun = ctx.uploadedInThisRun.get(objectId)
  if (cachedInRun) {
    return { ...cachedInRun, index: chunkIndex }
  }

  const inFlight = ctx.inFlightByObjectId.get(objectId)
  if (inFlight) {
    const ref = await inFlight
    return { ...ref, index: chunkIndex }
  }

  const taskPromise = (async (): Promise<BackupChunkRef> => {
    if (ctx.signal?.aborted) {
      throw new BackupSnapshotError('backup_cancelled', 'Backup cancelled')
    }
    const existing = await ctx.transport.statObject(objectId, ctx.signal)
    let reused = false
    let replaceCorrupt = false
    let expectedCorruptSha256: string | undefined
    let storedByteSize = 0

    if (existing.exists) {
      // Read existing bytes first: NEVER treat read errors, access denial, unavailability,
      // rate limiting, containment errors, or cancellation as evidence of corruption.
      const readBack = await ctx.transport.readObject(objectId, ctx.signal)
      if (ctx.signal?.aborted) {
        throw new BackupSnapshotError('backup_cancelled', 'Backup cancelled')
      }
      try {
        // 100% cryptographic read-back verification WITHOUT wasting CPU re-encrypting!
        const decoded = await ctx.codec.decodeChunk(readBack, objectId, plaintextSha256)
        if (decoded.length !== chunkLen) {
          replaceCorrupt = true
          expectedCorruptSha256 = sha256Hex(readBack)
        } else {
          reused = true
          storedByteSize = readBack.length
          ctx.reusedChunkCount++
        }
      } catch (err) {
        if (
          ctx.signal?.aborted ||
          (err instanceof BackupSnapshotError && err.code === 'backup_cancelled')
        ) {
          throw err
        }
        if (isConfirmedChunkCorruptionError(err)) {
          replaceCorrupt = true
          expectedCorruptSha256 = sha256Hex(readBack)
        } else {
          throw err
        }
      }
    }

    if (!reused) {
      const encoded = await ctx.codec.encodeChunk(buf, plaintextSha256)
      await writeAndVerifyChunkWithRetry(
        ctx,
        objectId,
        encoded.storedBytes,
        plaintextSha256,
        replaceCorrupt,
        expectedCorruptSha256
      )
      storedByteSize = encoded.storedBytes.length
      ctx.writtenChunkCount++
    }

    const ref: BackupChunkRef = {
      objectId,
      index: chunkIndex,
      plaintextByteSize: chunkLen,
      storedByteSize,
      plaintextSha256
    }
    ctx.uploadedInThisRun.set(objectId, ref)
    ctx.onChunkVerified?.(ref, reused ? 'reused' : 'written')
    return ref
  })()

  ctx.inFlightByObjectId.set(objectId, taskPromise)
  try {
    const ref = await taskPromise
    return { ...ref, index: chunkIndex }
  } finally {
    ctx.inFlightByObjectId.delete(objectId)
  }
}

async function processFileInChunks(
  ctx: TransferChunkContext,
  sourceAbsPath: string,
  logicalPath: string,
  expectedByteSize: number,
  expectedSha256: string,
  isVaultPayload = false
): Promise<BackupFileEntry> {
  const integrityErrorCode = isVaultPayload
    ? 'source_vault_integrity_error'
    : 'backup_staging_error'
  if (expectedByteSize === 0) {
    return {
      logicalPath,
      byteSize: 0,
      sha256: EMPTY_SHA256_HEX,
      chunks: []
    }
  }

  const totalChunks = Math.ceil(expectedByteSize / BACKUP_CHUNK_SIZE_BYTES)
  const chunks = new Array<BackupChunkRef>(totalChunks)
  const pending: Promise<void>[] = []
  let firstError: unknown = null
  const fileHash = createHash('sha256')
  let handle
  try {
    handle = await open(sourceAbsPath, 'r')
  } catch (err) {
    throw new BackupSnapshotError(
      integrityErrorCode,
      `Failed to open "${logicalPath}": ${(err as Error).message}`
    )
  }
  try {
    let offset = 0
    let chunkIndex = 0
    while (offset < expectedByteSize) {
      if (firstError !== null) {
        break
      }
      if (ctx.signal?.aborted) {
        throw new BackupSnapshotError('backup_cancelled', 'Backup cancelled')
      }
      await ctx.slotLimiter.acquire()
      if (firstError !== null || ctx.signal?.aborted) {
        ctx.slotLimiter.release()
        if (firstError !== null) break
        throw new BackupSnapshotError('backup_cancelled', 'Backup cancelled')
      }

      const currentOffset = offset
      const currentIndex = chunkIndex
      const chunkLen = Math.min(BACKUP_CHUNK_SIZE_BYTES, expectedByteSize - currentOffset)
      let buf: Buffer
      try {
        buf = Buffer.allocUnsafe(chunkLen)
        let readTotal = 0
        while (readTotal < chunkLen) {
          const { bytesRead } = await handle.read(
            buf,
            readTotal,
            chunkLen - readTotal,
            currentOffset + readTotal
          )
          if (bytesRead <= 0) break
          readTotal += bytesRead
        }
        if (readTotal !== chunkLen) {
          throw new BackupSnapshotError(
            integrityErrorCode,
            `Unexpected EOF reading "${sourceAbsPath}" at offset ${currentOffset}`
          )
        }
      } catch (readErr) {
        ctx.slotLimiter.release()
        throw readErr
      }

      fileHash.update(buf)
      const plaintextSha256 = sha256Hex(buf)
      if (
        expectedByteSize <= BACKUP_CHUNK_SIZE_BYTES &&
        plaintextSha256.toLowerCase() !== expectedSha256.toLowerCase()
      ) {
        ctx.slotLimiter.release()
        throw new BackupSnapshotError(
          integrityErrorCode,
          `File "${logicalPath}" changed after snapshot capture`
        )
      }

      const p = transferSingleChunk(ctx, buf, chunkLen, currentIndex, plaintextSha256)
        .then((ref) => {
          chunks[currentIndex] = ref
        })
        .catch((err) => {
          if (firstError === null) firstError = err
        })
        .finally(() => {
          ctx.slotLimiter.release()
        })
      pending.push(p)

      offset += chunkLen
      chunkIndex++
    }
    await Promise.all(pending)
    if (firstError !== null) {
      throw firstError
    }
  } finally {
    await Promise.allSettled(pending)
    await handle.close()
  }

  const actualFileSha = fileHash.digest('hex')
  if (actualFileSha.toLowerCase() !== expectedSha256.toLowerCase()) {
    throw new BackupSnapshotError(
      integrityErrorCode,
      `File SHA-256 mismatch while chunking "${logicalPath}": expected ${expectedSha256}, got ${actualFileSha}`
    )
  }

  return {
    logicalPath,
    byteSize: expectedByteSize,
    sha256: expectedSha256.toLowerCase(),
    chunks
  }
}

function checkStagingVerifyAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new BackupSnapshotError('backup_cancelled', 'Backup staging verification cancelled')
  }
}

async function sha256StreamFile(
  filePath: string,
  signal?: AbortSignal
): Promise<{ sha256: string; byteSize: number }> {
  const hash = createHash('sha256')
  const handle = await open(filePath, 'r')
  let total = 0
  try {
    const buf = Buffer.allocUnsafe(64 * 1024)
    while (true) {
      checkStagingVerifyAborted(signal)
      const { bytesRead } = await handle.read(buf, 0, buf.length, null)
      if (bytesRead <= 0) break
      hash.update(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead))
      total += bytesRead
    }
  } finally {
    await handle.close()
  }
  return { sha256: hash.digest('hex'), byteSize: total }
}

async function assertStagedFileMatches(
  filePath: string,
  expectedByteSize: number,
  expectedSha256: string,
  label: string,
  signal?: AbortSignal
): Promise<void> {
  checkStagingVerifyAborted(signal)
  if (!existsSync(filePath)) {
    throw new BackupSnapshotError(
      'backup_staging_error',
      `Staged ${label} is missing: "${filePath}"`
    )
  }
  const st = statSync(filePath)
  if (st.size !== expectedByteSize) {
    throw new BackupSnapshotError(
      'backup_staging_error',
      `Staged ${label} size mismatch: expected ${expectedByteSize}, got ${st.size}`
    )
  }
  const actual = await sha256StreamFile(filePath, signal)
  if (actual.sha256.toLowerCase() !== expectedSha256.toLowerCase()) {
    throw new BackupSnapshotError('backup_staging_error', `Staged ${label} SHA-256 mismatch`)
  }
}

export interface VerifyCapturedStagingOptions {
  readonly jobId: string
  readonly snapshotId: string
  readonly stagingDir: string
  readonly userDataDir: string
  readonly sourceRoots: readonly string[]
  readonly vaultRoots: readonly string[]
  readonly signal?: AbortSignal
}

export async function verifyCapturedStagingIntegrity(
  options: VerifyCapturedStagingOptions
): Promise<CaptureConsistentBackupSnapshotResult> {
  checkStagingVerifyAborted(options.signal)
  const canonicalStagingDir = validateBackupStagingDir({
    stagingDir: options.stagingDir,
    userDataDir: options.userDataDir,
    sourceRoots: options.sourceRoots,
    vaultRoots: options.vaultRoots
  })

  const stagingManifestPath = join(canonicalStagingDir, 'staging-manifest.json')
  if (!existsSync(stagingManifestPath)) {
    throw new BackupSnapshotError(
      'backup_staging_error',
      `Missing staging-manifest.json in "${canonicalStagingDir}"`
    )
  }

  let sm: BackupStagingManifestV1
  try {
    sm = BackupStagingManifestV1Schema.parse(JSON.parse(readFileSync(stagingManifestPath, 'utf8')))
  } catch (err) {
    throw new BackupSnapshotError(
      'backup_staging_error',
      `Invalid staging-manifest.json: ${err instanceof Error ? err.message : String(err)}`
    )
  }

  if (sm.jobId !== options.jobId || sm.snapshotId !== options.snapshotId) {
    throw new BackupSnapshotError(
      'backup_staging_error',
      `Staging manifest identity mismatch: expected (${options.jobId}, ${options.snapshotId}), got (${sm.jobId}, ${sm.snapshotId})`
    )
  }

  const stagedCatalogPath = join(canonicalStagingDir, sm.catalog.stagedRelativePath)
  await assertStagedFileMatches(
    stagedCatalogPath,
    sm.catalog.byteSize,
    sm.catalog.sha256,
    'vault-catalog.sqlite',
    options.signal
  )

  checkStagingVerifyAborted(options.signal)
  let db: DatabaseSync | null = null
  try {
    db = new DatabaseSync(stagedCatalogPath, { readOnly: true, timeout: 5000 })
    const integrity = db.prepare('PRAGMA integrity_check;').get() as
      { integrity_check?: string } | undefined
    if (integrity?.integrity_check !== 'ok') {
      throw new BackupSnapshotError(
        'backup_staging_error',
        `Staged SQLite PRAGMA integrity_check failed: ${integrity?.integrity_check ?? 'unknown'}`
      )
    }
    const fkRows = db.prepare('PRAGMA foreign_key_check;').all()
    if (fkRows.length > 0) {
      throw new BackupSnapshotError(
        'backup_staging_error',
        `Staged SQLite PRAGMA foreign_key_check failed with ${fkRows.length} violation(s)`
      )
    }
  } catch (err) {
    if (err instanceof BackupSnapshotError) throw err
    throw new BackupSnapshotError(
      'backup_staging_error',
      `Failed to verify staged SQLite database: ${err instanceof Error ? err.message : String(err)}`
    )
  } finally {
    try {
      db?.close()
    } catch {
      // ignore
    }
  }

  if (sm.annotations) {
    await assertStagedFileMatches(
      join(canonicalStagingDir, sm.annotations.ownerMarkerRelativePath),
      sm.annotations.ownerMarkerByteSize,
      sm.annotations.ownerMarkerSha256,
      '.pv_annotations_owner',
      options.signal
    )
    await assertStagedFileMatches(
      join(canonicalStagingDir, sm.annotations.journalRelativePath),
      sm.annotations.journalByteSize,
      sm.annotations.journalSha256,
      'review-journal.jsonl',
      options.signal
    )
  }

  if (sm.vault) {
    await assertStagedFileMatches(
      join(canonicalStagingDir, sm.vault.identityRelativePath),
      sm.vault.identityByteSize,
      sm.vault.identitySha256,
      'vault.json',
      options.signal
    )
    for (const copy of sm.vault.copies) {
      await assertStagedFileMatches(
        join(canonicalStagingDir, copy.stagedManifestRelativePath),
        copy.manifestByteSize,
        copy.manifestSha256,
        `staged manifest (${copy.sourceManifestRelativePath})`,
        options.signal
      )
      await assertStagedFileMatches(
        join(sm.vault.sourceVaultPath, copy.sourcePayloadRelativePath),
        copy.byteSize,
        copy.sha256,
        `source vault payload (${copy.sourcePayloadRelativePath})`,
        options.signal
      )
    }
  }

  return {
    canonicalStagingDir,
    stagingManifestPath,
    stagingManifest: sm
  }
}

export async function runLocalBackup(
  options: RunLocalBackupOptions,
  hooks?: LocalBackupTestHooks
): Promise<RunLocalBackupResult> {
  const canonicalDest = validateBackupDestinationPath({
    destinationDir: options.backupRepoDir,
    sourceRoots: options.sourceRoots,
    vaultRoots: options.vaultRoots,
    userDataDir: options.userDataDir
  })

  const transport = new LocalFsTransport({
    repositoryDir: canonicalDest,
    rateLimiter: options.rateLimiter,
    hooks,
    fsOps: options.fsOps
  })
  return runBackupWithTransport({ ...options, transport }, hooks)
}

export async function runBackupWithTransport(
  options: RunBackupWithTransportOptions,
  hooks?: LocalBackupTestHooks
): Promise<RunLocalBackupResult> {
  if (options.signal?.aborted) {
    throw new BackupSnapshotError('backup_cancelled', 'Backup cancelled')
  }
  const stagingDir = join(options.userDataDir, '.backup-staging', options.jobId)
  const doCapture = () =>
    captureConsistentBackupSnapshot({
      jobId: options.jobId,
      snapshotId: options.snapshotId,
      catalogPath: options.catalogPath,
      annotationsDir: options.annotationsDir,
      stagingDir,
      userDataDir: options.userDataDir,
      sourceRoots: options.sourceRoots,
      vaultRoots: options.vaultRoots,
      workerScriptPath: options.workerScriptPath,
      appPath: options.appPath,
      isPackaged: options.isPackaged,
      signal: options.signal
    })
  const captured = options.captureGuard
    ? await options.captureGuard.runExclusive(doCapture)
    : await doCapture()

  await hooks?.onAfterSnapshotCapture?.(options.snapshotId)
  if (options.signal?.aborted) {
    throw new BackupSnapshotError('backup_cancelled', 'Backup cancelled')
  }

  return executeTransferFromStaging(options, options.transport, captured, false)
}

export async function resumeLocalBackupFromStaging(
  options: RunLocalBackupOptions,
  captured: CaptureConsistentBackupSnapshotResult,
  hooks?: LocalBackupTestHooks
): Promise<RunLocalBackupResult> {
  const canonicalDest = validateBackupDestinationPath({
    destinationDir: options.backupRepoDir,
    sourceRoots: options.sourceRoots,
    vaultRoots: options.vaultRoots,
    userDataDir: options.userDataDir
  })

  const transport = new LocalFsTransport({
    repositoryDir: canonicalDest,
    rateLimiter: options.rateLimiter,
    hooks,
    fsOps: options.fsOps
  })
  return resumeBackupWithTransport({ ...options, transport }, captured)
}

export async function resumeBackupWithTransport(
  options: RunBackupWithTransportOptions,
  captured: CaptureConsistentBackupSnapshotResult
): Promise<RunLocalBackupResult> {
  return executeTransferFromStaging(options, options.transport, captured, true)
}

async function executeTransferFromStaging(
  options: Omit<RunLocalBackupOptions, 'backupRepoDir'>,
  transport: BackupTransport,
  captured: CaptureConsistentBackupSnapshotResult,
  isResume: boolean
): Promise<RunLocalBackupResult> {
  // Validate encryption / unlock recovery key BEFORE creating objects/ or snapshots/ directories so
  // pausing on recovery_secret_required leaves a clean destination folder without orphaned layout dirs.
  let repoIdentity = await transport.readRepositoryIdentity(options.signal)
  if (
    repoIdentity &&
    options.expectedRepositoryId &&
    repoIdentity.repositoryId !== options.expectedRepositoryId
  ) {
    throw new BackupSnapshotError(
      'destination_collision',
      `Backup destination identity changed (expected repository "${options.expectedRepositoryId}", found "${repoIdentity.repositoryId}"). Existing destination files were left untouched.`
    )
  }
  if (!repoIdentity && options.expectedRepositoryId) {
    throw new BackupSnapshotError(
      'destination_collision',
      `Backup destination is missing expected repository identity "${options.expectedRepositoryId}". Reconnect or choose a new destination instead of overwriting.`
    )
  }
  const needsIdentityWrite = !repoIdentity
  let codec: BackupObjectCodec
  let ownsCodec = false
  if (!repoIdentity) {
    const requestedMode: BackupEncryptionMode =
      options.codec?.encryptionMode ?? options.encryptionMode ?? 'none'
    if (transport.requiresEncryption && requestedMode !== 'aes-256-gcm-v1') {
      throw new BackupSnapshotError(
        'destination_corrupt',
        'Remote backup transport requires aes-256-gcm-v1 encryption'
      )
    }
    const repositoryId = randomUUID()
    if (requestedMode === 'aes-256-gcm-v1') {
      if (options.codec) {
        throw new BackupSnapshotError(
          'destination_corrupt',
          'Cannot initialize a new encrypted repository without encryption metadata; pass encryptionMode + recoverySecret'
        )
      }
      const created = await Aes256GcmObjectCodec.createForNewRepository({
        repositoryId,
        recoverySecret: options.recoverySecret ?? '',
        kdfParams: options.kdfParams
      })
      codec = created.codec
      ownsCodec = true
      repoIdentity = {
        formatVersion: BACKUP_FORMAT_VERSION,
        repositoryId,
        createdAtMs: Date.now(),
        appVersion: options.appVersion,
        chunkSizeBytes: BACKUP_CHUNK_SIZE_BYTES,
        encryptionMode: 'aes-256-gcm-v1',
        encryption: created.encryptionMetadata
      }
    } else {
      codec = options.codec ?? new PlaintextObjectCodec()
      repoIdentity = {
        formatVersion: BACKUP_FORMAT_VERSION,
        repositoryId,
        createdAtMs: Date.now(),
        appVersion: options.appVersion,
        chunkSizeBytes: BACKUP_CHUNK_SIZE_BYTES,
        encryptionMode: 'none',
        encryption: null
      }
    }
  } else if (repoIdentity.encryptionMode === 'aes-256-gcm-v1') {
    if (options.encryptionMode && options.encryptionMode !== 'aes-256-gcm-v1') {
      throw new BackupSnapshotError(
        'destination_corrupt',
        `Repository encryptionMode "${repoIdentity.encryptionMode}" does not match requested "${options.encryptionMode}"`
      )
    }
    if (options.codec) {
      if (
        !(options.codec instanceof Aes256GcmObjectCodec) ||
        !options.codec.matchesRepositoryEncryption(
          repoIdentity.repositoryId,
          repoIdentity.encryption
        )
      ) {
        throw new BackupSnapshotError(
          'wrong_recovery_secret',
          `Supplied encryption codec is not bound to destination repository "${repoIdentity.repositoryId}"`
        )
      }
      codec = options.codec
    } else {
      codec = await Aes256GcmObjectCodec.unlockFromRepository({
        repositoryId: repoIdentity.repositoryId,
        encryption: repoIdentity.encryption,
        recoverySecret: options.recoverySecret,
        errorDomain: 'backup'
      })
      ownsCodec = true
    }
  } else {
    if (transport.requiresEncryption) {
      throw new BackupSnapshotError(
        'destination_corrupt',
        `Remote backup transport requires aes-256-gcm-v1 encryption, but repository has "${repoIdentity.encryptionMode}"`
      )
    }
    codec = options.codec ?? new PlaintextObjectCodec()
    if (
      codec.encryptionMode !== repoIdentity.encryptionMode ||
      (options.encryptionMode && options.encryptionMode !== repoIdentity.encryptionMode)
    ) {
      throw new BackupSnapshotError(
        'destination_corrupt',
        `Repository encryptionMode "${repoIdentity.encryptionMode}" does not match codec "${codec.encryptionMode}"`
      )
    }
  }

  try {
    if (options.signal?.aborted) {
      throw new BackupSnapshotError('backup_cancelled', 'Backup cancelled')
    }

    if (needsIdentityWrite) {
      try {
        await transport.ensureRepositoryLayout(options.signal)
        await transport.writeRepositoryIdentity(repoIdentity, options.signal)
      } catch (err) {
        await transport.rollbackEmptyRepositoryLayout?.()
        throw err
      }
    } else {
      await transport.ensureRepositoryLayout(options.signal)
    }

    options.onRepositoryResolved?.(repoIdentity.repositoryId)

    const marker: BackupSnapshotInProgressMarkerV1 = {
      formatVersion: BACKUP_FORMAT_VERSION,
      schema: 'pv_backup_in_progress_v1',
      jobId: options.jobId,
      snapshotId: options.snapshotId,
      repositoryId: repoIdentity.repositoryId,
      startedAtMs: Date.now()
    }

    if (isResume) {
      await transport.claimOrResumeSnapshotInProgress(options.snapshotId, marker, options.signal)
    } else {
      await transport.writeSnapshotInProgress(options.snapshotId, marker, options.signal)
    }

    const ctx: TransferChunkContext = {
      jobId: options.jobId,
      transport,
      codec,
      signal: options.signal,
      uploadedInThisRun: new Map(),
      inFlightByObjectId: new Map(),
      slotLimiter: createAsyncSemaphore(CHUNK_TRANSFER_CONCURRENCY),
      onChunkVerified: options.onChunkVerified,
      writtenChunkCount: 0,
      reusedChunkCount: 0
    }

    const sm = captured.stagingManifest
    const countFileChunks = (byteSize: number): number =>
      byteSize === 0 ? 0 : Math.max(1, Math.ceil(byteSize / BACKUP_CHUNK_SIZE_BYTES))
    let plannedObjectCount = countFileChunks(sm.catalog.byteSize)
    let plannedLogicalBytes = sm.catalog.byteSize
    if (sm.annotations) {
      plannedObjectCount += countFileChunks(sm.annotations.ownerMarkerByteSize)
      plannedObjectCount += countFileChunks(sm.annotations.journalByteSize)
      plannedLogicalBytes += sm.annotations.ownerMarkerByteSize + sm.annotations.journalByteSize
    }
    if (sm.vault) {
      plannedObjectCount += countFileChunks(sm.vault.identityByteSize)
      plannedLogicalBytes += sm.vault.identityByteSize
      for (const copy of sm.vault.copies) {
        plannedObjectCount += countFileChunks(copy.byteSize)
        plannedObjectCount += countFileChunks(copy.manifestByteSize)
        plannedLogicalBytes += copy.byteSize + copy.manifestByteSize
      }
    }
    options.onPlanReady?.({
      totalObjectCount: plannedObjectCount,
      totalLogicalBytes: plannedLogicalBytes
    })
    const catalogFile = await processFileInChunks(
      ctx,
      join(captured.canonicalStagingDir, sm.catalog.stagedRelativePath),
      'catalog/vault-catalog.sqlite',
      sm.catalog.byteSize,
      sm.catalog.sha256
    )

    let annotations: BackupSnapshotManifestV1['annotations'] = null
    if (sm.annotations) {
      const ownerMarkerFile = await processFileInChunks(
        ctx,
        join(captured.canonicalStagingDir, sm.annotations.ownerMarkerRelativePath),
        'annotations/.pv_annotations_owner',
        sm.annotations.ownerMarkerByteSize,
        sm.annotations.ownerMarkerSha256
      )
      const journalFile = await processFileInChunks(
        ctx,
        join(captured.canonicalStagingDir, sm.annotations.journalRelativePath),
        'annotations/review-journal.jsonl',
        sm.annotations.journalByteSize,
        sm.annotations.journalSha256
      )
      annotations = {
        ownerMarkerFile,
        journalFile,
        cutSeq: sm.annotations.cutSeq,
        requiredJournalSeq: sm.annotations.requiredJournalSeq
      }
    }

    let vault: BackupSnapshotManifestV1['vault'] = null
    if (sm.vault) {
      const identityFile = await processFileInChunks(
        ctx,
        join(captured.canonicalStagingDir, sm.vault.identityRelativePath),
        'vault/vault.json',
        sm.vault.identityByteSize,
        sm.vault.identitySha256
      )
      const smVault = sm.vault
      const copies: NonNullable<BackupSnapshotManifestV1['vault']>['copies'] = new Array(
        smVault.copies.length
      )
      let nextCopyIndex = 0
      let firstCopyError: unknown = null
      const workerCount = Math.min(CHUNK_TRANSFER_CONCURRENCY, smVault.copies.length)
      const copyWorkers = Array.from({ length: workerCount }, async () => {
        while (true) {
          if (firstCopyError !== null) return
          if (options.signal?.aborted) {
            firstCopyError = new BackupSnapshotError('backup_cancelled', 'Backup cancelled')
            return
          }
          const idx = nextCopyIndex++
          if (idx >= smVault.copies.length) return
          const copy = smVault.copies[idx]!
          try {
            const payloadFile = await processFileInChunks(
              ctx,
              join(smVault.sourceVaultPath, copy.sourcePayloadRelativePath),
              `vault/${copy.sourcePayloadRelativePath}`,
              copy.byteSize,
              copy.sha256,
              true
            )
            const manifestFile = await processFileInChunks(
              ctx,
              join(captured.canonicalStagingDir, copy.stagedManifestRelativePath),
              `vault/${copy.sourceManifestRelativePath}`,
              copy.manifestByteSize,
              copy.manifestSha256
            )
            copies[idx] = {
              sha256: copy.sha256,
              byteSize: copy.byteSize,
              payloadRelativePath: copy.sourcePayloadRelativePath,
              manifestRelativePath: copy.sourceManifestRelativePath,
              payloadFile,
              manifestFile
            }
          } catch (err) {
            if (firstCopyError === null) firstCopyError = err
            return
          }
        }
      })
      await Promise.all(copyWorkers)
      if (firstCopyError !== null) {
        throw firstCopyError
      }
      vault = {
        vaultId: smVault.vaultId,
        vaultName: smVault.vaultName,
        identityFile,
        copies
      }
    }

    const snapshotManifest: BackupSnapshotManifestV1 = BackupSnapshotManifestV1Schema.parse({
      formatVersion: BACKUP_FORMAT_VERSION,
      snapshotId: options.snapshotId,
      repositoryId: repoIdentity.repositoryId,
      createdAtMs: sm.capturedAtMs,
      appVersion: options.appVersion,
      schemaVersion: sm.schemaVersion,
      excludesUnimportedOriginals: true,
      catalogFile,
      annotations,
      vault
    })

    const plaintextManifestBytes = Buffer.from(JSON.stringify(snapshotManifest, null, 2), 'utf8')
    const storedManifestBytes = await codec.encodeManifest(
      plaintextManifestBytes,
      options.snapshotId
    )
    const manifestSha256 = sha256Hex(storedManifestBytes)

    await transport.writeSnapshotManifest(
      options.snapshotId,
      storedManifestBytes,
      options.jobId,
      options.signal,
      codec.manifestFileName
    )

    const readBackManifest = await transport.readSnapshotManifest(
      options.snapshotId,
      options.signal,
      codec.manifestFileName
    )
    if (!readBackManifest || sha256Hex(readBackManifest) !== manifestSha256) {
      throw new BackupSnapshotError(
        'destination_corrupt',
        'Snapshot manifest read-back SHA-256 verification failed'
      )
    }

    let totalLogicalBytes = 0
    let totalStoredBytes = 0
    for (const chunk of ctx.uploadedInThisRun.values()) {
      totalLogicalBytes += chunk.plaintextByteSize
      totalStoredBytes += chunk.storedByteSize
    }

    const verificationScope: BackupVerificationScope = 'full_readback'

    await transport.writeSnapshotCompleteMarker(
      options.snapshotId,
      {
        formatVersion: BACKUP_FORMAT_VERSION,
        schema: 'pv_backup_complete_v1',
        snapshotId: options.snapshotId,
        repositoryId: repoIdentity.repositoryId,
        encryptionMode: codec.encryptionMode,
        manifestObjectId: null,
        manifestSha256,
        totalObjectCount: ctx.uploadedInThisRun.size,
        totalLogicalBytes,
        totalStoredBytes,
        verificationScope,
        completedAtMs: Date.now()
      },
      options.signal
    )

    await transport.removeSnapshotInProgress(options.snapshotId, options.signal)
    await transport.cleanupJobTempFiles?.(options.jobId)
    await transport.cleanupTempDir()

    // Clean up local staging only after terminal completion via centralized safe cleanup
    const cleanupResult = safeCleanupJobStagingDir({
      userDataDir: options.userDataDir,
      jobId: options.jobId,
      expectedSnapshotId: options.snapshotId,
      recordedStagingDir: captured.canonicalStagingDir,
      sourceRoots: options.sourceRoots,
      vaultRoots: options.vaultRoots
    })
    options.onCleanupDiagnostic?.(cleanupResult)

    return {
      repositoryId: repoIdentity.repositoryId,
      snapshotId: options.snapshotId,
      verificationScope,
      writtenChunkCount: ctx.writtenChunkCount,
      reusedChunkCount: ctx.reusedChunkCount,
      totalObjectCount: ctx.uploadedInThisRun.size,
      totalLogicalBytes,
      totalStoredBytes,
      manifestSha256
    }
  } finally {
    if (ownsCodec && codec instanceof Aes256GcmObjectCodec) {
      codec.dispose()
    }
  }
}
