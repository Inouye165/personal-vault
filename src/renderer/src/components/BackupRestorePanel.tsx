import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Cloud,
  Copy,
  FolderOpen,
  FolderPlus,
  HardDrive,
  KeyRound,
  LogIn,
  LogOut,
  MapPin,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  XCircle
} from 'lucide-react'
import { VaultImportPanel } from './VaultImportPanel'
import { GuidedRestoreWizard } from './backup/GuidedRestoreWizard'
import { RecoveryKeySetupCard } from './backup/RecoveryKeySetupCard'
import {
  formatBackupError as formatUnifiedBackupError,
  formatMediaBreakdown,
  formatStorageSize,
  getOverviewStatusSummary,
  isSimulatedDriveDestination,
  redactSecretFromText,
  type FormatBackupErrorContext
} from './backup/backup-utils'
import { HelpPill } from './HelpPill'
import type {
  AttachedUsbDriveDto,
  BackupDestinationRecordDto,
  BackupDestinationStatusDto,
  BackupGoogleDriveAuthStatusDto,
  BackupGoogleDriveFolderDto,
  BackupInspectLocalDestinationResponse,
  BackupJobRecordDto,
  BackupJobStatusDto,
  BackupPreviewRetentionResponse,
  BackupRecoverCatalogResponse,
  BackupRecoveryPointSummary,
  BackupRestoreResponse,
  BackupSelfTestProgressEvent,
  BackupSelfTestRequest,
  BackupSelfTestResult,
  BackupStorageOverviewDto,
  BackupSummaryDto,
  BackupVerifyProgressEvent,
  BackupVerifyRecoveryPointResponse,
  CatalogRecoveryProgressEvent
} from '../../../shared/validation/backup-ipc-schemas'
import type { VaultImportJobRecord } from '../../../shared/validation/ipc-schemas'

type StorageType = 'usb' | 'nas' | 'google_drive'
type RepoLoadState = 'idle' | 'loading' | 'loaded' | 'error'

const SELECTED_BACKUP_DEST_STORAGE_KEY = 'pv.backup.selectedDestinationId'

interface StoredBackupDestinationSelection {
  readonly id: string
  readonly selectedAtMs: number
}

