/**
 * Personal Vault — Stage 8B Sub-slice 1B: Persistent Backup Coordinator
 *
 * Orchestrates durable local backups across restarts:
 * - Startup recovery (`initialize()`): transitions stale `capturing`/`running` jobs
 *   to `interrupted`, preserves `.backup-staging/<jobId>/` for `paused`/`interrupted`
 *   jobs, and cleans up terminal/orphaned staging directories.
 * - Pre-flight unavailable destination queueing (`queued_destination_unavailable`)
 *   with zero staging created.
 * - Mid-transfer disconnect pause (`paused`, `pauseReason: 'destination_unavailable'`)
 *   retaining staging and `.pv-snapshot-in-progress.json`.
 * - Resume with staging re-verification, snapshot directory ownership validation,
 *   destination chunk read-back re-verification, and `abandoned` fallback to a new
 *   `snapshotId` when staging is missing, corrupt, or non-reproducible.
 * - Capture-window serialization with `VaultImportCoordinator` via `AsyncCaptureGuard`.
 */

import { createHash, randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import {
  BackupRepositoryIdentityV1Schema,
  isValidBackupSnapshotId,
  type BackupChunkRef,
  type BackupEncryptionKdfParams,
  type BackupEncryptionMode,
  type BackupSnapshotManifestV1
} from '../../../shared/validation/backup-schemas'
import { JournalSecurityError } from '../annotations/journal'
import {
  TERMINAL_BACKUP_JOB_STATUSES,
  type BackupDestinationKind,
  type BackupDestinationRecord,
  type BackupJobRecord,
  type BackupJobUnitRecord,
  type ListBackupJobsOptions,
  type PaginatedBackupResult
} from '../catalog/backup-repository'
import type { CatalogDatabase } from '../catalog/database'
import type { VaultImportCoordinator } from '../vault/coordinator'
import { AsyncCaptureGuard, type BackupCaptureGuard } from './capture-guard'
import { assertContainedBackupReadPath, validateBackupDestinationPath } from './containment'
import {
  resumeBackupWithTransport,
  resumeLocalBackupFromStaging,
  runBackupWithTransport,
  runLocalBackup,
  verifyCapturedStagingIntegrity,
  type RunLocalBackupResult
} from './engine'
import {
  BackupContainmentError,
  BackupRestoreError,
  BackupSnapshotError,
  classifyBackupDestinationFsError
} from './errors'
import {
  createSqlDriveBandwidthMeter,
  createSqlDriveUploadStateStore,
  GoogleDriveTransport
} from './google-drive-transport'
import {
  checkUsbDeviceMismatchReason,
  describeBackupDestinationLocation,
  detectWindowsDriveInfosAsync,
  type BackupFreshnessStatus,
  type BackupLocationType,
  type DriveVolumeInfo
} from './location-info'
import { TransferRateLimiter } from './rate-limiter'
import { findBackupRecoveryKeyFiles } from './recovery-key-files'
import {
  verifyLocalRecoveryPointWithManifest,
  verifyRecoveryPoint,
  verifyRemoteRecoveryPoint,
  verifyRemoteRecoveryPointWithManifest,
  type VerifiedRecoveryPointWithManifest
} from './restore'
import {
  BACKUP_STAGING_DIR_NAME,
  BACKUP_STAGING_ROOT_OWNER_FILE,
  findSymlinkOrJunctionInChain,
  resolveExpectedJobStagingDir,
  safeCleanupJobStagingDir,
  type StagingCleanupResult
} from './staging-cleanup'
import type { CaptureConsistentBackupSnapshotResult } from './snapshot-capture'
import { LocalFsTransport, type LocalBackupTestHooks } from './transport'

export interface BackupCoordinatorGoogleDriveOptions {
  readonly rootFolderId?: string
  readonly getAccessToken: () => Promise<string> | string
  readonly forceRefreshAccessToken?: () => Promise<string> | string
  readonly onAuthExpired?: (reason: string) => void
  readonly requestTimeoutMs?: number
  readonly transferTimeoutMs?: number
  readonly fetchFn?: typeof fetch
  readonly apiBaseUrl?: string
  readonly uploadBaseUrl?: string
  readonly uploadChunkSizeBytes?: number
  readonly resumableThresholdBytes?: number
  readonly retryDelaysMs?: readonly number[]
  readonly nowMs?: () => number
  readonly isAvailable?: (dest: BackupDestinationRecord) => boolean
}

export interface BackupCoordinatorOptions {
  readonly catalog: CatalogDatabase
  readonly userDataDir: string
  readonly appVersion: string
  readonly vaultImportCoordinator?: VaultImportCoordinator
  readonly captureGuard?: BackupCaptureGuard
  readonly workerScriptPath?: string
  readonly appPath?: string | null
  readonly isPackaged?: boolean
  readonly googleDrive?: BackupCoordinatorGoogleDriveOptions
  readonly recoverySecret?: string
  readonly getRecoverySecret?: (dest: BackupDestinationRecord) => string | undefined
  readonly kdfParams?: BackupEncryptionKdfParams
  readonly onCleanupDiagnostic?: (result: StagingCleanupResult) => void
  readonly detectDriveInfo?: (targetPath: string) => DriveVolumeInfo | null
}

export interface ConfigureBackupDestinationInput {
  readonly name: string
  readonly kind: BackupDestinationKind
  readonly targetPath: string | null
  readonly createDirectory?: boolean
  readonly maxBytesPerSecond?: number | null
  readonly dailyBudgetBytes?: number | null
  readonly encryptionMode?: BackupEncryptionMode
}

export interface BackupCoordinatorTestHooks {
  readonly onBeforeReconcile?: (jobId: string, signal: AbortSignal) => Promise<void> | void
  readonly onAfterReconcile?: (jobId: string, signal: AbortSignal) => Promise<void> | void
  readonly onBeforeStagingVerify?: (jobId: string, signal: AbortSignal) => Promise<void> | void
  readonly onBeforeAbandonment?: (jobId: string, signal: AbortSignal) => Promise<void> | void
  readonly onBeforeLaunchTransfer?: (job: BackupJobRecord) => Promise<void> | void
}

export interface StartBackupOptions {
  readonly snapshotId?: string
  readonly hooks?: LocalBackupTestHooks
  readonly coordinatorHooks?: BackupCoordinatorTestHooks
  readonly recoverySecret?: string
  readonly kdfParams?: BackupEncryptionKdfParams
}

export interface BackupInitializeSummary {
  readonly interruptedCount: number
  readonly cleanedStagingDirs: readonly string[]
  readonly refusedStagingDirs?: readonly string[]
}

export interface BackupDestinationStatus {
  readonly destinationId: string
  readonly name: string
  readonly kind: BackupDestinationKind
  readonly targetPath: string | null
  readonly encryptionMode: BackupEncryptionMode
  readonly locationType: BackupLocationType
  readonly displayLabel: string
  readonly folderName: string
  readonly driveLetter: string | null
  readonly driveLabel: string | null
  readonly isConnected: boolean
  readonly freshnessStatus: BackupFreshnessStatus
  readonly lastVerifiedSnapshotId: string | null
  readonly lastVerifiedAtMs: number | null
  readonly latestJobId: string | null
  readonly latestJobStatus: BackupJobRecord['status'] | null
  readonly latestJobErrorCode: string | null
  readonly latestJobErrorMessage: string | null
  readonly deviceMismatchReason?: string | null
}

export interface BackupSummary {
  readonly hasActiveVault: boolean
  readonly activeVaultName: string | null
  readonly activeVaultPath: string | null
  readonly vaultFileCount: number
  readonly vaultLogicalBytes: number
  readonly catalogedFileCount: number
  readonly excludedScannedOnlyCount: number
  readonly catalogApproxBytes: number
  readonly annotationsApproxBytes: number
  readonly estimatedTotalBytes: number
  readonly isCatalogOnly: boolean
  readonly photoCount?: number
  readonly videoCount?: number
  readonly documentCount?: number
  readonly unimportedPhotoCount?: number
  readonly unimportedVideoCount?: number
  readonly unimportedDocumentCount?: number
  readonly unimportedLogicalBytes?: number
  readonly unavailableCount?: number
  readonly unavailableFileLocationIds?: readonly string[]
  readonly excludedCount?: number
  readonly flaggedRecoveryKeyFiles?: ReadonlyArray<{
    readonly fileName: string
    readonly filePath: string
    readonly fileLocationId?: string
    readonly sha256?: string
    readonly isInVault: boolean
    readonly isExcludedFromBackup?: boolean
  }>
}

type AbortIntent = 'pause' | 'cancel' | 'shutdown' | null
type OperationPhase = 'preparing' | 'reconciling' | 'verifying_staging' | 'running'

interface ActiveOperation {
  readonly token: number
  readonly kind: 'start' | 'resume'
  readonly destinationId: string
  jobId: string | null
  phase: OperationPhase
  readonly abortController: AbortController
  abortIntent: AbortIntent
  readonly donePromise: Promise<BackupJobRecord | null>
  readonly resolveDone: (job: BackupJobRecord | null) => void
  readonly rejectDone: (err: unknown) => void
  settled: boolean
}

function generateSnapshotId(): string {
  const iso = new Date().toISOString().replace(/[:.]/g, '-')
  return `${iso}_${randomUUID().slice(0, 8)}`
}

function collectManifestObjectIds(manifest: BackupSnapshotManifestV1): Set<string> {
  const ids = new Set<string>()
  for (const c of manifest.catalogFile.chunks) ids.add(c.objectId.toLowerCase())
  if (manifest.annotations) {
    for (const c of manifest.annotations.ownerMarkerFile.chunks) ids.add(c.objectId.toLowerCase())
    for (const c of manifest.annotations.journalFile.chunks) ids.add(c.objectId.toLowerCase())
  }
  if (manifest.vault) {
    for (const c of manifest.vault.identityFile.chunks) ids.add(c.objectId.toLowerCase())
    for (const copy of manifest.vault.copies) {
      for (const c of copy.payloadFile.chunks) ids.add(c.objectId.toLowerCase())
      for (const c of copy.manifestFile.chunks) ids.add(c.objectId.toLowerCase())
    }
  }
  return ids
}

export class BackupCoordinator {
  private readonly catalog: CatalogDatabase
  private readonly userDataDir: string
  private readonly appVersion: string
  private readonly captureGuard: BackupCaptureGuard
  private readonly workerScriptPath?: string
  private readonly appPath?: string | null
  private readonly isPackaged?: boolean
  private readonly googleDrive?: BackupCoordinatorGoogleDriveOptions
  private readonly recoverySecret?: string
  private readonly getRecoverySecret?: (dest: BackupDestinationRecord) => string | undefined
  private readonly kdfParams?: BackupEncryptionKdfParams
  private readonly onCleanupDiagnostic?: (result: StagingCleanupResult) => void
  private readonly detectDriveInfo?: (targetPath: string) => DriveVolumeInfo | null
  private readonly cleanupDiagnostics: StagingCleanupResult[] = []
  private readonly secretCache = new Map<string, string>()
  private readonly events = new EventEmitter()

  private activeOp: ActiveOperation | null = null
  private nextOpToken = 0
  private completionPromise: Promise<BackupJobRecord | null> | null = null
  private isShutdown = false
  private updateInstallPending = false

  public constructor(options: BackupCoordinatorOptions) {
    this.catalog = options.catalog
    this.userDataDir = options.userDataDir
    this.appVersion = options.appVersion
    this.captureGuard = options.captureGuard ?? new AsyncCaptureGuard()
    this.workerScriptPath = options.workerScriptPath
    this.appPath = options.appPath
    this.isPackaged = options.isPackaged
    this.googleDrive = options.googleDrive
    this.recoverySecret = options.recoverySecret
    this.getRecoverySecret = options.getRecoverySecret
    this.kdfParams = options.kdfParams
    this.onCleanupDiagnostic = options.onCleanupDiagnostic
    this.detectDriveInfo = options.detectDriveInfo

    if (options.vaultImportCoordinator) {
      options.vaultImportCoordinator.setCaptureGuard(this.captureGuard)
    }
  }

  public getCaptureGuard(): BackupCaptureGuard {
    return this.captureGuard
  }

  public getCleanupDiagnostics(): readonly StagingCleanupResult[] {
    return [...this.cleanupDiagnostics]
  }

  private recordCleanupDiagnostic(result: StagingCleanupResult): void {
    if (result.status === 'refused' || result.status === 'failed') {
      this.cleanupDiagnostics.push(result)
      if (this.cleanupDiagnostics.length > 100) {
        this.cleanupDiagnostics.shift()
      }
      this.onCleanupDiagnostic?.(result)
    }
  }

  private getStagingRoot(): string {
    return join(this.userDataDir, BACKUP_STAGING_DIR_NAME)
  }

  private getJobStagingDir(jobId: string): string {
    return resolveExpectedJobStagingDir(this.userDataDir, jobId)
  }

  private cleanupStagingDirSafe(params: {
    readonly jobId: string
    readonly snapshotId?: string | null
    readonly recordedStagingDir?: string | null
    readonly activeOrPreservedJobIds?: ReadonlySet<string>
    readonly allowOrphanManifestWithoutJobIdMatch?: boolean
  }): StagingCleanupResult {
    const { sourceRoots, vaultRoots } = this.getSourceAndVaultRoots()
    const result = safeCleanupJobStagingDir({
      userDataDir: this.userDataDir,
      jobId: params.jobId,
      expectedSnapshotId: params.snapshotId,
      recordedStagingDir: params.recordedStagingDir,
      sourceRoots,
      vaultRoots,
      activeOrPreservedJobIds: params.activeOrPreservedJobIds,
      allowOrphanManifestWithoutJobIdMatch: params.allowOrphanManifestWithoutJobIdMatch
    })
    this.recordCleanupDiagnostic(result)
    return result
  }

  /**
   * Startup recovery:
   * - Transitions stale `capturing`/`running` jobs to `interrupted`.
   * - Preserves `.backup-staging/<jobId>/` for `paused` and `interrupted` jobs.
   * - Safely deletes staging directories only for terminal/queued jobs or orphaned dirs,
   *   refusing symlinks, junctions, path escapes, or manifests owned by preserved jobs.
   */
  public initialize(): BackupInitializeSummary {
    const repo = this.catalog.getBackupRepository()
    const interruptedCount = repo.markRunningJobsAsInterrupted()
    this.pruneTerminalOperationalRecordsSafe()

    const cleanedStagingDirs: string[] = []
    const refusedStagingDirs: string[] = []
    const stagingRoot = this.getStagingRoot()

    try {
      if (!findSymlinkOrJunctionInChain(this.userDataDir)) {
        const rootStat = lstatSync(stagingRoot, { throwIfNoEntry: false })
        if (rootStat && !rootStat.isSymbolicLink() && rootStat.isDirectory()) {
          const canonicalRoot = realpathSync(stagingRoot)
          const preservedJobIds = new Set(
            repo
              .getResumableJobs()
              .filter((j) => j.status === 'paused' || j.status === 'interrupted')
              .map((j) => j.id)
          )

          for (const entry of readdirSync(canonicalRoot, { withFileTypes: true })) {
            if (entry.name === BACKUP_STAGING_ROOT_OWNER_FILE) continue
            const entryPath = join(canonicalRoot, entry.name)
            const entryStat = lstatSync(entryPath, { throwIfNoEntry: false })
            if (!entryStat) continue

            if (entryStat.isSymbolicLink()) {
              const refused: StagingCleanupResult = {
                status: 'refused',
                jobId: entry.name,
                expectedPath: entryPath,
                recordedPath: null,
                reason: 'symlink_or_junction_rejected',
                diagnostic: `Refused orphan staging cleanup: "${entryPath}" is a symbolic link or directory junction`
              }
              this.recordCleanupDiagnostic(refused)
              refusedStagingDirs.push(entry.name)
              continue
            }

            if (!entryStat.isDirectory()) continue

            const job = repo.getJob(entry.name)
            if (
              job &&
              (job.status === 'paused' ||
                job.status === 'interrupted' ||
                job.status === 'capturing' ||
                job.status === 'running')
            ) {
              preservedJobIds.add(job.id)
              continue
            }

            const res = this.cleanupStagingDirSafe({
              jobId: entry.name,
              snapshotId: job?.snapshotId ?? null,
              recordedStagingDir: job?.stagingDir ?? null,
              activeOrPreservedJobIds: preservedJobIds,
              allowOrphanManifestWithoutJobIdMatch: job === null
            })
            if (res.status === 'cleaned') {
              cleanedStagingDirs.push(entry.name)
            } else if (res.status === 'refused' || res.status === 'failed') {
              refusedStagingDirs.push(entry.name)
            }
          }
        }
      }
    } catch (err) {
      this.recordCleanupDiagnostic({
        status: 'failed',
        jobId: 'initialize',
        expectedPath: stagingRoot,
        recordedPath: null,
        reason: 'io_error',
        diagnostic: `Failed to scan staging root "${stagingRoot}" during initialize(): ${err instanceof Error ? err.message : String(err)}`
      })
    }

    return { interruptedCount, cleanedStagingDirs, refusedStagingDirs }
  }

  private pruneTerminalOperationalRecordsSafe(): void {
    try {
      this.catalog.getBackupRepository().pruneTerminalOperationalRecords()
    } catch {
      // Non-fatal maintenance: never fail backup completion/cancellation/startup
    }
  }

  public setUpdateInstallPending(pending: boolean): void {
    this.updateInstallPending = pending
  }

  public hasActiveJob(): boolean {
    return this.activeOp !== null
  }

  public isRunningJob(): boolean {
    return this.activeOp !== null
  }

  public async waitForActiveJobToFinish(): Promise<void> {
    while (this.activeOp !== null) {
      const pending = this.activeOp.donePromise
      try {
        await pending
      } catch {
        // Job state is persisted in SQLite.
      }
    }
  }

  public getActiveBackupJob(): BackupJobRecord | null {
    const jobId = this.activeOp?.jobId
    if (!jobId) return null
    const job = this.catalog.getBackupRepository().getJob(jobId)
    if (!job || TERMINAL_BACKUP_JOB_STATUSES.has(job.status)) {
      return null
    }
    return job
  }

  private isCurrentOperation(token: number): boolean {
    return this.activeOp !== null && this.activeOp.token === token
  }

  private beginOperation(
    kind: 'start' | 'resume',
    destinationId: string,
    jobId: string | null
  ): ActiveOperation {
    if (this.isShutdown) {
      throw new Error('BackupCoordinator has been shut down')
    }
    if (this.updateInstallPending) {
      throw new Error(
        kind === 'start'
          ? 'Cannot start backup while an application update is installing'
          : 'Cannot resume backup while an application update is installing'
      )
    }
    if (this.activeOp !== null) {
      throw new Error('A backup job is already active or starting')
    }

    let resolveDone!: (job: BackupJobRecord | null) => void
    let rejectDone!: (err: unknown) => void
    const donePromise = new Promise<BackupJobRecord | null>((resolve, reject) => {
      resolveDone = resolve
      rejectDone = reject
    })
    // Prevent unhandled rejection warnings when callers only await startBackup()/resumeBackup()
    donePromise.catch(() => {})

    const op: ActiveOperation = {
      token: ++this.nextOpToken,
      kind,
      destinationId,
      jobId,
      phase: 'preparing',
      abortController: new AbortController(),
      abortIntent: null,
      donePromise,
      resolveDone,
      rejectDone,
      settled: false
    }
    this.completionPromise = null
    this.activeOp = op
    return op
  }

  private releaseOperation(
    op: ActiveOperation,
    outcome:
      | { readonly type: 'resolve'; readonly value: BackupJobRecord | null }
      | { readonly type: 'reject'; readonly error: unknown }
  ): void {
    if (this.activeOp?.token === op.token) {
      this.activeOp = null
    }
    if (!op.settled) {
      op.settled = true
      if (outcome.type === 'resolve') {
        op.resolveDone(outcome.value)
      } else {
        op.rejectDone(outcome.error)
      }
    }
  }

  public onProgress(listener: (job: BackupJobRecord) => void): () => void {
    this.events.on('progress', listener)
    return () => {
      this.events.off('progress', listener)
    }
  }

  private emitProgress(job: BackupJobRecord): void {
    this.events.emit('progress', job)
  }

  public async waitForCompletion(): Promise<BackupJobRecord | null> {
    if (this.completionPromise) {
      return await this.completionPromise
    }
    return null
  }

  // ---------------------------------------------------------------------------
  // Destination & Job Queries
  // ---------------------------------------------------------------------------

  public configureDestination(input: ConfigureBackupDestinationInput): BackupDestinationRecord {
    if (input.kind === 'google_drive' && input.encryptionMode === 'none') {
      throw new BackupContainmentError(
        'Google Drive backups must remain protected with a recovery key'
      )
    }
    let resolvedEncryptionMode: BackupEncryptionMode =
      input.encryptionMode ?? (input.kind === 'google_drive' ? 'aes-256-gcm-v1' : 'none')
    if (input.kind === 'local_fs' || input.kind === 'drive_for_desktop') {
      const trimmedTarget = input.targetPath?.trim() ?? ''
      if (!trimmedTarget) {
        throw new BackupContainmentError('Local backup destination requires a non-empty targetPath')
      }
      const { sourceRoots, vaultRoots } = this.getSourceAndVaultRoots()
      try {
        const canonicalDest = validateBackupDestinationPath({
          destinationDir: trimmedTarget,
          sourceRoots,
          vaultRoots,
          userDataDir: this.userDataDir,
          allowUnavailableDestination: !input.createDirectory
        })
        if (input.createDirectory && !existsSync(canonicalDest)) {
          mkdirSync(canonicalDest, { recursive: true })
        }
        if (existsSync(canonicalDest)) {
          const repoIdentityPath = assertContainedBackupReadPath(
            canonicalDest,
            ['repository.json'],
            'file',
            { allowMissing: true }
          )
          if (repoIdentityPath) {
            let parsedIdentity
            try {
              parsedIdentity = BackupRepositoryIdentityV1Schema.parse(
                JSON.parse(readFileSync(repoIdentityPath, 'utf8'))
              )
            } catch {
              throw new BackupContainmentError(
                'Existing backup destination repository.json is damaged or unreadable. Existing backup files were left untouched.'
              )
            }
            if (
              input.encryptionMode !== undefined &&
              input.encryptionMode !== parsedIdentity.encryptionMode
            ) {
              throw new BackupContainmentError(
                parsedIdentity.encryptionMode === 'aes-256-gcm-v1'
                  ? 'This folder already contains an encrypted backup protected with a recovery key. Keep recovery-key protection enabled or choose a new empty folder.'
                  : 'This folder already contains an unencrypted backup. Encryption cannot be changed on an existing backup—keep its current setting or choose a new empty folder.'
              )
            }
            resolvedEncryptionMode = parsedIdentity.encryptionMode
          }
        }
      } catch (err) {
        if (err instanceof BackupContainmentError) {
          throw err
        }
        if (
          input.createDirectory ||
          classifyBackupDestinationFsError(err) !== 'destination_unavailable'
        ) {
          throw err
        }
      }
    }
    return this.catalog.getBackupRepository().createDestination({
      name: input.name,
      kind: input.kind,
      targetPath: input.targetPath,
      maxBytesPerSecond: input.maxBytesPerSecond,
      dailyBudgetBytes: input.dailyBudgetBytes,
      encryptionMode: resolvedEncryptionMode
    })
  }

  public getBackupSummary(): BackupSummary {
    const db = this.catalog.getRawDb()
    const vaultRow = db
      .prepare(
        'SELECT vault_id, vault_path, name FROM vaults WHERE is_active = 1 ORDER BY updated_at_ms DESC LIMIT 1'
      )
      .get() as { vault_id: string; vault_path: string; name: string } | undefined

    const recoveryKeyFiles = findBackupRecoveryKeyFiles(db, vaultRow)
    const recoveryKeyIds = new Set(recoveryKeyFiles.map((file) => file.fileLocationId))
    const recoveryKeyCopyShas = recoveryKeyFiles.flatMap((file) =>
      file.sha256 ? [file.sha256] : []
    )

    let vaultFileCount = 0
    let vaultLogicalBytes = 0
    let excludedShaSet = new Set<string>()
    if (vaultRow) {
      excludedShaSet = new Set([
        ...this.catalog.getBackupRepository().listExcludedVaultCopySha256s(vaultRow.vault_id),
        ...recoveryKeyCopyShas
      ])
      const vaultCopyRows = db
        .prepare('SELECT lower(sha256) AS sha256, byte_size FROM vault_copies WHERE vault_id = ?')
        .all(vaultRow.vault_id) as Array<{ sha256: string; byte_size: number }>
      for (const vcRow of vaultCopyRows) {
        if (excludedShaSet.has(vcRow.sha256)) continue
        vaultFileCount += 1
        vaultLogicalBytes += Number(vcRow.byte_size ?? 0)
      }
    }

    const catalogedRow = db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM file_locations fl
         JOIN discovery_observations d ON d.file_location_id = fl.id AND d.is_current = 1`
      )
      .get() as { cnt: number } | undefined
    const catalogedFileCount = Number(catalogedRow?.cnt ?? 0)

    let excludedScannedOnlyCount = catalogedFileCount
    if (vaultRow) {
      const excludedRow = db
        .prepare(
          `SELECT COUNT(*) AS cnt
           FROM file_locations fl
           JOIN discovery_observations d ON d.file_location_id = fl.id AND d.is_current = 1
           LEFT JOIN hash_observations h
             ON h.discovery_observation_id = d.id
            AND h.is_active = 1
            AND h.observed_byte_size = d.byte_size
           LEFT JOIN vault_copies vc
             ON vc.vault_id = ?
            AND vc.sha256 = h.sha256
            AND vc.byte_size = d.byte_size
           WHERE vc.id IS NULL`
        )
        .get(vaultRow.vault_id) as { cnt: number } | undefined
      excludedScannedOnlyCount = Number(excludedRow?.cnt ?? 0)
    }

    const readFileSizeBestEffort = (filePath: string): number => {
      try {
        return existsSync(filePath) ? statSync(filePath).size : 0
      } catch {
        return 0
      }
    }

    const catalogPath = this.catalog.getCatalogPath()
    const catalogApproxBytes =
      readFileSizeBestEffort(catalogPath) + readFileSizeBestEffort(`${catalogPath}-wal`)
    const annotationsDir = join(this.userDataDir, 'annotations')
    const annotationsApproxBytes =
      readFileSizeBestEffort(join(annotationsDir, '.pv_annotations_owner')) +
      readFileSizeBestEffort(join(annotationsDir, 'review-journal.jsonl'))

    const mediaRows = db
      .prepare(
        `SELECT
           fl.id AS file_location_id,
           COALESCE(fl.media_kind, fl.category) AS effective_kind,
           fl.original_path AS original_path,
           d.byte_size AS byte_size,
           ${vaultRow ? "LOWER(COALESCE(h.sha256, vc.sha256, ''))" : "LOWER(COALESCE(h.sha256, ''))"} AS file_sha256,
           ${vaultRow ? 'CASE WHEN vc.id IS NOT NULL THEN 1 ELSE 0 END' : '0'} AS is_imported
         FROM file_locations fl
         JOIN discovery_observations d ON d.file_location_id = fl.id AND d.is_current = 1
         LEFT JOIN hash_observations h
           ON h.discovery_observation_id = d.id
          AND h.is_active = 1
          AND h.observed_byte_size = d.byte_size
         ${
           vaultRow
             ? `LEFT JOIN vault_copies vc
                  ON vc.vault_id = ?
                 AND vc.sha256 = h.sha256
                 AND vc.byte_size = d.byte_size`
             : ''
         }`
      )
      .all(...(vaultRow ? [vaultRow.vault_id] : [])) as Array<{
      file_location_id: string
      effective_kind: string
      original_path: string
      byte_size: number
      file_sha256: string
      is_imported: number
    }>

    let photoCount = 0
    let videoCount = 0
    let documentCount = 0
    let unimportedPhotoCount = 0
    let unimportedVideoCount = 0
    let unimportedDocumentCount = 0
    let unimportedLogicalBytes = 0
    let unavailableCount = 0
    const unavailableFileLocationIds: string[] = []
    for (const row of mediaRows) {
      const fileSha = row.file_sha256 ? row.file_sha256.toLowerCase() : ''
      if (recoveryKeyIds.has(String(row.file_location_id))) {
        if (!row.is_imported) excludedScannedOnlyCount = Math.max(0, excludedScannedOnlyCount - 1)
        continue
      }
      if (row.is_imported && excludedShaSet.has(fileSha)) continue

      if (row.effective_kind === 'video') {
        videoCount += 1
        if (!row.is_imported) unimportedVideoCount += 1
      } else if (row.effective_kind === 'document') {
        documentCount += 1
        if (!row.is_imported) unimportedDocumentCount += 1
      } else {
        photoCount += 1
        if (!row.is_imported) unimportedPhotoCount += 1
      }
      if (!row.is_imported) {
        if (!existsSync(row.original_path)) {
          unavailableCount += 1
          unavailableFileLocationIds.push(String(row.file_location_id))
        } else {
          unimportedLogicalBytes += Math.max(0, Number(row.byte_size ?? 0))
        }
      }
    }

    return {
      hasActiveVault: Boolean(vaultRow),
      activeVaultName: vaultRow?.name ?? null,
      activeVaultPath: vaultRow?.vault_path ?? null,
      vaultFileCount,
      vaultLogicalBytes,
      catalogedFileCount,
      excludedScannedOnlyCount,
      catalogApproxBytes,
      annotationsApproxBytes,
      estimatedTotalBytes: vaultLogicalBytes + catalogApproxBytes + annotationsApproxBytes,
      isCatalogOnly: vaultFileCount === 0,
      photoCount,
      videoCount,
      documentCount,
      unimportedPhotoCount,
      unimportedVideoCount,
      unimportedDocumentCount,
      unimportedLogicalBytes,
      unavailableCount,
      ...(unavailableFileLocationIds.length > 0 ? { unavailableFileLocationIds } : {}),
      excludedCount: excludedScannedOnlyCount,
      flaggedRecoveryKeyFiles: recoveryKeyFiles.map((file) => ({
        ...file,
        isExcludedFromBackup: true
      }))
    }
  }

  public computeCurrentLibraryFingerprint(): string {
    const db = this.catalog.getRawDb()
    const vaultRow = db
      .prepare(
        'SELECT vault_id, vault_path, name FROM vaults WHERE is_active = 1 ORDER BY updated_at_ms DESC LIMIT 1'
      )
      .get() as { vault_id: string; vault_path: string; name: string } | undefined

    const recoveryKeyFiles = findBackupRecoveryKeyFiles(db, vaultRow)
    const recoveryKeyIds = new Set(recoveryKeyFiles.map((file) => file.fileLocationId))
    const excludedShas = Array.from(
      new Set([
        ...(vaultRow
          ? this.catalog.getBackupRepository().listExcludedVaultCopySha256s(vaultRow.vault_id)
          : []),
        ...recoveryKeyFiles.flatMap((file) => (file.sha256 ? [file.sha256] : []))
      ])
    ).sort()
    const excludedSet = new Set(excludedShas)

    const vaultCopies = vaultRow
      ? (
          db
            .prepare(
              `SELECT lower(sha256) AS sha256, byte_size, relative_path, manifest_relative_path
               FROM vault_copies
               WHERE vault_id = ?
               ORDER BY sha256 ASC, relative_path ASC`
            )
            .all(vaultRow.vault_id) as Array<{
            sha256: string
            byte_size: number
            relative_path: string
            manifest_relative_path: string
          }>
        ).filter((row) => !excludedSet.has(row.sha256))
      : []

    const fileRows = (
      db
        .prepare(
          `SELECT
             fl.id AS file_location_id,
             fl.original_path AS original_path,
             fl.category AS category,
             COALESCE(fl.media_kind, fl.category) AS media_kind,
             d.byte_size AS byte_size,
             d.filesystem_mtime_ms AS filesystem_mtime_ms,
             LOWER(COALESCE(h.sha256, '')) AS sha256
           FROM file_locations fl
           JOIN discovery_observations d ON d.file_location_id = fl.id AND d.is_current = 1
           LEFT JOIN hash_observations h
             ON h.discovery_observation_id = d.id
            AND h.is_active = 1
           ORDER BY fl.id ASC`
        )
        .all() as Array<{
        file_location_id: number
        original_path: string
        category: string
        media_kind: string
        byte_size: number
        filesystem_mtime_ms: number | null
        sha256: string
      }>
    ).filter(
      (row) => !recoveryKeyIds.has(String(row.file_location_id)) && !excludedSet.has(row.sha256)
    )

    const existingTables = new Set(
      (
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
          name: string
        }>
      ).map((r) => r.name)
    )

    const safeAll = <T>(tableName: string, sql: string): T[] => {
      if (!existingTables.has(tableName)) return []
      return db.prepare(sql).all() as T[]
    }

    const annotationsJournalPath = join(this.userDataDir, 'annotations', 'review-journal.jsonl')
    let journalDigest: { size: number; sha256: string } | null = null
    if (existsSync(annotationsJournalPath)) {
      try {
        const buf = readFileSync(annotationsJournalPath)
        journalDigest = {
          size: buf.length,
          sha256: createHash('sha256').update(buf).digest('hex')
        }
      } catch {
        journalDigest = null
      }
    }

    const journalOpsRow = safeAll<{ cnt: number; max_seq: number }>(
      'journal_operations',
      'SELECT COUNT(*) AS cnt, COALESCE(MAX(entry_seq), 0) AS max_seq FROM journal_operations'
    )[0]
    const journalCheckpointRow = safeAll<{ last_applied_seq: number }>(
      'journal_checkpoints',
      'SELECT last_applied_seq FROM journal_checkpoints WHERE singleton_id = 1'
    )[0]

    const metadataDigest = {
      annotations: safeAll(
        'photo_annotations',
        'SELECT file_location_id, rating, flag, version, updated_at_ms FROM photo_annotations WHERE is_current = 1 ORDER BY file_location_id ASC'
      ),
      collections: safeAll(
        'collections',
        'SELECT id, name, updated_at_ms FROM collections ORDER BY id ASC'
      ),
      collectionMembers: safeAll(
        'collection_memberships',
        'SELECT collection_id, file_location_id, updated_at_ms FROM collection_memberships WHERE is_current = 1 ORDER BY collection_id ASC, file_location_id ASC'
      ),
      docExtractions: safeAll(
        'document_extractions',
        'SELECT file_location_id, content_sha256, extraction_status, extracted_char_count, extracted_at_ms FROM document_extractions WHERE is_current = 1 ORDER BY file_location_id ASC'
      ),
      docOcr: safeAll(
        'document_ocr_extractions',
        'SELECT file_location_id, content_sha256, ocr_status, extracted_char_count, extracted_at_ms FROM document_ocr_extractions WHERE is_current = 1 ORDER BY file_location_id ASC'
      ),
      docClassifications: safeAll(
        'document_classifications',
        'SELECT file_location_id, content_sha256, purpose_status, origin_status, is_clutter_candidate, has_personal_veto, created_at_ms FROM document_classifications WHERE is_current = 1 ORDER BY file_location_id ASC'
      ),
      docOverrides: safeAll(
        'document_classification_overrides',
        'SELECT file_location_id, content_sha256, clutter_override, override_version, updated_at_ms FROM document_classification_overrides WHERE is_current = 1 ORDER BY file_location_id ASC'
      ),
      savedEvents: safeAll(
        'saved_events',
        'SELECT id, name, date_from, date_to, updated_at_ms FROM saved_events ORDER BY id ASC'
      ),
      savedPlaces: safeAll(
        'saved_places',
        'SELECT id, name, updated_at_ms FROM saved_places ORDER BY id ASC'
      ),
      photoUserPlaces: safeAll(
        'photo_user_places',
        'SELECT file_location_id, place_id, place_label, updated_at_ms FROM photo_user_places ORDER BY file_location_id ASC'
      )
    }

    const payload = {
      version: 1,
      activeVault: vaultRow ?? null,
      excludedShas,
      vaultCopies,
      fileRows,
      journalDigest,
      journalOps: journalOpsRow ?? null,
      journalCheckpointSeq: journalCheckpointRow?.last_applied_seq ?? 0,
      metadataDigest
    }

    return createHash('sha256').update(JSON.stringify(payload)).digest('hex')
  }

  public setVaultCopyExclusion(input: {
    readonly sha256: string
    readonly excluded: boolean
    readonly fileName?: string
  }): { readonly excluded: boolean; readonly sha256: string } {
    const db = this.catalog.getRawDb()
    const vaultRow = db
      .prepare(
        'SELECT vault_id FROM vaults WHERE is_active = 1 ORDER BY updated_at_ms DESC LIMIT 1'
      )
      .get() as { vault_id: string } | undefined
    if (!vaultRow) {
      throw new Error('No active library copy folder is configured yet.')
    }
    const normalizedSha = input.sha256.trim().toLowerCase()
    this.catalog.getBackupRepository().setVaultCopyExclusion({
      vaultId: vaultRow.vault_id,
      sha256: normalizedSha,
      excluded: input.excluded,
      fileName: input.fileName
    })
    return {
      excluded: input.excluded,
      sha256: normalizedSha
    }
  }

  public async getDestinationStatusesAsync(): Promise<BackupDestinationStatus[]> {
    const repo = this.catalog.getBackupRepository()
    const destinations = repo.listDestinations({ enabledOnly: true })
    const needsDriveProbe =
      !this.detectDriveInfo &&
      process.platform === 'win32' &&
      destinations.some((d) => d.kind === 'local_fs' && d.targetPath)
    const driveMap = needsDriveProbe ? await detectWindowsDriveInfosAsync(false) : null
    const detectFn =
      this.detectDriveInfo ??
      (driveMap
        ? (targetPath: string): DriveVolumeInfo | null => {
            const m = /^([A-Za-z]:)/.exec(targetPath.trim())
            return m?.[1] ? (driveMap.get(m[1].toUpperCase()) ?? null) : null
          }
        : undefined)
    return this.buildDestinationStatuses(destinations, detectFn)
  }

  public getDestinationStatuses(): BackupDestinationStatus[] {
    const repo = this.catalog.getBackupRepository()
    const destinations = repo.listDestinations({ enabledOnly: true })
    return this.buildDestinationStatuses(destinations, this.detectDriveInfo)
  }

  private buildDestinationStatuses(
    destinations: readonly BackupDestinationRecord[],
    detectFn?: (targetPath: string) => DriveVolumeInfo | null
  ): BackupDestinationStatus[] {
    const repo = this.catalog.getBackupRepository()
    const currentFingerprint = this.computeCurrentLibraryFingerprint()

    return destinations.map((dest) => {
      const deviceMismatchReason =
        dest.kind === 'local_fs'
          ? checkUsbDeviceMismatchReason(dest, {
              userDataDir: this.userDataDir,
              detectDriveInfo: detectFn
            })
          : null
      let available: boolean
      try {
        available = deviceMismatchReason ? false : this.checkDestinationAvailable(dest)
      } catch {
        available = false
      }

      const described = describeBackupDestinationLocation(dest, {
        detectDriveInfo: detectFn,
        isConnected: available
      })

      const latestJob =
        repo.listJobs({ destinationId: dest.id, limit: 1, offset: 0 }).items[0] ?? null

      let freshnessStatus: BackupFreshnessStatus
      if (dest.kind !== 'google_drive' && !described.isConnected) {
        freshnessStatus = 'disconnected'
      } else if (!dest.lastVerifiedSnapshotId || !dest.lastVerifiedAtMs) {
        freshnessStatus = 'never_backed_up'
      } else if (!dest.lastVerifiedFingerprint) {
        freshnessStatus = 'unknown'
      } else if (dest.lastVerifiedFingerprint === currentFingerprint) {
        freshnessStatus = 'up_to_date'
      } else {
        freshnessStatus = 'changes_to_back_up'
      }

      return {
        destinationId: dest.id,
        name: dest.name,
        kind: dest.kind,
        targetPath: dest.targetPath,
        encryptionMode: dest.encryptionMode,
        locationType: described.locationType,
        displayLabel: described.displayLabel,
        folderName: described.folderName,
        driveLetter: described.driveLetter,
        driveLabel: described.driveLabel,
        isConnected: described.isConnected,
        freshnessStatus,
        lastVerifiedSnapshotId: dest.lastVerifiedSnapshotId,
        lastVerifiedAtMs: dest.lastVerifiedAtMs,
        latestJobId: latestJob?.id ?? null,
        latestJobStatus: latestJob?.status ?? null,
        latestJobErrorCode: latestJob?.errorCode ?? null,
        latestJobErrorMessage: latestJob?.errorMessage ?? null,
        deviceMismatchReason
      }
    })
  }

  public recordSnapshotVerification(input: {
    readonly destinationKind: 'local_fs' | 'google_drive'
    readonly targetPath: string
    readonly snapshotId: string
    readonly repositoryId?: string | null
    readonly verifiedAtMs?: number
  }): number {
    const verifiedAtMs = input.verifiedAtMs ?? Date.now()
    const repo = this.catalog.getBackupRepository()
    const destinations = repo.listDestinations({ enabledOnly: true })
    const normalizedTarget =
      input.destinationKind === 'local_fs'
        ? resolve(input.targetPath).toLowerCase()
        : input.targetPath.trim()

    for (const dest of destinations) {
      if (!dest.targetPath) continue
      const matches =
        input.destinationKind === 'google_drive'
          ? dest.kind === 'google_drive' && dest.targetPath.trim() === normalizedTarget
          : (dest.kind === 'local_fs' || dest.kind === 'drive_for_desktop') &&
            resolve(dest.targetPath).toLowerCase() === normalizedTarget
      if (!matches) continue
      repo.recordSnapshotVerification({
        destinationId: dest.id,
        snapshotId: input.snapshotId,
        repositoryId: input.repositoryId,
        verifiedAtMs
      })
    }
    return verifiedAtMs
  }

  public getDestination(id: string): BackupDestinationRecord | null {
    return this.catalog.getBackupRepository().getDestination(id)
  }

  public listDestinations(options?: { readonly enabledOnly?: boolean }): BackupDestinationRecord[] {
    return this.catalog.getBackupRepository().listDestinations(options)
  }

  public getJob(jobId: string): BackupJobRecord | null {
    return this.catalog.getBackupRepository().getJob(jobId)
  }

  public listJobs(options?: ListBackupJobsOptions): PaginatedBackupResult<BackupJobRecord> {
    return this.catalog.getBackupRepository().listJobs(options)
  }

  public getJobUnits(jobId: string): BackupJobUnitRecord[] {
    return this.catalog.getBackupRepository().listJobUnits(jobId)
  }

  // ---------------------------------------------------------------------------
  // Pre-flight & Execution
  // ---------------------------------------------------------------------------

  private getSourceAndVaultRoots(): { sourceRoots: string[]; vaultRoots: string[] } {
    const sourceRoots = this.catalog.getAllSourceRoots()
    const rows = this.catalog.getRawDb().prepare('SELECT vault_path FROM vaults').all() as Array<{
      vault_path: string
    }>
    const vaultRoots = rows.map((r) => r.vault_path)
    return { sourceRoots, vaultRoots }
  }

  private checkDestinationAvailable(dest: BackupDestinationRecord): boolean {
    if (dest.kind === 'google_drive') {
      if (!this.googleDrive) return false
      return this.googleDrive.isAvailable ? this.googleDrive.isAvailable(dest) : true
    }
    if (dest.kind !== 'local_fs' && dest.kind !== 'drive_for_desktop') {
      return false
    }
    if (!dest.targetPath) {
      return false
    }

    const { sourceRoots, vaultRoots } = this.getSourceAndVaultRoots()
    try {
      validateBackupDestinationPath({
        destinationDir: dest.targetPath,
        sourceRoots,
        vaultRoots,
        userDataDir: this.userDataDir
      })
    } catch (err) {
      if (err instanceof JournalSecurityError) {
        return false
      }
      if (err instanceof BackupContainmentError) {
        throw err
      }
      if (classifyBackupDestinationFsError(err) === 'destination_unavailable') {
        return false
      }
      throw err
    }

    if (existsSync(dest.targetPath)) {
      try {
        accessSync(dest.targetPath, constants.R_OK | constants.W_OK)
        return true
      } catch (err) {
        if (classifyBackupDestinationFsError(err) === 'destination_unavailable') {
          return false
        }
        throw err
      }
    }

    // If this destination already has a repositoryId, its folder disappearing means
    // the drive/share was disconnected. If it has no repositoryId yet, require its
    // immediate parent directory (mount/share root) to exist.
    if (dest.repositoryId !== null) {
      return false
    }
    return existsSync(dirname(dest.targetPath))
  }

  private resolveRecoverySecret(
    dest: BackupDestinationRecord,
    overrideSecret?: string
  ): string | undefined {
    if (overrideSecret) {
      this.secretCache.set(dest.id, overrideSecret)
      return overrideSecret
    }
    return this.secretCache.get(dest.id) ?? this.getRecoverySecret?.(dest) ?? this.recoverySecret
  }

  private createGoogleDriveTransport(
    dest: BackupDestinationRecord,
    jobId: string,
    rateLimiter?: TransferRateLimiter,
    hooks?: LocalBackupTestHooks
  ): GoogleDriveTransport {
    if (!this.googleDrive) {
      throw new BackupSnapshotError(
        'destination_unavailable',
        'Google Drive transport is not configured on BackupCoordinator'
      )
    }
    const repo = this.catalog.getBackupRepository()
    const rootFolderId = dest.targetPath ?? this.googleDrive.rootFolderId
    if (!rootFolderId) {
      throw new BackupSnapshotError(
        'destination_unavailable',
        'Google Drive destination is missing a root folder ID'
      )
    }
    return new GoogleDriveTransport({
      rootFolderId,
      getAccessToken: this.googleDrive.getAccessToken,
      forceRefreshAccessToken: this.googleDrive.forceRefreshAccessToken,
      onAuthExpired: this.googleDrive.onAuthExpired,
      requestTimeoutMs: this.googleDrive.requestTimeoutMs,
      transferTimeoutMs: this.googleDrive.transferTimeoutMs,
      fetchFn: this.googleDrive.fetchFn,
      apiBaseUrl: this.googleDrive.apiBaseUrl,
      uploadBaseUrl: this.googleDrive.uploadBaseUrl,
      uploadChunkSizeBytes: this.googleDrive.uploadChunkSizeBytes,
      resumableThresholdBytes: this.googleDrive.resumableThresholdBytes,
      retryDelaysMs: this.googleDrive.retryDelaysMs,
      rateLimiter,
      uploadStateStore: createSqlDriveUploadStateStore(repo, dest.id, jobId),
      bandwidthMeter: createSqlDriveBandwidthMeter(
        repo,
        dest.id,
        dest.dailyBudgetBytes,
        jobId,
        this.googleDrive.nowMs
      ),
      hooks
    })
  }

  private interruptActivePreparationJobIfNeeded(jobId: string | null): void {
    if (!jobId) return
    const repo = this.catalog.getBackupRepository()
    const current = repo.getJob(jobId)
    if (!current || (current.status !== 'capturing' && current.status !== 'running')) {
      return
    }
    const interrupted = repo.transitionJobStateIfStatus(current.id, ['capturing', 'running'], {
      status: 'interrupted'
    })
    if (interrupted) {
      this.emitProgress(interrupted)
    }
  }

  private finalizePreparationAbort(
    op: ActiveOperation,
    job: BackupJobRecord
  ): BackupJobRecord | null {
    const repo = this.catalog.getBackupRepository()
    const current = repo.getJob(job.id) ?? job

    if (op.abortIntent === 'cancel') {
      this.cleanupStagingDirSafe({
        jobId: current.id,
        snapshotId: current.snapshotId,
        recordedStagingDir: current.stagingDir
      })
      this.secretCache.delete(current.destinationId)
      const cancelled = TERMINAL_BACKUP_JOB_STATUSES.has(current.status)
        ? current
        : (repo.transitionJobStateIfStatus(
            current.id,
            ['queued_destination_unavailable', 'capturing', 'running', 'paused', 'interrupted'],
            {
              status: 'cancelled',
              pauseReason: null,
              errorCode: 'backup_cancelled',
              errorMessage: 'Backup cancelled by user',
              completedAtMs: Date.now()
            }
          ) ??
          repo.getJob(current.id) ??
          current)
      this.pruneTerminalOperationalRecordsSafe()
      this.emitProgress(cancelled)
      return cancelled
    }

    if (op.abortIntent === 'shutdown' || this.isShutdown) {
      if (current.status === 'capturing' || current.status === 'running') {
        const interrupted =
          repo.transitionJobStateIfStatus(current.id, ['capturing', 'running'], {
            status: 'interrupted'
          }) ??
          repo.getJob(current.id) ??
          current
        this.emitProgress(interrupted)
        return interrupted
      }
      return current
    }

    if (op.abortIntent === 'pause') {
      if (
        current.status === 'capturing' ||
        current.status === 'running' ||
        current.status === 'interrupted'
      ) {
        const paused =
          repo.transitionJobStateIfStatus(current.id, ['capturing', 'running', 'interrupted'], {
            status: 'paused',
            pauseReason: 'user_paused'
          }) ??
          repo.getJob(current.id) ??
          current
        this.emitProgress(paused)
        return paused
      }
      return current
    }

    if (this.updateInstallPending) {
      this.interruptActivePreparationJobIfNeeded(current.id)
      throw new Error(
        op.kind === 'start'
          ? 'Cannot start backup while an application update is installing'
          : 'Cannot resume backup while an application update is installing'
      )
    }

    return null
  }

  public async startBackup(
    destinationId: string,
    options?: StartBackupOptions
  ): Promise<BackupJobRecord> {
    const repo = this.catalog.getBackupRepository()
    const dest = repo.getDestination(destinationId)
    if (!dest) {
      if (this.isShutdown) throw new Error('BackupCoordinator has been shut down')
      throw new Error(`Backup destination "${destinationId}" not found`)
    }
    if (!dest.isEnabled) {
      if (this.isShutdown) throw new Error('BackupCoordinator has been shut down')
      throw new Error(`Backup destination "${dest.name}" is disabled`)
    }

    if (options?.snapshotId !== undefined && !isValidBackupSnapshotId(options.snapshotId)) {
      throw new BackupSnapshotError(
        'snapshot_id_invalid',
        'Snapshot identifier is invalid and cannot be used safely'
      )
    }

    const op = this.beginOperation('start', dest.id, null)
    let handedOff = false
    let caughtError: unknown = null

    try {
      const snapshotId = options?.snapshotId ?? generateSnapshotId()
      const available = this.checkDestinationAvailable(dest)
      if (!available) {
        if (
          options?.recoverySecret?.trim() &&
          (dest.kind === 'google_drive' || dest.encryptionMode === 'aes-256-gcm-v1')
        ) {
          this.resolveRecoverySecret(dest, options.recoverySecret)
        }
        const queued = repo.createJob({
          destinationId: dest.id,
          snapshotId,
          repositoryId: dest.repositoryId,
          status: 'queued_destination_unavailable',
          pauseReason: 'destination_unavailable',
          stagingDir: null
        })
        op.jobId = queued.id
        this.emitProgress(queued)
        this.releaseOperation(op, { type: 'resolve', value: queued })
        return queued
      }

      const jobId = randomUUID()
      const stagingDir = this.getJobStagingDir(jobId)
      const job = repo.createJob({
        id: jobId,
        destinationId: dest.id,
        snapshotId,
        repositoryId: dest.repositoryId,
        status: 'capturing',
        stagingDir,
        startedAtMs: Date.now()
      })
      op.jobId = job.id

      await options?.coordinatorHooks?.onBeforeLaunchTransfer?.(job)
      const aborted = this.finalizePreparationAbort(op, job)
      if (aborted) {
        this.releaseOperation(op, { type: 'resolve', value: aborted })
        return aborted
      }

      handedOff = true
      this.launchBackgroundJob(op, job, dest, null, options)
      return job
    } catch (err) {
      if (!handedOff) {
        this.interruptActivePreparationJobIfNeeded(op.jobId)
      }
      caughtError = err
      throw err
    } finally {
      if (!handedOff) {
        this.releaseOperation(
          op,
          caughtError !== null
            ? { type: 'reject', error: caughtError }
            : { type: 'resolve', value: null }
        )
      }
    }
  }

  private async tryReconcileCompletedBackupOnDisk(
    op: ActiveOperation,
    job: BackupJobRecord,
    dest: BackupDestinationRecord,
    options?: StartBackupOptions
  ): Promise<BackupJobRecord | null> {
    if (job.repositoryId === null) {
      return null
    }
    if (dest.repositoryId !== null && dest.repositoryId !== job.repositoryId) {
      return null
    }
    if (op.abortIntent !== null || this.isShutdown || this.updateInstallPending) {
      return null
    }

    const repo = this.catalog.getBackupRepository()
    if (repo.hasCompletedJobForSnapshot(dest.id, job.snapshotId, job.id)) {
      return null
    }

    const recoverySecret = this.resolveRecoverySecret(dest, options?.recoverySecret)
    let verifiedWithManifest: VerifiedRecoveryPointWithManifest
    let pendingInProgressClear: (() => Promise<void>) | null = null

    if (dest.kind === 'google_drive') {
      try {
        const transport = this.createGoogleDriveTransport(dest, job.id)
        const hasInProgress = await transport.hasSnapshotInProgress(
          job.snapshotId,
          op.abortController.signal
        )
        if (hasInProgress) {
          const inProgressMarker = await transport.readSnapshotInProgressMarker(
            job.snapshotId,
            op.abortController.signal
          )
          if (
            !inProgressMarker ||
            inProgressMarker.jobId !== job.id ||
            inProgressMarker.snapshotId !== job.snapshotId ||
            inProgressMarker.repositoryId !== job.repositoryId
          ) {
            return null
          }
        }
        verifiedWithManifest = await verifyRemoteRecoveryPointWithManifest({
          transport,
          snapshotId: job.snapshotId,
          expectedRepositoryId: job.repositoryId ?? undefined,
          recoverySecret,
          allowInProgressMarker: hasInProgress,
          signal: op.abortController.signal
        })
        if (hasInProgress) {
          pendingInProgressClear = async () => {
            await transport.removeSnapshotInProgress(job.snapshotId)
            await verifyRemoteRecoveryPoint({
              transport,
              snapshotId: job.snapshotId,
              expectedRepositoryId: job.repositoryId ?? undefined,
              recoverySecret,
              signal: op.abortController.signal
            })
          }
        }
      } catch (err) {
        if (
          (err instanceof BackupSnapshotError || err instanceof BackupRestoreError) &&
          (err.code === 'recovery_secret_required' ||
            err.code === 'wrong_recovery_secret' ||
            err.code === 'destination_unavailable' ||
            err.code === 'destination_access_denied' ||
            err.code === 'destination_rate_limited' ||
            err.code === 'rate_limited' ||
            err.code === 'source_unavailable' ||
            err.code === 'restore_cancelled' ||
            err.code === 'backup_cancelled')
        ) {
          throw err
        }
        return null
      }
    } else {
      if (!dest.targetPath) {
        return null
      }
      if (!this.checkDestinationAvailable(dest)) {
        throw new BackupSnapshotError(
          'destination_unavailable',
          `Backup destination "${dest.targetPath}" is unavailable`
        )
      }
      try {
        const transport = new LocalFsTransport({ repositoryDir: dest.targetPath })
        const hasInProgress = await transport.hasSnapshotInProgress(job.snapshotId)
        if (hasInProgress) {
          const inProgressMarker = await transport.readSnapshotInProgressMarker(
            job.snapshotId,
            op.abortController.signal
          )
          if (
            !inProgressMarker ||
            inProgressMarker.jobId !== job.id ||
            inProgressMarker.snapshotId !== job.snapshotId ||
            inProgressMarker.repositoryId !== job.repositoryId
          ) {
            return null
          }
        }
        verifiedWithManifest = await verifyLocalRecoveryPointWithManifest({
          backupRepoDir: dest.targetPath,
          snapshotId: job.snapshotId,
          expectedRepositoryId: job.repositoryId ?? undefined,
          recoverySecret,
          allowInProgressMarker: hasInProgress,
          signal: op.abortController.signal
        })
        if (hasInProgress) {
          const targetDir = dest.targetPath
          pendingInProgressClear = async () => {
            await transport.removeSnapshotInProgress(job.snapshotId)
            await verifyRecoveryPoint({
              backupRepoDir: targetDir,
              snapshotId: job.snapshotId,
              expectedRepositoryId: job.repositoryId ?? undefined,
              recoverySecret,
              signal: op.abortController.signal
            })
          }
        }
      } catch (err) {
        if (
          (err instanceof BackupSnapshotError || err instanceof BackupRestoreError) &&
          (err.code === 'recovery_secret_required' ||
            err.code === 'wrong_recovery_secret' ||
            err.code === 'destination_unavailable' ||
            err.code === 'destination_access_denied' ||
            err.code === 'destination_rate_limited' ||
            err.code === 'rate_limited' ||
            err.code === 'source_unavailable' ||
            err.code === 'restore_cancelled' ||
            err.code === 'backup_cancelled')
        ) {
          throw err
        }
        if (
          classifyBackupDestinationFsError(err) === 'destination_unavailable' ||
          !this.checkDestinationAvailable(dest)
        ) {
          throw new BackupSnapshotError(
            'destination_unavailable',
            err instanceof Error ? err.message : String(err)
          )
        }
        return null
      }
    }

    const { verification: verified, repository, completeMarker, manifest } = verifiedWithManifest

    // Never silently downgrade encryption or adopt a mismatched encryption mode
    if (
      repository.encryptionMode !== dest.encryptionMode ||
      completeMarker.encryptionMode !== dest.encryptionMode
    ) {
      return null
    }

    if (
      verified.repositoryId !== job.repositoryId ||
      completeMarker.repositoryId !== job.repositoryId ||
      completeMarker.snapshotId !== job.snapshotId ||
      manifest.snapshotId !== job.snapshotId
    ) {
      return null
    }

    const chunkUnits = repo
      .listJobUnits(job.id)
      .filter((u) => u.unitKind === 'chunk')
      .map((u) => u.objectId.toLowerCase())
    if (chunkUnits.length === 0) {
      return null
    }

    const manifestObjectIds = collectManifestObjectIds(manifest)
    const unitSet = new Set(chunkUnits)
    for (const unitId of unitSet) {
      if (!manifestObjectIds.has(unitId)) {
        return null
      }
    }
    for (const catalogChunk of manifest.catalogFile.chunks) {
      if (!unitSet.has(catalogChunk.objectId.toLowerCase())) {
        return null
      }
    }

    if (op.abortIntent !== null || this.isShutdown || this.updateInstallPending) {
      return null
    }

    if (pendingInProgressClear) {
      try {
        await pendingInProgressClear()
      } catch (err) {
        if (
          (err instanceof BackupSnapshotError || err instanceof BackupRestoreError) &&
          (err.code === 'recovery_secret_required' ||
            err.code === 'wrong_recovery_secret' ||
            err.code === 'destination_unavailable' ||
            err.code === 'destination_access_denied' ||
            err.code === 'destination_rate_limited' ||
            err.code === 'rate_limited' ||
            err.code === 'source_unavailable' ||
            err.code === 'restore_cancelled' ||
            err.code === 'backup_cancelled')
        ) {
          throw err
        }
        if (
          classifyBackupDestinationFsError(err) === 'destination_unavailable' ||
          !this.checkDestinationAvailable(dest)
        ) {
          throw new BackupSnapshotError(
            'destination_unavailable',
            err instanceof Error ? err.message : String(err)
          )
        }
        return null
      }
    }

    if (op.abortIntent !== null || this.isShutdown || this.updateInstallPending) {
      return null
    }

    const reconciled = repo.completeJobAndUpdateDestinationAtomically({
      jobId: job.id,
      destinationId: dest.id,
      repositoryId: verified.repositoryId,
      snapshotId: job.snapshotId,
      verificationScope: completeMarker.verificationScope,
      totalObjectCount: completeMarker.totalObjectCount,
      totalLogicalBytes: completeMarker.totalLogicalBytes,
      totalStoredBytes: completeMarker.totalStoredBytes,
      manifestSha256: completeMarker.manifestSha256,
      completedAtMs: completeMarker.completedAtMs
    })

    this.cleanupStagingDirSafe({
      jobId: job.id,
      snapshotId: job.snapshotId,
      recordedStagingDir: job.stagingDir
    })
    this.pruneTerminalOperationalRecordsSafe()
    this.emitProgress(reconciled)
    return reconciled
  }

  public async resumeBackup(jobId: string, options?: StartBackupOptions): Promise<BackupJobRecord> {
    if (this.isShutdown) {
      throw new Error('BackupCoordinator has been shut down')
    }
    if (this.updateInstallPending) {
      throw new Error('Cannot resume backup while an application update is installing')
    }
    if (this.activeOp !== null) {
      throw new Error('A backup job is already active or starting')
    }
    if (options?.snapshotId !== undefined && !isValidBackupSnapshotId(options.snapshotId)) {
      throw new BackupSnapshotError(
        'snapshot_id_invalid',
        'Snapshot identifier is invalid and cannot be used safely'
      )
    }

    const repo = this.catalog.getBackupRepository()
    const job = repo.getJob(jobId)
    if (!job) {
      throw new Error(`Backup job "${jobId}" not found`)
    }
    if (job.status === 'completed') {
      return job
    }
    if (
      job.status !== 'queued_destination_unavailable' &&
      job.status !== 'paused' &&
      job.status !== 'interrupted'
    ) {
      throw new Error(`Backup job "${jobId}" cannot be resumed from status "${job.status}"`)
    }

    const dest = repo.getDestination(job.destinationId)
    if (!dest) {
      throw new Error(`Backup destination "${job.destinationId}" not found`)
    }

    const op = this.beginOperation('resume', dest.id, job.id)
    let handedOff = false
    let caughtError: unknown = null

    try {
      if (!this.checkDestinationAvailable(dest)) {
        if (job.status === 'queued_destination_unavailable') {
          this.releaseOperation(op, { type: 'resolve', value: job })
          return job
        }
        const stillPaused = repo.updateJobState(job.id, {
          status: 'paused',
          pauseReason: 'destination_unavailable'
        })
        this.emitProgress(stillPaused)
        this.releaseOperation(op, { type: 'resolve', value: stillPaused })
        return stillPaused
      }

      if (job.status === 'paused' || job.status === 'interrupted') {
        op.phase = 'reconciling'
        await options?.coordinatorHooks?.onBeforeReconcile?.(job.id, op.abortController.signal)
        const abortedBeforeReconcile = this.finalizePreparationAbort(op, job)
        if (abortedBeforeReconcile) {
          this.releaseOperation(op, { type: 'resolve', value: abortedBeforeReconcile })
          return abortedBeforeReconcile
        }

        try {
          const reconciled = await this.tryReconcileCompletedBackupOnDisk(op, job, dest, options)
          await options?.coordinatorHooks?.onAfterReconcile?.(job.id, op.abortController.signal)
          const abortedAfterReconcile = this.finalizePreparationAbort(op, job)
          if (abortedAfterReconcile && !reconciled) {
            this.releaseOperation(op, { type: 'resolve', value: abortedAfterReconcile })
            return abortedAfterReconcile
          }
          if (reconciled) {
            this.releaseOperation(op, { type: 'resolve', value: reconciled })
            return reconciled
          }
        } catch (err) {
          const abortedOnErr = this.finalizePreparationAbort(op, job)
          if (abortedOnErr) {
            this.releaseOperation(op, { type: 'resolve', value: abortedOnErr })
            return abortedOnErr
          }
          if (
            (err instanceof BackupSnapshotError || err instanceof BackupRestoreError) &&
            (err.code === 'destination_unavailable' ||
              err.code === 'destination_access_denied' ||
              err.code === 'destination_rate_limited' ||
              err.code === 'rate_limited' ||
              err.code === 'source_unavailable')
          ) {
            const mappedErrorCode =
              err.code === 'rate_limited'
                ? 'destination_rate_limited'
                : err.code === 'source_unavailable'
                  ? 'destination_unavailable'
                  : err.code
            const paused = repo.updateJobState(job.id, {
              status: 'paused',
              pauseReason: 'destination_unavailable',
              errorCode: mappedErrorCode,
              errorMessage: err.message
            })
            this.emitProgress(paused)
            this.releaseOperation(op, { type: 'resolve', value: paused })
            return paused
          }
          if (
            (err instanceof BackupSnapshotError || err instanceof BackupRestoreError) &&
            (err.code === 'recovery_secret_required' || err.code === 'wrong_recovery_secret')
          ) {
            this.secretCache.delete(dest.id)
            const paused = repo.updateJobState(job.id, {
              status: 'paused',
              pauseReason: job.pauseReason ?? 'user_paused',
              errorCode: err.code,
              errorMessage: err.message
            })
            this.emitProgress(paused)
            this.releaseOperation(op, { type: 'resolve', value: paused })
            return paused
          }
          throw err
        }
      }

      const abortedBeforeLaunch = this.finalizePreparationAbort(op, job)
      if (abortedBeforeLaunch) {
        this.releaseOperation(op, { type: 'resolve', value: abortedBeforeLaunch })
        return abortedBeforeLaunch
      }

      if (job.status === 'queued_destination_unavailable') {
        const stagingDir = this.getJobStagingDir(job.id)
        const updated =
          repo.transitionJobStateIfStatus(job.id, ['queued_destination_unavailable'], {
            status: 'capturing',
            pauseReason: null,
            stagingDir,
            startedAtMs: job.startedAtMs ?? Date.now(),
            errorCode: null,
            errorMessage: null
          }) ?? repo.getJob(job.id)!
        if (TERMINAL_BACKUP_JOB_STATUSES.has(updated.status)) {
          this.releaseOperation(op, { type: 'resolve', value: updated })
          return updated
        }
        await options?.coordinatorHooks?.onBeforeLaunchTransfer?.(updated)
        const abortedBeforeQueuedLaunch = this.finalizePreparationAbort(op, updated)
        if (abortedBeforeQueuedLaunch) {
          this.releaseOperation(op, { type: 'resolve', value: abortedBeforeQueuedLaunch })
          return abortedBeforeQueuedLaunch
        }
        handedOff = true
        this.launchBackgroundJob(op, updated, dest, null, options)
        return updated
      }

      // Paused or interrupted job: re-verify captured staging inputs before resuming
      op.phase = 'verifying_staging'
      await options?.coordinatorHooks?.onBeforeStagingVerify?.(job.id, op.abortController.signal)
      const abortedBeforeVerify = this.finalizePreparationAbort(op, job)
      if (abortedBeforeVerify) {
        this.releaseOperation(op, { type: 'resolve', value: abortedBeforeVerify })
        return abortedBeforeVerify
      }

      const stagingDir = job.stagingDir ?? this.getJobStagingDir(job.id)
      const { sourceRoots, vaultRoots } = this.getSourceAndVaultRoots()
      let verifiedStaging: Awaited<ReturnType<typeof verifyCapturedStagingIntegrity>>
      try {
        verifiedStaging = await verifyCapturedStagingIntegrity({
          jobId: job.id,
          snapshotId: job.snapshotId,
          stagingDir,
          userDataDir: this.userDataDir,
          sourceRoots,
          vaultRoots,
          signal: op.abortController.signal
        })
      } catch (err) {
        const abortedInVerifyCatch = this.finalizePreparationAbort(op, job)
        if (abortedInVerifyCatch) {
          this.releaseOperation(op, { type: 'resolve', value: abortedInVerifyCatch })
          return abortedInVerifyCatch
        }

        await options?.coordinatorHooks?.onBeforeAbandonment?.(job.id, op.abortController.signal)
        const abortedBeforeReplace = this.finalizePreparationAbort(op, job)
        if (abortedBeforeReplace) {
          this.releaseOperation(op, { type: 'resolve', value: abortedBeforeReplace })
          return abortedBeforeReplace
        }

        // T5c: captured inputs missing, corrupt, or non-reproducible -> abandon & recapture under new snapshotId
        const message = err instanceof Error ? err.message : String(err)
        const abandoned = repo.transitionJobStateIfStatus(job.id, ['paused', 'interrupted'], {
          status: 'abandoned',
          pauseReason: null,
          errorCode: err instanceof BackupSnapshotError ? err.code : 'backup_staging_error',
          errorMessage: `Staging verification failed; abandoned for fresh snapshot: ${message}`,
          completedAtMs: Date.now()
        })
        if (!abandoned) {
          const current = repo.getJob(job.id) ?? job
          this.releaseOperation(op, { type: 'resolve', value: current })
          return current
        }
        this.cleanupStagingDirSafe({
          jobId: job.id,
          snapshotId: job.snapshotId,
          recordedStagingDir: job.stagingDir
        })
        this.pruneTerminalOperationalRecordsSafe()

        const newJobId = randomUUID()
        const newSnapshotId = options?.snapshotId ?? generateSnapshotId()
        const newStagingDir = this.getJobStagingDir(newJobId)
        const replacement = repo.createJob({
          id: newJobId,
          destinationId: dest.id,
          snapshotId: newSnapshotId,
          repositoryId: dest.repositoryId,
          status: 'capturing',
          stagingDir: newStagingDir,
          abandonedFromJobId: job.id,
          startedAtMs: Date.now()
        })
        op.jobId = replacement.id

        await options?.coordinatorHooks?.onBeforeLaunchTransfer?.(replacement)
        const abortedBeforeReplacementLaunch = this.finalizePreparationAbort(op, replacement)
        if (abortedBeforeReplacementLaunch) {
          this.releaseOperation(op, { type: 'resolve', value: abortedBeforeReplacementLaunch })
          return abortedBeforeReplacementLaunch
        }

        handedOff = true
        this.launchBackgroundJob(op, replacement, dest, null, options)
        return replacement
      }

      const abortedAfterVerify = this.finalizePreparationAbort(op, job)
      if (abortedAfterVerify) {
        this.releaseOperation(op, { type: 'resolve', value: abortedAfterVerify })
        return abortedAfterVerify
      }

      const runningJob = repo.transitionJobStateIfStatus(job.id, ['paused', 'interrupted'], {
        status: 'running',
        pauseReason: null,
        errorCode: null,
        errorMessage: null
      })
      if (!runningJob) {
        const current = repo.getJob(job.id) ?? job
        this.releaseOperation(op, { type: 'resolve', value: current })
        return current
      }

      await options?.coordinatorHooks?.onBeforeLaunchTransfer?.(runningJob)
      const abortedAtLaunch = this.finalizePreparationAbort(op, runningJob)
      if (abortedAtLaunch) {
        this.releaseOperation(op, { type: 'resolve', value: abortedAtLaunch })
        return abortedAtLaunch
      }

      handedOff = true
      this.launchBackgroundJob(op, runningJob, dest, verifiedStaging, options)
      return runningJob
    } catch (err) {
      if (!handedOff) {
        this.interruptActivePreparationJobIfNeeded(op.jobId)
      }
      caughtError = err
      throw err
    } finally {
      if (!handedOff) {
        this.releaseOperation(
          op,
          caughtError !== null
            ? { type: 'reject', error: caughtError }
            : { type: 'resolve', value: null }
        )
      }
    }
  }

  private launchBackgroundJob(
    op: ActiveOperation,
    job: BackupJobRecord,
    dest: BackupDestinationRecord,
    verifiedStaging: CaptureConsistentBackupSnapshotResult | null,
    options?: StartBackupOptions
  ): void {
    op.phase = 'running'
    op.jobId = job.id
    this.completionPromise = op.donePromise
    this.emitProgress(job)

    void this.runJobPipelineWithOwnership(op, job, dest, verifiedStaging, options)
  }

  private async runJobPipelineWithOwnership(
    op: ActiveOperation,
    initialJob: BackupJobRecord,
    dest: BackupDestinationRecord,
    verifiedStaging: CaptureConsistentBackupSnapshotResult | null,
    options?: StartBackupOptions
  ): Promise<void> {
    try {
      const outcome = await this.executeJobPipeline(op, initialJob, dest, verifiedStaging, options)
      this.releaseOperation(op, { type: 'resolve', value: outcome })
    } catch (err) {
      this.releaseOperation(op, { type: 'reject', error: err })
    }
  }

  private async executeJobPipeline(
    op: ActiveOperation,
    initialJob: BackupJobRecord,
    dest: BackupDestinationRecord,
    verifiedStaging: CaptureConsistentBackupSnapshotResult | null,
    options?: StartBackupOptions
  ): Promise<BackupJobRecord | null> {
    const repo = this.catalog.getBackupRepository()
    const { sourceRoots, vaultRoots } = this.getSourceAndVaultRoots()
    const rateLimiter = new TransferRateLimiter({
      maxBytesPerSecond: dest.maxBytesPerSecond
    })
    const verifiedChunkIds = new Set<string>()
    let writtenChunks = 0
    let reusedChunks = 0
    let transferredBytes = 0
    const signal = op.abortController.signal
    // Capture the library fingerprint at snapshot time (T0) so edits made during upload
    // are never stamped as already backed up (prevents dropped coalesced follow-ups).
    const snapshotFingerprintT0 =
      initialJob.lastVerifiedFingerprint ??
      (() => {
        try {
          return this.computeCurrentLibraryFingerprint()
        } catch {
          return null
        }
      })()

    let result: RunLocalBackupResult
    try {
      const recoverySecret = this.resolveRecoverySecret(dest, options?.recoverySecret)
      const kdfParams = options?.kdfParams ?? this.kdfParams
      const hooks = options?.hooks
      const sharedOptions = {
        jobId: initialJob.id,
        snapshotId: initialJob.snapshotId,
        catalogPath: this.catalog.getCatalogPath(),
        annotationsDir: join(this.userDataDir, 'annotations'),
        userDataDir: this.userDataDir,
        sourceRoots,
        vaultRoots,
        appVersion: this.appVersion,
        expectedRepositoryId: dest.repositoryId,
        rateLimiter,
        encryptionMode: dest.encryptionMode,
        recoverySecret,
        kdfParams,
        signal,
        workerScriptPath: this.workerScriptPath,
        appPath: this.appPath,
        isPackaged: this.isPackaged,
        captureGuard: this.captureGuard,
        onRepositoryResolved: (repositoryId: string) => {
          if (!this.isCurrentOperation(op.token) || op.abortIntent !== null) return
          const existing = repo.getJob(initialJob.id)
          if (!existing || TERMINAL_BACKUP_JOB_STATUSES.has(existing.status)) return
          if (dest.repositoryId !== null && dest.repositoryId !== repositoryId) {
            return
          }
          repo.updateJobState(initialJob.id, { repositoryId })
          if (dest.repositoryId === null) {
            repo.updateDestination(dest.id, { repositoryId })
          }
        },
        onPlanReady: (plan: {
          readonly totalObjectCount: number
          readonly totalLogicalBytes: number
        }) => {
          if (!this.isCurrentOperation(op.token) || op.abortIntent !== null) return
          const existing = repo.getJob(initialJob.id)
          if (!existing || TERMINAL_BACKUP_JOB_STATUSES.has(existing.status)) return
          const updated = repo.updateJobState(initialJob.id, {
            totalObjectCount: plan.totalObjectCount,
            totalLogicalBytes: plan.totalLogicalBytes
          })
          this.emitProgress(updated)
        },
        onChunkVerified: (chunk: BackupChunkRef, action: 'written' | 'reused') => {
          if (!this.isCurrentOperation(op.token) || op.abortIntent !== null) return
          const existing = repo.getJob(initialJob.id)
          if (!existing || TERMINAL_BACKUP_JOB_STATUSES.has(existing.status)) return
          if (!verifiedChunkIds.has(chunk.objectId)) {
            verifiedChunkIds.add(chunk.objectId)
            if (action === 'written') {
              writtenChunks += 1
              transferredBytes += chunk.storedByteSize
            } else {
              reusedChunks += 1
            }
          }
          repo.upsertJobUnit({
            jobId: initialJob.id,
            unitKind: 'chunk',
            objectId: chunk.objectId,
            plaintextSha256: chunk.plaintextSha256,
            plaintextByteSize: chunk.plaintextByteSize,
            storedByteSize: chunk.storedByteSize,
            status: action === 'reused' ? 'reused' : 'verified'
          })
          repo.upsertDestinationObject({
            destinationId: dest.id,
            objectId: chunk.objectId,
            storedByteSize: chunk.storedByteSize,
            plaintextSha256: chunk.plaintextSha256,
            lastSnapshotId: initialJob.snapshotId
          })
          const progress = repo.updateJobState(initialJob.id, {
            completedObjectCount: verifiedChunkIds.size,
            writtenChunkCount: writtenChunks,
            reusedChunkCount: reusedChunks,
            transferredBytes
          })
          this.emitProgress(progress)
        },
        onCleanupDiagnostic: (cleanupResult: StagingCleanupResult) => {
          this.recordCleanupDiagnostic(cleanupResult)
        }
      }

      if (dest.kind === 'google_drive') {
        const transport = this.createGoogleDriveTransport(dest, initialJob.id, rateLimiter, hooks)
        if (verifiedStaging) {
          result = await resumeBackupWithTransport({ ...sharedOptions, transport }, verifiedStaging)
        } else {
          const runningJob = repo.updateJobState(initialJob.id, { status: 'running' })
          this.emitProgress(runningJob)
          result = await runBackupWithTransport({ ...sharedOptions, transport }, hooks)
        }
      } else {
        const localOptions = {
          ...sharedOptions,
          backupRepoDir: dest.targetPath!
        }
        if (verifiedStaging) {
          result = await resumeLocalBackupFromStaging(localOptions, verifiedStaging, hooks)
        } else {
          const runningJob = repo.updateJobState(initialJob.id, { status: 'running' })
          this.emitProgress(runningJob)
          result = await runLocalBackup(localOptions, hooks)
        }
      }
    } catch (err) {
      const intent = op.abortIntent
      if (intent === 'pause') {
        const paused = repo.updateJobState(initialJob.id, {
          status: 'paused',
          pauseReason: 'user_paused'
        })
        this.emitProgress(paused)
        return paused
      }
      if (intent === 'shutdown') {
        const interrupted = repo.updateJobState(initialJob.id, {
          status: 'interrupted'
        })
        this.emitProgress(interrupted)
        return interrupted
      }
      if (intent === 'cancel') {
        this.cleanupStagingDirSafe({
          jobId: initialJob.id,
          snapshotId: initialJob.snapshotId,
          recordedStagingDir: initialJob.stagingDir
        })
        this.secretCache.delete(dest.id)
        const cancelled = repo.updateJobState(initialJob.id, {
          status: 'cancelled',
          pauseReason: null,
          errorCode: 'backup_cancelled',
          errorMessage: 'Backup cancelled by user',
          completedAtMs: Date.now()
        })
        this.pruneTerminalOperationalRecordsSafe()
        this.emitProgress(cancelled)
        return cancelled
      }

      const classifiedCode =
        err instanceof BackupSnapshotError || err instanceof BackupRestoreError
          ? err.code
          : classifyBackupDestinationFsError(err)
      const message = err instanceof Error ? err.message : String(err)

      if (
        classifiedCode === 'recovery_secret_required' ||
        classifiedCode === 'wrong_recovery_secret'
      ) {
        this.secretCache.delete(dest.id)
        const paused = repo.updateJobState(initialJob.id, {
          status: 'paused',
          pauseReason: 'user_paused',
          errorCode: classifiedCode,
          errorMessage: message
        })
        this.emitProgress(paused)
        return paused
      }

      if (classifiedCode === 'destination_unavailable') {
        const paused = repo.updateJobState(initialJob.id, {
          status: 'paused',
          pauseReason: 'destination_unavailable',
          errorCode: 'destination_unavailable',
          errorMessage: message
        })
        this.emitProgress(paused)
        return paused
      }

      if (classifiedCode === 'destination_rate_limited') {
        const paused = repo.updateJobState(initialJob.id, {
          status: 'paused',
          pauseReason: 'destination_unavailable',
          errorCode: 'destination_rate_limited',
          errorMessage: message
        })
        this.emitProgress(paused)
        return paused
      }

      if (classifiedCode === 'daily_budget_exhausted') {
        const paused = repo.updateJobState(initialJob.id, {
          status: 'paused',
          pauseReason: 'daily_budget_exhausted',
          errorCode: 'daily_budget_exhausted',
          errorMessage: message
        })
        this.emitProgress(paused)
        return paused
      }

      if (classifiedCode === 'destination_access_denied') {
        const paused = repo.updateJobState(initialJob.id, {
          status: 'paused',
          pauseReason: 'destination_unavailable',
          errorCode: 'destination_access_denied',
          errorMessage: message
        })
        this.emitProgress(paused)
        return paused
      }

      this.cleanupStagingDirSafe({
        jobId: initialJob.id,
        snapshotId: initialJob.snapshotId,
        recordedStagingDir: initialJob.stagingDir
      })
      this.secretCache.delete(dest.id)
      const failed = repo.updateJobState(initialJob.id, {
        status: 'failed',
        errorCode: classifiedCode,
        errorMessage: message,
        completedAtMs: Date.now()
      })
      this.pruneTerminalOperationalRecordsSafe()
      this.emitProgress(failed)
      return failed
    }

    const completed = repo.completeJobAndUpdateDestinationAtomically({
      jobId: initialJob.id,
      destinationId: dest.id,
      repositoryId: result.repositoryId,
      snapshotId: result.snapshotId,
      verificationScope: result.verificationScope,
      totalObjectCount: result.totalObjectCount,
      writtenChunkCount: result.writtenChunkCount,
      reusedChunkCount: result.reusedChunkCount,
      totalLogicalBytes: result.totalLogicalBytes,
      totalStoredBytes: result.totalStoredBytes,
      manifestSha256: result.manifestSha256,
      completedAtMs: Date.now(),
      lastVerifiedFingerprint: snapshotFingerprintT0
    })
    this.secretCache.delete(dest.id)
    this.pruneTerminalOperationalRecordsSafe()
    this.emitProgress(completed)
    return completed
  }

  public pauseBackup(jobId: string): boolean {
    if (!this.activeOp || this.activeOp.jobId !== jobId || this.activeOp.abortIntent !== null) {
      return false
    }
    this.activeOp.abortIntent = 'pause'
    this.activeOp.abortController.abort()
    return true
  }

  public cancelBackup(jobId: string): boolean {
    if (this.activeOp && this.activeOp.jobId === jobId) {
      if (this.activeOp.abortIntent === 'cancel' || this.activeOp.abortIntent === 'shutdown') {
        return false
      }
      this.activeOp.abortIntent = 'cancel'
      this.activeOp.abortController.abort()
      return true
    }

    const repo = this.catalog.getBackupRepository()
    const job = repo.getJob(jobId)
    if (
      job &&
      (job.status === 'queued_destination_unavailable' ||
        job.status === 'paused' ||
        job.status === 'interrupted')
    ) {
      const cancelled = repo.transitionJobStateIfStatus(
        job.id,
        ['queued_destination_unavailable', 'paused', 'interrupted'],
        {
          status: 'cancelled',
          pauseReason: null,
          errorCode: 'backup_cancelled',
          errorMessage: 'Backup cancelled by user',
          completedAtMs: Date.now()
        }
      )
      if (!cancelled) {
        return false
      }
      this.cleanupStagingDirSafe({
        jobId: job.id,
        snapshotId: job.snapshotId,
        recordedStagingDir: job.stagingDir
      })
      this.secretCache.delete(job.destinationId)
      this.pruneTerminalOperationalRecordsSafe()
      this.emitProgress(cancelled)
      return true
    }
    return false
  }

  public async shutdown(): Promise<void> {
    this.isShutdown = true
    const currentOp = this.activeOp
    if (currentOp) {
      if (currentOp.abortIntent !== 'cancel') {
        currentOp.abortIntent = 'shutdown'
      }
      currentOp.abortController.abort()
      try {
        await currentOp.donePromise
      } catch {
        // ignore shutdown errors from interrupted backup
      }
    }
    if (this.completionPromise && this.completionPromise !== currentOp?.donePromise) {
      try {
        await this.completionPromise
      } catch {
        // ignore shutdown errors from interrupted backup
      }
    }
    this.secretCache.clear()
  }
}