function readStoredDestinationSelection(): StoredBackupDestinationSelection | null {
  try {
    const raw = window.localStorage.getItem(SELECTED_BACKUP_DEST_STORAGE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<StoredBackupDestinationSelection> | null
    if (
      parsed &&
      typeof parsed.id === 'string' &&
      parsed.id.length > 0 &&
      typeof parsed.selectedAtMs === 'number' &&
      Number.isFinite(parsed.selectedAtMs)
    ) {
      return { id: parsed.id, selectedAtMs: parsed.selectedAtMs }
    }
    return null
  } catch {
    return null
  }
}

function writeStoredDestinationSelection(id: string): void {
  try {
    const payload: StoredBackupDestinationSelection = {
      id,
      selectedAtMs: Date.now()
    }
    window.localStorage.setItem(SELECTED_BACKUP_DEST_STORAGE_KEY, JSON.stringify(payload))
  } catch {
    // ignore storage errors
  }
}

interface VerifiedSnapshotInfo {
  readonly verifiedAtMs: number
  readonly result: BackupVerifyRecoveryPointResponse
}

function getDestinationLocationLabel(
  dest: BackupDestinationRecordDto,
  isSimulatedDrive = false,
  driveFolderName?: string | null
): string {
  if (dest.kind === 'google_drive') {
    if (isSimulatedDrive || dest.targetPath?.startsWith('pv-sim-drive-')) {
      return 'Simulated Google Drive (local sandbox)'
    }
    const cleanFolder = driveFolderName?.trim()
    return cleanFolder ? `Google Drive · ${cleanFolder}` : 'Google Drive'
  }
  return dest.targetPath ?? '—'
}

function getDestinationTargetKey(
  dest: BackupDestinationRecordDto | null | undefined,
  repoDir: string
): string {
  if (dest?.kind === 'google_drive') {
    return dest.targetPath ? `gdrive:${dest.targetPath}` : ''
  }
  const trimmed = repoDir.trim()
  return trimmed ? `dir:${trimmed}` : ''
}

function getConfiguredDestinationMatchKey(
  dest: Pick<BackupDestinationRecordDto, 'kind' | 'targetPath'> | null | undefined
): string {
  if (!dest) return ''
  if (dest.kind === 'google_drive') {
    return dest.targetPath ? `gdrive:${dest.targetPath.trim()}` : ''
  }
  const trimmed = dest.targetPath?.trim().replace(/[\\/]+$/, '') ?? ''
  return trimmed ? `dir:${trimmed.toLowerCase()}` : ''
}

function formatBytes(bytes: number | null): string {
  if (bytes === null) return '—'
  return formatStorageSize(bytes)
}

function formatTimestamp(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return '—'
  return new Date(ms).toLocaleString()
}

type SnapshotVaultState = 'has_vault' | 'catalog_only' | 'unknown'

function isLockedEncryptedSnapshot(rp: BackupRecoveryPointSummary | null): boolean {
  return (
    rp !== null &&
    rp.isComplete &&
    rp.integrityStatus === 'sealed_unverified' &&
    rp.vaultCopyCount === null
  )
}

function getSnapshotVaultState(rp: BackupRecoveryPointSummary | null): SnapshotVaultState {
  if (rp === null) return 'unknown'
  if (rp.vaultName !== null || (rp.vaultCopyCount !== null && rp.vaultCopyCount > 0)) {
    return 'has_vault'
  }
  if (rp.vaultCopyCount === 0 && rp.integrityStatus !== 'sealed_unverified') {
    return 'catalog_only'
  }
  return 'unknown'
}

function formatVaultFileCount(
  count: number | null | undefined,
  options?: { readonly isLockedEncrypted?: boolean; readonly hasVaultName?: boolean }
): string {
  if (count === null || count === undefined) {
    return options?.isLockedEncrypted
      ? 'File count unavailable (encrypted, locked)'
      : 'File count unavailable'
  }
  if (count === 0) {
    return options?.hasVaultName ? '0 vault files' : '0 vault files (catalog only)'
  }
  return `${count} ${count === 1 ? 'vault file' : 'vault files'}`
}

function joinChildPath(parentDir: string, childName: string): string {
  const trimmed = parentDir.trim().replace(/[\\/]+$/, '')
  if (!trimmed) return ''
  const sep = trimmed.includes('\\') || /^[a-zA-Z]:/.test(trimmed) ? '\\' : '/'
  return `${trimmed}${sep}${childName}`
}

function getPlainJobHeadline(job: BackupJobRecordDto): string {
  if (job.status === 'paused' && job.errorCode === 'wrong_recovery_secret') {
    return 'Backup paused — incorrect recovery key'
  }
  if (job.status === 'paused' && job.errorCode === 'recovery_secret_required') {
    return 'Backup paused — recovery key required'
  }
  if (job.status === 'paused' && job.pauseReason === 'daily_budget_exhausted') {
    return 'Backup paused — daily upload budget reached'
  }
  if (
    (job.status === 'queued_destination_unavailable' ||
      (job.status === 'paused' && job.pauseReason === 'destination_unavailable')) &&
    job.errorCode === 'destination_access_denied'
  ) {
    return 'Backup paused — Google Drive authorization expired'
  }
  if (
    job.status === 'queued_destination_unavailable' ||
    (job.status === 'paused' && job.pauseReason === 'destination_unavailable')
  ) {
    return 'Backup paused — destination disconnected'
  }
  switch (job.status) {
    case 'capturing':
      return 'Preparing backup…'
    case 'running':
      return 'Backup in progress'
    case 'paused':
      return 'Backup paused'
    case 'interrupted':
      return 'Backup interrupted'
    case 'completed':
      return 'Backup completed successfully'
    case 'cancelled':
      return 'Backup cancelled'
    case 'failed':
      return 'Backup failed'
    case 'abandoned':
      return 'Backup could not resume'
  }
}

function getPlainPauseOrFailureDetail(job: BackupJobRecordDto): string | null {
  if (job.errorCode === 'wrong_recovery_secret') {
    return 'The recovery key did not match this backup. Enter the correct recovery key, then click Resume.'
  }
  if (job.errorCode === 'recovery_secret_required') {
    return 'Enter your encryption recovery key, then click Resume.'
  }
  if (job.errorCode === 'destination_access_denied') {
    return 'Google Drive authorization expired or was revoked. Reconnect your Google Drive account, then click Resume.'
  }
  if (
    job.status === 'queued_destination_unavailable' ||
    (job.status === 'paused' && job.pauseReason === 'destination_unavailable')
  ) {
    return 'The backup drive or network folder is disconnected. Reconnect it, then click Resume.'
  }
  if (job.status === 'paused') {
    if (job.pauseReason === 'daily_budget_exhausted') {
      return 'Paused because the rolling 24-hour upload budget was reached. Resume when budget becomes available or increase the daily budget.'
    }
    if (job.pauseReason === 'metered_network') {
      return 'Paused while on a metered network connection.'
    }
    if (job.pauseReason === 'provider_quota') {
      return 'Paused because the destination storage quota was reached.'
    }
    return 'Backup is paused. Click Resume when you are ready to continue.'
  }
  if (job.status === 'interrupted') {
    return 'This backup was interrupted before finishing. Click Resume to continue from where it stopped.'
  }
  if (job.status === 'failed') {
    return job.errorMessage
      ? formatUnifiedBackupError(job.errorMessage).message
      : 'An unexpected error prevented the backup from finishing.'
  }
  if (job.status === 'abandoned') {
    return job.errorMessage
      ? formatUnifiedBackupError(job.errorMessage).message
      : 'This backup could not be resumed. Start a new backup instead.'
  }
  return null
}

const BACKUP_REPOSITORY_UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function getTrustedExpectedRepositoryId(
  dest: { readonly repositoryId?: string | null } | null | undefined
): string | undefined {
  const repoId = dest?.repositoryId?.trim()
  return repoId && BACKUP_REPOSITORY_UUID_REGEX.test(repoId) ? repoId : undefined
}

function isDestinationDisconnectError(
  errorMessage: string | null,
  rawDetail?: string | null
): boolean {
  const combined = `${rawDetail ?? ''}\n${errorMessage ?? ''}`.toLowerCase()
  if (!combined.trim()) return false

  const isNonDisconnect =
    /\b429\b/.test(combined) ||
    combined.includes('rate_limit') ||
    combined.includes('rate limit') ||
    combined.includes('too many requests') ||
    combined.includes('limiting requests') ||
    /\b401\b/.test(combined) ||
    combined.includes('expired') ||
    combined.includes('unauthorized') ||
    combined.includes('revoked') ||
    combined.includes('sign-in') ||
    combined.includes('google drive connection needs to be renewed') ||
    combined.includes('eacces') ||
    combined.includes('eperm') ||
    combined.includes('permission denied') ||
    combined.includes('does not have permission') ||
    combined.includes('repository_invalid') ||
    combined.includes('corrupt') ||
    combined.includes('damaged') ||
    combined.includes('repository_mismatch') ||
    combined.includes('different personal vault') ||
    combined.includes('encryption mismatch')

  if (isNonDisconnect) return false

  return (
    combined.includes('enoent') ||
    combined.includes('repository_missing') ||
    combined.includes('destination_unavailable') ||
    combined.includes('source_unavailable') ||
    combined.includes('lost connection to your backup drive') ||
    combined.includes('disconnected') ||
    combined.includes('unreachable') ||
    combined.includes('device is not ready') ||
    combined.includes('cannot find the path') ||
    combined.includes('no such file') ||
    (combined.includes('missing') &&
      (combined.includes('destination') ||
        combined.includes('repository') ||
        combined.includes('drive') ||
        combined.includes('folder')))
  )
}

function formatBackupError(
  err: unknown,
  fallback: string,
  context?: FormatBackupErrorContext
): {
  readonly message: string
  readonly rawDetail: string | null
  readonly retryable: boolean
  readonly isCancelled?: boolean
} {
  const formatted = formatUnifiedBackupError(err, {
    ...context,
    fallback
  })
  return {
    message: formatted.message,
    rawDetail: formatted.technicalDetail,
    retryable: formatted.retryable,
    isCancelled: formatted.isCancelled
  }
}

type BackupJobActionKind = 'pause' | 'cancel'

interface BackupActionFeedback {
  readonly tone: 'info' | 'warning'
  readonly message: string
  readonly nextAction: string | null
  readonly jobId: string
}

function evaluateBackupActionFeedback(
  action: BackupJobActionKind,
  accepted: boolean,
  latestJob: BackupJobRecordDto | null,
  jobId: string
): BackupActionFeedback | null {
  const status = latestJob?.status ?? null
  if (action === 'pause') {
    if (accepted) {
      if (status === 'completed') {
        return {
          tone: 'info',
          message: 'The backup finished before it could be paused.',
          nextAction: 'Your files are safely backed up.',
          jobId
        }
      }
      if (status === 'cancelled') {
        return {
          tone: 'warning',
          message: 'The backup was cancelled before pausing took effect.',
          nextAction: 'Start a new backup when you are ready.',
          jobId
        }
      }
      if (status === 'failed' || status === 'abandoned') {
        return {
          tone: 'warning',
          message: 'The backup stopped due to an error before it could pause.',
          nextAction: 'Review the latest status below and try again.',
          jobId
        }
      }
      if (status === 'paused') {
        return null
      }
      return {
        tone: 'info',
        message: 'Pause requested. Waiting for the current step to finish safely.',
        nextAction: null,
        jobId
      }
    }
    if (status === 'completed') {
      return {
        tone: 'warning',
        message: 'Could not pause because the backup already finished.',
        nextAction: 'Your files are safely backed up.',
        jobId
      }
    }
    if (status === 'cancelled') {
      return {
        tone: 'warning',
        message: 'Could not pause because this backup was already cancelled.',
        nextAction: 'Start a new backup when you are ready.',
        jobId
      }
    }
    if (status === 'paused') {
      return {
        tone: 'info',
        message: 'This backup is already paused.',
        nextAction: 'Use Resume when you are ready to continue.',
        jobId
      }
    }
    if (status === 'interrupted') {
      return {
        tone: 'warning',
        message: 'This backup was interrupted before it could pause cleanly.',
        nextAction: 'Use Resume to continue or Cancel to stop.',
        jobId
      }
    }
    if (status === 'failed' || status === 'abandoned') {
      return {
        tone: 'warning',
        message: 'Could not pause because this backup has already stopped.',
        nextAction: 'Review the latest status below and try again.',
        jobId
      }
    }
    return {
      tone: 'warning',
      message: 'Could not pause this backup right now.',
      nextAction: 'Check the latest status below and try again.',
      jobId
    }
  }

  if (accepted) {
    if (status === 'completed') {
      return {
        tone: 'info',
        message: 'The backup finished before it could be cancelled.',
        nextAction: 'Your files are safely backed up.',
        jobId
      }
    }
    if (status === 'cancelled') {
      return null
    }
    if (status === 'failed' || status === 'abandoned') {
      return {
        tone: 'warning',
        message: 'The backup stopped due to an error before cancelling completed.',
        nextAction: 'Review the latest status below and try again.',
        jobId
      }
    }
    return {
      tone: 'info',
      message: 'Cancellation requested. Stopping safely and cleaning up temporary files.',
      nextAction: null,
      jobId
    }
  }
  if (status === 'completed') {
    return {
      tone: 'warning',
      message: 'Could not cancel because the backup already finished.',
      nextAction: 'Your files are safely backed up.',
      jobId
    }
  }
  if (status === 'cancelled') {
    return {
      tone: 'info',
      message: 'This backup was already cancelled.',
      nextAction: 'Start a new backup when you are ready.',
      jobId
    }
  }
  if (status === 'failed' || status === 'abandoned') {
    return {
      tone: 'warning',
      message: 'Could not cancel because this backup has already stopped.',
      nextAction: 'Review the latest status below and try again.',
      jobId
    }
  }
  return {
    tone: 'warning',
    message: 'Could not cancel this backup right now.',
    nextAction: 'Check the latest status below and try again.',
    jobId
  }
}

function getStatusPillClass(status: BackupJobStatusDto): string {
  if (status === 'completed') return 'backup-status-pill backup-status-pill-success'
  if (status === 'failed' || status === 'abandoned') {
    return 'backup-status-pill backup-status-pill-error'
  }
  if (
    status === 'paused' ||
    status === 'interrupted' ||
    status === 'queued_destination_unavailable'
  ) {
    return 'backup-status-pill backup-status-pill-warn'
  }
  return 'backup-status-pill'
}

export interface BackupRestorePanelProps {
  readonly onBack?: () => void
  readonly backLabel?: string
  readonly initialMode?: 'backup' | 'restore'
}

export function BackupRestorePanel({
  onBack,
  backLabel,
  initialMode = 'backup'
}: BackupRestorePanelProps = {}) {
  const [showGuidedRestore, setShowGuidedRestore] = useState<boolean>(initialMode === 'restore')
  const [usbDrives, setUsbDrives] = useState<readonly AttachedUsbDriveDto[]>([])
  const [destinationStatuses, setDestinationStatuses] = useState<
    readonly BackupDestinationStatusDto[]
  >([])
  const [verifyProgress, setVerifyProgress] = useState<BackupVerifyProgressEvent | null>(null)
  const [storageType, setStorageType] = useState<StorageType>('usb')
  const [destName, setDestName] = useState<string>('Local Backup Folder')
  const [destPath, setDestPath] = useState<string>('')
  const [nasRateCapMiB, setNasRateCapMiB] = useState<string>('10')
  const [driveRateCapMiB, setDriveRateCapMiB] = useState<string>('')
  const [driveDailyBudgetMiB, setDriveDailyBudgetMiB] = useState<string>('1024')
  const [localProtectWithKey, setLocalProtectWithKey] = useState<boolean>(true)
  const [isEditingLocation, setIsEditingLocation] = useState<boolean>(false)

  // Google Drive account & folder state
  const [gdriveAuth, setGdriveAuth] = useState<BackupGoogleDriveAuthStatusDto | null>(null)
  const [testModeEnabled, setTestModeEnabled] = useState<boolean>(false)
  const [gdriveFolders, setGdriveFolders] = useState<readonly BackupGoogleDriveFolderDto[]>([])
  const [selectedDriveFolderId, setSelectedDriveFolderId] = useState<string>('')
  const [newDriveFolderName, setNewDriveFolderName] = useState<string>('')
  const [isLoadingDriveFolders, setIsLoadingDriveFolders] = useState<boolean>(false)

  // Transient recovery secret inputs (never persisted; cleared immediately on submit)
  const [backupRecoverySecret, setBackupRecoverySecret] = useState<string>('')
  const [backupRecoverySecretConfirm, setBackupRecoverySecretConfirm] = useState<string>('')
  const [recoveryKeySavedAck, setRecoveryKeySavedAck] = useState<boolean>(false)
  const [restoreRecoverySecret, setRestoreRecoverySecret] = useState<string>('')
  const recoveryKeyInputRef = useRef<HTMLInputElement | null>(null)
  const recoveryKeyConfirmInputRef = useRef<HTMLInputElement | null>(null)
  const recoveryKeyAckCheckboxRef = useRef<HTMLInputElement | null>(null)
  const mismatchKeepButtonRef = useRef<HTMLButtonElement | null>(null)
  const pendingMismatchFocusRef = useRef(false)
  const restoreKeyInputRef = useRef<HTMLInputElement | null>(null)
  const inspectionSeqRef = useRef(0)
  const destPathRef = useRef(destPath)
  useEffect(() => {
    destPathRef.current = destPath
  }, [destPath])

  const [destinations, setDestinations] = useState<readonly BackupDestinationRecordDto[]>([])
  const [selectedDestId, setSelectedDestId] = useState<string>('')
  const [backupSummary, setBackupSummary] = useState<BackupSummaryDto | null>(null)
  const [storageOverview, setStorageOverview] = useState<BackupStorageOverviewDto | null>(null)
  const [retentionAdvancedOpen, setRetentionAdvancedOpen] = useState<boolean>(false)
  const [retentionPreview, setRetentionPreview] = useState<BackupPreviewRetentionResponse | null>(
    null
  )
  const [retentionPreviewLoading, setRetentionPreviewLoading] = useState<boolean>(false)
  const [retentionPreviewError, setRetentionPreviewError] = useState<string | null>(null)
  const [jobs, setJobs] = useState<readonly BackupJobRecordDto[]>([])
  const [activeJob, setActiveJob] = useState<BackupJobRecordDto | null>(null)
  const [requestedJob, setRequestedJob] = useState<BackupJobRecordDto | null>(null)
  const refreshVersion = useRef(0)

  const [repoDir, setRepoDir] = useState<string>('')
  const [repoLoadState, setRepoLoadState] = useState<RepoLoadState>('idle')
  const [repoLoadError, setRepoLoadError] = useState<string | null>(null)
  const [repoLoadErrorIsDisconnect, setRepoLoadErrorIsDisconnect] = useState(false)
  const [recoveryPoints, setRecoveryPoints] = useState<readonly BackupRecoveryPointSummary[]>([])
  const [verifiedByKey, setVerifiedByKey] = useState<Record<string, VerifiedSnapshotInfo>>({})
  const [failedVerifyByKey, setFailedVerifyByKey] = useState<Record<string, true>>({})
  const [expandedDetails, setExpandedDetails] = useState<Record<string, boolean>>({})
  const [selfTestRunning, setSelfTestRunning] = useState<boolean>(false)
  const [selfTestProgress, setSelfTestProgress] = useState<BackupSelfTestProgressEvent | null>(null)
  const [selfTestCancelling, setSelfTestCancelling] = useState<boolean>(false)
  const [selfTestResult, setSelfTestResult] = useState<BackupSelfTestResult | null>(null)
  const errorBannerRef = useRef<HTMLDivElement | null>(null)
  const locationPanelRef = useRef<HTMLDivElement | null>(null)

  // Guided Restore state
  const [restoreRepoDir, setRestoreRepoDir] = useState<string>('')
  const [restoreLoadedRepoDir, setRestoreLoadedRepoDir] = useState<string>('')
  const [useCustomRestoreSource, setUseCustomRestoreSource] = useState<boolean>(false)
  const [restoreRecoveryPoints, setRestoreRecoveryPoints] = useState<
    readonly BackupRecoveryPointSummary[]
  >([])
  const [selectedRestoreSnapshotId, setSelectedRestoreSnapshotId] = useState<string>('')
  const [restoreLocationDir, setRestoreLocationDir] = useState<string>('')
  const [restoreResult, setRestoreResult] = useState<BackupRestoreResponse | null>(null)
  const [copiedCommand, setCopiedCommand] = useState<boolean>(false)

  // Recover catalog from an existing vault state
  const [recoverVaultDir, setRecoverVaultDir] = useState<string>('')
  const [recoverTargetProfileDir, setRecoverTargetProfileDir] = useState<string>('')
  const [recoverResult, setRecoverResult] = useState<BackupRecoverCatalogResponse | null>(null)
  const [copiedRecoverCommand, setCopiedRecoverCommand] = useState<boolean>(false)
  const [catalogRecoveryProgress, setCatalogRecoveryProgress] =
    useState<CatalogRecoveryProgressEvent | null>(null)
  const [isRecoveringCatalog, setIsRecoveringCatalog] = useState<boolean>(false)
  const isRecoveringCatalogRef = useRef(false)
  const [isCancellingCatalogRecovery, setIsCancellingCatalogRecovery] = useState<boolean>(false)
  const [catalogRecoveryCancelledMessage, setCatalogRecoveryCancelledMessage] = useState<
    string | null
  >(null)

  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [errorDetail, setErrorDetail] = useState<string | null>(null)
  const [actionFeedback, setActionFeedback] = useState<BackupActionFeedback | null>(null)
  const [pendingJobActions, setPendingJobActions] = useState<
    Readonly<Record<string, BackupJobActionKind>>
  >({})
  const [localInspection, setLocalInspection] =
    useState<BackupInspectLocalDestinationResponse | null>(null)
  const [isAddingFilesToBackup, setIsAddingFilesToBackup] = useState<boolean>(false)
  const [lastVaultCopyOutcome, setLastVaultCopyOutcome] = useState<VaultImportJobRecord | null>(
    null
  )
  const [isBusy, setIsBusy] = useState<boolean>(false)
  const lastCompletedJobIdRef = useRef<string | null>(null)
  const restoreSnapshotManuallyPickedRef = useRef(false)
  const repoLoadSeqRef = useRef(0)
  const restoreLoadSeqRef = useRef(0)
  const pendingJobActionsRef = useRef<Map<string, BackupJobActionKind>>(new Map())
  const jobActionSeqRef = useRef<Map<string, number>>(new Map())
  const contextSeqRef = useRef(0)
  const mountedRef = useRef(true)
  const destinationsRef = useRef(destinations)

  useEffect(() => {
    destinationsRef.current = destinations
  }, [destinations])

  const applyFormattedError = useCallback(
    (
      err: unknown,
      fallback: string,
      secretOverride?: string,
      context?: FormatBackupErrorContext
    ): void => {
      const activeSecret = secretOverride ?? backupRecoverySecret
      const formatted = formatBackupError(err, fallback, context)
      if (formatted.isCancelled) {
        setErrorMessage(null)
        setErrorDetail(null)
        setActionFeedback({
          tone: 'info',
          message: formatted.message,
          nextAction: 'You can start again whenever you are ready.',
          jobId: `cancelled-${Date.now()}`
        })
        return
      }
      setErrorMessage(redactSecretFromText(formatted.message, activeSecret))
      setErrorDetail(
        formatted.rawDetail ? redactSecretFromText(formatted.rawDetail, activeSecret) : null
      )
    },
    [backupRecoverySecret]
  )

  const loadRecoveryPointsForTarget = useCallback(
    async (
      target: {
        readonly destinationKind?: 'local_fs' | 'google_drive'
        readonly driveFolderId?: string
        readonly backupRepoDir?: string
      },
      forRestoreOnly = false
    ) => {
      const trimmedDir = target.backupRepoDir?.trim() ?? ''
      const driveFolderId = target.driveFolderId?.trim() ?? ''
      const isDrive = target.destinationKind === 'google_drive'
      const targetKey = isDrive
        ? driveFolderId
          ? `gdrive:${driveFolderId}`
          : ''
        : trimmedDir
          ? `dir:${trimmedDir}`
          : ''
      const repoSeq = !forRestoreOnly ? ++repoLoadSeqRef.current : null
      const restoreSeq =
        forRestoreOnly || !useCustomRestoreSource ? ++restoreLoadSeqRef.current : null

      if (!targetKey || typeof window.api?.listRecoveryPoints !== 'function') {
        if (repoSeq !== null && repoSeq === repoLoadSeqRef.current) {
          setRecoveryPoints([])
          setRepoLoadState('idle')
          setRepoLoadError(null)
          setRepoLoadErrorIsDisconnect(false)
        }
        if (restoreSeq !== null && restoreSeq === restoreLoadSeqRef.current) {
          setRestoreRecoveryPoints([])
          setRestoreLoadedRepoDir('')
          setSelectedRestoreSnapshotId('')
        }
        return
      }
      if (repoSeq !== null) {
        setRepoLoadState('loading')
        setRepoLoadError(null)
        setRepoLoadErrorIsDisconnect(false)
      }
      try {
        const lookupKey = isDrive
          ? targetKey
          : trimmedDir
            ? `dir:${trimmedDir.replace(/[\\/]+$/, '').toLowerCase()}`
            : ''
        const expectedRepoId = !forRestoreOnly
          ? getTrustedExpectedRepositoryId(
              destinationsRef.current.find((d) => getConfiguredDestinationMatchKey(d) === lookupKey)
            )
          : undefined
        const res = await window.api.listRecoveryPoints({
          ...(isDrive
            ? { destinationKind: 'google_drive', driveFolderId }
            : { backupRepoDir: trimmedDir }),
          ...(expectedRepoId ? { expectedRepositoryId: expectedRepoId } : {})
        })
        if (repoSeq !== null && repoSeq === repoLoadSeqRef.current) {
          setRecoveryPoints(res.recoveryPoints)
          setRepoLoadState('loaded')
          setRepoLoadError(null)
          setRepoLoadErrorIsDisconnect(false)
        }
        if (restoreSeq !== null && restoreSeq === restoreLoadSeqRef.current) {
          setRestoreRecoveryPoints(res.recoveryPoints)
          setRestoreLoadedRepoDir(targetKey)
          setSelectedRestoreSnapshotId((prev) => {
            if (
              restoreSnapshotManuallyPickedRef.current &&
              prev &&
              res.recoveryPoints.some((rp) => rp.snapshotId === prev && rp.isComplete)
            ) {
              return prev
            }
            return res.recoveryPoints.find((rp) => rp.isComplete)?.snapshotId ?? ''
          })
        }
      } catch (err) {
        const formatted = formatBackupError(err, 'Backup destination cannot be read')
        const rawForClassification =
          formatted.rawDetail ?? (err instanceof Error ? err.message : String(err))
        if (repoSeq !== null && repoSeq === repoLoadSeqRef.current) {
          setRecoveryPoints([])
          setRepoLoadState('error')
          setRepoLoadError(formatted.message)
          setRepoLoadErrorIsDisconnect(
            isDestinationDisconnectError(formatted.message, rawForClassification)
          )
        }
        if (restoreSeq !== null && restoreSeq === restoreLoadSeqRef.current) {
          setRestoreRecoveryPoints([])
          setRestoreLoadedRepoDir('')
          setSelectedRestoreSnapshotId('')
        }
        if (forRestoreOnly && restoreSeq === restoreLoadSeqRef.current) {
          setErrorMessage(formatted.message)
          setErrorDetail(formatted.rawDetail)
        }
      }
    },
    [useCustomRestoreSource]
  )

  const loadRecoveryPointsForDir = useCallback(
    async (dir: string, forRestoreOnly = false) =>
      loadRecoveryPointsForTarget({ backupRepoDir: dir }, forRestoreOnly),
    [loadRecoveryPointsForTarget]
  )

  const loadGoogleDriveFolders = useCallback(async () => {
    if (typeof window.api?.listGoogleDriveFolders !== 'function') return
    setIsLoadingDriveFolders(true)
    try {
      const folders = await window.api.listGoogleDriveFolders({})
      setGdriveFolders(folders)
      setSelectedDriveFolderId((prev) => {
        if (prev && folders.some((f) => f.id === prev)) return prev
        return folders[0]?.id ?? ''
      })
    } catch (err) {
      applyFormattedError(err, 'Could not list Google Drive folders right now. Please try again.')
    } finally {
      setIsLoadingDriveFolders(false)
    }
  }, [applyFormattedError])

  const refreshState = useCallback(
    async (
      signal?: AbortSignal
    ): Promise<{
      readonly items: readonly BackupJobRecordDto[]
      readonly activeJob: BackupJobRecordDto | null
    } | null> => {
      if (
        signal?.aborted ||
        typeof window.api?.listBackupDestinations !== 'function' ||
        typeof window.api?.listBackupJobs !== 'function'
      ) {
        return null
      }
      const version = ++refreshVersion.current
      try {
        const [destList, statusList, jobPage, currentActive, authStatus, summary, appInfo] =
          await Promise.all([
            window.api.listBackupDestinations(),
            typeof window.api?.getBackupDestinationStatuses === 'function'
              ? window.api.getBackupDestinationStatuses().catch(() => null)
              : Promise.resolve(null),
            window.api.listBackupJobs({ limit: 25, offset: 0 }),
            typeof window.api?.getActiveBackupJob === 'function'
              ? window.api.getActiveBackupJob()
              : Promise.resolve(null),
            typeof window.api?.getGoogleDriveAuthStatus === 'function'
              ? window.api.getGoogleDriveAuthStatus()
              : Promise.resolve(null),
            typeof window.api?.getBackupSummary === 'function'
              ? window.api.getBackupSummary()
              : Promise.resolve(null),
            typeof window.api?.getAppInfo === 'function'
              ? window.api.getAppInfo().catch(() => null)
              : Promise.resolve(null)
          ])
        if (signal?.aborted || version !== refreshVersion.current) return null
        if (Array.isArray(statusList)) {
          setDestinationStatuses(statusList)
        }
        if (appInfo?.testMode) {
          setTestModeEnabled(Boolean(appInfo.testMode.enabled))
        }
        const nextItems = jobPage?.items ?? []
        const nextActive = currentActive ?? null
        setDestinations(Array.isArray(destList) ? destList : [])
        setJobs(nextItems)
        setActiveJob(nextActive)
        setRequestedJob((previous) => {
          if (!previous) return null
          return nextItems.find((j) => j.id === previous.id) ?? previous
        })
        setActionFeedback((previous) => {
          if (!previous || previous.nextAction !== null) return previous
          const updatedJob =
            (nextActive?.id === previous.jobId ? nextActive : null) ??
            nextItems.find((j) => j.id === previous.jobId) ??
            null
          if (updatedJob && updatedJob.status !== 'capturing' && updatedJob.status !== 'running') {
            return null
          }
          return previous
        })
        setBackupSummary(summary ?? null)
        if (authStatus) {
          setGdriveAuth(authStatus)
        }

        let nextRepo = repoDir
        let activeDest: BackupDestinationRecordDto | null =
          destList.find((d) => d.id === selectedDestId) ?? null
        if (destList.length > 0 && !selectedDestId) {
          const saved = readStoredDestinationSelection()
          const savedMatch = saved ? (destList.find((d) => d.id === saved.id) ?? null) : null
          const hasNewerDest = saved
            ? destList.some((d) => d.createdAtMs > saved.selectedAtMs)
            : false
          const chosen = savedMatch && !hasNewerDest ? savedMatch : destList[0]!
          activeDest = chosen
          setSelectedDestId(chosen.id)
          if (chosen.targetPath) {
            nextRepo = chosen.targetPath
            setRepoDir(chosen.targetPath)
            if (!useCustomRestoreSource) {
              setRestoreRepoDir(chosen.targetPath)
            }
          } else {
            nextRepo = ''
            setRepoDir('')
          }
        } else if (selectedDestId) {
          if (activeDest?.kind === 'google_drive') {
            nextRepo = ''
            if (repoDir !== '') setRepoDir('')
          } else if (activeDest?.targetPath && activeDest.targetPath !== repoDir) {
            nextRepo = activeDest.targetPath
            setRepoDir(activeDest.targetPath)
          }
        }

        const newestCompleted = nextItems.find((j) => j.status === 'completed')
        if (newestCompleted && newestCompleted.id !== lastCompletedJobIdRef.current && activeDest) {
          lastCompletedJobIdRef.current = newestCompleted.id
          restoreSnapshotManuallyPickedRef.current = false
          if (
            activeDest.kind === 'google_drive' &&
            activeDest.targetPath &&
            selectedDestId === activeDest.id
          ) {
            void loadRecoveryPointsForTarget({
              destinationKind: 'google_drive',
              driveFolderId: activeDest.targetPath
            })
          } else if (nextRepo && nextRepo === repoDir) {
            void loadRecoveryPointsForTarget({ backupRepoDir: nextRepo })
          }
        } else if (newestCompleted) {
          lastCompletedJobIdRef.current = newestCompleted.id
        }
        return { items: nextItems, activeJob: nextActive }
      } catch (err) {
        if (signal?.aborted || version !== refreshVersion.current) return null
        applyFormattedError(err, 'Could not refresh backup status. Please try again.')
        return null
      }
    },
    [
      applyFormattedError,
      loadRecoveryPointsForTarget,
      repoDir,
      selectedDestId,
      useCustomRestoreSource
    ]
  )

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      setBackupRecoverySecret('')
      setBackupRecoverySecretConfirm('')
      setRestoreRecoverySecret('')
    }
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    queueMicrotask(() => void refreshState(controller.signal))
    const unsubscribe = window.api?.onBackupProgress?.(({ job }) => {
      setActiveJob(job.status === 'capturing' || job.status === 'running' ? job : null)
      setRequestedJob((previous) => (previous?.id === job.id ? job : previous))
      setActionFeedback((previous) => {
        if (!previous || previous.nextAction !== null || previous.jobId !== job.id) {
          return previous
        }
        if (job.status !== 'capturing' && job.status !== 'running') {
          return null
        }
        return previous
      })
      void refreshState(controller.signal)
    })
    const unsubscribeVerify = window.api?.onBackupVerifyProgress?.((evt) => {
      setVerifyProgress(
        evt.phase === 'completed' || evt.phase === 'failed' || evt.phase === 'cancelled'
          ? null
          : evt
      )
    })
    const unsubscribeCatalogRecovery = window.api?.onCatalogRecoveryProgress?.((evt) => {
      if (!isRecoveringCatalogRef.current) return
      if (evt.phase === 'completed' || evt.phase === 'failed' || evt.phase === 'cancelled') {
        setCatalogRecoveryProgress(null)
        if (evt.phase === 'cancelled') {
          setCatalogRecoveryCancelledMessage(evt.statusText)
        }
      } else {
        setCatalogRecoveryProgress(evt)
      }
    })
    if (typeof window.api?.listUsbDrives === 'function') {
      void window.api
        .listUsbDrives({ forceRefresh: false })
        .then((res) => setUsbDrives(res.drives))
        .catch(() => {})
    }
    if (typeof window.api?.getBackupDestinationStatuses === 'function') {
      void window.api
        .getBackupDestinationStatuses()
        .then((res) => setDestinationStatuses(res))
        .catch(() => {})
    }
    return () => {
      controller.abort()
      unsubscribe?.()
      unsubscribeVerify?.()
      unsubscribeCatalogRecovery?.()
    }
  }, [refreshState])

  const latestJobRefreshKey = `${jobs[0]?.id ?? ''}:${jobs[0]?.status ?? ''}:${activeJob?.id ?? ''}`
  useEffect(() => {
    if (!selectedDestId || typeof window.api?.getBackupStorageOverview !== 'function') {
      let cancelled = false
      queueMicrotask(() => {
        if (!cancelled) setStorageOverview(null)
      })
      return () => {
        cancelled = true
      }
    }
    let cancelled = false
    void window.api
      .getBackupStorageOverview({ destinationId: selectedDestId })
      .then((overview) => {
        if (!cancelled) {
          setStorageOverview(overview)
        }
      })
      .catch(() => {
        if (!cancelled) {
          setStorageOverview(null)
        }
      })
    return () => {
      cancelled = true
    }
  }, [selectedDestId, latestJobRefreshKey])

  useEffect(() => {
    let cancelled = false
    queueMicrotask(() => {
      if (!cancelled) {
        setRetentionPreview(null)
        setRetentionPreviewError(null)
      }
    })
    return () => {
      cancelled = true
    }
  }, [selectedDestId, repoDir])

  const handlePreviewRetention = async (): Promise<void> => {
    if (!repoDir.trim() || typeof window.api?.previewBackupRetention !== 'function') return
    setRetentionPreviewLoading(true)
    setRetentionPreviewError(null)
    try {
      const preview = await window.api.previewBackupRetention({
        backupRepoDir: repoDir,
        policy: { mode: 'gfs_tiered' }
      })
      setRetentionPreview(preview)
    } catch (err) {
      const formatted = formatUnifiedBackupError(err)
      setRetentionPreviewError(formatted.message || 'Could not load cleanup preview.')
    } finally {
      setRetentionPreviewLoading(false)
    }
  }

  useEffect(() => {
    const selectedDest = destinations.find((d) => d.id === selectedDestId) ?? null
    if (selectedDest?.kind === 'google_drive' && selectedDest.targetPath) {
      const folderId = selectedDest.targetPath
      let cancelled = false
      queueMicrotask(() => {
        if (!cancelled) {
          void loadRecoveryPointsForTarget({
            destinationKind: 'google_drive',
            driveFolderId: folderId
          })
        }
      })
      return () => {
        cancelled = true
      }
    }
    if (!repoDir.trim()) return
    let cancelled = false
    queueMicrotask(() => {
      if (!cancelled) {
        void loadRecoveryPointsForDir(repoDir)
      }
    })
    return () => {
      cancelled = true
    }
  }, [destinations, selectedDestId, repoDir, loadRecoveryPointsForDir, loadRecoveryPointsForTarget])

  const handleCancelCatalogRecovery = async (): Promise<void> => {
    if (typeof window.api?.cancelCatalogRecovery !== 'function' || isCancellingCatalogRecovery) {
      return
    }
    setIsCancellingCatalogRecovery(true)
    try {
      await window.api.cancelCatalogRecovery({})
    } catch (err) {
      const formatted = formatBackupError(err, 'Could not cancel catalog recovery.', {
        operation: 'catalog_recovery'
      })
      if (!formatted.isCancelled) {
        setErrorMessage(formatted.message)
        setErrorDetail(formatted.rawDetail)
      }
    } finally {
      setIsCancellingCatalogRecovery(false)
    }
  }

  const handleRecoverFromVault = async (): Promise<void> => {
    if (typeof window.api?.recoverCatalogFromVault !== 'function') return
    const sourceVaultDir = recoverVaultDir.trim()
    const targetProfileDir = recoverTargetProfileDir.trim()
    if (!sourceVaultDir || !targetProfileDir) {
      setErrorMessage(
        'Please choose both the surviving vault folder and a new empty profile folder.'
      )
      return
    }
    setErrorMessage(null)
    setErrorDetail(null)
    setRecoverResult(null)
    setCatalogRecoveryCancelledMessage(null)
    setCatalogRecoveryProgress(null)
    setCopiedRecoverCommand(false)
    setIsBusy(true)
    isRecoveringCatalogRef.current = true
    setIsRecoveringCatalog(true)
    try {
      const res = await window.api.recoverCatalogFromVault({
        sourceVaultDir,
        targetProfileDir
      })
      setRecoverResult(res)
      setCatalogRecoveryCancelledMessage(null)
    } catch (err) {
      const formatted = formatBackupError(err, 'Failed to recover catalog from existing vault', {
        operation: 'catalog_recovery'
      })
      if (formatted.isCancelled) {
        setErrorMessage(null)
        setErrorDetail(null)
        setCatalogRecoveryCancelledMessage(formatted.message)
      } else {
        setErrorMessage(formatted.message)
        setErrorDetail(formatted.rawDetail)
      }
    } finally {
      isRecoveringCatalogRef.current = false
      setCatalogRecoveryProgress(null)
      setIsRecoveringCatalog(false)
      setIsCancellingCatalogRecovery(false)
      setIsBusy(false)
    }
  }

  const clearErrors = (): void => {
    setErrorMessage(null)
    setErrorDetail(null)
  }

  const applyInspectionResult = (
    inspection: BackupInspectLocalDestinationResponse,
    updatePath: boolean,
    syncProtectionMode = true
  ): boolean => {
    if (
      inspection.status === 'unavailable' ||
      inspection.status === 'read_only' ||
      inspection.status === 'access_denied' ||
      inspection.status === 'overlap' ||
      inspection.status === 'invalid' ||
      inspection.status === 'invalid_repository'
    ) {
      setLocalInspection(null)
      setErrorMessage(
        inspection.nextSteps ? `${inspection.message} ${inspection.nextSteps}` : inspection.message
      )
      setErrorDetail(inspection.rawError)
      return false
    }

    clearErrors()
    if (
      syncProtectionMode &&
      inspection.existingRepository &&
      (inspection.status === 'existing_backup' || inspection.suggestedKind === 'existing_backup')
    ) {
      setLocalProtectWithKey(inspection.existingRepository.encryptionMode === 'aes-256-gcm-v1')
    }
    if (inspection.status === 'suggest_subfolder') {
      setLocalInspection(inspection)
      return false
    }

    if (updatePath) {
      setDestPath(inspection.resolvedPath)
    }
    setLocalInspection(inspection.status === 'existing_backup' ? inspection : null)
    return true
  }

  const handleInspectTypedDestinationPath = async (): Promise<void> => {
    const trimmed = destPath.trim()
    if (!trimmed || typeof window.api?.inspectLocalBackupDestination !== 'function') return
    const seq = ++inspectionSeqRef.current
    try {
      const inspection = await window.api.inspectLocalBackupDestination({ targetPath: trimmed })
      if (!mountedRef.current || seq !== inspectionSeqRef.current) return
      if (destPathRef.current.trim() !== trimmed) return
      applyInspectionResult(inspection, false, true)
    } catch {
      // Final save-time validation surfaces errors explicitly
    }
  }

  const handleBrowseFolder = async (
    title: string,
    setter: (dir: string) => void
  ): Promise<void> => {
    if (typeof window.api?.selectBackupDirectory !== 'function') return
    clearErrors()
    try {
      const res = await window.api.selectBackupDirectory({ title })
      if (!res.canceled && res.directoryPath) {
        setter(res.directoryPath)
      }
    } catch (err) {
      const formatted = formatBackupError(err, 'Failed to select folder')
      setErrorMessage(formatted.message)
      setErrorDetail(formatted.rawDetail)
    }
  }

  const handleBrowseDestinationFolder = async (): Promise<void> => {
    if (typeof window.api?.selectBackupDirectory !== 'function') return
    clearErrors()
    try {
      const res = await window.api.selectBackupDirectory({
        title: 'Select Backup Destination Folder'
      })
      if (res.canceled || !res.directoryPath) return

      if (
        typeof window.api?.selectBackupDirectory === 'function' &&
        typeof window.api?.inspectLocalBackupDestination === 'function'
      ) {
        const seq = ++inspectionSeqRef.current
        const inspection = await window.api.inspectLocalBackupDestination({
          targetPath: res.directoryPath
        })
        if (!mountedRef.current || seq !== inspectionSeqRef.current) return
        applyInspectionResult(inspection, true)
      } else {
        inspectionSeqRef.current += 1
        setLocalInspection(null)
        setDestPath(res.directoryPath)
      }
    } catch (err) {
      const formatted = formatBackupError(err, 'Failed to select folder')
      setErrorMessage(formatted.message)
      setErrorDetail(formatted.rawDetail)
    }
  }

  const handleConnectGoogleDrive = async (): Promise<void> => {
    if (typeof window.api?.connectGoogleDrive !== 'function') return
    setErrorMessage(null)
    setIsBusy(true)
    try {
      const status = await window.api.connectGoogleDrive()
      setGdriveAuth(status)
      if (status.status === 'connected') {
        await loadGoogleDriveFolders()
      }
      await refreshState()
    } catch (err) {
      applyFormattedError(err, 'Could not connect Google Drive right now.')
    } finally {
      setIsBusy(false)
    }
  }

  const handleDisconnectGoogleDrive = async (): Promise<void> => {
    if (typeof window.api?.disconnectGoogleDrive !== 'function') return
    setErrorMessage(null)
    setErrorDetail(null)
    setIsBusy(true)
    try {
      const status = await window.api.disconnectGoogleDrive()
      setGdriveAuth(status)
      setGdriveFolders([])
      setSelectedDriveFolderId('')
    } catch (err) {
      applyFormattedError(err, 'Could not disconnect Google Drive right now.')
    } finally {
      setIsBusy(false)
    }
  }

  const handleCreateDriveFolder = async (): Promise<void> => {
    if (typeof window.api?.createGoogleDriveFolder !== 'function') return
    const trimmed = newDriveFolderName.trim()
    if (!trimmed) {
      setErrorMessage('Please enter a folder name to create in Google Drive.')
      return
    }
    const existingCollision = gdriveFolders.find(
      (f) => f.name.trim().toLowerCase() === trimmed.toLowerCase()
    )
    if (existingCollision) {
      let suffix = 2
      let candidate = `${trimmed} (${suffix})`
      const lowerNames = new Set(gdriveFolders.map((f) => f.name.trim().toLowerCase()))
      while (lowerNames.has(candidate.toLowerCase()) && suffix < 50) {
        suffix += 1
        candidate = `${trimmed} (${suffix})`
      }
      setErrorMessage(
        `A Google Drive folder named "${existingCollision.name}" already exists. Choose a different name such as "${candidate}" so backups stay separate.`
      )
      setErrorDetail(null)
      setNewDriveFolderName(candidate)
      return
    }
    setErrorMessage(null)
    setErrorDetail(null)
    setIsBusy(true)
    try {
      const created = await window.api.createGoogleDriveFolder({ name: trimmed })
      setGdriveFolders((prev) => [created, ...prev.filter((f) => f.id !== created.id)])
      setSelectedDriveFolderId(created.id)
      setNewDriveFolderName('')
    } catch (err) {
      applyFormattedError(
        err,
        'Could not create the Google Drive folder right now. Please try again.'
      )
    } finally {
      setIsBusy(false)
    }
  }

  const handleSaveDestination = async (): Promise<void> => {
    if (typeof window.api?.configureBackupDestination !== 'function') return
    clearErrors()

    if (storageType === 'google_drive') {
      const resolvedDriveDestName = destName.trim() || 'Google Drive Backup'
      if (gdriveAuth?.status !== 'connected') {
        setErrorMessage('Connect your Google Drive account before saving this destination.')
        return
      }
      if (!selectedDriveFolderId) {
        setErrorMessage('Select or create a Google Drive backup folder before saving.')
        return
      }
      let maxBytesPerSecond: number | null = null
      if (driveRateCapMiB.trim() !== '') {
        const parsedMiB = Number(driveRateCapMiB)
        if (!Number.isFinite(parsedMiB) || parsedMiB <= 0) {
          setErrorMessage('Google Drive upload speed limit must be a positive number (MB/s).')
          return
        }
        maxBytesPerSecond = Math.max(65536, Math.round(parsedMiB * 1024 * 1024))
      }
      let dailyBudgetBytes: number | null = null
      if (driveDailyBudgetMiB.trim() !== '') {
        const parsedBudgetMiB = Number(driveDailyBudgetMiB)
        if (!Number.isFinite(parsedBudgetMiB) || parsedBudgetMiB < 16) {
          setErrorMessage('Daily upload budget must be at least 16 MB.')
          return
        }
        dailyBudgetBytes = Math.round(parsedBudgetMiB * 1024 * 1024)
      }
      setIsBusy(true)
      try {
        const created = await window.api.configureBackupDestination({
          name: resolvedDriveDestName,
          kind: 'google_drive',
          targetPath: selectedDriveFolderId,
          encryptionMode: 'aes-256-gcm-v1',
          maxBytesPerSecond,
          dailyBudgetBytes
        })
        setRequestedJob(null)
        setSelectedDestId(created.id)
        writeStoredDestinationSelection(created.id)
        setRepoDir('')
        if (!useCustomRestoreSource) {
          restoreLoadSeqRef.current += 1
          setRestoreRepoDir('')
          setRestoreRecoveryPoints([])
          setRestoreLoadedRepoDir('')
          setSelectedRestoreSnapshotId('')
        }
        setIsEditingLocation(false)
        await refreshState()
        if (created.targetPath) {
          await loadRecoveryPointsForTarget({
            destinationKind: 'google_drive',
            driveFolderId: created.targetPath
          })
        }
      } catch (err) {
        applyFormattedError(
          err,
          'Could not save the Google Drive destination right now. Please try again.'
        )
      } finally {
        setIsBusy(false)
      }
      return
    }

    if (!destPath.trim()) {
      setErrorMessage(
        'Choose a destination folder before saving. Click Browse… to select an empty folder or existing Personal Vault backup, or type a folder path.'
      )
      setErrorDetail(null)
      return
    }
    let maxBytesPerSecond: number | null = null
    if (storageType === 'nas' && nasRateCapMiB.trim() !== '') {
      const parsedMiB = Number(nasRateCapMiB)
      if (!Number.isFinite(parsedMiB) || parsedMiB <= 0) {
        setErrorMessage('Backup speed limit must be a positive number (MB/s).')
        setErrorDetail(null)
        return
      }
      maxBytesPerSecond = Math.max(65536, Math.round(parsedMiB * 1024 * 1024))
    }

    const desiredLocalEncryptionMode: 'aes-256-gcm-v1' | 'none' = localProtectWithKey
      ? 'aes-256-gcm-v1'
      : 'none'
    if (
      localInspection?.existingRepository &&
      localInspection.existingRepository.encryptionMode !== desiredLocalEncryptionMode
    ) {
      return
    }

    let targetPathToSave = destPath.trim()
    let shouldCreateDirectory = false
    if (typeof window.api?.inspectLocalBackupDestination === 'function') {
      const seq = ++inspectionSeqRef.current
      try {
        const inspection = await window.api.inspectLocalBackupDestination({
          targetPath: targetPathToSave
        })
        if (!mountedRef.current || seq !== inspectionSeqRef.current) return
        if (
          inspection.existingRepository &&
          inspection.existingRepository.encryptionMode !== desiredLocalEncryptionMode &&
          (inspection.status === 'existing_backup' ||
            inspection.suggestedKind === 'existing_backup')
        ) {
          setDestPath(inspection.resolvedPath)
          setLocalInspection(inspection)
          clearErrors()
          pendingMismatchFocusRef.current = true
          return
        }
        const canProceed = applyInspectionResult(inspection, false, false)
        if (!canProceed) {
          return
        }
        targetPathToSave = inspection.resolvedPath
        shouldCreateDirectory = inspection.status === 'ready_new'
      } catch (err) {
        const formatted = formatBackupError(err, 'Failed to inspect backup destination')
        setErrorMessage(formatted.message)
        setErrorDetail(formatted.rawDetail)
        return
      }
    }

    await saveLocalDestination(
      targetPathToSave,
      maxBytesPerSecond,
      shouldCreateDirectory,
      desiredLocalEncryptionMode
    )
  }

  const saveLocalDestination = async (
    targetPathToSave: string,
    maxBytesPerSecond: number | null,
    createDirectory: boolean,
    encryptionMode: 'aes-256-gcm-v1' | 'none' = localProtectWithKey ? 'aes-256-gcm-v1' : 'none'
  ): Promise<void> => {
    if (typeof window.api?.configureBackupDestination !== 'function') return
    clearErrors()
    setIsBusy(true)
    try {
      const created = await window.api.configureBackupDestination({
        name: destName.trim() || (storageType === 'nas' ? 'Backup Folder' : 'Local Backup Folder'),
        kind: 'local_fs',
        targetPath: targetPathToSave,
        createDirectory: createDirectory || undefined,
        maxBytesPerSecond,
        encryptionMode
      })
      setLocalInspection(null)
      setLocalProtectWithKey(true)
      setBackupRecoverySecret('')
      setBackupRecoverySecretConfirm('')
      setRecoveryKeySavedAck(false)
      setDestPath(created.targetPath ?? targetPathToSave)
      setRequestedJob(null)
      setSelectedDestId(created.id)
      writeStoredDestinationSelection(created.id)
      const nextPath = created.targetPath ?? ''
      setRepoDir(nextPath)
      if (!useCustomRestoreSource) {
        restoreLoadSeqRef.current += 1
        setRestoreRepoDir(nextPath)
        if (nextPath.trim() !== restoreLoadedRepoDir.trim()) {
          setRestoreRecoveryPoints([])
          setRestoreLoadedRepoDir('')
          setSelectedRestoreSnapshotId('')
        }
      }
      setIsEditingLocation(false)
      await refreshState()
      if (nextPath) {
        await loadRecoveryPointsForDir(nextPath)
      }
    } catch (err) {
      const formatted = formatBackupError(err, 'Failed to save destination')
      setErrorMessage(formatted.message)
      setErrorDetail(formatted.rawDetail)
    } finally {
      setIsBusy(false)
    }
  }

  const handleUseSuggestedFolder = async (): Promise<void> => {
    const suggested = localInspection?.suggestedPath
    if (!suggested) return
    const desiredMode: 'aes-256-gcm-v1' | 'none' = localProtectWithKey ? 'aes-256-gcm-v1' : 'none'
    if (
      localInspection?.existingRepository &&
      localInspection.existingRepository.encryptionMode !== desiredMode
    ) {
      return
    }
    let maxBytesPerSecond: number | null = null
    if (storageType === 'nas' && nasRateCapMiB.trim() !== '') {
      const parsedMiB = Number(nasRateCapMiB)
      if (Number.isFinite(parsedMiB) && parsedMiB > 0) {
        maxBytesPerSecond = Math.max(65536, Math.round(parsedMiB * 1024 * 1024))
      }
    }
    const shouldCreate =
      localInspection.suggestedKind === 'new_folder' ||
      localInspection.suggestedKind === 'renamed_new_folder'
    await saveLocalDestination(suggested, maxBytesPerSecond, shouldCreate, desiredMode)
  }

  const handleSelectDestination = (dest: BackupDestinationRecordDto): void => {
    contextSeqRef.current += 1
    setActionFeedback(null)
    setErrorMessage(null)
    setErrorDetail(null)
    setSelfTestResult(null)
    setBackupRecoverySecret('')
    setBackupRecoverySecretConfirm('')
    setRecoveryKeySavedAck(false)
    setRestoreRecoverySecret('')
    setRequestedJob(null)
    setSelectedDestId(dest.id)
    writeStoredDestinationSelection(dest.id)
    if (dest.kind === 'google_drive') {
      setRepoDir('')
      if (!useCustomRestoreSource) {
        restoreLoadSeqRef.current += 1
        setRestoreRepoDir('')
        if (`gdrive:${dest.targetPath ?? ''}` !== restoreLoadedRepoDir.trim()) {
          setRestoreRecoveryPoints([])
          setRestoreLoadedRepoDir('')
          setSelectedRestoreSnapshotId('')
        }
      }
      return
    }
    const nextPath = dest.targetPath ?? ''
    setRepoDir(nextPath)
    if (!useCustomRestoreSource) {
      restoreLoadSeqRef.current += 1
      setRestoreRepoDir(nextPath)
      if (nextPath.trim() !== restoreLoadedRepoDir.trim()) {
        setRestoreRecoveryPoints([])
        setRestoreLoadedRepoDir('')
        setSelectedRestoreSnapshotId('')
      }
    }
  }

  const handleStartBackup = async (): Promise<void> => {
    if (typeof window.api?.startBackup !== 'function' || !selectedDestId) return
    const selectedDest = destinations.find((d) => d.id === selectedDestId) ?? null
    const isEncryptedDest =
      selectedDest?.kind === 'google_drive' || selectedDest?.encryptionMode === 'aes-256-gcm-v1'
    const hasExistingJobForDest = jobs.some(
      (j) =>
        j.destinationId === selectedDest?.id && j.status !== 'failed' && j.status !== 'cancelled'
    )
    const isFirstTimeKeySetupForDest = Boolean(
      isEncryptedDest &&
      selectedDest?.repositoryId === null &&
      recoveryPoints.length === 0 &&
      !hasExistingJobForDest
    )
    const secret = backupRecoverySecret
    const confirmSecret = backupRecoverySecretConfirm
    if (isEncryptedDest) {
      if (!secret.trim()) {
        setErrorMessage('Enter your recovery key before starting this encrypted backup.')
        setErrorDetail(null)
        recoveryKeyInputRef.current?.focus()
        return
      }
      if (isFirstTimeKeySetupForDest) {
        if (secret !== confirmSecret) {
          setErrorMessage('Recovery keys do not match. Enter the same recovery key in both boxes.')
          setErrorDetail(null)
          recoveryKeyConfirmInputRef.current?.focus()
          return
        }
        if (!recoveryKeySavedAck) {
          setErrorMessage(
            'Confirm that you have saved your recovery key in a safe place before continuing.'
          )
          setErrorDetail(null)
          recoveryKeyAckCheckboxRef.current?.focus()
          return
        }
      }
    }
    setBackupRecoverySecret('')
    setBackupRecoverySecretConfirm('')
    setRecoveryKeySavedAck(false)
    setErrorMessage(null)
    setErrorDetail(null)
    setActionFeedback(null)
    setIsBusy(true)
    const contextSeq = contextSeqRef.current
    try {
      const job = await window.api.startBackup({
        destinationId: selectedDestId,
        ...(secret.trim() ? { recoverySecret: secret } : {})
      })
      if (!mountedRef.current || contextSeq !== contextSeqRef.current) return
      setRequestedJob(job)
      await refreshState()
      if (!mountedRef.current || contextSeq !== contextSeqRef.current) return
      if (job.status === 'completed') {
        if (selectedDest?.kind === 'google_drive' && selectedDest.targetPath) {
          await loadRecoveryPointsForTarget({
            destinationKind: 'google_drive',
            driveFolderId: selectedDest.targetPath
          })
        } else if (selectedDest?.targetPath) {
          await loadRecoveryPointsForDir(selectedDest.targetPath)
        }
      }
    } catch (err) {
      if (!mountedRef.current || contextSeq !== contextSeqRef.current) return
      applyFormattedError(err, 'Could not start this backup right now. Please try again.')
    } finally {
      if (mountedRef.current) {
        setIsBusy(false)
      }
    }
  }

  const runJobAction = async (jobId: string, action: BackupJobActionKind): Promise<void> => {
    const invoke = action === 'pause' ? window.api?.pauseBackup : window.api?.cancelBackup
    if (typeof invoke !== 'function') return
    if (pendingJobActionsRef.current.has(jobId)) return

    const seq = (jobActionSeqRef.current.get(jobId) ?? 0) + 1
    jobActionSeqRef.current.set(jobId, seq)
    const contextSeq = contextSeqRef.current
    pendingJobActionsRef.current.set(jobId, action)
    setPendingJobActions((prev) => ({ ...prev, [jobId]: action }))
    setErrorMessage(null)
    setErrorDetail(null)
    setActionFeedback(null)

    const fallback =
      action === 'pause'
        ? 'Could not pause this backup right now. Check the latest status below and try again.'
        : 'Could not cancel this backup right now. Check the latest status below and try again.'

    try {
      const ack = await invoke(jobId)
      if (
        !mountedRef.current ||
        contextSeq !== contextSeqRef.current ||
        seq !== jobActionSeqRef.current.get(jobId)
      ) {
        return
      }

      const refreshed = await refreshState()
      let latestJob =
        (refreshed?.activeJob?.id === jobId ? refreshed.activeJob : null) ??
        refreshed?.items.find((j) => j.id === jobId) ??
        null
      const accepted = Boolean(ack?.accepted)
      if (
        (!latestJob ||
          (!accepted && (latestJob.status === 'running' || latestJob.status === 'capturing'))) &&
        typeof window.api?.getBackupJob === 'function'
      ) {
        try {
          const singleJob = await window.api.getBackupJob(jobId)
          if (singleJob) {
            latestJob = singleJob
          }
        } catch {
          // Best-effort fallback only; refreshed list remains authoritative
        }
      }

      if (
        !mountedRef.current ||
        contextSeq !== contextSeqRef.current ||
        seq !== jobActionSeqRef.current.get(jobId)
      ) {
        return
      }

      if (latestJob) {
        const authoritativeJob = latestJob
        setActiveJob((previous) => {
          if (authoritativeJob.status === 'capturing' || authoritativeJob.status === 'running') {
            return authoritativeJob
          }
          return previous?.id === authoritativeJob.id ? null : previous
        })
        setRequestedJob((previous) =>
          previous?.id === authoritativeJob.id ? authoritativeJob : previous
        )
        setJobs((prev) => {
          const idx = prev.findIndex((j) => j.id === authoritativeJob.id)
          if (idx === -1) return prev
          if (
            prev[idx]!.status === authoritativeJob.status &&
            prev[idx]!.updatedAtMs === authoritativeJob.updatedAtMs
          ) {
            return prev
          }
          const copy = [...prev]
          copy[idx] = authoritativeJob
          return copy
        })
      }

      setActionFeedback(evaluateBackupActionFeedback(action, accepted, latestJob, jobId))
    } catch (err) {
      if (
        mountedRef.current &&
        contextSeq === contextSeqRef.current &&
        seq === jobActionSeqRef.current.get(jobId)
      ) {
        applyFormattedError(err, fallback)
        await refreshState()
      }
    } finally {
      pendingJobActionsRef.current.delete(jobId)
      if (mountedRef.current) {
        setPendingJobActions((prev) => {
          if (!(jobId in prev)) return prev
          const next = { ...prev }
          delete next[jobId]
          return next
        })
      }
    }
  }

  const handlePauseJob = async (jobId: string): Promise<void> => {
    await runJobAction(jobId, 'pause')
  }

  const handleResumeJob = async (jobId: string): Promise<void> => {
    if (typeof window.api?.resumeBackup !== 'function') return
    const selectedDest = destinations.find((d) => d.id === selectedDestId) ?? null
    const targetJob =
      jobs.find((j) => j.id === jobId) ?? (activeJob?.id === jobId ? activeJob : null)
    const secret = backupRecoverySecret
    if (
      (targetJob?.errorCode === 'recovery_secret_required' ||
        targetJob?.errorCode === 'wrong_recovery_secret') &&
      !secret.trim()
    ) {
      setErrorMessage('Enter your recovery key before resuming this encrypted backup.')
      setErrorDetail(null)
      recoveryKeyInputRef.current?.focus()
      return
    }
    setBackupRecoverySecret('')
    setBackupRecoverySecretConfirm('')
    setRecoveryKeySavedAck(false)
    setErrorMessage(null)
    setErrorDetail(null)
    setActionFeedback(null)
    setIsBusy(true)
    const contextSeq = contextSeqRef.current
    try {
      const job = secret.trim()
        ? await window.api.resumeBackup(jobId, secret)
        : await window.api.resumeBackup(jobId)
      if (!mountedRef.current || contextSeq !== contextSeqRef.current) return
      setRequestedJob(job)
      await refreshState()
      if (!mountedRef.current || contextSeq !== contextSeqRef.current) return
      if (job.status === 'completed') {
        if (selectedDest?.kind === 'google_drive' && selectedDest.targetPath) {
          await loadRecoveryPointsForTarget({
            destinationKind: 'google_drive',
            driveFolderId: selectedDest.targetPath
          })
        } else if (selectedDest?.targetPath) {
          await loadRecoveryPointsForDir(selectedDest.targetPath)
        }
      }
    } catch (err) {
      if (!mountedRef.current || contextSeq !== contextSeqRef.current) return
      applyFormattedError(err, 'Could not resume this backup right now. Please try again.')
    } finally {
      if (mountedRef.current) {
        setIsBusy(false)
      }
    }
  }

  const handleCancelJob = async (jobId: string): Promise<void> => {
    await runJobAction(jobId, 'cancel')
  }

  const selectedDestination = useMemo(
    () => destinations.find((d) => d.id === selectedDestId) ?? null,
    [destinations, selectedDestId]
  )

  const currentTargetKey = getDestinationTargetKey(selectedDestination, repoDir)

  const testBackupFn = (() => {
    const candidate = (window.api as unknown as { testBackupRecoveryPoint?: unknown })
      ?.testBackupRecoveryPoint
    return typeof candidate === 'function'
      ? (candidate as (req: BackupSelfTestRequest) => Promise<BackupSelfTestResult>)
      : null
  })()

  const handleTestBackup = async (snapshotId: string): Promise<void> => {
    if (!testBackupFn || !selectedDestination) return
    const isDrive = selectedDestination.kind === 'google_drive'
    const isEncryptedDest = isDrive || selectedDestination.encryptionMode === 'aes-256-gcm-v1'
    const trimmedRepo = repoDir.trim()
    if ((!isDrive && !trimmedRepo) || (isDrive && !selectedDestination.targetPath)) return

    const secret = isEncryptedDest ? backupRecoverySecret : ''
    if (isEncryptedDest && !secret.trim()) {
      setErrorMessage('Enter your recovery key before testing this encrypted backup.')
      setErrorDetail(null)
      recoveryKeyInputRef.current?.focus()
      return
    }
    if (isEncryptedDest && backupRecoverySecret) {
      setBackupRecoverySecret('')
      setBackupRecoverySecretConfirm('')
    }

    setErrorMessage(null)
    setErrorDetail(null)
    setSelfTestResult(null)
    setSelfTestProgress(null)
    setSelfTestCancelling(false)
    setSelfTestRunning(true)
    const contextSeq = contextSeqRef.current
    const unsubscribeProgress =
      typeof window.api?.onBackupSelfTestProgress === 'function'
        ? window.api.onBackupSelfTestProgress((ev) => {
            if (!mountedRef.current || contextSeq !== contextSeqRef.current) return
            setSelfTestProgress(ev)
          })
        : null
    try {
      const expectedRepoId = getTrustedExpectedRepositoryId(selectedDestination)
      const res = await testBackupFn({
        ...(isDrive && selectedDestination.targetPath
          ? { destinationKind: 'google_drive', driveFolderId: selectedDestination.targetPath }
          : { backupRepoDir: trimmedRepo }),
        snapshotId,
        ...(expectedRepoId ? { expectedRepositoryId: expectedRepoId } : {}),
        ...(secret.trim() ? { recoverySecret: secret } : {})
      })
      if (!mountedRef.current || contextSeq !== contextSeqRef.current) return
      setSelfTestResult({
        ...res,
        failureReason: res.failureReason
          ? redactSecretFromText(formatUnifiedBackupError(res.failureReason).message, secret)
          : null,
        cleanupError: res.cleanupError ? redactSecretFromText(res.cleanupError, secret) : null
      })
    } catch (err) {
      if (!mountedRef.current || contextSeq !== contextSeqRef.current) return
      applyFormattedError(
        err,
        'Could not finish testing your backup right now. Please try again.',
        secret
      )
    } finally {
      unsubscribeProgress?.()
      if (mountedRef.current) {
        setSelfTestRunning(false)
        setSelfTestCancelling(false)
        setSelfTestProgress(null)
      }
    }
  }

  const handleCancelTestBackup = async (): Promise<void> => {
    if (typeof window.api?.cancelBackupSelfTest !== 'function') return
    setSelfTestCancelling(true)
    try {
      await window.api.cancelBackupSelfTest(
        selfTestProgress?.runId ? { runId: selfTestProgress.runId } : {}
      )
    } catch {
      // ignore cancel error; main run promise will report final outcome
    }
  }

  const handleVerifyRecoveryPoint = async (
    snapshotId: string,
    secretOverride?: string
  ): Promise<void> => {
    const isDrive = selectedDestination?.kind === 'google_drive'
    const isEncryptedDest = isDrive || selectedDestination?.encryptionMode === 'aes-256-gcm-v1'
    const trimmedRepo = repoDir.trim()
    if (
      typeof window.api?.verifyRecoveryPoint !== 'function' ||
      (!isDrive && !trimmedRepo) ||
      (isDrive && !selectedDestination)
    ) {
      return
    }
    const targetKey = getDestinationTargetKey(selectedDestination, trimmedRepo)
    const key = `${targetKey}::${snapshotId}`
    const secret = secretOverride ?? (isEncryptedDest ? backupRecoverySecret : '')
    if (isEncryptedDest && !secret.trim()) {
      setErrorMessage('Enter your recovery key before checking this encrypted backup.')
      setErrorDetail(null)
      recoveryKeyInputRef.current?.focus()
      return
    }
    if (!secretOverride && isEncryptedDest && backupRecoverySecret) {
      setBackupRecoverySecret('')
      setBackupRecoverySecretConfirm('')
    }
    setErrorMessage(null)
    setErrorDetail(null)
    setIsBusy(true)
    const contextSeq = contextSeqRef.current
    try {
      const expectedRepoId = getTrustedExpectedRepositoryId(selectedDestination)
      const res = await window.api.verifyRecoveryPoint({
        ...(isDrive && selectedDestination?.targetPath
          ? { destinationKind: 'google_drive', driveFolderId: selectedDestination.targetPath }
          : { backupRepoDir: trimmedRepo }),
        snapshotId,
        ...(expectedRepoId ? { expectedRepositoryId: expectedRepoId } : {}),
        ...(secret.trim() ? { recoverySecret: secret } : {})
      })
      if (!mountedRef.current || contextSeq !== contextSeqRef.current) return
      setVerifiedByKey((prev) => ({
        ...prev,
        [key]: { verifiedAtMs: Date.now(), result: res }
      }))
      setFailedVerifyByKey((prev) => {
        if (!(key in prev)) return prev
        const next = { ...prev }
        delete next[key]
        return next
      })
    } catch (err) {
      if (!mountedRef.current || contextSeq !== contextSeqRef.current) return
      const formatted = formatBackupError(
        err,
        "We couldn't finish checking this backup. Your existing backup wasn't changed.",
        { operation: 'verify' }
      )
      if (formatted.isCancelled) {
        applyFormattedError(err, 'Backup check cancelled.', secret, { operation: 'verify' })
        return
      }
      setVerifiedByKey((prev) => {
        if (!(key in prev)) return prev
        const next = { ...prev }
        delete next[key]
        return next
      })
      setFailedVerifyByKey((prev) => ({ ...prev, [key]: true }))
      applyFormattedError(
        err,
        "We couldn't finish checking this backup. Your existing backup wasn't changed.",
        secret,
        { operation: 'verify' }
      )
    } finally {
      if (mountedRef.current) {
        setIsBusy(false)
      }
    }
  }

  const handleRestoreFiles = async (): Promise<void> => {
    if (typeof window.api?.restoreRecoveryPoint !== 'function') return
    const activeRestoreTarget = restoreLoadedRepoDir.trim()
    if (!isRestoreSourceSynced || !activeRestoreTarget || !selectedRestoreSnapshotId) {
      setErrorMessage(
        restoreSourceNeedsReload
          ? 'Backup folder changed. Click Load backups before restoring.'
          : 'Please choose a backup to restore.'
      )
      return
    }
    if (!restoreLocationDir.trim()) {
      setErrorMessage('Please choose an empty restore location.')
      return
    }

    const chosenRp =
      restoreRecoveryPoints.find((rp) => rp.snapshotId === selectedRestoreSnapshotId) ?? null
    const chosenVaultState = getSnapshotVaultState(chosenRp)
    const targetProfileDir = joinChildPath(restoreLocationDir, 'profile')
    const targetVaultDir =
      chosenVaultState === 'catalog_only' ? null : joinChildPath(restoreLocationDir, 'vault')
    const isEncryptedRestore =
      activeRestoreTarget.startsWith('gdrive:') ||
      chosenRp?.integrityStatus === 'sealed_unverified' ||
      (!useCustomRestoreSource && selectedDestination?.encryptionMode === 'aes-256-gcm-v1')
    const secret = restoreRecoverySecret
    if (isEncryptedRestore && !secret.trim()) {
      setErrorMessage('Enter your recovery key before restoring this encrypted backup.')
      setErrorDetail(null)
      restoreKeyInputRef.current?.focus()
      return
    }
    setRestoreRecoverySecret('')
    const isDriveTarget = activeRestoreTarget.startsWith('gdrive:')
    const restoreDriveFolderId = isDriveTarget ? activeRestoreTarget.slice('gdrive:'.length) : ''
    const restoreBackupRepoDir = activeRestoreTarget.startsWith('dir:')
      ? activeRestoreTarget.slice('dir:'.length)
      : activeRestoreTarget

    setErrorMessage(null)
    setErrorDetail(null)
    setRestoreResult(null)
    setCopiedCommand(false)
    setIsBusy(true)
    try {
      const expectedRepoId = !useCustomRestoreSource
        ? getTrustedExpectedRepositoryId(selectedDestination)
        : undefined
      const res = await window.api.restoreRecoveryPoint({
        ...(isDriveTarget
          ? { destinationKind: 'google_drive', driveFolderId: restoreDriveFolderId }
          : { backupRepoDir: restoreBackupRepoDir }),
        snapshotId: selectedRestoreSnapshotId,
        ...(expectedRepoId ? { expectedRepositoryId: expectedRepoId } : {}),
        targetProfileDir,
        targetVaultDir,
        ...(secret.trim() ? { recoverySecret: secret } : {})
      })
      setRestoreResult(res)
    } catch (err) {
      applyFormattedError(
        err,
        "We couldn't finish restoring your files. Your existing library hasn't been changed.",
        secret,
        { operation: 'restore' }
      )
    } finally {
      setIsBusy(false)
    }
  }

  const destJobs = useMemo(
    () => jobs.filter((job) => !selectedDestId || job.destinationId === selectedDestId),
    [jobs, selectedDestId]
  )

  const latestJob = useMemo(() => {
    if (activeJob && (!selectedDestId || activeJob.destinationId === selectedDestId)) {
      return activeJob
    }
    if (requestedJob && (!selectedDestId || requestedJob.destinationId === selectedDestId)) {
      return destJobs.find((j) => j.id === requestedJob.id) ?? requestedJob
    }
    return destJobs[0] ?? null
  }, [activeJob, destJobs, requestedJob, selectedDestId])

  const latestRecoveryPoint = recoveryPoints[0] ?? null
  const matchedLatestRecoveryPoint = latestJob
    ? (recoveryPoints.find((rp) => rp.snapshotId === latestJob.snapshotId) ?? null)
    : latestRecoveryPoint

  const latestSnapshotId =
    latestJob?.status === 'completed'
      ? latestJob.snapshotId
      : latestRecoveryPoint?.isComplete
        ? latestRecoveryPoint.snapshotId
        : null

  const latestVerifiedKey =
    latestSnapshotId && currentTargetKey ? `${currentTargetKey}::${latestSnapshotId}` : null
  const latestVerifiedInfo = latestVerifiedKey ? (verifiedByKey[latestVerifiedKey] ?? null) : null
  const failedLatestVerify = latestVerifiedKey
    ? Boolean(failedVerifyByKey[latestVerifiedKey])
    : false

  // Distinguish newly performed in-session verification ("Verified on ...") from a persisted
  // historical verification of the exact same snapshot ("Last verified ..."), clearing on failure.
  const effectiveLatestVerifiedAtMs: number | null = latestVerifiedInfo?.verifiedAtMs ?? null
  const persistedLatestVerifiedAtMs: number | null =
    !effectiveLatestVerifiedAtMs &&
    !failedLatestVerify &&
    latestSnapshotId &&
    selectedDestination?.lastVerifiedSnapshotId === latestSnapshotId &&
    selectedDestination.lastVerifiedAtMs
      ? selectedDestination.lastVerifiedAtMs
      : null

  const isLatestRunning = latestJob?.status === 'capturing' || latestJob?.status === 'running'
  const isLatestResumable =
    latestJob?.status === 'paused' ||
    latestJob?.status === 'interrupted' ||
    latestJob?.status === 'queued_destination_unavailable'
  const isLatestFailed = latestJob?.status === 'failed' || latestJob?.status === 'abandoned'
  const isLatestCompleted =
    latestJob?.status === 'completed' || (!latestJob && Boolean(latestRecoveryPoint?.isComplete))

  const latestDestination =
    destinations.find((d) => d.id === latestJob?.destinationId) ?? selectedDestination

  const isDestinationCheckError = repoLoadState === 'error'
  const isDestinationDisconnected = isDestinationCheckError && repoLoadErrorIsDisconnect
  const isDestinationOtherError = isDestinationCheckError && !repoLoadErrorIsDisconnect
  const isLatestSnapshotMissingFromRepo =
    isLatestCompleted && repoLoadState === 'loaded' && matchedLatestRecoveryPoint === null

  const latestVaultCopyCount: number | null =
    isDestinationCheckError || isLatestSnapshotMissingFromRepo
      ? null
      : (matchedLatestRecoveryPoint?.vaultCopyCount ?? null)

  const verifyDisabled =
    isBusy ||
    selfTestRunning ||
    !latestSnapshotId ||
    !currentTargetKey ||
    isDestinationCheckError ||
    isLatestSnapshotMissingFromRepo
  const verifyDisabledReason = !latestSnapshotId
    ? 'Run a backup first before verifying it.'
    : isDestinationDisconnected
      ? 'Reconnect your backup drive to verify this backup.'
      : isDestinationOtherError
        ? 'Could not check your backup location right now. Review the message above and try again.'
        : isLatestSnapshotMissingFromRepo
          ? 'This backup snapshot was not found at the destination.'
          : !currentTargetKey
            ? 'Choose a backup destination to verify this backup.'
            : null
  const testDisabled =
    isBusy ||
    selfTestRunning ||
    !latestSnapshotId ||
    !currentTargetKey ||
    isDestinationCheckError ||
    isLatestSnapshotMissingFromRepo
  const testDisabledReason = !latestSnapshotId
    ? 'Run a backup first before testing it.'
    : isDestinationDisconnected
      ? 'Reconnect your backup destination to test it.'
      : isDestinationOtherError
        ? 'Could not check your backup location right now. Review the message above and try again.'
        : isLatestSnapshotMissingFromRepo
          ? 'This backup snapshot was not found at the destination.'
          : !currentTargetKey
            ? 'Choose a backup destination to test this backup.'
            : null

  const latestTimestampMs =
    latestJob?.completedAtMs ??
    latestJob?.updatedAtMs ??
    latestJob?.createdAtMs ??
    latestRecoveryPoint?.completedAtMs ??
    latestRecoveryPoint?.createdAtMs ??
    null

  const progressPercent =
    latestJob && latestJob.totalObjectCount > 0
      ? Math.min(
          100,
          Math.round((latestJob.completedObjectCount / latestJob.totalObjectCount) * 100)
        )
      : 0

  const showLocationEditor = destinations.length === 0 || isEditingLocation
  const desiredLocalEncryptionMode: 'aes-256-gcm-v1' | 'none' = localProtectWithKey
    ? 'aes-256-gcm-v1'
    : 'none'
  const detectedExistingRepo = localInspection?.existingRepository ?? null
  const hasEncryptionMismatch = Boolean(
    detectedExistingRepo && detectedExistingRepo.encryptionMode !== desiredLocalEncryptionMode
  )

  useEffect(() => {
    if (hasEncryptionMismatch && pendingMismatchFocusRef.current) {
      pendingMismatchFocusRef.current = false
      mismatchKeepButtonRef.current?.focus()
    } else if (!hasEncryptionMismatch) {
      pendingMismatchFocusRef.current = false
    }
  }, [hasEncryptionMismatch])

  const effectiveRestoreTargetKey = useCustomRestoreSource
    ? restoreRepoDir.trim()
      ? `dir:${restoreRepoDir.trim()}`
      : ''
    : currentTargetKey
  const isRestoreSourceSynced =
    Boolean(effectiveRestoreTargetKey) && effectiveRestoreTargetKey === restoreLoadedRepoDir.trim()

  const completeRestoreChoices = isRestoreSourceSynced
    ? restoreRecoveryPoints.filter((rp) => rp.isComplete)
    : []
  const selectedRestoreChoice =
    completeRestoreChoices.find((rp) => rp.snapshotId === selectedRestoreSnapshotId) ?? null

  const selectedRestoreVaultState = getSnapshotVaultState(selectedRestoreChoice)
  const preparedProfilePreview = restoreLocationDir.trim()
    ? joinChildPath(restoreLocationDir, 'profile')
    : ''
  const preparedVaultPreview =
    restoreLocationDir.trim() && selectedRestoreVaultState !== 'catalog_only'
      ? joinChildPath(restoreLocationDir, 'vault')
      : ''
  const restoreSourceNeedsReload =
    useCustomRestoreSource &&
    (restoreRepoDir.trim() ? `dir:${restoreRepoDir.trim()}` : '') !== restoreLoadedRepoDir.trim()

  const historyItems = useMemo(() => {
    const bySnapshot = new Map<
      string,
      {
        key: string
        snapshotId: string
        job: BackupJobRecordDto | null
        rp: BackupRecoveryPointSummary | null
        timestampMs: number
        destinationName: string
      }
    >()

    for (const job of destJobs) {
      const dest = destinations.find((d) => d.id === job.destinationId)
      const rp = recoveryPoints.find((r) => r.snapshotId === job.snapshotId) ?? null
      bySnapshot.set(job.snapshotId, {
        key: job.id,
        snapshotId: job.snapshotId,
        job,
        rp,
        timestampMs: job.completedAtMs ?? job.updatedAtMs ?? job.createdAtMs,
        destinationName: dest?.name ?? selectedDestination?.name ?? 'Backup destination'
      })
    }

    for (const rp of recoveryPoints) {
      if (!bySnapshot.has(rp.snapshotId)) {
        bySnapshot.set(rp.snapshotId, {
          key: rp.snapshotId,
          snapshotId: rp.snapshotId,
          job: null,
          rp,
          timestampMs: rp.completedAtMs ?? rp.createdAtMs ?? 0,
          destinationName: selectedDestination?.name ?? repoDir
        })
      }
    }

    return Array.from(bySnapshot.values()).sort((a, b) => b.timestampMs - a.timestampMs)
  }, [destJobs, destinations, recoveryPoints, repoDir, selectedDestination])

  const selectedDestStatus = useMemo(
    () =>
      selectedDestination
        ? destinationStatuses.find((s) => s.destinationId === selectedDestination.id)
        : undefined,
    [destinationStatuses, selectedDestination]
  )

  const lastSuccessfulBackupMs: number | null = useMemo(() => {
    const completedJob = destJobs.find((j) => j.status === 'completed')
    if (completedJob) {
      return completedJob.completedAtMs ?? completedJob.updatedAtMs ?? completedJob.createdAtMs
    }
    const completeRp = recoveryPoints.find((rp) => rp.isComplete)
    return completeRp ? (completeRp.completedAtMs ?? completeRp.createdAtMs ?? null) : null
  }, [destJobs, recoveryPoints])

  const waitingForBackupCount = backupSummary
    ? (backupSummary.unimportedPhotoCount ?? 0) +
      (backupSummary.unimportedVideoCount ?? 0) +
      (backupSummary.unimportedDocumentCount ?? 0)
    : null

  const needsAttention = Boolean(
    isLatestFailed ||
    failedLatestVerify ||
    repoLoadState === 'error' ||
    selectedDestStatus?.deviceMismatchReason ||
    (selectedDestStatus &&
      selectedDestination &&
      selectedDestination.kind !== 'google_drive' &&
      !selectedDestStatus.isConnected) ||
    (selectedDestination?.kind === 'google_drive' &&
      gdriveAuth &&
      gdriveAuth.status !== 'connected')
  )

  const atAGlanceProtectionLabel = (() => {
    if (!selectedDestination) return 'Not set up'
    if (isLatestRunning) return 'Saving backup…'
    if (needsAttention) return 'Needs attention'
    if (isLatestResumable) return 'Paused'
    if (effectiveLatestVerifiedAtMs || persistedLatestVerifiedAtMs) return 'Up to date'
    if (lastSuccessfulBackupMs) return 'Not verified yet'
    return 'Ready to start'
  })()

  const atAGlanceKeyStatus = (() => {
    if (!selectedDestination) return 'Choose a backup option'
    const isEncrypted =
      selectedDestination.kind === 'google_drive' ||
      selectedDestination.encryptionMode === 'aes-256-gcm-v1'
    if (!isEncrypted) return 'Not encrypted'
    const hasExisting =
      selectedDestination.repositoryId !== null ||
      recoveryPoints.length > 0 ||
      jobs.some(
        (j) =>
          j.destinationId === selectedDestination.id &&
          j.status !== 'failed' &&
          j.status !== 'cancelled'
      )
    return hasExisting ? 'Protected with a recovery key' : 'Recovery key setup needed'
  })()

  const handleOpenSetupChoice = (choice: StorageType): void => {
    setStorageType(choice)
    if (choice === 'google_drive') {
      setDestName(gdriveAuth?.isSimulated ? 'Simulated Google Drive Backup' : 'Google Drive Backup')
      if (gdriveAuth?.status === 'connected' && gdriveFolders.length === 0) {
        void loadGoogleDriveFolders()
      }
    } else if (choice === 'usb') {
      setDestName('USB Backup Drive')
    }
    setIsEditingLocation(true)
    setTimeout(() => locationPanelRef.current?.scrollIntoView?.({ block: 'nearest' }), 0)
  }

  const handleReviewProblem = (): void => {
    if (errorBannerRef.current) {
      errorBannerRef.current.scrollIntoView?.({ block: 'nearest' })
      errorBannerRef.current.focus?.()
      return
    }
    setIsEditingLocation(true)
    setTimeout(() => locationPanelRef.current?.scrollIntoView?.({ block: 'nearest' }), 0)
  }

  const launchCommand = restoreResult
    ? `--user-data-dir="${restoreResult.restoredProfilePath}"`
    : ''

  return (
    <div className="backup-restore-scroll">
      <section
        className="backup-restore-panel"
        data-testid="backup-restore-panel"
        aria-labelledby="backup-restore-heading"
      >
        {onBack && (
          <div className="subview-back-bar">
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              data-testid="subview-back-btn"
              onClick={onBack}
            >
              <ArrowLeft size={15} aria-hidden="true" />
              <span>{backLabel ?? 'Back'}</span>
            </button>
          </div>
        )}
        <header className="backup-page-header">
          <div>
            <div className="backup-page-title-row">
              <HardDrive size={22} aria-hidden="true" />
              <h2 id="backup-restore-heading">Backup &amp; Restore</h2>
              {testModeEnabled && (
                <span className="badge badge-warning" data-testid="backup-test-mode-badge">
                  TEST MODE
                </span>
              )}
            </div>
            <p className="backup-page-subtitle">
              Keep a safe, encrypted copy of your saved photos, documents, and library details on
              Google Drive, a USB drive, or another folder.
            </p>
          </div>
          {!showGuidedRestore && (
            <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn btn-secondary"
                data-testid="open-guided-restore-btn"
                onClick={() => setShowGuidedRestore(true)}
              >
                <RotateCcw size={14} aria-hidden="true" /> Restore from a backup
              </button>
            </div>
          )}
        </header>

        {verifyProgress && (
          <div
            className="notice backup-callout"
            role="status"
            aria-live="polite"
            data-testid="backup-verify-progress-banner"
          >
            <RefreshCw size={16} className="spin" aria-hidden="true" />
            <div style={{ flex: 1 }}>
              <strong>{verifyProgress.statusText}</strong>
              {verifyProgress.totalCount && verifyProgress.totalCount > 0 && (
                <div className="backup-progress-bar-track" style={{ marginTop: '6px' }}>
                  <div
                    className="backup-progress-bar-fill"
                    style={{
                      width: `${Math.min(100, Math.round((verifyProgress.completedCount / verifyProgress.totalCount) * 100))}%`
                    }}
                  />
                </div>
              )}
            </div>
            {typeof window.api?.cancelBackupVerify === 'function' && (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                data-testid="backup-verify-cancel-btn"
                onClick={() =>
                  void window.api.cancelBackupVerify({ id: verifyProgress.snapshotId })
                }
              >
                Cancel check
              </button>
            )}
          </div>
        )}

        {testModeEnabled && (
          <div
            className="notice backup-callout backup-callout-warning"
            role="note"
            data-testid="backup-test-mode-notice"
          >
            <ShieldAlert size={18} aria-hidden="true" />
            <div style={{ flex: 1 }}>
              <strong>Real Google Drive accounts are disabled in TEST MODE.</strong>
              <p style={{ margin: '4px 0 0', fontSize: '13px' }}>
                {gdriveAuth?.isSimulated
                  ? 'You can safely test the full Google Drive backup, verification, reconnect, and restore flow using Simulated Google Drive — everything stays inside this local test folder and never connects to Google.'
                  : 'Choose a USB drive or another folder inside the test sandbox to test backup and restore safely.'}
              </p>
            </div>
          </div>
        )}

        {errorMessage && (
          <div
            ref={errorBannerRef}
            tabIndex={-1}
            className="notice notice-error backup-callout backup-callout-error"
            role="alert"
          >
            <XCircle size={18} aria-hidden="true" />
            <div style={{ flex: 1 }}>
              <div data-testid="backup-error-primary">{errorMessage}</div>
              {errorDetail && (
                <details style={{ marginTop: '6px' }}>
                  <summary style={{ cursor: 'pointer', fontSize: '12px' }}>Details</summary>
                  <code style={{ display: 'block', marginTop: '4px', fontSize: '12px' }}>
                    {errorDetail}
                  </code>
                </details>
              )}
            </div>
          </div>
        )}

        {actionFeedback && (
          <div
            className={
              actionFeedback.tone === 'warning'
                ? 'notice backup-callout backup-callout-warning'
                : 'notice backup-callout'
            }
            role="status"
            data-testid="backup-action-feedback"
          >
            {actionFeedback.tone === 'warning' ? (
              <AlertTriangle size={18} aria-hidden="true" />
            ) : (
              <CheckCircle2 size={18} aria-hidden="true" />
            )}
            <div style={{ flex: 1 }}>
              <div>{actionFeedback.message}</div>
              {actionFeedback.nextAction && (
                <div style={{ fontSize: '12px', marginTop: '4px', color: 'var(--text-secondary)' }}>
                  {actionFeedback.nextAction}
                </div>
              )}
            </div>
          </div>
        )}

        {showGuidedRestore ? (
          <GuidedRestoreWizard
            destinations={destinations}
            destinationStatuses={destinationStatuses}
            googleDriveAuth={gdriveAuth}
            testModeEnabled={testModeEnabled}
            onConnectGoogleDrive={handleConnectGoogleDrive}
            onClose={() => {
              setShowGuidedRestore(false)
              void refreshState()
            }}
          />
        ) : isAddingFilesToBackup ? (
          <article
            className="backup-card"
            aria-label="Add library files to backup"
            data-testid="backup-add-files-flow"
          >
            <div className="backup-card-header" style={{ marginBottom: '12px' }}>
              <div>
                <h3 style={{ margin: 0 }}>Add library files to backup</h3>
                <p className="backup-restore-card-sub" style={{ marginTop: '4px' }}>
                  Choose a vault storage folder (separate from your originals and backup
                  destination), then select files to copy. Your original files stay untouched.
                </p>
              </div>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => {
                  setIsAddingFilesToBackup(false)
                  void refreshState()
                }}
              >
                Back to Backup &amp; Restore
              </button>
            </div>
            <VaultImportPanel
              defaultFilter="unimported"
              onVaultOrImportUpdated={(job) => {
                if (job) {
                  setLastVaultCopyOutcome(job)
                }
                void refreshState()
              }}
              onReturnToBackup={() => {
                setIsAddingFilesToBackup(false)
                void refreshState()
              }}
            />
          </article>
        ) : (
          <>
            {/* 1. Latest Backup Summary Card */}
            <article className="backup-card backup-summary-card" aria-label="Latest backup summary">
              <div className="backup-card-header">
                <div className="backup-summary-status-block">
                  {isLatestCompleted && isDestinationDisconnected ? (
                    <div
                      className="backup-summary-headline backup-summary-headline-warn"
                      role="alert"
                      data-testid="backup-disconnected-warning"
                    >
                      <AlertTriangle size={20} aria-hidden="true" />
                      <span>Reconnect your backup drive to verify or test this backup</span>
                    </div>
                  ) : isLatestCompleted && isDestinationOtherError ? (
                    <div
                      className="backup-summary-headline backup-summary-headline-warn"
                      role="alert"
                      data-testid="backup-check-error-warning"
                    >
                      <AlertTriangle size={20} aria-hidden="true" />
                      <span>
                        Could not check your backup location
                        {repoLoadError ? ` — ${repoLoadError}` : ''}
                      </span>
                    </div>
                  ) : latestJob ? (
                    <div
                      className={`backup-summary-headline backup-job-notice${
                        isLatestFailed
                          ? ' backup-summary-headline-error'
                          : isLatestCompleted
                            ? ' backup-summary-headline-success backup-job-notice-success'
                            : isLatestResumable
                              ? ' backup-summary-headline-warn'
                              : ''
                      }`}
                      role={isLatestFailed ? 'alert' : 'status'}
                    >
                      {isLatestCompleted && <CheckCircle2 size={20} aria-hidden="true" />}
                      {isLatestFailed && <XCircle size={20} aria-hidden="true" />}
                      {isLatestResumable && <AlertTriangle size={20} aria-hidden="true" />}
                      <span>{getPlainJobHeadline(latestJob)}</span>
                    </div>
                  ) : isLatestCompleted ? (
                    <div
                      className="backup-summary-headline backup-summary-headline-success backup-job-notice backup-job-notice-success"
                      role="status"
                    >
                      <CheckCircle2 size={20} aria-hidden="true" />
                      <span>Backup completed successfully</span>
                    </div>
                  ) : selectedDestination ? (
                    <div className="backup-summary-headline">
                      <span>No backups run yet</span>
                    </div>
                  ) : (
                    <div className="backup-summary-headline">
                      <span>Set up a backup destination to get started</span>
                    </div>
                  )}

                  {effectiveLatestVerifiedAtMs &&
                    !verifyProgress &&
                    isLatestCompleted &&
                    !isDestinationCheckError && (
                      <div
                        style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}
                        data-testid="backup-complete-verified-status"
                      >
                        <span className="backup-verified-pill">
                          <ShieldCheck size={14} aria-hidden="true" />
                          Verified on {formatTimestamp(effectiveLatestVerifiedAtMs)}
                        </span>
                        <span
                          style={{
                            fontSize: '13px',
                            color: 'var(--success-text)',
                            fontWeight: 500
                          }}
                        >
                          You&apos;re all set — your backup is complete and verified.
                        </span>
                      </div>
                    )}
                  {!effectiveLatestVerifiedAtMs &&
                    persistedLatestVerifiedAtMs &&
                    !verifyProgress &&
                    isLatestCompleted &&
                    !isDestinationCheckError && (
                      <div
                        style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}
                        data-testid="backup-previously-verified-status"
                      >
                        <span className="backup-verified-pill">
                          <ShieldCheck size={14} aria-hidden="true" />
                          Last verified {formatTimestamp(persistedLatestVerifiedAtMs)}
                        </span>
                      </div>
                    )}
                  {!isLatestRunning &&
                    !isLatestResumable &&
                    !isLatestFailed &&
                    !verifyProgress &&
                    selectedDestination &&
                    (() => {
                      const destStatus = destinationStatuses.find(
                        (s) => s.destinationId === selectedDestination.id
                      )
                      const overview = getOverviewStatusSummary({
                        activeJob: isLatestRunning ? latestJob : null,
                        latestJob,
                        selectedDest: {
                          ...selectedDestination,
                          lastVerifiedAtMs:
                            effectiveLatestVerifiedAtMs ?? persistedLatestVerifiedAtMs
                        },
                        selectedStatus: destStatus,
                        googleDriveAuth: gdriveAuth,
                        summary: backupSummary,
                        isSimulatedDrive: isSimulatedDriveDestination(
                          selectedDestination,
                          gdriveAuth
                        )
                      })
                      // Never show a conflicting "Last verified" overview note when the current
                      // snapshot itself has not been verified (or when the verified pill already covers it).
                      if (
                        !overview.headline ||
                        (isLatestCompleted && overview.tone === 'success')
                      ) {
                        return null
                      }
                      return (
                        <p
                          className="backup-summary-overview-note"
                          data-testid="backup-overview-status-note"
                          style={{
                            margin: '4px 0 0',
                            fontSize: '13px',
                            color:
                              overview.tone === 'danger'
                                ? 'var(--danger-text)'
                                : overview.tone === 'warning'
                                  ? 'var(--warning-text)'
                                  : 'var(--text-secondary)'
                          }}
                        >
                          <strong>{overview.headline}</strong> {overview.detail}
                        </p>
                      )
                    })()}
                </div>

                <div className="backup-summary-actions">
                  {!selectedDestination && (
                    <>
                      <button
                        type="button"
                        className="btn btn-primary"
                        data-testid="backup-quick-setup-usb-btn"
                        onClick={() => handleOpenSetupChoice('usb')}
                      >
                        <HardDrive size={14} aria-hidden="true" /> Set up a USB backup
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary"
                        data-testid="backup-quick-setup-gdrive-btn"
                        onClick={() => handleOpenSetupChoice('google_drive')}
                      >
                        <Cloud size={14} aria-hidden="true" /> Set up Google Drive
                      </button>
                    </>
                  )}

                  {needsAttention && selectedDestination && !isLatestRunning && (
                    <button
                      type="button"
                      className={`btn ${isLatestFailed ? 'btn-primary' : 'btn-secondary'}`}
                      data-testid="backup-review-problem-btn"
                      onClick={handleReviewProblem}
                    >
                      <AlertTriangle size={14} aria-hidden="true" /> Review issue
                    </button>
                  )}

                  {isLatestRunning && latestJob && (
                    <>
                      <button
                        type="button"
                        className="btn btn-secondary"
                        disabled={Boolean(pendingJobActions[latestJob.id])}
                        aria-busy={pendingJobActions[latestJob.id] === 'pause'}
                        aria-label={
                          pendingJobActions[latestJob.id] === 'pause'
                            ? 'Pause in progress'
                            : undefined
                        }
                        onClick={() => void handlePauseJob(latestJob.id)}
                      >
                        <Pause size={14} aria-hidden="true" />{' '}
                        {pendingJobActions[latestJob.id] === 'pause' ? 'Pausing…' : 'Pause'}
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary"
                        disabled={Boolean(pendingJobActions[latestJob.id])}
                        aria-busy={pendingJobActions[latestJob.id] === 'cancel'}
                        aria-label={
                          pendingJobActions[latestJob.id] === 'cancel'
                            ? 'Cancel in progress'
                            : undefined
                        }
                        onClick={() => void handleCancelJob(latestJob.id)}
                      >
                        {pendingJobActions[latestJob.id] === 'cancel' ? 'Cancelling…' : 'Cancel'}
                      </button>
                    </>
                  )}

                  {isLatestResumable && latestJob && (
                    <>
                      <button
                        type="button"
                        className="btn btn-primary"
                        disabled={
                          isBusy || Boolean(activeJob) || Boolean(pendingJobActions[latestJob.id])
                        }
                        onClick={() => void handleResumeJob(latestJob.id)}
                      >
                        <Play size={14} aria-hidden="true" /> Resume
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary"
                        disabled={Boolean(pendingJobActions[latestJob.id])}
                        aria-busy={pendingJobActions[latestJob.id] === 'cancel'}
                        aria-label={
                          pendingJobActions[latestJob.id] === 'cancel'
                            ? 'Cancel in progress'
                            : undefined
                        }
                        onClick={() => void handleCancelJob(latestJob.id)}
                      >
                        {pendingJobActions[latestJob.id] === 'cancel' ? 'Cancelling…' : 'Cancel'}
                      </button>
                    </>
                  )}

                  {selectedDestination && !isLatestRunning && !isLatestResumable && (
                    <>
                      {!isLatestFailed &&
                      backupSummary &&
                      backupSummary.vaultFileCount === 0 &&
                      backupSummary.excludedScannedOnlyCount > 0 ? (
                        <>
                          <button
                            type="button"
                            className="btn btn-primary"
                            disabled={isBusy || Boolean(activeJob)}
                            onClick={() => {
                              setLastVaultCopyOutcome(null)
                              setIsAddingFilesToBackup(true)
                            }}
                          >
                            <FolderPlus size={14} aria-hidden="true" /> Add files to backup
                          </button>
                          <button
                            type="button"
                            className="btn btn-secondary"
                            disabled={isBusy || !selectedDestId || Boolean(activeJob)}
                            onClick={() => void handleStartBackup()}
                            title="Saves your library details and notes only (0 saved photo or document copies)"
                          >
                            <Play size={14} aria-hidden="true" /> Back up library details only
                          </button>
                        </>
                      ) : isLatestFailed ? (
                        <button
                          type="button"
                          className="btn btn-secondary"
                          disabled={isBusy || !selectedDestId || Boolean(activeJob)}
                          onClick={() => void handleStartBackup()}
                        >
                          <RefreshCw size={14} aria-hidden="true" /> Retry backup
                        </button>
                      ) : (
                        <>
                          <button
                            type="button"
                            className="btn btn-primary"
                            disabled={isBusy || !selectedDestId || Boolean(activeJob)}
                            onClick={() => void handleStartBackup()}
                          >
                            <Play size={14} aria-hidden="true" /> Back up now
                          </button>
                          {backupSummary && backupSummary.excludedScannedOnlyCount > 0 && (
                            <button
                              type="button"
                              className="btn btn-secondary"
                              disabled={isBusy || Boolean(activeJob)}
                              onClick={() => {
                                setLastVaultCopyOutcome(null)
                                setIsAddingFilesToBackup(true)
                              }}
                            >
                              <FolderPlus size={14} aria-hidden="true" /> Add more files
                            </button>
                          )}
                        </>
                      )}
                      <button
                        type="button"
                        className="btn btn-secondary"
                        disabled={verifyDisabled}
                        aria-describedby={
                          verifyDisabled && verifyDisabledReason
                            ? 'backup-verify-unavailable-reason'
                            : undefined
                        }
                        title={
                          verifyDisabledReason ??
                          'Check every saved file against its recorded fingerprint.'
                        }
                        onClick={() =>
                          latestSnapshotId && void handleVerifyRecoveryPoint(latestSnapshotId)
                        }
                      >
                        <ShieldCheck size={14} aria-hidden="true" /> Verify backup
                      </button>
                      {testBackupFn && (
                        <button
                          type="button"
                          className="btn btn-secondary"
                          data-testid="backup-self-test-btn"
                          disabled={testDisabled}
                          aria-describedby={
                            testDisabled && testDisabledReason
                              ? 'backup-test-unavailable-reason'
                              : undefined
                          }
                          title={
                            testDisabledReason ??
                            'Restores into a safe temporary folder, checks readability, and cleans up automatically.'
                          }
                          onClick={() =>
                            latestSnapshotId && void handleTestBackup(latestSnapshotId)
                          }
                        >
                          <RefreshCw
                            size={14}
                            className={selfTestRunning ? 'spin' : undefined}
                            aria-hidden="true"
                          />{' '}
                          {selfTestRunning ? 'Testing backup…' : 'Test my backup'}
                        </button>
                      )}
                      {verifyDisabled && verifyDisabledReason && (
                        <span
                          id="backup-verify-unavailable-reason"
                          className="backup-metric-sub"
                          data-testid="backup-verify-unavailable-reason"
                        >
                          Verify unavailable: {verifyDisabledReason}
                        </span>
                      )}
                      {testBackupFn &&
                        testDisabled &&
                        testDisabledReason &&
                        testDisabledReason !== verifyDisabledReason && (
                          <span
                            id="backup-test-unavailable-reason"
                            className="backup-metric-sub"
                            data-testid="backup-test-unavailable-reason"
                          >
                            Test unavailable: {testDisabledReason}
                          </span>
                        )}
                      {testBackupFn &&
                        testDisabled &&
                        testDisabledReason &&
                        testDisabledReason === verifyDisabledReason && (
                          <span id="backup-test-unavailable-reason" className="visually-hidden">
                            Test unavailable: {testDisabledReason}
                          </span>
                        )}
                    </>
                  )}

                  {destinations.length > 0 && (
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={() => setIsEditingLocation((prev) => !prev)}
                    >
                      <MapPin size={14} aria-hidden="true" />{' '}
                      {isEditingLocation ? 'Close location settings' : 'Change backup location'}
                    </button>
                  )}
                </div>
              </div>

              {isLatestRunning && latestJob && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                  <div className="backup-progress-bar-track" aria-hidden="true">
                    <div
                      className="backup-progress-bar-fill"
                      style={{ width: `${progressPercent}%` }}
                    />
                  </div>
                  <div className="backup-metric-sub">
                    {latestJob.totalObjectCount > 0
                      ? `${latestJob.completedObjectCount} of ${latestJob.totalObjectCount} items backed up (${formatBytes(latestJob.transferredBytes)}) — you can leave this page while saving runs. Keep Personal Vault open.`
                      : 'Preparing your library details and saved files — you can leave this page while saving runs. Keep Personal Vault open.'}
                  </div>
                </div>
              )}

              {(selectedDestination?.kind === 'google_drive' ||
                selectedDestination?.encryptionMode === 'aes-256-gcm-v1' ||
                latestJob?.errorCode === 'recovery_secret_required' ||
                latestJob?.errorCode === 'wrong_recovery_secret') &&
                (() => {
                  const hasExistingJobForDest = jobs.some(
                    (j) =>
                      j.destinationId === selectedDestination?.id &&
                      j.status !== 'failed' &&
                      j.status !== 'cancelled'
                  )
                  const isFirstTimeSetup =
                    (selectedDestination?.kind === 'google_drive' ||
                      selectedDestination?.encryptionMode === 'aes-256-gcm-v1') &&
                    selectedDestination?.repositoryId === null &&
                    recoveryPoints.length === 0 &&
                    !hasExistingJobForDest
                  return isFirstTimeSetup ? (
                    <RecoveryKeySetupCard
                      isFirstTime
                      destinationName={selectedDestination?.name ?? destName}
                      recoverySecret={backupRecoverySecret}
                      recoverySecretConfirm={backupRecoverySecretConfirm}
                      keySavedAck={recoveryKeySavedAck}
                      isBusy={isBusy}
                      secretInputRef={recoveryKeyInputRef}
                      confirmInputRef={recoveryKeyConfirmInputRef}
                      ackCheckboxRef={recoveryKeyAckCheckboxRef}
                      onChangeSecret={setBackupRecoverySecret}
                      onChangeConfirm={setBackupRecoverySecretConfirm}
                      onChangeSavedAck={setRecoveryKeySavedAck}
                      onError={(msg) => {
                        setErrorMessage(msg)
                        setErrorDetail(null)
                      }}
                    />
                  ) : (
                    <div
                      className="backup-field-row"
                      style={{ marginTop: '8px', alignItems: 'flex-end', flexWrap: 'wrap' }}
                    >
                      <label style={{ flex: 1, minWidth: '240px' }}>
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                          <KeyRound size={14} aria-hidden="true" /> Recovery key
                        </span>
                        <input
                          ref={recoveryKeyInputRef}
                          type="password"
                          autoComplete="new-password"
                          data-testid="backup-recovery-secret-input"
                          value={backupRecoverySecret}
                          onChange={(e) => setBackupRecoverySecret(e.target.value)}
                          placeholder={
                            isLatestResumable
                              ? 'Enter your recovery key to resume (optional if this session stayed open)'
                              : 'Required to start or check this encrypted backup'
                          }
                          style={{ width: '100%' }}
                        />
                      </label>
                      {gdriveAuth?.isConfigured !== false &&
                        (gdriveAuth?.status === 'expired' ||
                          latestJob?.errorCode === 'destination_access_denied') && (
                          <button
                            type="button"
                            className="btn btn-secondary"
                            disabled={isBusy}
                            onClick={() => void handleConnectGoogleDrive()}
                          >
                            <LogIn size={14} aria-hidden="true" /> Reconnect Google Drive
                          </button>
                        )}
                    </div>
                  )
                })()}

              {latestJob && getPlainPauseOrFailureDetail(latestJob) && (
                <div
                  className={`backup-callout ${
                    isLatestFailed ? 'backup-callout-error' : 'backup-callout-warning'
                  }`}
                >
                  {isLatestFailed ? (
                    <XCircle size={16} aria-hidden="true" />
                  ) : (
                    <AlertTriangle size={16} aria-hidden="true" />
                  )}
                  <span>{getPlainPauseOrFailureDetail(latestJob)}</span>
                </div>
              )}

              {selectedDestination && (latestJob || latestRecoveryPoint) && (
                <div className="backup-summary-grid">
                  <div className="backup-metric">
                    <span className="backup-metric-label">Latest backup</span>
                    <span className="backup-metric-value">
                      {formatTimestamp(latestTimestampMs)}
                    </span>
                    {isLatestCompleted &&
                      !effectiveLatestVerifiedAtMs &&
                      !persistedLatestVerifiedAtMs && (
                        <span className="backup-metric-sub">
                          Not yet verified — select Verify backup to check every file.
                        </span>
                      )}
                    {isLatestCompleted &&
                      !effectiveLatestVerifiedAtMs &&
                      persistedLatestVerifiedAtMs && (
                        <span className="backup-metric-sub">
                          Last verified {formatTimestamp(persistedLatestVerifiedAtMs)} — select
                          Verify backup to check again.
                        </span>
                      )}
                    {isLatestCompleted && effectiveLatestVerifiedAtMs && (
                      <span className="backup-metric-sub">
                        Verified on {formatTimestamp(effectiveLatestVerifiedAtMs)}
                      </span>
                    )}
                  </div>

                  <div className="backup-metric">
                    <span className="backup-metric-label">Destination</span>
                    <span className="backup-metric-value">
                      {latestDestination?.name ?? selectedDestination.name}
                    </span>
                    <span className="backup-metric-sub">
                      {latestDestination
                        ? getDestinationLocationLabel(
                            latestDestination,
                            Boolean(gdriveAuth?.isSimulated),
                            gdriveFolders.find((f) => f.id === latestDestination.targetPath)?.name
                          )
                        : selectedDestination
                          ? getDestinationLocationLabel(
                              selectedDestination,
                              Boolean(gdriveAuth?.isSimulated),
                              gdriveFolders.find((f) => f.id === selectedDestination.targetPath)
                                ?.name
                            )
                          : '—'}
                    </span>
                    <span className="backup-metric-sub">
                      {(latestDestination ?? selectedDestination).encryptionMode ===
                      'aes-256-gcm-v1'
                        ? 'Protected with recovery key'
                        : 'Not encrypted'}
                    </span>
                    {(latestDestination ?? selectedDestination).kind === 'google_drive' &&
                      (latestDestination ?? selectedDestination).targetPath && (
                        <details
                          className="backup-advanced-settings"
                          data-testid="backup-destination-technical-details"
                          style={{ marginTop: '4px' }}
                        >
                          <summary style={{ cursor: 'pointer', fontSize: '12px' }}>
                            Advanced details
                          </summary>
                          <div style={{ marginTop: '4px', fontSize: '12px' }}>
                            Google Drive folder ID:{' '}
                            <code>{(latestDestination ?? selectedDestination).targetPath}</code>
                          </div>
                        </details>
                      )}
                  </div>

                  <div className="backup-metric">
                    <span className="backup-metric-label">Vault files included</span>
                    {isDestinationCheckError || latestVaultCopyCount === null ? (
                      <>
                        <span className="backup-metric-value">File count unavailable</span>
                        <span className="backup-metric-sub">
                          {repoLoadState === 'loading'
                            ? 'Checking backup destination…'
                            : !isDestinationCheckError &&
                                isLockedEncryptedSnapshot(matchedLatestRecoveryPoint)
                              ? 'Encrypted backup is locked — enter your recovery key above and select Verify backup to inspect its saved files.'
                              : isDestinationDisconnected
                                ? 'Destination is disconnected or cannot be read.'
                                : isDestinationOtherError
                                  ? 'Could not check your backup location right now.'
                                  : 'File count is not available for this backup.'}
                        </span>
                      </>
                    ) : (
                      <>
                        <span className="backup-metric-value">
                          {latestVaultCopyCount === 0
                            ? '0 vault files'
                            : `${latestVaultCopyCount} ${latestVaultCopyCount === 1 ? 'vault file' : 'vault files'}`}
                        </span>
                        {matchedLatestRecoveryPoint?.vaultName && (
                          <span className="backup-metric-sub">
                            Vault: {matchedLatestRecoveryPoint.vaultName}
                          </span>
                        )}
                      </>
                    )}
                  </div>
                </div>
              )}

              {lastVaultCopyOutcome && (
                <div
                  className={`backup-callout ${
                    lastVaultCopyOutcome.failedFiles > 0 || lastVaultCopyOutcome.status === 'failed'
                      ? 'backup-callout-warning'
                      : 'backup-callout-success'
                  }`}
                  role="status"
                  data-testid="backup-vault-copy-outcome"
                >
                  {lastVaultCopyOutcome.failedFiles > 0 ||
                  lastVaultCopyOutcome.status === 'failed' ? (
                    <AlertTriangle size={18} aria-hidden="true" />
                  ) : (
                    <CheckCircle2 size={18} aria-hidden="true" />
                  )}
                  <div>
                    <strong>
                      Added {lastVaultCopyOutcome.verifiedFiles}{' '}
                      {lastVaultCopyOutcome.verifiedFiles === 1 ? 'file' : 'files'} to vault storage
                    </strong>
                    {lastVaultCopyOutcome.failedFiles > 0
                      ? ` (${lastVaultCopyOutcome.failedFiles} failed)`
                      : ''}
                    {lastVaultCopyOutcome.totalFiles >
                    lastVaultCopyOutcome.verifiedFiles + lastVaultCopyOutcome.failedFiles
                      ? ` (${
                          lastVaultCopyOutcome.totalFiles -
                          lastVaultCopyOutcome.verifiedFiles -
                          lastVaultCopyOutcome.failedFiles
                        } skipped)`
                      : ''}
                    .{' '}
                    {backupSummary && backupSummary.vaultFileCount > 0
                      ? `Back up now is ready for ${backupSummary.vaultFileCount} included ${
                          backupSummary.vaultFileCount === 1 ? 'file' : 'files'
                        }.`
                      : ''}
                    {backupSummary && backupSummary.excludedScannedOnlyCount > 0
                      ? ` ${backupSummary.excludedScannedOnlyCount} scanned-only ${
                          backupSummary.excludedScannedOnlyCount === 1 ? 'file is' : 'files are'
                        } still excluded.`
                      : ''}
                  </div>
                </div>
              )}

              {isLatestCompleted && !isDestinationCheckError && latestVaultCopyCount === 0 && (
                <div className="backup-callout backup-callout-warning" role="status">
                  <AlertTriangle size={18} aria-hidden="true" />
                  <div>
                    <strong>No photos or documents were backed up.</strong> Scanned files must be
                    imported into the vault to be included in backups. This backup saved your
                    catalog and annotations only.
                  </div>
                </div>
              )}

              {selectedDestination && backupSummary && !isLatestRunning && !isLatestResumable && (
                <>
                  <div
                    className="backup-summary-grid"
                    data-testid="backup-prestart-summary"
                    aria-label="Next backup preview"
                  >
                    <div className="backup-metric" data-testid="backup-prestart-destination">
                      <span className="backup-metric-label">Next backup destination</span>
                      <span className="backup-metric-value">{selectedDestination.name}</span>
                      <span className="backup-metric-sub">
                        {getDestinationLocationLabel(
                          selectedDestination,
                          Boolean(gdriveAuth?.isSimulated),
                          gdriveFolders.find((f) => f.id === selectedDestination.targetPath)?.name
                        )}
                      </span>
                      {selectedDestination.kind === 'google_drive' &&
                        selectedDestination.targetPath && (
                          <details
                            className="backup-advanced-settings"
                            data-testid="backup-destination-technical-details"
                            style={{ marginTop: '4px' }}
                          >
                            <summary style={{ cursor: 'pointer', fontSize: '12px' }}>
                              Advanced details
                            </summary>
                            <div style={{ marginTop: '4px', fontSize: '12px' }}>
                              Google Drive folder ID: <code>{selectedDestination.targetPath}</code>
                            </div>
                          </details>
                        )}
                    </div>

                    <div className="backup-metric" data-testid="backup-prestart-files">
                      <span className="backup-metric-label">Files to back up</span>
                      <span className="backup-metric-value">
                        {backupSummary.isCatalogOnly
                          ? '0 files included (catalog only)'
                          : `${backupSummary.vaultFileCount} ${backupSummary.vaultFileCount === 1 ? 'file' : 'files'} included`}
                      </span>
                      <span className="backup-metric-sub">
                        {backupSummary.isCatalogOnly
                          ? backupSummary.excludedScannedOnlyCount > 0
                            ? `${backupSummary.excludedScannedOnlyCount} library ${backupSummary.excludedScannedOnlyCount === 1 ? 'file is' : 'files are'} outside vault storage (excluded)`
                            : backupSummary.hasActiveVault
                              ? `Vault "${backupSummary.activeVaultName ?? 'Personal Vault'}" has no copied files yet`
                              : 'No vault storage folder chosen yet'
                          : backupSummary.activeVaultName
                            ? `In vault storage (${backupSummary.activeVaultName})`
                            : 'In vault storage'}
                        {!backupSummary.isCatalogOnly && backupSummary.excludedScannedOnlyCount > 0
                          ? ` • ${backupSummary.excludedScannedOnlyCount} ${backupSummary.excludedScannedOnlyCount === 1 ? 'file' : 'files'} still excluded`
                          : ''}
                      </span>
                    </div>

                    <div className="backup-metric" data-testid="backup-prestart-size">
                      <span className="backup-metric-label">Estimated backup size</span>
                      <span className="backup-metric-value">
                        ~{formatStorageSize(backupSummary.estimatedTotalBytes)}
                      </span>
                      <span className="backup-metric-sub">
                        {formatMediaBreakdown(
                          backupSummary.photoCount ?? 0,
                          backupSummary.videoCount ?? 0,
                          backupSummary.documentCount ?? 0
                        )}{' '}
                        • Saved files: {formatStorageSize(backupSummary.vaultLogicalBytes)} •
                        Details:{' '}
                        {formatStorageSize(
                          backupSummary.catalogApproxBytes + backupSummary.annotationsApproxBytes
                        )}
                      </span>
                    </div>
                  </div>

                  {backupSummary.flaggedRecoveryKeyFiles &&
                    backupSummary.flaggedRecoveryKeyFiles.length > 0 && (
                      <div
                        className="backup-callout backup-callout-warning"
                        role="note"
                        data-testid="backup-flagged-keys-warning"
                      >
                        <KeyRound size={16} aria-hidden="true" />
                        <span>
                          <strong>
                            {backupSummary.flaggedRecoveryKeyFiles.length} saved recovery key{' '}
                            {backupSummary.flaggedRecoveryKeyFiles.length === 1 ? 'file' : 'files'}{' '}
                            excluded automatically:
                          </strong>{' '}
                          Personal Vault keeps recovery key files out of backups so they are never
                          stored alongside your encrypted files.
                        </span>
                      </div>
                    )}

                  {backupSummary.isCatalogOnly && (
                    <div
                      className="backup-callout backup-callout-warning"
                      role="note"
                      data-testid="backup-prestart-catalog-only-warning"
                    >
                      <AlertTriangle size={18} aria-hidden="true" />
                      <div>
                        <strong>Only files copied into vault storage are backed up.</strong>{' '}
                        {backupSummary.excludedScannedOnlyCount > 0
                          ? `Your ${backupSummary.excludedScannedOnlyCount} browsable library ${backupSummary.excludedScannedOnlyCount === 1 ? 'file stays' : 'files stay'} in original folders and will not be backed up until you add ${backupSummary.excludedScannedOnlyCount === 1 ? 'it' : 'them'} to vault storage.`
                          : 'No files are in vault storage yet.'}{' '}
                        Use <strong>Add files to backup</strong> to copy files safely without
                        altering your originals, or choose{' '}
                        <strong>Back up library details only</strong> to save your library details
                        and tags without media copies.
                      </div>
                    </div>
                  )}
                </>
              )}

              {selectedDestination && !latestJob && !latestRecoveryPoint && !backupSummary && (
                <div className="backup-summary-grid">
                  <div className="backup-metric">
                    <span className="backup-metric-label">Destination</span>
                    <span className="backup-metric-value">{selectedDestination.name}</span>
                    <span className="backup-metric-sub">
                      {getDestinationLocationLabel(
                        selectedDestination,
                        Boolean(gdriveAuth?.isSimulated),
                        gdriveFolders.find((f) => f.id === selectedDestination.targetPath)?.name
                      )}
                    </span>
                    {selectedDestination.kind === 'google_drive' &&
                      selectedDestination.targetPath && (
                        <details
                          className="backup-advanced-settings"
                          data-testid="backup-destination-technical-details"
                          style={{ marginTop: '4px' }}
                        >
                          <summary style={{ cursor: 'pointer', fontSize: '12px' }}>
                            Advanced details
                          </summary>
                          <div style={{ marginTop: '4px', fontSize: '12px' }}>
                            Google Drive folder ID: <code>{selectedDestination.targetPath}</code>
                          </div>
                        </details>
                      )}
                  </div>
                  <div className="backup-metric">
                    <span className="backup-metric-label">Status</span>
                    <span className="backup-metric-value">Ready for first backup</span>
                    <span className="backup-metric-sub">
                      Click Back up now to create your first backup.
                    </span>
                  </div>
                </div>
              )}

              {selfTestRunning && (
                <div
                  className="backup-callout"
                  role="status"
                  aria-live="polite"
                  data-testid="backup-self-test-running"
                  style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}
                >
                  <RefreshCw size={16} className="spin" aria-hidden="true" />
                  <span style={{ flex: 1, minWidth: '200px' }}>
                    {selfTestProgress?.statusText ??
                      'Testing your backup in a safe temporary folder… Your current library and original files will not be touched.'}
                  </span>
                  {typeof window.api?.cancelBackupSelfTest === 'function' && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-xs"
                      data-testid="backup-self-test-cancel-btn"
                      disabled={selfTestCancelling}
                      onClick={() => void handleCancelTestBackup()}
                    >
                      {selfTestCancelling ? 'Cancelling…' : 'Cancel test'}
                    </button>
                  )}
                </div>
              )}

              {selfTestResult && !selfTestRunning && (
                <div
                  className={`backup-callout ${
                    selfTestResult.passed && selfTestResult.cleanupVerified
                      ? 'backup-callout-success'
                      : selfTestResult.passed || selfTestResult.cancelled
                        ? 'backup-callout-warning'
                        : 'backup-callout-error'
                  }`}
                  role={
                    (selfTestResult.passed && selfTestResult.cleanupVerified) ||
                    selfTestResult.cancelled
                      ? 'status'
                      : 'alert'
                  }
                  data-testid="backup-self-test-result"
                >
                  {selfTestResult.passed && selfTestResult.cleanupVerified ? (
                    <ShieldCheck size={18} aria-hidden="true" />
                  ) : selfTestResult.passed || selfTestResult.cancelled ? (
                    <AlertTriangle size={18} aria-hidden="true" />
                  ) : (
                    <XCircle size={18} aria-hidden="true" />
                  )}
                  <div style={{ flex: 1 }}>
                    {selfTestResult.cancelled ? (
                      <strong>
                        Backup test cancelled. Your previous recovery points and current library
                        were not changed.
                      </strong>
                    ) : selfTestResult.outcome === 'sample_restore_test' ? (
                      <strong>
                        Sample restore test passed — {selfTestResult.verifiedFileCount}{' '}
                        {selfTestResult.verifiedFileCount === 1 ? 'file' : 'files'} restored and
                        checked. Run Verify backup for a full library check.
                      </strong>
                    ) : selfTestResult.passed ? (
                      <strong>
                        Your backup test passed — {selfTestResult.verifiedFileCount}{' '}
                        {selfTestResult.verifiedFileCount === 1 ? 'file' : 'files'} restored and
                        library details opened cleanly.
                      </strong>
                    ) : selfTestResult.outcome === 'incomplete' ? (
                      <strong>
                        Backup test was incomplete.{' '}
                        {selfTestResult.failureReason ??
                          'This backup snapshot did not finish saving.'}
                      </strong>
                    ) : (
                      <strong>
                        Backup test did not pass.{' '}
                        {selfTestResult.failureReason ??
                          'Personal Vault could not confirm this backup is readable.'}
                      </strong>
                    )}
                    <div style={{ fontSize: '12.5px', marginTop: '4px' }}>
                      {selfTestResult.cleanupVerified
                        ? 'Temporary test files were removed.'
                        : (selfTestResult.cleanupError ??
                          'Temporary test files could not be completely removed.')}
                    </div>
                  </div>
                </div>
              )}

              {selectedDestination && (
                <div
                  className="backup-summary-grid"
                  data-testid="backup-at-a-glance"
                  aria-label="Backup status at a glance"
                >
                  <div className="backup-metric">
                    <span className="backup-metric-label">Protection status</span>
                    <span className="backup-metric-value" style={{ fontSize: '15px' }}>
                      {atAGlanceProtectionLabel}
                    </span>
                    <span className="backup-metric-sub" data-testid="backup-key-status">
                      {atAGlanceKeyStatus}
                    </span>
                  </div>
                  <div className="backup-metric">
                    <span className="backup-metric-label">Last successful backup</span>
                    <span className="backup-metric-value" style={{ fontSize: '15px' }}>
                      {lastSuccessfulBackupMs ? formatTimestamp(lastSuccessfulBackupMs) : 'Not yet'}
                    </span>
                    <span className="backup-metric-sub">
                      Last verified backup:{' '}
                      {effectiveLatestVerifiedAtMs || persistedLatestVerifiedAtMs
                        ? formatTimestamp(
                            effectiveLatestVerifiedAtMs ?? persistedLatestVerifiedAtMs
                          )
                        : 'Not verified yet'}
                    </span>
                  </div>
                  <div className="backup-metric">
                    <span className="backup-metric-label">Protected files</span>
                    <span className="backup-metric-value" style={{ fontSize: '15px' }}>
                      {isDestinationCheckError || latestVaultCopyCount === null
                        ? backupSummary
                          ? `${backupSummary.vaultFileCount} ready`
                          : 'Unavailable'
                        : `${latestVaultCopyCount} ${latestVaultCopyCount === 1 ? 'file' : 'files'}`}
                    </span>
                    <span className="backup-metric-sub">
                      Waiting for backup:{' '}
                      {waitingForBackupCount === null
                        ? 'Checking…'
                        : waitingForBackupCount === 0
                          ? 'None'
                          : `${waitingForBackupCount} ${waitingForBackupCount === 1 ? 'file' : 'files'}`}
                    </span>
                  </div>
                  <div className="backup-metric" data-testid="backup-storage-overview">
                    <span className="backup-metric-label">Storage &amp; recovery points</span>
                    <span className="backup-metric-value" style={{ fontSize: '15px' }}>
                      {storageOverview
                        ? `${storageOverview.recoveryPointCount} ${storageOverview.recoveryPointCount === 1 ? 'recovery point' : 'recovery points'}`
                        : `${recoveryPoints.filter((rp) => rp.isComplete).length} ${recoveryPoints.filter((rp) => rp.isComplete).length === 1 ? 'recovery point' : 'recovery points'}`}
                    </span>
                    <span className="backup-metric-sub">
                      {storageOverview?.repositoryPhysicalBytes !== null &&
                      storageOverview?.repositoryPhysicalBytes !== undefined
                        ? `${formatStorageSize(storageOverview.repositoryPhysicalBytes)} used`
                        : 'Storage size unavailable'}
                      {storageOverview?.destinationFreeBytes !== null &&
                      storageOverview?.destinationFreeBytes !== undefined
                        ? ` · ${formatStorageSize(storageOverview.destinationFreeBytes)} free`
                        : ''}
                    </span>
                    <span className="backup-metric-sub" data-testid="backup-schedule-status">
                      {storageOverview?.needsAttention && storageOverview.attentionMessage
                        ? storageOverview.attentionMessage
                        : storageOverview?.scheduleState === 'scheduled'
                          ? 'Backup scheduled automatically'
                          : storageOverview?.scheduleState === 'running'
                            ? 'Backup in progress'
                            : storageOverview?.scheduleState === 'pending_after_active'
                              ? 'Another backup will run when this finishes'
                              : storageOverview?.scheduleState === 'waiting_for_key'
                                ? 'Waiting for your recovery key'
                                : storageOverview?.scheduleState === 'retry_backoff'
                                  ? 'Waiting to retry backup'
                                  : storageOverview?.scheduleState === 'disconnected'
                                    ? 'Backup location disconnected'
                                    : storageOverview?.scheduleState === 'idle_unprotected'
                                      ? 'Recent changes are not backed up yet'
                                      : storageOverview?.freshnessStatus === 'up_to_date'
                                        ? 'All recent changes are protected'
                                        : storageOverview?.freshnessStatus === 'changes_to_back_up'
                                          ? 'Recent changes are not backed up yet'
                                          : 'Keeping all recovery points'}
                    </span>
                  </div>
                </div>
              )}

              {selectedDestination && (
                <details
                  className="backup-advanced-retention"
                  data-testid="backup-advanced-retention"
                  open={retentionAdvancedOpen}
                  onToggle={(e) => setRetentionAdvancedOpen(e.currentTarget.open)}
                  style={{ marginTop: '10px', fontSize: '13px', opacity: 0.9 }}
                >
                  <summary style={{ cursor: 'pointer', fontWeight: 500 }}>
                    Storage &amp; retention details
                  </summary>
                  <div style={{ paddingTop: '8px', display: 'grid', gap: '6px' }}>
                    <span>
                      Recovery point policy: <strong>Keep all recovery points</strong> (nothing is
                      removed automatically).
                    </span>
                    {selectedDestination.kind !== 'google_drive' && repoDir.trim() && (
                      <div>
                        <button
                          type="button"
                          className="btn btn-secondary"
                          onClick={() => void handlePreviewRetention()}
                          disabled={retentionPreviewLoading}
                        >
                          {retentionPreviewLoading ? 'Checking…' : 'Preview space-saving options'}
                        </button>
                      </div>
                    )}
                    {retentionPreviewError && <span role="alert">{retentionPreviewError}</span>}
                    {retentionPreview && (
                      <div data-testid="backup-retention-preview">
                        <div>
                          Available: {retentionPreview.recoveryPointCount} · Would keep:{' '}
                          {retentionPreview.retainedCount} · Could remove:{' '}
                          {retentionPreview.proposedRemovalCount}
                        </div>
                        <div>
                          {retentionPreview.reclaimableUncertain
                            ? 'Estimated space savings are uncertain because at least one backup could not be fully checked.'
                            : `Estimated space that could be freed: ${formatStorageSize(retentionPreview.estimatedReclaimableBytes)}`}
                        </div>
                        {retentionPreview.blockingReason && (
                          <div>Note: {retentionPreview.blockingReason}</div>
                        )}
                      </div>
                    )}
                  </div>
                </details>
              )}

              {/* Collapsible Setup / Change Backup Location */}
              {showLocationEditor && (
                <div
                  ref={locationPanelRef}
                  className="backup-location-panel"
                  aria-label="Backup location settings"
                >
                  {destinations.length > 0 && (
                    <div>
                      <strong style={{ display: 'block', marginBottom: '8px' }}>
                        Saved backup locations
                      </strong>
                      <ul className="backup-dest-list">
                        {destinations.map((d) => (
                          <li key={d.id}>
                            <label className="backup-dest-item">
                              <input
                                type="radio"
                                name="selected-backup-destination"
                                checked={selectedDestId === d.id}
                                onChange={() => handleSelectDestination(d)}
                              />
                              <span>
                                <strong>{d.name}</strong>
                                {d.kind === 'google_drive' &&
                                  (gdriveAuth?.isSimulated ||
                                    d.targetPath?.startsWith('pv-sim-drive-')) && (
                                    <span
                                      className="badge badge-warning"
                                      data-testid={`backup-dest-simulated-badge-${d.id}`}
                                      style={{ marginLeft: '6px', fontSize: '11px' }}
                                    >
                                      Simulated (TEST MODE)
                                    </span>
                                  )}{' '}
                                —{' '}
                                {d.kind === 'google_drive' ? (
                                  <span>
                                    {getDestinationLocationLabel(
                                      d,
                                      Boolean(gdriveAuth?.isSimulated),
                                      gdriveFolders.find((f) => f.id === d.targetPath)?.name
                                    )}
                                  </span>
                                ) : (
                                  <code>{getDestinationLocationLabel(d)}</code>
                                )}{' '}
                                •{' '}
                                {d.encryptionMode === 'aes-256-gcm-v1'
                                  ? 'Protected with recovery key'
                                  : 'Not encrypted'}
                              </span>
                            </label>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}

                  <div className="backup-form-grid">
                    <strong style={{ color: 'var(--text-main)' }}>
                      {destinations.length === 0
                        ? 'Choose where to store your backups'
                        : 'Add or update backup location'}
                    </strong>

                    <div
                      className="backup-destination-cards"
                      role="radiogroup"
                      aria-label="Backup destination type"
                      data-testid="backup-destination-cards"
                    >
                      <button
                        type="button"
                        role="radio"
                        aria-checked={storageType === 'google_drive'}
                        data-testid="backup-choice-google-drive"
                        className={`backup-choice-card${storageType === 'google_drive' ? ' is-selected' : ''}`}
                        onClick={() => {
                          setStorageType('google_drive')
                          if (
                            destName === 'Local Backup Folder' ||
                            destName === 'USB Backup Drive' ||
                            destName === 'NAS Backup Share'
                          ) {
                            setDestName(
                              gdriveAuth?.isSimulated
                                ? 'Simulated Google Drive Backup'
                                : 'Google Drive Backup'
                            )
                          }
                          if (gdriveAuth?.status === 'connected' && gdriveFolders.length === 0) {
                            void loadGoogleDriveFolders()
                          }
                        }}
                      >
                        <Cloud size={20} aria-hidden="true" />
                        <span className="backup-choice-card-title">
                          Google Drive
                          {gdriveAuth?.isSimulated && (
                            <span
                              className="badge badge-warning"
                              data-testid="backup-simulated-badge"
                              style={{ marginLeft: '6px', fontSize: '11px' }}
                            >
                              Simulated
                            </span>
                          )}
                        </span>
                        <span className="backup-choice-card-desc">
                          {gdriveAuth?.isSimulated
                            ? 'Local test-mode sandbox simulating Google Drive (no real account)'
                            : testModeEnabled
                              ? 'Disabled in TEST MODE — use a local folder instead'
                              : 'Encrypted cloud backup stored in your Google Drive'}
                        </span>
                      </button>

                      <button
                        type="button"
                        role="radio"
                        aria-checked={storageType === 'usb'}
                        data-testid="backup-choice-usb"
                        className={`backup-choice-card${storageType === 'usb' ? ' is-selected' : ''}`}
                        onClick={() => {
                          setStorageType('usb')
                          if (
                            destName === 'NAS Backup Share' ||
                            destName === 'Google Drive Backup' ||
                            destName === 'Simulated Google Drive Backup'
                          ) {
                            setDestName('USB Backup Drive')
                          }
                        }}
                      >
                        <HardDrive size={20} aria-hidden="true" />
                        <span className="backup-choice-card-title">USB drive</span>
                        <span className="backup-choice-card-desc">
                          Portable backup you can unplug and store safely
                        </span>
                      </button>

                      <button
                        type="button"
                        role="radio"
                        aria-checked={storageType === 'nas'}
                        data-testid="backup-choice-folder"
                        className={`backup-choice-card${storageType === 'nas' ? ' is-selected' : ''}`}
                        onClick={() => {
                          setStorageType('nas')
                          if (
                            destName === 'Local Backup Folder' ||
                            destName === 'USB Backup Drive' ||
                            destName === 'Google Drive Backup' ||
                            destName === 'Simulated Google Drive Backup'
                          ) {
                            setDestName('Local Backup Folder')
                          }
                        }}
                      >
                        <FolderOpen size={20} aria-hidden="true" />
                        <span className="backup-choice-card-title">Another folder</span>
                        <span className="backup-choice-card-desc">
                          Save to a folder on this computer or network
                        </span>
                      </button>
                    </div>

                    <label>
                      Backup name
                      <input
                        type="text"
                        value={destName}
                        onChange={(e) => setDestName(e.target.value)}
                        placeholder={
                          storageType === 'google_drive'
                            ? 'e.g. Google Drive Backup'
                            : storageType === 'usb'
                              ? 'e.g. Family USB Backup'
                              : 'e.g. Backup Folder'
                        }
                        style={{ width: '100%' }}
                      />
                    </label>

                    {storageType === 'google_drive' ? (
                      <div
                        className="backup-gdrive-panel"
                        style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}
                      >
                        {testModeEnabled && !gdriveAuth?.isSimulated ? (
                          <div
                            className="notice backup-callout backup-callout-warning"
                            role="note"
                            data-testid="backup-gdrive-blocked-notice"
                          >
                            <ShieldAlert size={18} aria-hidden="true" />
                            <div style={{ flex: 1 }}>
                              <strong>Real Google Drive is disabled in TEST MODE.</strong>
                              <p style={{ margin: '4px 0 0', fontSize: '13px' }}>
                                {gdriveAuth?.realDriveBlockedReason ??
                                  'Your personal cloud storage is protected during testing. Choose USB drive or Another folder inside the test sandbox instead.'}
                              </p>
                            </div>
                          </div>
                        ) : !testModeEnabled &&
                          !gdriveAuth?.isSimulated &&
                          gdriveAuth?.isConfigured === false ? (
                          <div
                            className="notice backup-callout"
                            role="note"
                            data-testid="backup-gdrive-unconfigured-notice"
                          >
                            <ShieldAlert size={18} aria-hidden="true" />
                            <div style={{ flex: 1 }}>
                              <strong>
                                Google Drive sign-in is not set up in this copy of Personal Vault.
                              </strong>
                              <p style={{ margin: '4px 0 0', fontSize: '13px' }}>
                                You can still back up to a USB drive or another folder on this
                                computer.
                              </p>
                            </div>
                          </div>
                        ) : (
                          <>
                            <div
                              className="backup-field-row"
                              style={{ justifyContent: 'space-between', alignItems: 'center' }}
                            >
                              <div>
                                <strong>
                                  {gdriveAuth?.isSimulated
                                    ? 'Simulated Google Drive Account (TEST MODE)'
                                    : 'Google Drive Account'}
                                </strong>
                                <div style={{ fontSize: '13px', color: 'var(--text-muted)' }}>
                                  {gdriveAuth?.status === 'connected'
                                    ? gdriveAuth.isSimulated
                                      ? 'Connected to local sandbox — no real Google account is used'
                                      : `Connected as ${gdriveAuth.accountEmail ?? gdriveAuth.accountDisplayName ?? 'Google Account'}`
                                    : gdriveAuth?.status === 'expired'
                                      ? `Sign-in expired${gdriveAuth.accountEmail ? ` (${gdriveAuth.accountEmail})` : ''} — reconnect to continue`
                                      : gdriveAuth?.isSimulated
                                        ? 'Not connected. Click below to test the guided flow offline inside this sandbox.'
                                        : 'Not connected'}
                                </div>
                              </div>
                              <div style={{ display: 'flex', gap: '8px' }}>
                                {gdriveAuth?.status === 'connected' ? (
                                  <button
                                    type="button"
                                    className="btn btn-secondary"
                                    disabled={isBusy}
                                    onClick={() => void handleDisconnectGoogleDrive()}
                                  >
                                    <LogOut size={14} aria-hidden="true" /> Disconnect
                                  </button>
                                ) : (
                                  <button
                                    type="button"
                                    className="btn btn-primary"
                                    data-testid="backup-gdrive-connect-btn"
                                    disabled={isBusy}
                                    onClick={() => void handleConnectGoogleDrive()}
                                  >
                                    <LogIn size={14} aria-hidden="true" />{' '}
                                    {gdriveAuth?.status === 'expired'
                                      ? gdriveAuth.isSimulated
                                        ? 'Reconnect Simulated Drive'
                                        : 'Reconnect Google Drive'
                                      : gdriveAuth?.isSimulated
                                        ? 'Connect Simulated Google Drive'
                                        : 'Connect Google Drive'}
                                  </button>
                                )}
                              </div>
                            </div>

                            {gdriveAuth?.status === 'connected' && (
                              <>
                                <div
                                  className="backup-field-row"
                                  style={{ alignItems: 'flex-end' }}
                                >
                                  <label style={{ flex: 1, minWidth: '220px' }}>
                                    Choose backup folder
                                    <select
                                      value={selectedDriveFolderId}
                                      onChange={(e) => setSelectedDriveFolderId(e.target.value)}
                                      style={{ width: '100%' }}
                                    >
                                      {gdriveFolders.length === 0 ? (
                                        <option value="">No folders yet — create one below</option>
                                      ) : (
                                        gdriveFolders.map((folder) => (
                                          <option key={folder.id} value={folder.id}>
                                            {folder.name}
                                          </option>
                                        ))
                                      )}
                                    </select>
                                  </label>
                                  <button
                                    type="button"
                                    className="btn btn-secondary"
                                    disabled={isBusy || isLoadingDriveFolders}
                                    onClick={() => void loadGoogleDriveFolders()}
                                  >
                                    <RefreshCw size={14} aria-hidden="true" /> Refresh folders
                                  </button>
                                </div>

                                <div
                                  className="backup-field-row"
                                  style={{ alignItems: 'flex-end' }}
                                >
                                  <label style={{ flex: 1, minWidth: '220px' }}>
                                    Or create a new folder
                                    <input
                                      type="text"
                                      value={newDriveFolderName}
                                      onChange={(e) => setNewDriveFolderName(e.target.value)}
                                      placeholder="Personal Vault Backups"
                                      style={{ width: '100%' }}
                                    />
                                  </label>
                                  <button
                                    type="button"
                                    className="btn btn-secondary"
                                    disabled={isBusy || !newDriveFolderName.trim()}
                                    onClick={() => void handleCreateDriveFolder()}
                                  >
                                    <FolderPlus size={14} aria-hidden="true" /> Create folder
                                  </button>
                                </div>

                                <details
                                  className="backup-advanced-settings"
                                  data-testid="backup-advanced-settings"
                                >
                                  <summary>Advanced settings</summary>
                                  <div className="backup-field-row" style={{ marginTop: '10px' }}>
                                    <label style={{ flex: 1, minWidth: '180px' }}>
                                      Upload Speed Limit (MB/s, optional)
                                      <input
                                        type="number"
                                        min="0.0625"
                                        step="0.5"
                                        value={driveRateCapMiB}
                                        onChange={(e) => setDriveRateCapMiB(e.target.value)}
                                        placeholder="Unlimited"
                                        style={{ width: '100%' }}
                                      />
                                    </label>
                                    <label style={{ flex: 1, minWidth: '180px' }}>
                                      Daily Upload Budget (MB, optional)
                                      <input
                                        type="number"
                                        min="16"
                                        step="64"
                                        value={driveDailyBudgetMiB}
                                        onChange={(e) => setDriveDailyBudgetMiB(e.target.value)}
                                        style={{ width: '100%' }}
                                      />
                                    </label>
                                  </div>
                                  {testModeEnabled &&
                                    gdriveAuth?.isSimulated &&
                                    typeof window.api?.simulateGoogleDriveExpiry === 'function' && (
                                      <div style={{ marginTop: '10px' }}>
                                        <button
                                          type="button"
                                          className="btn btn-secondary btn-sm"
                                          data-testid="backup-gdrive-simulate-expiry-btn"
                                          onClick={() => {
                                            void window.api
                                              .simulateGoogleDriveExpiry()
                                              .then((st) => setGdriveAuth(st))
                                              .catch(() => {})
                                          }}
                                        >
                                          Simulate sign-in expiry (TEST MODE)
                                        </button>
                                      </div>
                                    )}
                                </details>
                              </>
                            )}
                          </>
                        )}
                      </div>
                    ) : (
                      <>
                        {storageType === 'usb' && (
                          <div className="backup-usb-discovery" data-testid="backup-usb-discovery">
                            <div
                              style={{
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'space-between',
                                gap: '8px',
                                flexWrap: 'wrap'
                              }}
                            >
                              <strong style={{ fontSize: '13.5px' }}>Connected USB drives</strong>
                              {typeof window.api?.listUsbDrives === 'function' && (
                                <button
                                  type="button"
                                  className="btn btn-secondary btn-sm"
                                  data-testid="backup-refresh-usb-btn"
                                  onClick={() => {
                                    void window.api
                                      .listUsbDrives({ forceRefresh: true })
                                      .then((r) => setUsbDrives(r.drives))
                                      .catch(() => {})
                                  }}
                                >
                                  <RefreshCw size={13} aria-hidden="true" /> Refresh drives
                                </button>
                              )}
                            </div>
                            {usbDrives.length === 0 ? (
                              <p
                                className="backup-card-subtitle"
                                style={{ margin: '4px 0 0' }}
                                data-testid="backup-no-usb-message"
                              >
                                No USB drive detected right now. Plug in a removable drive and click
                                Refresh drives, or use Browse… to pick another folder.
                              </p>
                            ) : (
                              <div className="backup-usb-drive-list">
                                {usbDrives.map((drv) => (
                                  <button
                                    key={drv.driveLetter}
                                    type="button"
                                    className={`btn btn-sm ${destPath === drv.suggestedFolderPath ? 'btn-primary' : 'btn-secondary'}`}
                                    data-testid={`backup-usb-drive-${drv.driveLetter.replace(':', '')}`}
                                    onClick={() => {
                                      setDestPath(drv.suggestedFolderPath)
                                      setDestName(drv.friendlyName)
                                      setLocalInspection(null)
                                    }}
                                  >
                                    <HardDrive size={13} aria-hidden="true" />
                                    <span>
                                      {drv.friendlyName}
                                      {drv.availableBytes !== null
                                        ? ` · ${formatStorageSize(drv.availableBytes)} free`
                                        : ''}
                                    </span>
                                  </button>
                                ))}
                              </div>
                            )}
                          </div>
                        )}

                        <div className="backup-field-row">
                          <label style={{ flex: 1, minWidth: '220px' }}>
                            Choose a backup folder
                            <input
                              type="text"
                              value={destPath}
                              onChange={(e) => {
                                setDestPath(e.target.value)
                                setLocalInspection(null)
                              }}
                              onBlur={() => void handleInspectTypedDestinationPath()}
                              placeholder="Choose an empty folder or an existing Personal Vault backup"
                              style={{ width: '100%' }}
                            />
                          </label>
                          <button
                            type="button"
                            className="btn btn-secondary"
                            onClick={() => void handleBrowseDestinationFolder()}
                          >
                            <FolderOpen size={14} aria-hidden="true" /> Browse…
                          </button>
                        </div>

                        <div
                          className="backup-callout"
                          style={{
                            flexDirection: 'column',
                            alignItems: 'flex-start',
                            gap: '6px'
                          }}
                        >
                          <label
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              gap: '8px',
                              fontWeight: 600,
                              cursor: 'pointer'
                            }}
                          >
                            <input
                              type="checkbox"
                              data-testid="local-protect-with-key-checkbox"
                              checked={localProtectWithKey}
                              onChange={(e) => setLocalProtectWithKey(e.target.checked)}
                            />
                            <span
                              style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}
                            >
                              <span>Protect my backup with a recovery key (Recommended)</span>
                              <HelpPill
                                term="recovery key"
                                explanation="Your recovery key encrypts your backup so only someone with the key can read your photos and documents."
                              />
                            </span>
                          </label>
                          <div style={{ fontSize: '13px', color: 'var(--text-muted)' }}>
                            Your backup will be encrypted. Anyone who finds or accesses the drive
                            will need your recovery key to open it.
                          </div>
                          {localProtectWithKey ? (
                            <div style={{ fontSize: '12.5px', color: 'var(--text-muted)' }}>
                              Keep your recovery key in a safe place — if you lose it, the backup
                              cannot be recovered.
                            </div>
                          ) : (
                            <div
                              className="backup-callout backup-callout-warning"
                              role="note"
                              style={{ width: '100%', marginTop: '4px' }}
                            >
                              <AlertTriangle size={16} aria-hidden="true" />
                              <span>
                                Without a recovery key, anyone who can access this backup location
                                can read the backed-up files.
                              </span>
                            </div>
                          )}
                        </div>

                        {hasEncryptionMismatch && detectedExistingRepo && (
                          <div
                            className="backup-callout backup-callout-warning"
                            role="status"
                            data-testid="backup-encryption-mismatch-callout"
                            style={{
                              flexDirection: 'column',
                              alignItems: 'flex-start',
                              gap: '8px'
                            }}
                          >
                            <div>
                              <strong>
                                {detectedExistingRepo.encryptionMode === 'aes-256-gcm-v1'
                                  ? 'This folder already contains an encrypted backup.'
                                  : 'This folder already contains an unencrypted backup.'}
                              </strong>{' '}
                              {detectedExistingRepo.encryptionMode === 'aes-256-gcm-v1'
                                ? 'Protection cannot be turned off for an existing backup without choosing a new folder.'
                                : 'Encryption cannot be added in place to an existing unencrypted backup. Keep its current protection to reuse it, or choose a new empty folder for an encrypted backup.'}
                            </div>
                            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                              <button
                                ref={mismatchKeepButtonRef}
                                type="button"
                                className="btn btn-primary"
                                onClick={() =>
                                  setLocalProtectWithKey(
                                    detectedExistingRepo.encryptionMode === 'aes-256-gcm-v1'
                                  )
                                }
                              >
                                Keep existing protection
                              </button>
                              <button
                                type="button"
                                className="btn btn-secondary"
                                onClick={() => {
                                  setLocalInspection(null)
                                  void handleBrowseDestinationFolder()
                                }}
                              >
                                Choose another folder
                              </button>
                            </div>
                          </div>
                        )}

                        {localInspection?.status === 'suggest_subfolder' &&
                          localInspection.suggestedPath && (
                            <div
                              className="backup-callout backup-callout-warning"
                              role="region"
                              aria-label="Suggested backup folder"
                              data-testid="backup-suggested-folder-card"
                              style={{
                                flexDirection: 'column',
                                alignItems: 'flex-start',
                                gap: '8px'
                              }}
                            >
                              <div>
                                <strong>{localInspection.message}</strong>
                                {localInspection.nextSteps && (
                                  <div style={{ marginTop: '4px', fontSize: '13px' }}>
                                    {localInspection.nextSteps}
                                  </div>
                                )}
                              </div>
                              <div>
                                <code data-testid="backup-suggested-folder-path">
                                  {localInspection.suggestedPath}
                                </code>
                              </div>
                              {localInspection.existingRepository && (
                                <>
                                  <div style={{ fontSize: '12.5px' }}>
                                    Protection:{' '}
                                    <strong>
                                      {localInspection.existingRepository.encryptionMode ===
                                      'aes-256-gcm-v1'
                                        ? 'Protected with recovery key'
                                        : 'Not encrypted'}
                                    </strong>
                                  </div>
                                  <details>
                                    <summary style={{ cursor: 'pointer', fontSize: '12px' }}>
                                      Details
                                    </summary>
                                    <div style={{ marginTop: '4px', fontSize: '12px' }}>
                                      Backup ID:{' '}
                                      <code>{localInspection.existingRepository.repositoryId}</code>{' '}
                                      • Format v{localInspection.existingRepository.formatVersion} •
                                      Created{' '}
                                      {formatTimestamp(
                                        localInspection.existingRepository.createdAtMs
                                      )}
                                    </div>
                                  </details>
                                </>
                              )}
                              <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                                <button
                                  type="button"
                                  className="btn btn-primary"
                                  disabled={isBusy || hasEncryptionMismatch}
                                  onClick={() => void handleUseSuggestedFolder()}
                                >
                                  Use this folder
                                </button>
                                <button
                                  type="button"
                                  className="btn btn-secondary"
                                  disabled={isBusy}
                                  onClick={() => {
                                    setLocalInspection(null)
                                    void handleBrowseDestinationFolder()
                                  }}
                                >
                                  Choose another folder
                                </button>
                              </div>
                            </div>
                          )}

                        {localInspection?.status === 'existing_backup' && (
                          <div
                            className="backup-callout backup-callout-success"
                            role="status"
                            data-testid="backup-existing-repo-card"
                            style={{
                              flexDirection: 'column',
                              alignItems: 'flex-start',
                              gap: '6px'
                            }}
                          >
                            <div>{localInspection.message}</div>
                            {localInspection.existingRepository && (
                              <>
                                <div style={{ fontSize: '12.5px' }}>
                                  Protection:{' '}
                                  <strong>
                                    {localInspection.existingRepository.encryptionMode ===
                                    'aes-256-gcm-v1'
                                      ? 'Protected with recovery key'
                                      : 'Not encrypted'}
                                  </strong>
                                </div>
                                <details>
                                  <summary style={{ cursor: 'pointer', fontSize: '12px' }}>
                                    Details
                                  </summary>
                                  <div style={{ marginTop: '4px', fontSize: '12px' }}>
                                    Backup ID:{' '}
                                    <code>{localInspection.existingRepository.repositoryId}</code> •
                                    Format v{localInspection.existingRepository.formatVersion} •
                                    Created{' '}
                                    {formatTimestamp(
                                      localInspection.existingRepository.createdAtMs
                                    )}
                                  </div>
                                </details>
                              </>
                            )}
                          </div>
                        )}

                        {storageType === 'nas' && (
                          <details
                            className="backup-advanced-settings"
                            data-testid="backup-advanced-settings"
                          >
                            <summary>Advanced settings</summary>
                            <label style={{ display: 'block', marginTop: '10px' }}>
                              Transfer Speed Limit (MB/s, optional)
                              <input
                                type="number"
                                min="0.0625"
                                step="0.5"
                                value={nasRateCapMiB}
                                onChange={(e) => setNasRateCapMiB(e.target.value)}
                                style={{ width: '180px' }}
                              />
                            </label>
                          </details>
                        )}
                      </>
                    )}

                    <div style={{ display: 'flex', gap: '8px' }}>
                      <button
                        type="button"
                        className="btn btn-primary"
                        disabled={
                          isBusy ||
                          (storageType !== 'google_drive' && hasEncryptionMismatch) ||
                          (storageType === 'google_drive' &&
                            testModeEnabled &&
                            !gdriveAuth?.isSimulated)
                        }
                        onClick={() => void handleSaveDestination()}
                      >
                        Save destination
                      </button>
                      {destinations.length > 0 && (
                        <button
                          type="button"
                          className="btn btn-secondary"
                          onClick={() => setIsEditingLocation(false)}
                        >
                          Cancel
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              )}

              <div className="backup-scope-footnote" role="note">
                <ShieldAlert size={15} aria-hidden="true" />
                <span>
                  <strong>Files outside the vault are excluded:</strong> backups save your catalog,
                  annotations/collections, and imported vault files only. Original source folders,
                  thumbnails, and offline AI models are not copied.
                </span>
              </div>
            </article>

            {/* 2. Backup History */}
            <article className="backup-card" aria-labelledby="backup-history-heading">
              <div className="backup-card-header">
                <div>
                  <h3 id="backup-history-heading">Backup History</h3>
                  <p className="backup-card-subtitle">
                    {selectedDestination
                      ? `Backups for ${selectedDestination.name}`
                      : 'Your past backups will appear here.'}
                  </p>
                </div>
                {selectedDestination && (
                  <button
                    type="button"
                    className="btn btn-secondary"
                    disabled={repoLoadState === 'loading'}
                    onClick={() => {
                      void refreshState()
                      if (
                        selectedDestination?.kind === 'google_drive' &&
                        selectedDestination.targetPath
                      ) {
                        void loadRecoveryPointsForTarget({
                          destinationKind: 'google_drive',
                          driveFolderId: selectedDestination.targetPath
                        })
                      } else if (repoDir.trim()) {
                        void loadRecoveryPointsForDir(repoDir)
                      }
                    }}
                    aria-label="Refresh backup history"
                  >
                    <RefreshCw size={14} aria-hidden="true" /> Refresh
                  </button>
                )}
              </div>

              {repoLoadState === 'error' && repoLoadError && (
                <div className="backup-callout backup-callout-warning">
                  <AlertTriangle size={16} aria-hidden="true" />
                  <span>
                    {isDestinationDisconnected
                      ? `Backup destination is disconnected or unavailable. ${repoLoadError} Reconnect it to inspect saved file counts or verify backups.`
                      : `Could not check your backup location. ${repoLoadError}`}
                  </span>
                </div>
              )}

              {historyItems.length === 0 ? (
                <p style={{ color: 'var(--text-muted)', margin: 0 }}>No backups recorded yet.</p>
              ) : (
                <ul className="backup-history-list">
                  {historyItems.map((item) => {
                    const { job, rp, snapshotId } = item
                    const isRunning = job?.status === 'capturing' || job?.status === 'running'
                    const isResumable =
                      job?.status === 'paused' ||
                      job?.status === 'interrupted' ||
                      job?.status === 'queued_destination_unavailable'
                    const isExpanded = Boolean(expandedDetails[item.key])
                    const verifiedInfo = currentTargetKey
                      ? (verifiedByKey[`${currentTargetKey}::${snapshotId}`] ?? null)
                      : null
                    const canVerify =
                      Boolean(rp?.isComplete) &&
                      !isRunning &&
                      !isResumable &&
                      Boolean(currentTargetKey)

                    return (
                      <li key={item.key} className="backup-history-item">
                        <div className="backup-history-row">
                          <div className="backup-history-primary">
                            <div className="backup-history-title">
                              <span>{formatTimestamp(item.timestampMs)}</span>
                              {job ? (
                                <span
                                  className={`${getStatusPillClass(job.status)} backup-status-pill-cap`}
                                  data-testid={`backup-job-status-${job.id}`}
                                >
                                  {job.status}
                                </span>
                              ) : (
                                <span
                                  className={
                                    rp?.isComplete
                                      ? 'backup-status-pill backup-status-pill-success'
                                      : 'backup-status-pill backup-status-pill-warn'
                                  }
                                >
                                  {rp?.isComplete ? 'Completed' : 'Incomplete'}
                                </span>
                              )}
                              {verifiedInfo && (
                                <span className="backup-verified-pill">
                                  <ShieldCheck size={12} aria-hidden="true" />
                                  Verified on {formatTimestamp(verifiedInfo.verifiedAtMs)}
                                </span>
                              )}
                            </div>
                            <div className="backup-history-meta">
                              {item.destinationName} •{' '}
                              {rp
                                ? formatVaultFileCount(rp.vaultCopyCount, {
                                    isLockedEncrypted: isLockedEncryptedSnapshot(rp),
                                    hasVaultName: rp.vaultName !== null
                                  })
                                : 'File count unavailable'}
                            </div>
                          </div>

                          <div className="backup-history-actions">
                            {isRunning && job && (
                              <button
                                type="button"
                                className="btn btn-secondary"
                                disabled={Boolean(pendingJobActions[job.id])}
                                aria-busy={pendingJobActions[job.id] === 'pause'}
                                aria-label={
                                  pendingJobActions[job.id] === 'pause'
                                    ? 'Pause in progress'
                                    : undefined
                                }
                                onClick={() => void handlePauseJob(job.id)}
                              >
                                <Pause size={14} aria-hidden="true" />{' '}
                                {pendingJobActions[job.id] === 'pause' ? 'Pausing…' : 'Pause'}
                              </button>
                            )}
                            {isResumable && job && (
                              <button
                                type="button"
                                className="btn btn-secondary"
                                disabled={
                                  isBusy || Boolean(activeJob) || Boolean(pendingJobActions[job.id])
                                }
                                onClick={() => void handleResumeJob(job.id)}
                              >
                                <Play size={14} aria-hidden="true" /> Resume
                              </button>
                            )}
                            {(isRunning || isResumable) && job && (
                              <button
                                type="button"
                                className="btn btn-secondary"
                                disabled={Boolean(pendingJobActions[job.id])}
                                aria-busy={pendingJobActions[job.id] === 'cancel'}
                                aria-label={
                                  pendingJobActions[job.id] === 'cancel'
                                    ? 'Cancel in progress'
                                    : undefined
                                }
                                onClick={() => void handleCancelJob(job.id)}
                              >
                                {pendingJobActions[job.id] === 'cancel' ? 'Cancelling…' : 'Cancel'}
                              </button>
                            )}
                            {canVerify && (
                              <button
                                type="button"
                                className="btn btn-secondary"
                                disabled={isBusy}
                                onClick={() => void handleVerifyRecoveryPoint(snapshotId)}
                              >
                                <ShieldCheck size={14} aria-hidden="true" /> Verify
                              </button>
                            )}
                            <button
                              type="button"
                              className="btn btn-secondary"
                              aria-expanded={isExpanded}
                              onClick={() =>
                                setExpandedDetails((prev) => ({
                                  ...prev,
                                  [item.key]: !prev[item.key]
                                }))
                              }
                            >
                              {isExpanded ? (
                                <ChevronDown size={14} aria-hidden="true" />
                              ) : (
                                <ChevronRight size={14} aria-hidden="true" />
                              )}
                              Details
                            </button>
                          </div>
                        </div>

                        {job?.errorMessage && (
                          <div style={{ color: 'var(--danger-text)', fontSize: '13px' }}>
                            {formatUnifiedBackupError(job.errorMessage).message}
                            {formatUnifiedBackupError(job.errorMessage).technicalDetail && (
                              <details style={{ marginTop: '4px' }}>
                                <summary style={{ cursor: 'pointer', fontSize: '12px' }}>
                                  Details
                                </summary>
                                <code
                                  style={{ display: 'block', marginTop: '4px', fontSize: '12px' }}
                                >
                                  {formatUnifiedBackupError(job.errorMessage).technicalDetail}
                                </code>
                              </details>
                            )}
                          </div>
                        )}

                        {isExpanded && (
                          <div className="backup-details-drawer">
                            <div>
                              <span>Snapshot ID: </span>
                              <code>{snapshotId}</code>
                            </div>
                            <div>
                              <span>Backup chunks: </span>
                              <code>
                                {job
                                  ? `${job.completedObjectCount}/${job.totalObjectCount}`
                                  : (rp?.totalObjectCount ?? '—')}
                              </code>
                            </div>
                            {job && (
                              <div>
                                <span>Written / Reused: </span>
                                <code>
                                  written: {job.writtenChunkCount}, reused: {job.reusedChunkCount}
                                </code>
                              </div>
                            )}
                            <div>
                              <span>Logical size: </span>
                              <code>
                                {formatBytes(
                                  job?.totalLogicalBytes ?? rp?.totalLogicalBytes ?? null
                                )}
                              </code>
                            </div>
                          </div>
                        )}
                      </li>
                    )
                  })}
                </ul>
              )}
            </article>

            {/* 3. Guided Restore Flow */}
            <article className="backup-card" aria-labelledby="restore-files-heading">
              <div className="backup-card-header">
                <div>
                  <h3 id="restore-files-heading">Restore Files</h3>
                  <p className="backup-card-subtitle">
                    Recover your library details and saved copies into a separate folder without
                    modifying your current library.
                  </p>
                </div>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => {
                    setRestoreRecoverySecret('')
                    setUseCustomRestoreSource((prev) => {
                      const next = !prev
                      restoreLoadSeqRef.current += 1
                      if (!next) {
                        setRestoreRepoDir(repoDir)
                        if (repoLoadState === 'loaded' && currentTargetKey) {
                          setRestoreRecoveryPoints(recoveryPoints)
                          setRestoreLoadedRepoDir(currentTargetKey)
                          setSelectedRestoreSnapshotId(
                            recoveryPoints.find((rp) => rp.isComplete)?.snapshotId ?? ''
                          )
                        } else {
                          setRestoreRecoveryPoints([])
                          setRestoreLoadedRepoDir('')
                          setSelectedRestoreSnapshotId('')
                        }
                      } else if (
                        (restoreRepoDir.trim() ? `dir:${restoreRepoDir.trim()}` : '') !==
                        restoreLoadedRepoDir.trim()
                      ) {
                        setRestoreRecoveryPoints([])
                        setRestoreLoadedRepoDir('')
                        setSelectedRestoreSnapshotId('')
                      }
                      return next
                    })
                  }}
                >
                  {useCustomRestoreSource
                    ? 'Use configured destination'
                    : 'Choose another backup folder'}
                </button>
              </div>

              {useCustomRestoreSource && (
                <div className="backup-field-row">
                  <label style={{ flex: 1, minWidth: '220px' }}>
                    Backup Folder
                    <input
                      type="text"
                      value={restoreRepoDir}
                      onChange={(e) => {
                        const nextVal = e.target.value
                        setRestoreRepoDir(nextVal)
                        const nextKey = nextVal.trim() ? `dir:${nextVal.trim()}` : ''
                        if (nextKey !== restoreLoadedRepoDir.trim()) {
                          restoreLoadSeqRef.current += 1
                          setRestoreRecoveryPoints([])
                          setRestoreLoadedRepoDir('')
                          setSelectedRestoreSnapshotId('')
                        }
                      }}
                      placeholder="Path to backup folder"
                      style={{ width: '100%' }}
                    />
                  </label>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() =>
                      void handleBrowseFolder('Select Backup Folder to Restore From', (dir) => {
                        setRestoreRepoDir(dir)
                        setRestoreRecoveryPoints([])
                        setRestoreLoadedRepoDir('')
                        setSelectedRestoreSnapshotId('')
                        void loadRecoveryPointsForDir(dir, true)
                      })
                    }
                  >
                    <FolderOpen size={14} aria-hidden="true" /> Browse…
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    disabled={isBusy || !restoreRepoDir.trim()}
                    onClick={() => void loadRecoveryPointsForDir(restoreRepoDir, true)}
                  >
                    Load backups
                  </button>
                </div>
              )}

              <div className="backup-restore-steps">
                {/* Step 1: Choose a backup */}
                <div className="backup-restore-step">
                  <div className="backup-restore-step-header">
                    <span className="backup-step-badge">1</span>
                    <span>Choose a backup</span>
                  </div>

                  {restoreSourceNeedsReload && (
                    <div className="backup-callout backup-callout-warning">
                      <AlertTriangle size={16} aria-hidden="true" />
                      <span>
                        Backup folder changed. Click <strong>Load backups</strong> to load backups
                        from the new folder before restoring.
                      </span>
                    </div>
                  )}

                  {completeRestoreChoices.length === 0 ? (
                    <p style={{ color: 'var(--text-muted)', margin: 0, fontSize: '13px' }}>
                      No complete backups found at this location yet.
                    </p>
                  ) : (
                    <div className="backup-restore-choice-list">
                      {completeRestoreChoices.map((rp) => {
                        const isSelected = selectedRestoreSnapshotId === rp.snapshotId
                        const activeRestoreRepo = restoreLoadedRepoDir.trim()
                        const verifiedInfo = activeRestoreRepo
                          ? verifiedByKey[`${activeRestoreRepo}::${rp.snapshotId}`]
                          : null

                        return (
                          <label
                            key={rp.snapshotId}
                            className={`backup-restore-choice${
                              isSelected ? ' backup-restore-choice-selected' : ''
                            }`}
                          >
                            <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                              <input
                                type="radio"
                                name="restore-backup-choice"
                                checked={isSelected}
                                onChange={() => {
                                  restoreSnapshotManuallyPickedRef.current = true
                                  setSelectedRestoreSnapshotId(rp.snapshotId)
                                }}
                              />
                              <div>
                                <div style={{ fontWeight: 500, color: 'var(--text-main)' }}>
                                  {formatTimestamp(rp.completedAtMs ?? rp.createdAtMs)}
                                </div>
                                <div style={{ fontSize: '12.5px', color: 'var(--text-muted)' }}>
                                  {formatVaultFileCount(rp.vaultCopyCount, {
                                    isLockedEncrypted: isLockedEncryptedSnapshot(rp),
                                    hasVaultName: rp.vaultName !== null
                                  })}
                                  {rp.vaultName ? ` (${rp.vaultName})` : ''} •{' '}
                                  {formatBytes(rp.totalLogicalBytes)}
                                </div>
                              </div>
                            </div>
                            {verifiedInfo && (
                              <span className="backup-verified-pill">
                                <ShieldCheck size={12} aria-hidden="true" />
                                Verified
                              </span>
                            )}
                          </label>
                        )
                      })}
                    </div>
                  )}
                </div>

                {/* Step 2: Choose one restore location */}
                <div className="backup-restore-step">
                  <div className="backup-restore-step-header">
                    <span className="backup-step-badge">2</span>
                    <span>Choose one restore location</span>
                  </div>
                  <p style={{ color: 'var(--text-muted)', margin: 0, fontSize: '13px' }}>
                    Pick one new or empty folder. Personal Vault will prepare separate{' '}
                    <code>profile</code> and <code>vault</code> subfolders inside it, keeping your
                    current library untouched.
                  </p>

                  <div className="backup-field-row">
                    <label style={{ flex: 1, minWidth: '240px' }}>
                      Restore Location (empty folder)
                      <input
                        type="text"
                        value={restoreLocationDir}
                        onChange={(e) => setRestoreLocationDir(e.target.value)}
                        placeholder="e.g. D:\RestoredVault"
                        style={{ width: '100%' }}
                      />
                    </label>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={() =>
                        void handleBrowseFolder(
                          'Select Empty Restore Location',
                          setRestoreLocationDir
                        )
                      }
                    >
                      <FolderOpen size={14} aria-hidden="true" /> Browse…
                    </button>
                  </div>

                  {preparedProfilePreview && (
                    <div className="backup-restore-subfolders">
                      <div>
                        Profile subfolder: <code>{preparedProfilePreview}</code>
                      </div>
                      {selectedRestoreVaultState === 'catalog_only' ? (
                        <div>
                          No vault subfolder needed (this backup contains catalog data only).
                        </div>
                      ) : selectedRestoreVaultState === 'unknown' ? (
                        <div>
                          Vault subfolder (created if this encrypted backup includes a vault):{' '}
                          <code>{preparedVaultPreview}</code>
                        </div>
                      ) : (
                        <div>
                          Vault subfolder: <code>{preparedVaultPreview}</code>
                        </div>
                      )}
                    </div>
                  )}

                  {(restoreLoadedRepoDir.startsWith('gdrive:') ||
                    selectedRestoreChoice?.integrityStatus === 'sealed_unverified' ||
                    (!useCustomRestoreSource &&
                      selectedDestination?.encryptionMode === 'aes-256-gcm-v1')) && (
                    <div className="backup-field-row">
                      <label style={{ flex: 1, minWidth: '240px' }}>
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                          <KeyRound size={14} aria-hidden="true" /> Recovery key (for encrypted
                          backup restore)
                        </span>
                        <input
                          ref={restoreKeyInputRef}
                          type="password"
                          autoComplete="new-password"
                          data-testid="restore-recovery-secret-input"
                          value={restoreRecoverySecret}
                          onChange={(e) => setRestoreRecoverySecret(e.target.value)}
                          placeholder="Enter recovery key for this backup"
                          style={{ width: '100%' }}
                        />
                      </label>
                    </div>
                  )}

                  <div>
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={
                        isBusy ||
                        !isRestoreSourceSynced ||
                        !selectedRestoreSnapshotId ||
                        !restoreLocationDir.trim()
                      }
                      onClick={() => void handleRestoreFiles()}
                    >
                      <RotateCcw size={14} aria-hidden="true" /> Restore files
                    </button>
                  </div>
                </div>

                {/* Step 3: Where your files went & how to open */}
                {restoreResult && (
                  <div className="backup-restore-result-box" role="status">
                    <div className="backup-restore-step-header">
                      <CheckCircle2
                        size={18}
                        style={{ color: 'var(--success-text)' }}
                        aria-hidden="true"
                      />
                      <span>
                        Restore complete — {restoreResult.verifiedFileCount} files restored
                      </span>
                    </div>

                    {restoreResult.restoredVaultPath && (
                      <div style={{ fontSize: '13px' }}>
                        <strong>Restored vault files:</strong>{' '}
                        <code>{restoreResult.restoredVaultPath}</code>
                        <div style={{ color: 'var(--text-muted)', marginTop: '2px' }}>
                          Open this folder in File Explorer to browse and open your restored photos
                          and documents directly.
                        </div>
                      </div>
                    )}

                    <div style={{ fontSize: '13px' }}>
                      <strong>Restored profile:</strong>{' '}
                      <code>{restoreResult.restoredProfilePath}</code>
                    </div>

                    <div style={{ fontSize: '13px' }}>
                      <strong>How to open the restored copy in Personal Vault:</strong>
                      <div className="backup-command-row" style={{ marginTop: '6px' }}>
                        <code className="backup-command-code">{launchCommand}</code>
                        <button
                          type="button"
                          className="btn btn-secondary"
                          onClick={() => {
                            void navigator.clipboard?.writeText(launchCommand)
                            setCopiedCommand(true)
                          }}
                        >
                          <Copy size={14} aria-hidden="true" />{' '}
                          {copiedCommand ? 'Copied' : 'Copy launch flag'}
                        </button>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            </article>

            {/* Recover catalog from an existing surviving vault */}
            <article
              className="backup-card"
              aria-label="Recover from an existing vault"
              data-testid="recover-from-vault-section"
              style={{ marginTop: '16px' }}
            >
              <div className="backup-card-header">
                <h2 className="backup-card-title">
                  <ShieldCheck size={18} aria-hidden="true" /> Recover from an existing vault
                </h2>
              </div>
              <div className="backup-restore-body">
                <p className="backup-card-subtitle" style={{ marginTop: 0 }}>
                  Rebuild a catalog of <strong>imported files</strong> in a new, empty profile
                  directly from a surviving vault&apos;s manifests. The surviving vault is verified
                  and bound <strong>read-only</strong> without modifying it or your active profile.
                </p>
                <div className="backup-notice-box" role="note">
                  <AlertTriangle size={16} aria-hidden="true" />
                  <span>
                    <strong>Scope note:</strong> Recovering from an existing vault rebuilds imported
                    vault files and recorded provenance only. Use{' '}
                    <strong>Restore from Backup</strong> above to recover ratings, collections,
                    duplicate reviews, similarity decisions, document overrides, and other user
                    edits.
                  </span>
                </div>

                <div className="backup-form-field">
                  <label htmlFor="recover-vault-dir-input">Surviving vault folder</label>
                  <div className="backup-path-row">
                    <input
                      id="recover-vault-dir-input"
                      data-testid="recover-vault-dir-input"
                      type="text"
                      className="backup-input"
                      placeholder="E:\PersonalVault"
                      value={recoverVaultDir}
                      onChange={(e) => setRecoverVaultDir(e.target.value)}
                    />
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={() =>
                        void handleBrowseFolder('Select Surviving Vault Folder', setRecoverVaultDir)
                      }
                    >
                      <FolderOpen size={14} aria-hidden="true" /> Browse…
                    </button>
                  </div>
                </div>

                <div className="backup-form-field">
                  <label htmlFor="recover-profile-dir-input">New empty profile folder</label>
                  <div className="backup-path-row">
                    <input
                      id="recover-profile-dir-input"
                      data-testid="recover-profile-dir-input"
                      type="text"
                      className="backup-input"
                      placeholder="C:\Users\You\RecoveredProfile"
                      value={recoverTargetProfileDir}
                      onChange={(e) => setRecoverTargetProfileDir(e.target.value)}
                    />
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={() =>
                        void handleBrowseFolder(
                          'Select New Empty Profile Folder',
                          setRecoverTargetProfileDir
                        )
                      }
                    >
                      <FolderOpen size={14} aria-hidden="true" /> Browse…
                    </button>
                  </div>
                </div>

                <div
                  style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}
                >
                  <button
                    type="button"
                    className="btn btn-primary"
                    data-testid="recover-catalog-submit-btn"
                    disabled={isBusy || !recoverVaultDir.trim() || !recoverTargetProfileDir.trim()}
                    onClick={() => void handleRecoverFromVault()}
                  >
                    <RotateCcw size={14} aria-hidden="true" />{' '}
                    {isRecoveringCatalog ? 'Recovering catalog…' : 'Recover from an existing vault'}
                  </button>
                  {isRecoveringCatalog && (
                    <button
                      type="button"
                      className="btn btn-secondary"
                      data-testid="recover-catalog-cancel-btn"
                      disabled={isCancellingCatalogRecovery}
                      onClick={() => void handleCancelCatalogRecovery()}
                    >
                      <XCircle size={14} aria-hidden="true" />{' '}
                      {isCancellingCatalogRecovery ? 'Cancelling…' : 'Cancel recovery'}
                    </button>
                  )}
                </div>

                {(isRecoveringCatalog || catalogRecoveryProgress) && (
                  <div
                    className="backup-notice-box"
                    role="status"
                    aria-live="polite"
                    data-testid="recover-catalog-progress"
                  >
                    <div style={{ width: '100%' }}>
                      <div
                        style={{
                          display: 'flex',
                          justifyContent: 'space-between',
                          gap: '8px',
                          fontSize: '13px',
                          marginBottom: '6px'
                        }}
                      >
                        <span>
                          {catalogRecoveryProgress?.statusText ?? 'Preparing catalog recovery…'}
                        </span>
                        {catalogRecoveryProgress?.totalCount !== null &&
                          catalogRecoveryProgress?.totalCount !== undefined && (
                            <span>
                              {catalogRecoveryProgress.completedCount} of{' '}
                              {catalogRecoveryProgress.totalCount}
                            </span>
                          )}
                      </div>
                      <progress
                        style={{ width: '100%' }}
                        max={catalogRecoveryProgress?.totalCount ?? undefined}
                        value={
                          catalogRecoveryProgress?.totalCount !== null &&
                          catalogRecoveryProgress?.totalCount !== undefined
                            ? catalogRecoveryProgress.completedCount
                            : undefined
                        }
                        aria-label="Catalog recovery progress"
                      />
                    </div>
                  </div>
                )}

                {catalogRecoveryCancelledMessage && !isRecoveringCatalog && (
                  <div
                    className="backup-notice-box"
                    role="status"
                    aria-live="polite"
                    data-testid="recover-catalog-cancelled-notice"
                  >
                    <AlertTriangle size={16} aria-hidden="true" />
                    <span>{catalogRecoveryCancelledMessage}</span>
                  </div>
                )}

                {recoverResult && (
                  <div
                    className="backup-restore-result-box"
                    role="status"
                    data-testid="recover-catalog-result"
                  >
                    <div className="backup-restore-step-header">
                      <CheckCircle2
                        size={18}
                        style={{ color: 'var(--success-text)' }}
                        aria-hidden="true"
                      />
                      <span>
                        Catalog rebuilt — {recoverResult.recoveredVaultCopies} verified vault copies
                        ({recoverResult.recoveredFileLocations} locations)
                      </span>
                    </div>
                    <div style={{ fontSize: '13px' }}>
                      <strong>Surviving vault (read-only):</strong>{' '}
                      <code>{recoverResult.sourceVaultDir}</code>
                    </div>
                    <div style={{ fontSize: '13px' }}>
                      <strong>New recovered profile:</strong>{' '}
                      <code>{recoverResult.targetProfileDir}</code>
                    </div>
                    <div style={{ fontSize: '13px', color: 'var(--text-muted)' }}>
                      Ratings, collections, duplicate reviews, similarity decisions, and document
                      overrides were not present in vault manifests and require a full backup
                      restore.
                    </div>
                    <div style={{ fontSize: '13px' }}>
                      <strong>How to open the recovered profile in Personal Vault:</strong>
                      <div className="backup-command-row" style={{ marginTop: '6px' }}>
                        <code className="backup-command-code">{`--user-data-dir="${recoverResult.targetProfileDir}"`}</code>
                        <button
                          type="button"
                          className="btn btn-secondary"
                          onClick={() => {
                            void navigator.clipboard?.writeText(
                              `--user-data-dir="${recoverResult.targetProfileDir}"`
                            )
                            setCopiedRecoverCommand(true)
                          }}
                        >
                          <Copy size={14} aria-hidden="true" />{' '}
                          {copiedRecoverCommand ? 'Copied' : 'Copy launch flag'}
                        </button>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            </article>
          </>
        )}
      </section>

      {!isAddingFilesToBackup && !showGuidedRestore && (
        <details
          className="backup-restore-card backup-vault-disclosure"
          data-testid="backup-vault-export-section"
        >
          <summary className="backup-vault-disclosure-summary">
            <div>
              <strong>Vault storage &amp; saving selected items</strong>
              <p className="backup-restore-card-sub" style={{ marginTop: 4 }}>
                Choose where to keep your vault copies or save a copy of selected items to another
                folder.
              </p>
            </div>
          </summary>
          <div className="backup-vault-disclosure-body">
            <VaultImportPanel
              onVaultOrImportUpdated={(job) => {
                if (job) {
                  setLastVaultCopyOutcome(job)
                }
                void refreshState()
              }}
            />
          </div>
        </details>
      )}
    </div>
  )
}
