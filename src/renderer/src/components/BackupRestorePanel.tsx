import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Cloud,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  FolderOpen,
  FolderPlus,
  HardDrive,
  KeyRound,
  Loader2,
  LogIn,
  LogOut,
  Pause,
  Play,
  Printer,
  RefreshCw,
  RotateCcw,
  Save,
  Settings,
  ShieldAlert,
  ShieldCheck,
  XCircle
} from 'lucide-react'
import type {
  BackupDestinationRecordDto,
  BackupGoogleDriveAuthStatusDto,
  BackupGoogleDriveFolderDto,
  BackupJobRecordDto,
  BackupJobStatusDto,
  BackupRecoverCatalogResponse,
  BackupRecoveryPointSummary,
  BackupRestoreResponse,
  BackupSummaryDto,
  BackupVerifyRecoveryPointResponse
} from '../../../shared/validation/backup-ipc-schemas'
import type { VaultImportProgress, VaultRecord } from '../../../shared/validation/ipc-schemas'
import { HelpPill } from './HelpPill'

export type BackupPanelMode = 'backup' | 'recover'

export interface BackupRestorePanelProps {
  readonly initialMode?: BackupPanelMode
}

type StorageType = 'usb' | 'nas' | 'google_drive'
type RepoLoadState = 'idle' | 'loading' | 'loaded' | 'error'

const SELECTED_BACKUP_DEST_STORAGE_KEY = 'pv.backup.selectedDestinationId'
const KEY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'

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

function generateReadableRecoveryKey(): string {
  const bytes = new Uint8Array(20)
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes)
  } else {
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Math.floor(Math.random() * 256)
    }
  }
  const chars = Array.from(bytes, (b) => KEY_ALPHABET[b % KEY_ALPHABET.length]!)
  const groups: string[] = []
  for (let i = 0; i < chars.length; i += 4) {
    groups.push(chars.slice(i, i + 4).join(''))
  }
  return `PVK-${groups.join('-')}`
}

interface VerifiedSnapshotInfo {
  readonly verifiedAtMs: number
  readonly result: BackupVerifyRecoveryPointResponse
}

interface VerificationFailureInfo {
  readonly snapshotId: string
  readonly message: string
}

function getDestinationLocationLabel(dest: BackupDestinationRecordDto): string {
  if (dest.kind === 'google_drive') {
    return dest.name === 'Personal Vault Backup'
      ? 'Google Drive — Personal Vault Backup'
      : `Google Drive (${dest.name})`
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

function formatBytes(bytes: number | null): string {
  if (bytes === null) return '—'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`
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
      ? 'Enter your recovery key to see what’s inside.'
      : 'Details will load when the destination is connected.'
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
    return 'Backup paused — recovery key did not match'
  }
  if (job.status === 'paused' && job.errorCode === 'recovery_secret_required') {
    return 'Backup paused — recovery key needed'
  }
  if (job.status === 'paused' && job.pauseReason === 'daily_budget_exhausted') {
    return 'Backup paused — daily upload limit reached'
  }
  if (
    (job.status === 'queued_destination_unavailable' ||
      (job.status === 'paused' && job.pauseReason === 'destination_unavailable')) &&
    job.errorCode === 'destination_access_denied'
  ) {
    return 'Backup paused — Google Drive needs to be reconnected'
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
      return 'Uploading backup…'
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

function isRateLimitedJobOrError(
  errorCode: string | null | undefined,
  errorMessage: string | null | undefined
): boolean {
  if (errorCode === 'destination_rate_limited') return true
  if (!errorMessage) return false
  return /rateLimitExceeded|userRateLimitExceeded|temporarily limiting requests|rate limit exceeded|\(429\)/i.test(
    errorMessage
  )
}

function extractRetryWaitSeconds(errorMessage: string | null | undefined): number | null {
  if (!errorMessage) return null
  const m = /(?:retry after|try again in)\s+(\d+)\s*s(?:econds?)?/i.exec(errorMessage)
  if (!m) return null
  const val = Number(m[1])
  return Number.isFinite(val) && val > 0 ? val : null
}

function getRateLimitUserMessage(errorMessage: string | null | undefined): string {
  const retrySec = extractRetryWaitSeconds(errorMessage)
  if (retrySec !== null) {
    return `Google Drive is temporarily limiting requests. Try again in ${retrySec} ${retrySec === 1 ? 'second' : 'seconds'}, then click Resume.`
  }
  return 'Google Drive is temporarily limiting requests. Wait a moment, then click Resume.'
}

function getPlainPauseOrFailureDetail(job: BackupJobRecordDto): string | null {
  if (job.errorCode === 'wrong_recovery_secret') {
    return 'That recovery key did not match this backup. Enter the matching recovery key or phrase, then click Resume.'
  }
  if (job.errorCode === 'recovery_secret_required') {
    return 'Enter your recovery key or phrase, then click Resume.'
  }
  if (isRateLimitedJobOrError(job.errorCode, job.errorMessage)) {
    return getRateLimitUserMessage(job.errorMessage)
  }
  if (job.errorCode === 'destination_access_denied') {
    if (
      job.errorMessage &&
      /expired|not connected|reconnect|401|unauthorized|invalid_grant/i.test(job.errorMessage)
    ) {
      return 'Google Drive sign-in expired or needs permission. Click Reconnect Google Drive, then click Resume.'
    }
    return job.errorMessage ?? 'Access to the backup destination was denied.'
  }
  if (
    job.status === 'queued_destination_unavailable' ||
    (job.status === 'paused' && job.pauseReason === 'destination_unavailable')
  ) {
    return 'The backup drive or folder is disconnected. Reconnect it, then click Resume.'
  }
  if (job.status === 'paused') {
    if (job.pauseReason === 'daily_budget_exhausted') {
      return 'Paused because the 24-hour upload limit was reached. Resume later or adjust the limit in Backup settings.'
    }
    if (job.pauseReason === 'metered_network') {
      return 'Paused while on a metered network connection.'
    }
    if (job.pauseReason === 'provider_quota') {
      return 'Paused because the destination storage is full.'
    }
    return 'Backup is paused. Click Resume when you are ready to continue.'
  }
  if (job.status === 'interrupted') {
    return 'This backup stopped before finishing. Click Resume to continue from where it left off.'
  }
  if (job.status === 'failed') {
    return job.errorMessage ?? 'Something prevented the backup from finishing.'
  }
  if (job.status === 'abandoned') {
    return job.errorMessage ?? 'This backup could not resume. Start a new backup instead.'
  }
  return null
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

type StepVisualState = 'done' | 'action_needed' | 'ready' | 'upcoming'

function StepBadge({ state }: { readonly state: StepVisualState }) {
  if (state === 'done') {
    return (
      <span className="backup-step-status backup-step-status-done">
        <CheckCircle2 size={14} aria-hidden="true" />
        Done
      </span>
    )
  }
  if (state === 'ready') {
    return (
      <span className="backup-step-status backup-step-status-ready">
        <CheckCircle2 size={14} aria-hidden="true" />
        Ready
      </span>
    )
  }
  if (state === 'action_needed') {
    return (
      <span className="backup-step-status backup-step-status-action">
        <AlertTriangle size={14} aria-hidden="true" />
        Action needed
      </span>
    )
  }
  return <span className="backup-step-status backup-step-status-upcoming">Upcoming</span>
}

export function BackupRestorePanel({ initialMode = 'backup' }: BackupRestorePanelProps = {}) {
  const [activeMode, setActiveMode] = useState<BackupPanelMode>(initialMode)

  // Settings / custom destination editor state
  const [showBackupSettings, setShowBackupSettings] = useState<boolean>(false)
  const [storageType, setStorageType] = useState<StorageType>('usb')
  const [destName, setDestName] = useState<string>('Local Backup Folder')
  const [destPath, setDestPath] = useState<string>('')
  const [nasRateCapMiB, setNasRateCapMiB] = useState<string>('10')
  const [driveRateCapMiB, setDriveRateCapMiB] = useState<string>('')
  const [driveDailyBudgetMiB, setDriveDailyBudgetMiB] = useState<string>('1024')

  // Google Drive account & folder state
  const [gdriveAuth, setGdriveAuth] = useState<BackupGoogleDriveAuthStatusDto | null>(null)
  const [gdriveFolders, setGdriveFolders] = useState<readonly BackupGoogleDriveFolderDto[]>([])
  const [selectedDriveFolderId, setSelectedDriveFolderId] = useState<string>('')
  const [newDriveFolderName, setNewDriveFolderName] = useState<string>('')
  const [isLoadingDriveFolders, setIsLoadingDriveFolders] = useState<boolean>(false)
  const [driveStatusNote, setDriveStatusNote] = useState<string | null>(null)
  const [driveError, setDriveError] = useState<string | null>(null)
  const [driveReconnectedReady, setDriveReconnectedReady] = useState<boolean>(false)
  const [settingsError, setSettingsError] = useState<string | null>(null)
  const [settingsConfirm, setSettingsConfirm] = useState<string | null>(null)

  // Recovery key state (strictly transient in-memory; never saved to settings/localStorage)
  const [generatedRecoveryKey, setGeneratedRecoveryKey] = useState<string>(() =>
    generateReadableRecoveryKey()
  )
  const [useOwnKeyPhrase, setUseOwnKeyPhrase] = useState<boolean>(false)
  const [backupRecoverySecret, setBackupRecoverySecret] = useState<string>('')
  const [showEnteredBackupKey, setShowEnteredBackupKey] = useState<boolean>(false)
  const [keySavedFilePath, setKeySavedFilePath] = useState<string | null>(null)
  const [keyConfirmedSaved, setKeyConfirmedSaved] = useState<boolean>(false)
  const [keyCopied, setKeyCopied] = useState<boolean>(false)
  const [keyStepError, setKeyStepError] = useState<string | null>(null)

  // Restore recovery key state (asked once)
  const [restoreRecoverySecret, setRestoreRecoverySecret] = useState<string>('')
  const [showRestoreKey, setShowRestoreKey] = useState<boolean>(false)
  const [restoreKeyError, setRestoreKeyError] = useState<string | null>(null)

  // Destinations, summary, jobs
  const [destinations, setDestinations] = useState<readonly BackupDestinationRecordDto[]>([])
  const [selectedDestId, setSelectedDestId] = useState<string>('')
  const [backupSummary, setBackupSummary] = useState<BackupSummaryDto | null>(null)
  const [activeVault, setActiveVault] = useState<VaultRecord | null>(null)
  const [jobs, setJobs] = useState<readonly BackupJobRecordDto[]>([])
  const [activeJob, setActiveJob] = useState<BackupJobRecordDto | null>(null)
  const [requestedJob, setRequestedJob] = useState<BackupJobRecordDto | null>(null)
  const refreshVersion = useRef(0)

  // Inline verified vault import state
  const [importProgress, setImportProgress] = useState<VaultImportProgress | null>(null)
  const [isImportingToVault, setIsImportingToVault] = useState<boolean>(false)
  const [importResultNote, setImportResultNote] = useState<string | null>(null)
  const [importError, setImportError] = useState<string | null>(null)

  // Recovery points & verification state
  const [repoDir, setRepoDir] = useState<string>('')
  const [repoLoadState, setRepoLoadState] = useState<RepoLoadState>('idle')
  const [repoLoadError, setRepoLoadError] = useState<string | null>(null)
  const [recoveryPoints, setRecoveryPoints] = useState<readonly BackupRecoveryPointSummary[]>([])
  const [verifiedByKey, setVerifiedByKey] = useState<Record<string, VerifiedSnapshotInfo>>({})
  const [isCheckingBackup, setIsCheckingBackup] = useState<boolean>(false)
  const [verificationFailure, setVerificationFailure] = useState<VerificationFailureInfo | null>(
    null
  )
  const [backupRunError, setBackupRunError] = useState<string | null>(null)
  const [showLatestDetails, setShowLatestDetails] = useState<boolean>(false)
  const [expandedDetails, setExpandedDetails] = useState<Record<string, boolean>>({})

  // Guided Restore state
  const [restoreRepoDir, setRestoreRepoDir] = useState<string>('')
  const [restoreLoadedRepoDir, setRestoreLoadedRepoDir] = useState<string>('')
  const [useCustomRestoreSource, setUseCustomRestoreSource] = useState<boolean>(false)
  const [restoreRecoveryPoints, setRestoreRecoveryPoints] = useState<
    readonly BackupRecoveryPointSummary[]
  >([])
  const [selectedRestoreSnapshotId, setSelectedRestoreSnapshotId] = useState<string>('')
  const [useCustomRestorePath, setUseCustomRestorePath] = useState<boolean>(false)
  const [restoreLocationDir, setRestoreLocationDir] = useState<string>('')
  const [restoreResult, setRestoreResult] = useState<BackupRestoreResponse | null>(null)
  const [restoreError, setRestoreError] = useState<string | null>(null)
  const [showRestoreDetails, setShowRestoreDetails] = useState<boolean>(false)
  const [openLibraryError, setOpenLibraryError] = useState<string | null>(null)
  const [openLibraryConfirm, setOpenLibraryConfirm] = useState<string | null>(null)

  // Advanced catalog recovery from surviving vault
  const [showMoreRecoveryOptions, setShowMoreRecoveryOptions] = useState<boolean>(false)
  const [recoverVaultDir, setRecoverVaultDir] = useState<string>('')
  const [recoverTargetProfileDir, setRecoverTargetProfileDir] = useState<string>('')
  const [recoverResult, setRecoverResult] = useState<BackupRecoverCatalogResponse | null>(null)
  const [recoverError, setRecoverError] = useState<string | null>(null)

  const [isBusy, setIsBusy] = useState<boolean>(false)
  const lastCompletedJobIdRef = useRef<string | null>(null)
  const repoLoadSeqRef = useRef(0)
  const restoreLoadSeqRef = useRef(0)
  const inFlightRecoveryLoadRef = useRef<Map<string, Promise<void>>>(new Map())
  const lastAutoLoadedTargetRef = useRef<string>('')

  // Holds the transient key for the single in-flight backup -> verify operation; cleared on finish/unmount
  const pendingVerifyRef = useRef<{
    jobId: string | null
    snapshotId: string | null
    destinationId: string
    secret: string
  } | null>(null)
  const verifyInFlightSnapshotRef = useRef<string | null>(null)

  // Focus refs for predictable progression
  const backupSecretInputRef = useRef<HTMLInputElement>(null)
  const destPathInputRef = useRef<HTMLInputElement>(null)
  const restoreSecretInputRef = useRef<HTMLInputElement>(null)
  const openRecoveredBtnRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    return () => {
      pendingVerifyRef.current = null
    }
  }, [])

  const selectedDestination = useMemo(
    () => destinations.find((d) => d.id === selectedDestId) ?? null,
    [destinations, selectedDestId]
  )

  const currentTargetKey = getDestinationTargetKey(selectedDestination, repoDir)

  const isNewEncryptedSetup = Boolean(
    selectedDestination &&
    selectedDestination.encryptionMode === 'aes-256-gcm-v1' &&
    selectedDestination.repositoryId === null &&
    recoveryPoints.length === 0
  )

  const clearDestinationScopedSecrets = useCallback(() => {
    pendingVerifyRef.current = null
    setBackupRecoverySecret('')
    setGeneratedRecoveryKey(generateReadableRecoveryKey())
    setKeySavedFilePath(null)
    setKeyConfirmedSaved(false)
    setKeyCopied(false)
    setKeyStepError(null)
    setVerificationFailure(null)
  }, [])

  const destinationsRef = useRef(destinations)
  const selectedDestIdRef = useRef(selectedDestId)
  const selectedDestinationRef = useRef(selectedDestination)
  const repoDirRef = useRef(repoDir)
  const useCustomRestoreSourceRef = useRef(useCustomRestoreSource)

  useEffect(() => {
    destinationsRef.current = destinations
    selectedDestIdRef.current = selectedDestId
    selectedDestinationRef.current = selectedDestination
    repoDirRef.current = repoDir
    useCustomRestoreSourceRef.current = useCustomRestoreSource
  }, [destinations, selectedDestId, selectedDestination, repoDir, useCustomRestoreSource])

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
      const coalesceKey = `${targetKey}::${forRestoreOnly ? 'restore' : 'both'}`
      if (targetKey) {
        const existingPromise = inFlightRecoveryLoadRef.current.get(coalesceKey)
        if (existingPromise) {
          return existingPromise
        }
      }

      const task = (async () => {
        const repoSeq = !forRestoreOnly ? ++repoLoadSeqRef.current : null
        const restoreSeq =
          forRestoreOnly || !useCustomRestoreSourceRef.current ? ++restoreLoadSeqRef.current : null

        if (!targetKey || typeof window.api?.listRecoveryPoints !== 'function') {
          if (repoSeq !== null && repoSeq === repoLoadSeqRef.current) {
            setRecoveryPoints([])
            setRepoLoadState('idle')
            setRepoLoadError(null)
          }
          if (restoreSeq !== null && restoreSeq === restoreLoadSeqRef.current) {
            setRestoreRecoveryPoints([])
            setRestoreLoadedRepoDir('')
            setSelectedRestoreSnapshotId('')
          }
          return
        }
        if (repoSeq !== null) {
          if (targetKey) {
            lastAutoLoadedTargetRef.current = targetKey
          }
          setRepoLoadState('loading')
          setRepoLoadError(null)
        }
        try {
          const res = await window.api.listRecoveryPoints(
            isDrive
              ? { destinationKind: 'google_drive', driveFolderId }
              : { backupRepoDir: trimmedDir }
          )
          if (repoSeq !== null && repoSeq === repoLoadSeqRef.current) {
            setRecoveryPoints(res.recoveryPoints)
            setRepoLoadState('loaded')
            setRepoLoadError(null)
          }
          if (restoreSeq !== null && restoreSeq === restoreLoadSeqRef.current) {
            setRestoreRecoveryPoints(res.recoveryPoints)
            setRestoreLoadedRepoDir(targetKey)
            setSelectedRestoreSnapshotId((prev) => {
              if (
                prev &&
                res.recoveryPoints.some((rp) => rp.snapshotId === prev && rp.isComplete)
              ) {
                return prev
              }
              return res.recoveryPoints.find((rp) => rp.isComplete)?.snapshotId ?? ''
            })
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Backup destination cannot be read'
          if (repoSeq !== null && repoSeq === repoLoadSeqRef.current) {
            setRecoveryPoints([])
            setRepoLoadState('error')
            setRepoLoadError(msg)
          }
          if (restoreSeq !== null && restoreSeq === restoreLoadSeqRef.current) {
            setRestoreRecoveryPoints([])
            setRestoreLoadedRepoDir('')
            setSelectedRestoreSnapshotId('')
          }
          if (forRestoreOnly && restoreSeq === restoreLoadSeqRef.current) {
            setRestoreError(msg)
          }
        }
      })()

      if (targetKey) {
        inFlightRecoveryLoadRef.current.set(coalesceKey, task)
        void task.finally(() => {
          if (inFlightRecoveryLoadRef.current.get(coalesceKey) === task) {
            inFlightRecoveryLoadRef.current.delete(coalesceKey)
          }
        })
      }
      return task
    },
    []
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
      setDriveError(err instanceof Error ? err.message : 'Could not load Google Drive folders.')
    } finally {
      setIsLoadingDriveFolders(false)
    }
  }, [])

  const refreshState = useCallback(
    async (signal?: AbortSignal) => {
      if (
        signal?.aborted ||
        typeof window.api?.listBackupDestinations !== 'function' ||
        typeof window.api?.listBackupJobs !== 'function'
      ) {
        return
      }
      const version = ++refreshVersion.current
      try {
        const [destList, jobPage, currentActive, authStatus, summary, vaultRes] = await Promise.all(
          [
            window.api.listBackupDestinations(),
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
            typeof window.api?.getActiveVault === 'function'
              ? window.api.getActiveVault()
              : Promise.resolve({ vault: null })
          ]
        )
        if (signal?.aborted || version !== refreshVersion.current) return
        setDestinations(Array.isArray(destList) ? destList : [])
        setJobs(jobPage?.items ?? [])
        setActiveJob(currentActive ?? null)
        setBackupSummary(summary ?? null)
        setActiveVault(vaultRes?.vault ?? null)
        if (authStatus) {
          setGdriveAuth(authStatus)
        }

        const currentSelectedId = selectedDestIdRef.current
        const currentRepo = repoDirRef.current
        let nextRepo = currentRepo
        let activeDest: BackupDestinationRecordDto | null =
          destList.find((d) => d.id === currentSelectedId) ?? null
        let activeDestId = currentSelectedId
        if (destList.length > 0 && !currentSelectedId) {
          const saved = readStoredDestinationSelection()
          const savedMatch = saved ? (destList.find((d) => d.id === saved.id) ?? null) : null
          const hasNewerDest = saved
            ? destList.some((d) => d.createdAtMs > saved.selectedAtMs)
            : false
          const chosen = savedMatch && !hasNewerDest ? savedMatch : destList[0]!
          activeDest = chosen
          activeDestId = chosen.id
          selectedDestIdRef.current = chosen.id
          setSelectedDestId(chosen.id)
          if (chosen.kind !== 'google_drive' && chosen.targetPath) {
            nextRepo = chosen.targetPath
            repoDirRef.current = chosen.targetPath
            setRepoDir(chosen.targetPath)
            if (!useCustomRestoreSourceRef.current) {
              setRestoreRepoDir(chosen.targetPath)
            }
          } else {
            nextRepo = ''
            repoDirRef.current = ''
            setRepoDir('')
          }
        } else if (currentSelectedId) {
          if (activeDest?.kind === 'google_drive') {
            nextRepo = ''
            if (currentRepo !== '') {
              repoDirRef.current = ''
              setRepoDir('')
            }
          } else if (activeDest?.targetPath && activeDest.targetPath !== currentRepo) {
            nextRepo = activeDest.targetPath
            repoDirRef.current = activeDest.targetPath
            setRepoDir(activeDest.targetPath)
          }
        }

        const newestCompleted = jobPage.items.find((j) => j.status === 'completed')
        if (newestCompleted && newestCompleted.id !== lastCompletedJobIdRef.current && activeDest) {
          lastCompletedJobIdRef.current = newestCompleted.id
          if (
            activeDest.kind === 'google_drive' &&
            activeDest.targetPath &&
            activeDestId === activeDest.id
          ) {
            void loadRecoveryPointsForTarget({
              destinationKind: 'google_drive',
              driveFolderId: activeDest.targetPath
            })
          } else if (nextRepo) {
            void loadRecoveryPointsForTarget({ backupRepoDir: nextRepo })
          }
        } else if (newestCompleted) {
          lastCompletedJobIdRef.current = newestCompleted.id
        }
      } catch (err) {
        if (signal?.aborted || version !== refreshVersion.current) return
        setBackupRunError(err instanceof Error ? err.message : 'Failed to load backup state')
      }
    },
    [loadRecoveryPointsForTarget]
  )

  const runVerificationForSnapshot = useCallback(
    async (
      dest: BackupDestinationRecordDto | null,
      repoPath: string,
      snapshotId: string,
      secretOverride?: string
    ): Promise<void> => {
      const isDrive = dest?.kind === 'google_drive'
      const trimmedRepo = repoPath.trim()
      if (
        typeof window.api?.verifyRecoveryPoint !== 'function' ||
        (!isDrive && !trimmedRepo) ||
        (isDrive && !dest?.targetPath)
      ) {
        return
      }
      if (verifyInFlightSnapshotRef.current === snapshotId) return
      verifyInFlightSnapshotRef.current = snapshotId

      const targetKey = getDestinationTargetKey(dest, trimmedRepo)
      const key = `${targetKey}::${snapshotId}`
      const secret =
        secretOverride ??
        (pendingVerifyRef.current?.snapshotId === snapshotId
          ? pendingVerifyRef.current.secret
          : '') ??
        (isDrive ? backupRecoverySecret : '')

      setIsCheckingBackup(true)
      setVerificationFailure(null)
      setBackupRunError(null)
      try {
        const res = await window.api.verifyRecoveryPoint({
          ...(isDrive && dest?.targetPath
            ? { destinationKind: 'google_drive', driveFolderId: dest.targetPath }
            : { backupRepoDir: trimmedRepo }),
          snapshotId,
          ...(secret.trim() ? { recoverySecret: secret } : {})
        })
        setVerifiedByKey((prev) => ({
          ...prev,
          [key]: { verifiedAtMs: Date.now(), result: res }
        }))
        setVerificationFailure(null)
        if (pendingVerifyRef.current?.snapshotId === snapshotId) {
          pendingVerifyRef.current = null
        }
        setBackupRecoverySecret('')
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Verification check failed.'
        setVerifiedByKey((prev) => {
          if (!(key in prev)) return prev
          const next = { ...prev }
          delete next[key]
          return next
        })
        setVerificationFailure({ snapshotId, message: msg })
      } finally {
        verifyInFlightSnapshotRef.current = null
        setIsCheckingBackup(false)
      }
    },
    [backupRecoverySecret]
  )

  const runVerificationForSnapshotRef = useRef(runVerificationForSnapshot)
  useEffect(() => {
    runVerificationForSnapshotRef.current = runVerificationForSnapshot
  }, [runVerificationForSnapshot])

  useEffect(() => {
    const controller = new AbortController()
    queueMicrotask(() => void refreshState(controller.signal))
    const unsubscribe = window.api?.onBackupProgress?.(({ job }) => {
      setActiveJob(job.status === 'capturing' || job.status === 'running' ? job : null)
      setRequestedJob((previous) => (previous?.id === job.id ? job : previous))
      if (
        (job.status === 'failed' || job.status === 'cancelled') &&
        pendingVerifyRef.current &&
        (pendingVerifyRef.current.jobId === job.id ||
          (pendingVerifyRef.current.jobId === null &&
            pendingVerifyRef.current.destinationId === job.destinationId))
      ) {
        pendingVerifyRef.current = null
      } else if (
        job.status === 'completed' &&
        pendingVerifyRef.current &&
        (pendingVerifyRef.current.jobId === job.id ||
          (pendingVerifyRef.current.jobId === null &&
            pendingVerifyRef.current.destinationId === job.destinationId))
      ) {
        const pending = pendingVerifyRef.current
        const dest =
          destinationsRef.current.find((d) => d.id === pending.destinationId) ??
          selectedDestinationRef.current
        void runVerificationForSnapshotRef.current(
          dest ?? null,
          dest?.kind === 'google_drive' ? '' : (dest?.targetPath ?? repoDirRef.current),
          job.snapshotId,
          pending.secret
        )
      }
      void refreshState(controller.signal)
    })
    return () => {
      controller.abort()
      unsubscribe?.()
    }
  }, [refreshState])

  // Subscribe to verified vault import progress for the inline "Add those files to the vault" flow
  useEffect(() => {
    if (typeof window.api?.onImportProgress !== 'function') return
    const unsubscribe = window.api.onImportProgress((evt) => {
      setImportProgress(evt)
      if (
        evt.status === 'completed' ||
        evt.status === 'cancelled' ||
        evt.status === 'failed' ||
        evt.status === 'interrupted'
      ) {
        setIsImportingToVault(false)
        if (evt.status === 'completed') {
          const added = evt.verifiedFiles
          const failed = evt.failedFiles
          const skipped = Math.max(0, evt.totalFiles - added - failed)
          const parts: string[] = [
            `Added ${added} ${added === 1 ? 'file' : 'files'} to your vault (originals untouched)`
          ]
          if (skipped > 0) parts.push(`${skipped} skipped`)
          if (failed > 0) parts.push(`${failed} failed`)
          setImportResultNote(`${parts.join(' • ')}.`)
          if (failed > 0) {
            setImportError(
              `${failed} ${failed === 1 ? 'file could not be imported' : 'files could not be imported'}. Check Review for details.`
            )
          }
        } else if (evt.status === 'failed') {
          setImportError(evt.errorMessage ?? 'Could not add files to the vault.')
        }
        void refreshState()
      }
    })
    return () => {
      unsubscribe()
    }
  }, [refreshState])

  const selectedTargetKind = selectedDestination?.kind ?? ''
  const selectedTargetPath = selectedDestination?.targetPath ?? ''

  useEffect(() => {
    const targetIdentity =
      selectedTargetKind === 'google_drive' && selectedTargetPath
        ? `gdrive:${selectedTargetPath}`
        : repoDir.trim()
          ? `dir:${repoDir.trim()}`
          : ''
    if (!targetIdentity || targetIdentity === lastAutoLoadedTargetRef.current) return
    lastAutoLoadedTargetRef.current = targetIdentity

    let cancelled = false
    queueMicrotask(() => {
      if (cancelled) return
      if (selectedTargetKind === 'google_drive' && selectedTargetPath) {
        void loadRecoveryPointsForTarget({
          destinationKind: 'google_drive',
          driveFolderId: selectedTargetPath
        })
      } else if (repoDir.trim()) {
        void loadRecoveryPointsForDir(repoDir)
      }
    })
    return () => {
      cancelled = true
    }
  }, [
    selectedTargetKind,
    selectedTargetPath,
    repoDir,
    loadRecoveryPointsForDir,
    loadRecoveryPointsForTarget
  ])

  const handleBrowseFolder = async (
    title: string,
    setter: (dir: string) => void
  ): Promise<void> => {
    if (typeof window.api?.selectBackupDirectory !== 'function') return
    setSettingsError(null)
    setRestoreError(null)
    try {
      const res = await window.api.selectBackupDirectory({ title })
      if (!res.canceled && res.directoryPath) {
        setter(res.directoryPath)
      }
    } catch (err) {
      setSettingsError(err instanceof Error ? err.message : 'Could not select folder')
    }
  }

  const handleConnectGoogleDrive = async (): Promise<void> => {
    if (typeof window.api?.connectGoogleDrive !== 'function') return
    setDriveError(null)
    setDriveStatusNote(null)
    setIsBusy(true)
    try {
      const status = await window.api.connectGoogleDrive()
      setGdriveAuth(status)
      if (status.status === 'connected') {
        const hasPausedDriveJob = jobs.some(
          (j) =>
            (j.status === 'paused' ||
              j.status === 'interrupted' ||
              j.status === 'queued_destination_unavailable') &&
            (destinationsRef.current.find((d) => d.id === j.destinationId)?.kind ===
              'google_drive' ||
              selectedDestinationRef.current?.kind === 'google_drive')
        )
        setDriveReconnectedReady(hasPausedDriveJob)
        if (typeof window.api?.prepareDefaultGoogleDriveDestination === 'function') {
          const prep = await window.api.prepareDefaultGoogleDriveDestination()
          setSelectedDestId(prep.destination.id)
          writeStoredDestinationSelection(prep.destination.id)
          setRepoDir('')
          setDriveStatusNote(
            `Connected to Google Drive${status.accountEmail ? ` (${status.accountEmail})` : ''} — ready to save to ${prep.folderName}.`
          )
          await refreshState()
          if (prep.destination.targetPath) {
            lastAutoLoadedTargetRef.current = `gdrive:${prep.destination.targetPath}`
            await loadRecoveryPointsForTarget({
              destinationKind: 'google_drive',
              driveFolderId: prep.destination.targetPath
            })
          }
        } else {
          setDriveStatusNote(
            `Connected to Google Drive${status.accountEmail ? ` (${status.accountEmail})` : ''}.`
          )
          await loadGoogleDriveFolders()
          await refreshState()
        }
      }
    } catch (err) {
      setDriveError(err instanceof Error ? err.message : 'Could not connect Google Drive.')
    } finally {
      setIsBusy(false)
    }
  }

  const handleDisconnectGoogleDrive = async (): Promise<void> => {
    if (typeof window.api?.disconnectGoogleDrive !== 'function') return
    setDriveError(null)
    setDriveStatusNote(null)
    setDriveReconnectedReady(false)
    setIsBusy(true)
    try {
      const status = await window.api.disconnectGoogleDrive()
      setGdriveAuth(status)
      setGdriveFolders([])
      setSelectedDriveFolderId('')
    } catch (err) {
      setDriveError(err instanceof Error ? err.message : 'Could not disconnect Google Drive.')
    } finally {
      setIsBusy(false)
    }
  }

  const handleCreateDriveFolder = async (): Promise<void> => {
    if (typeof window.api?.createGoogleDriveFolder !== 'function') return
    const trimmed = newDriveFolderName.trim()
    if (!trimmed) {
      setSettingsError('Enter a folder name to create in Google Drive.')
      return
    }
    setSettingsError(null)
    setIsBusy(true)
    try {
      const created = await window.api.createGoogleDriveFolder({ name: trimmed })
      setGdriveFolders((prev) => [created, ...prev.filter((f) => f.id !== created.id)])
      setSelectedDriveFolderId(created.id)
      setNewDriveFolderName('')
    } catch (err) {
      setSettingsError(err instanceof Error ? err.message : 'Could not create Google Drive folder.')
    } finally {
      setIsBusy(false)
    }
  }

  const handleSaveDestination = async (): Promise<void> => {
    if (typeof window.api?.configureBackupDestination !== 'function') return
    setSettingsError(null)
    setSettingsConfirm(null)

    if (storageType === 'google_drive') {
      if (!destName.trim()) {
        setSettingsError('Enter a name for this backup destination.')
        return
      }
      if (gdriveAuth?.status !== 'connected') {
        setSettingsError('Connect your Google Drive account first.')
        return
      }
      if (!selectedDriveFolderId) {
        setSettingsError('Choose or create a Google Drive folder.')
        return
      }
      let maxBytesPerSecond: number | null = null
      if (driveRateCapMiB.trim() !== '') {
        const parsedMiB = Number(driveRateCapMiB)
        if (!Number.isFinite(parsedMiB) || parsedMiB <= 0) {
          setSettingsError('Upload speed limit must be a positive number (MiB/s).')
          return
        }
        maxBytesPerSecond = Math.max(65536, Math.round(parsedMiB * 1024 * 1024))
      }
      let dailyBudgetBytes: number | null = null
      if (driveDailyBudgetMiB.trim() !== '') {
        const parsedBudgetMiB = Number(driveDailyBudgetMiB)
        if (!Number.isFinite(parsedBudgetMiB) || parsedBudgetMiB < 16) {
          setSettingsError('24-hour upload budget must be at least 16 MiB.')
          return
        }
        dailyBudgetBytes = Math.round(parsedBudgetMiB * 1024 * 1024)
      }
      setIsBusy(true)
      try {
        const created = await window.api.configureBackupDestination({
          name: destName.trim(),
          kind: 'google_drive',
          targetPath: selectedDriveFolderId,
          encryptionMode: 'aes-256-gcm-v1',
          maxBytesPerSecond,
          dailyBudgetBytes
        })
        clearDestinationScopedSecrets()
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
        setSettingsConfirm(`Saved "${created.name}" as your backup destination.`)
        setShowBackupSettings(false)
        await refreshState()
        if (created.targetPath) {
          await loadRecoveryPointsForTarget({
            destinationKind: 'google_drive',
            driveFolderId: created.targetPath
          })
        }
      } catch (err) {
        setSettingsError(
          err instanceof Error ? err.message : 'Could not save Google Drive destination.'
        )
      } finally {
        setIsBusy(false)
      }
      return
    }

    if (!destName.trim() || !destPath.trim()) {
      setSettingsError('Choose a backup folder and enter a name before saving.')
      return
    }
    let maxBytesPerSecond: number | null = null
    if (storageType === 'nas' && nasRateCapMiB.trim() !== '') {
      const parsedMiB = Number(nasRateCapMiB)
      if (!Number.isFinite(parsedMiB) || parsedMiB <= 0) {
        setSettingsError('Network transfer speed limit must be a positive number (MiB/s).')
        return
      }
      maxBytesPerSecond = Math.max(65536, Math.round(parsedMiB * 1024 * 1024))
    }

    setIsBusy(true)
    try {
      const created = await window.api.configureBackupDestination({
        name: destName.trim(),
        kind: 'local_fs',
        targetPath: destPath.trim(),
        maxBytesPerSecond
      })
      clearDestinationScopedSecrets()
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
      setSettingsConfirm(`Saved "${created.name}" (${nextPath}).`)
      setShowBackupSettings(false)
      await refreshState()
      if (nextPath) {
        await loadRecoveryPointsForDir(nextPath)
      }
    } catch (err) {
      setSettingsError(err instanceof Error ? err.message : 'Could not save destination.')
    } finally {
      setIsBusy(false)
    }
  }

  const handleSelectDestination = (dest: BackupDestinationRecordDto): void => {
    clearDestinationScopedSecrets()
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

  const activeRecoveryKeyForBackup = useMemo(() => {
    if (!selectedDestination || selectedDestination.encryptionMode !== 'aes-256-gcm-v1') {
      return ''
    }
    if (isNewEncryptedSetup && !useOwnKeyPhrase) {
      return generatedRecoveryKey
    }
    return backupRecoverySecret
  }, [
    backupRecoverySecret,
    generatedRecoveryKey,
    isNewEncryptedSetup,
    selectedDestination,
    useOwnKeyPhrase
  ])

  const handleSaveRecoveryKeyToFile = async (): Promise<void> => {
    const keyToSave = activeRecoveryKeyForBackup.trim()
    if (!keyToSave || typeof window.api?.saveRecoveryKeyFile !== 'function') return
    setKeyStepError(null)
    try {
      const res = await window.api.saveRecoveryKeyFile({
        recoveryKey: keyToSave,
        destinationName: selectedDestination?.name ?? 'Personal Vault Backup'
      })
      if (!res.canceled && res.filePath) {
        setKeySavedFilePath(res.filePath)
        setKeyConfirmedSaved(true)
      }
    } catch (err) {
      setKeyStepError(err instanceof Error ? err.message : 'Could not save recovery key file.')
    }
  }

  const handlePrintRecoveryKey = (): void => {
    setKeyStepError(null)
    setKeyConfirmedSaved(true)
    if (typeof window.print === 'function') {
      window.print()
    }
  }

  const handleAddFilesToVault = async (): Promise<void> => {
    if (typeof window.api?.startImport !== 'function') return
    setImportError(null)
    setImportResultNote(null)
    setIsImportingToVault(true)
    try {
      let targetVault = activeVault
      if (!targetVault) {
        if (
          typeof window.api?.selectVaultDirectory !== 'function' ||
          typeof window.api?.initializeVault !== 'function' ||
          typeof window.api?.setActiveVault !== 'function'
        ) {
          throw new Error('Open the Review tab to set up your vault first.')
        }
        const picked = await window.api.selectVaultDirectory()
        if (!picked.selectedDirectory) {
          setIsImportingToVault(false)
          return
        }
        try {
          const existing = await window.api.setActiveVault({
            vaultPath: picked.selectedDirectory
          })
          targetVault = existing.vault
        } catch {
          await window.api.initializeVault({
            vaultPath: picked.selectedDirectory,
            vaultName: 'Personal Vault'
          })
          const initialized = await window.api.setActiveVault({
            vaultPath: picked.selectedDirectory
          })
          targetVault = initialized.vault
        }
        setActiveVault(targetVault)
      }
      if (!targetVault) {
        throw new Error('Could not find or create an active vault.')
      }
      const res = await window.api.startImport({
        vaultId: targetVault.vaultId,
        selection: 'all_unimported'
      })
      if (res.job.status === 'completed') {
        setIsImportingToVault(false)
        setImportResultNote(
          `Added ${res.job.verifiedFiles} ${res.job.verifiedFiles === 1 ? 'file' : 'files'} to your vault (originals untouched).`
        )
        await refreshState()
      }
    } catch (err) {
      setIsImportingToVault(false)
      setImportError(err instanceof Error ? err.message : 'Could not add files to the vault.')
    }
  }

  const handleStartBackup = async (): Promise<void> => {
    if (typeof window.api?.startBackup !== 'function' || !selectedDestId) return
    const isEncrypted = selectedDestination?.encryptionMode === 'aes-256-gcm-v1'
    const secret = activeRecoveryKeyForBackup.trim()
    if (isEncrypted && !secret) {
      setKeyStepError('Enter your recovery key or phrase before starting this backup.')
      backupSecretInputRef.current?.focus()
      return
    }
    setBackupRunError(null)
    setKeyStepError(null)
    setVerificationFailure(null)
    setDriveReconnectedReady(false)
    setIsBusy(true)
    pendingVerifyRef.current = {
      jobId: null,
      snapshotId: null,
      destinationId: selectedDestId,
      secret
    }
    try {
      const job = await window.api.startBackup({
        destinationId: selectedDestId,
        ...(secret ? { recoverySecret: secret } : {})
      })
      if (pendingVerifyRef.current) {
        pendingVerifyRef.current = {
          jobId: job.id,
          snapshotId: job.snapshotId,
          destinationId: selectedDestId,
          secret
        }
      }
      setRequestedJob(job)
      await refreshState()
      if (job.status === 'completed') {
        if (selectedDestination?.kind === 'google_drive' && selectedDestination.targetPath) {
          await loadRecoveryPointsForTarget({
            destinationKind: 'google_drive',
            driveFolderId: selectedDestination.targetPath
          })
        } else if (repoDir.trim()) {
          await loadRecoveryPointsForDir(repoDir)
        }
        await runVerificationForSnapshot(
          selectedDestination,
          selectedDestination?.kind === 'google_drive' ? '' : repoDir,
          job.snapshotId,
          secret
        )
      }
    } catch (err) {
      pendingVerifyRef.current = null
      setBackupRunError(err instanceof Error ? err.message : 'Could not start backup.')
    } finally {
      setIsBusy(false)
    }
  }

  const handlePauseJob = async (jobId: string): Promise<void> => {
    if (typeof window.api?.pauseBackup !== 'function') return
    setBackupRunError(null)
    try {
      await window.api.pauseBackup(jobId)
      await refreshState()
    } catch (err) {
      setBackupRunError(err instanceof Error ? err.message : 'Could not pause backup.')
    }
  }

  const handleResumeJob = async (jobId: string): Promise<void> => {
    if (typeof window.api?.resumeBackup !== 'function') return
    const secret = activeRecoveryKeyForBackup.trim()
    setBackupRunError(null)
    setKeyStepError(null)
    setDriveReconnectedReady(false)
    setIsBusy(true)
    try {
      const job = secret
        ? await window.api.resumeBackup(jobId, secret)
        : await window.api.resumeBackup(jobId)
      pendingVerifyRef.current = {
        jobId: job.id,
        snapshotId: job.snapshotId,
        destinationId: job.destinationId,
        secret
      }
      setRequestedJob(job)
      await refreshState()
      if (job.status === 'completed') {
        if (selectedDestination?.kind === 'google_drive' && selectedDestination.targetPath) {
          await loadRecoveryPointsForTarget({
            destinationKind: 'google_drive',
            driveFolderId: selectedDestination.targetPath
          })
        } else if (repoDir.trim()) {
          await loadRecoveryPointsForDir(repoDir)
        }
        await runVerificationForSnapshot(
          selectedDestination,
          selectedDestination?.kind === 'google_drive' ? '' : repoDir,
          job.snapshotId,
          secret
        )
      }
    } catch (err) {
      setBackupRunError(err instanceof Error ? err.message : 'Could not resume backup.')
    } finally {
      setIsBusy(false)
    }
  }

  const handleCancelJob = async (jobId: string): Promise<void> => {
    if (typeof window.api?.cancelBackup !== 'function') return
    pendingVerifyRef.current = null
    setBackupRunError(null)
    try {
      await window.api.cancelBackup(jobId)
      await refreshState()
    } catch (err) {
      setBackupRunError(err instanceof Error ? err.message : 'Could not cancel backup.')
    }
  }

  const handleVerifyRecoveryPoint = async (
    snapshotId: string,
    secretOverride?: string
  ): Promise<void> => {
    const isDrive = selectedDestination?.kind === 'google_drive'
    const trimmedRepo = repoDir.trim()
    if (
      typeof window.api?.verifyRecoveryPoint !== 'function' ||
      (!isDrive && !trimmedRepo) ||
      (isDrive && !selectedDestination)
    ) {
      return
    }
    const secret = secretOverride ?? activeRecoveryKeyForBackup.trim()
    if (isDrive && !secret) {
      setKeyStepError('Enter your recovery key in Step 2 to verify this encrypted backup.')
      backupSecretInputRef.current?.focus()
      return
    }
    setIsBusy(true)
    try {
      await runVerificationForSnapshot(selectedDestination, trimmedRepo, snapshotId, secret)
    } finally {
      setIsBusy(false)
    }
  }

  const handleRestoreFiles = async (): Promise<void> => {
    if (typeof window.api?.restoreRecoveryPoint !== 'function') return
    const activeRestoreTarget = restoreLoadedRepoDir.trim()
    setRestoreError(null)
    setRestoreKeyError(null)
    setOpenLibraryError(null)
    setOpenLibraryConfirm(null)

    if (!isRestoreSourceSynced || !activeRestoreTarget || !selectedRestoreSnapshotId) {
      setRestoreError(
        restoreSourceNeedsReload
          ? 'Backup folder changed. Click Load backups first.'
          : 'Choose a backup in Step 1 before recovering.'
      )
      return
    }
    if (useCustomRestorePath && !restoreLocationDir.trim()) {
      setRestoreError('Choose an empty restore folder or switch back to the automatic location.')
      return
    }

    const isEncryptedRestore =
      activeRestoreTarget.startsWith('gdrive:') ||
      selectedRestoreChoice?.integrityStatus === 'sealed_unverified' ||
      (!useCustomRestoreSource && selectedDestination?.encryptionMode === 'aes-256-gcm-v1')

    const secret = restoreRecoverySecret.trim()
    if (isEncryptedRestore && !secret) {
      setRestoreKeyError('Enter your recovery key to unlock this backup.')
      restoreSecretInputRef.current?.focus()
      return
    }

    const isDriveTarget = activeRestoreTarget.startsWith('gdrive:')
    const restoreDriveFolderId = isDriveTarget ? activeRestoreTarget.slice('gdrive:'.length) : ''
    const restoreBackupRepoDir = activeRestoreTarget.startsWith('dir:')
      ? activeRestoreTarget.slice('dir:'.length)
      : activeRestoreTarget

    const chosenVaultState = getSnapshotVaultState(selectedRestoreChoice)
    const customProfileDir = useCustomRestorePath
      ? joinChildPath(restoreLocationDir, 'profile')
      : ''
    const customVaultDir = useCustomRestorePath
      ? chosenVaultState === 'catalog_only'
        ? null
        : joinChildPath(restoreLocationDir, 'vault')
      : undefined

    setRestoreRecoverySecret('')
    setRestoreResult(null)
    setIsBusy(true)
    try {
      const res = await window.api.restoreRecoveryPoint({
        ...(isDriveTarget
          ? { destinationKind: 'google_drive', driveFolderId: restoreDriveFolderId }
          : { backupRepoDir: restoreBackupRepoDir }),
        snapshotId: selectedRestoreSnapshotId,
        ...(useCustomRestorePath
          ? { targetProfileDir: customProfileDir, targetVaultDir: customVaultDir }
          : {}),
        ...(secret ? { recoverySecret: secret } : {})
      })
      setRestoreResult(res)
      queueMicrotask(() => openRecoveredBtnRef.current?.focus())
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Recovery failed.'
      if (/recovery secret|recovery key|passphrase|wrong_recovery_secret/i.test(msg)) {
        setRestoreKeyError(
          'That recovery key did not match this backup. Check the key and try again.'
        )
        restoreSecretInputRef.current?.focus()
      } else {
        setRestoreError(msg)
      }
    } finally {
      setIsBusy(false)
    }
  }

  const handleOpenRecoveredLibrary = async (): Promise<void> => {
    if (!restoreResult || typeof window.api?.openRecoveredLibrary !== 'function') return
    setOpenLibraryError(null)
    setOpenLibraryConfirm(null)
    setIsBusy(true)
    try {
      await window.api.openRecoveredLibrary({
        restoredProfilePath: restoreResult.restoredProfilePath
      })
      setOpenLibraryConfirm('Opened your recovered library in a new Personal Vault window.')
    } catch (err) {
      setOpenLibraryError(
        err instanceof Error ? err.message : 'Could not open the recovered library window.'
      )
    } finally {
      setIsBusy(false)
    }
  }

  const handleRecoverFromVault = async (): Promise<void> => {
    if (typeof window.api?.recoverCatalogFromVault !== 'function') return
    const sourceVaultDir = recoverVaultDir.trim()
    const targetProfileDir = recoverTargetProfileDir.trim()
    if (!sourceVaultDir || !targetProfileDir) {
      setRecoverError(
        'Choose both the surviving vault folder and a new empty profile folder first.'
      )
      return
    }
    setRecoverError(null)
    setRecoverResult(null)
    setIsBusy(true)
    try {
      const res = await window.api.recoverCatalogFromVault({
        sourceVaultDir,
        targetProfileDir
      })
      setRecoverResult(res)
    } catch (err) {
      setRecoverError(
        err instanceof Error ? err.message : 'Could not recover catalog from existing vault.'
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

  const latestVerifiedInfo =
    latestSnapshotId && currentTargetKey
      ? (verifiedByKey[`${currentTargetKey}::${latestSnapshotId}`] ?? null)
      : null

  const isLatestPreparing = latestJob?.status === 'capturing'
  const isLatestUploading = latestJob?.status === 'running'
  const isLatestRunning = isLatestPreparing || isLatestUploading
  const isLatestResumable =
    latestJob?.status === 'paused' ||
    latestJob?.status === 'interrupted' ||
    latestJob?.status === 'queued_destination_unavailable'
  const isLatestFailed = latestJob?.status === 'failed' || latestJob?.status === 'abandoned'
  const isLatestCompleted =
    latestJob?.status === 'completed' || (!latestJob && Boolean(latestRecoveryPoint?.isComplete))

  const isDestinationDisconnected =
    repoLoadState === 'error' ||
    (isLatestCompleted && repoLoadState === 'loaded' && matchedLatestRecoveryPoint === null)

  const latestVaultCopyCount: number | null = isDestinationDisconnected
    ? null
    : (matchedLatestRecoveryPoint?.vaultCopyCount ?? null)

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
  const preparedProfilePreview =
    useCustomRestorePath && restoreLocationDir.trim()
      ? joinChildPath(restoreLocationDir, 'profile')
      : ''
  const preparedVaultPreview =
    useCustomRestorePath &&
    restoreLocationDir.trim() &&
    selectedRestoreVaultState !== 'catalog_only'
      ? joinChildPath(restoreLocationDir, 'vault')
      : ''
  const restoreSourceNeedsReload =
    useCustomRestoreSource &&
    (restoreRepoDir.trim() ? `dir:${restoreRepoDir.trim()}` : '') !== restoreLoadedRepoDir.trim()

  const restoreRequiresKey =
    restoreLoadedRepoDir.startsWith('gdrive:') ||
    selectedRestoreChoice?.integrityStatus === 'sealed_unverified' ||
    (!useCustomRestoreSource && selectedDestination?.encryptionMode === 'aes-256-gcm-v1')

  // Backup Flow Step States
  const isDriveDestination = selectedDestination?.kind === 'google_drive'
  const isStep1DestinationDone = Boolean(
    selectedDestination && (!isDriveDestination || gdriveAuth?.status === 'connected')
  )
  const needsRecoveryKey = selectedDestination?.encryptionMode === 'aes-256-gcm-v1'
  const hasUsableRecoveryKey = Boolean(activeRecoveryKeyForBackup.trim())
  const isStep2KeyDone =
    isStep1DestinationDone &&
    (!needsRecoveryKey ||
      (isNewEncryptedSetup
        ? useOwnKeyPhrase
          ? hasUsableRecoveryKey
          : keyConfirmedSaved
        : hasUsableRecoveryKey))

  const hasExcludedFiles = (backupSummary?.excludedScannedOnlyCount ?? 0) > 0
  const isStep3IncludedReady =
    isStep1DestinationDone &&
    (isNewEncryptedSetup ? isStep2KeyDone : true) &&
    !hasExcludedFiles &&
    !isImportingToVault

  const step1State: StepVisualState = isStep1DestinationDone ? 'done' : 'action_needed'
  const step2State: StepVisualState = !isStep1DestinationDone
    ? 'upcoming'
    : !needsRecoveryKey
      ? 'done'
      : isStep2KeyDone
        ? 'done'
        : isNewEncryptedSetup
          ? 'action_needed'
          : hasUsableRecoveryKey
            ? 'ready'
            : 'action_needed'

  const step3Unlocked = isStep1DestinationDone && (!isNewEncryptedSetup || isStep2KeyDone)
  const step3State: StepVisualState = !step3Unlocked
    ? 'upcoming'
    : hasExcludedFiles || isImportingToVault
      ? 'action_needed'
      : 'done'

  const step4Unlocked = step3Unlocked
  const step4State: StepVisualState = !step4Unlocked
    ? 'upcoming'
    : isLatestRunning || isCheckingBackup
      ? 'ready'
      : isLatestResumable || isLatestFailed || Boolean(verificationFailure)
        ? 'action_needed'
        : needsRecoveryKey && !hasUsableRecoveryKey
          ? 'action_needed'
          : 'ready'

  // Recover Flow Step States
  const isRecoverStep1Done = Boolean(isRestoreSourceSynced && selectedRestoreChoice)
  const recoverStep1State: StepVisualState = isRecoverStep1Done ? 'done' : 'action_needed'
  const recoverStep2State: StepVisualState = !isRecoverStep1Done
    ? 'upcoming'
    : !restoreRequiresKey
      ? 'done'
      : restoreRecoverySecret.trim()
        ? 'ready'
        : 'action_needed'
  const recoverStep3State: StepVisualState = !isRecoverStep1Done
    ? 'upcoming'
    : restoreResult
      ? 'done'
      : restoreRequiresKey && !restoreRecoverySecret.trim()
        ? 'action_needed'
        : 'ready'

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

  return (
    <div className="backup-restore-scroll">
      <section className="backup-restore-panel" aria-labelledby="backup-restore-heading">
        <header className="backup-page-header">
          <div>
            <div className="backup-page-title-row">
              <HardDrive size={22} aria-hidden="true" />
              <h2 id="backup-restore-heading">Backup &amp; Restore</h2>
            </div>
            <p className="backup-page-subtitle">
              Protect a copy of your vault library or recover one into its own separate window.
            </p>
          </div>
        </header>

        {/* Two clear entry points */}
        <div className="backup-mode-switcher" role="group" aria-label="Choose Backup or Recover">
          <button
            type="button"
            className={`backup-mode-btn${activeMode === 'backup' ? ' backup-mode-btn-active' : ''}`}
            aria-pressed={activeMode === 'backup'}
            onClick={() => setActiveMode('backup')}
          >
            <Cloud size={18} aria-hidden="true" />
            <span>
              <strong>Back up my library</strong>
              <small>Save an encrypted copy to Google Drive or a local drive</small>
            </span>
          </button>

          <button
            type="button"
            className={`backup-mode-btn${activeMode === 'recover' ? ' backup-mode-btn-active' : ''}`}
            aria-pressed={activeMode === 'recover'}
            onClick={() => setActiveMode('recover')}
          >
            <RotateCcw size={18} aria-hidden="true" />
            <span>
              <strong>Recover my library</strong>
              <small>Open a backed-up library without replacing this one</small>
            </span>
          </button>
        </div>

        {/* ================================================================ */}
        {/* BACK UP MY LIBRARY FLOW                                          */}
        {/* ================================================================ */}
        {activeMode === 'backup' && (
          <div className="backup-flow-steps">
            {/* Step 1: Connect a backup destination */}
            <article className="backup-step-card" aria-labelledby="backup-step-1-title">
              <div className="backup-step-header">
                <div className="backup-step-title-group">
                  <span
                    className={`backup-step-badge${step1State === 'done' ? ' backup-step-badge-done' : ''}`}
                  >
                    {step1State === 'done' ? <CheckCircle2 size={14} aria-hidden="true" /> : '1'}
                  </span>
                  <h3 id="backup-step-1-title">Connect a backup destination</h3>
                  <StepBadge state={step1State} />
                </div>

                <button
                  type="button"
                  className="btn btn-secondary"
                  aria-expanded={showBackupSettings}
                  onClick={() => setShowBackupSettings((prev) => !prev)}
                >
                  <Settings size={14} aria-hidden="true" />{' '}
                  {showBackupSettings ? 'Hide backup settings' : 'Backup settings'}
                </button>
              </div>

              {isStep1DestinationDone && selectedDestination && (
                <div className="backup-inline-confirm" role="status">
                  <CheckCircle2 size={16} aria-hidden="true" />
                  <span>
                    {driveStatusNote ??
                      `Ready to back up to ${getDestinationLocationLabel(selectedDestination)}.`}
                  </span>
                </div>
              )}

              {(!isStep1DestinationDone || isDriveDestination) && (
                <div className="backup-step-body">
                  <div className="backup-action-cluster">
                    {gdriveAuth?.status === 'connected' ? (
                      <>
                        <span className="backup-account-chip">
                          <Cloud size={14} aria-hidden="true" />
                          Connected as{' '}
                          {gdriveAuth.accountEmail ??
                            gdriveAuth.accountDisplayName ??
                            'Google Account'}
                        </span>
                        <button
                          type="button"
                          className="btn btn-secondary"
                          disabled={isBusy}
                          onClick={() => void handleDisconnectGoogleDrive()}
                        >
                          <LogOut size={14} aria-hidden="true" /> Disconnect
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="btn btn-primary"
                        disabled={isBusy || gdriveAuth?.isConfigured === false}
                        onClick={() => void handleConnectGoogleDrive()}
                      >
                        <LogIn size={14} aria-hidden="true" />{' '}
                        {gdriveAuth?.status === 'expired'
                          ? 'Reconnect Google Drive'
                          : 'Connect Google Drive'}
                      </button>
                    )}
                  </div>

                  {gdriveAuth?.isConfigured === false && (
                    <div className="backup-callout backup-callout-warning" role="note">
                      <AlertTriangle size={16} aria-hidden="true" />
                      <div className="backup-callout-content">
                        <span>
                          Google Drive sign-in is not enabled in this test build. You can still back
                          up to a local folder, USB drive, or network folder in Backup settings.
                        </span>
                        <button
                          type="button"
                          className="btn btn-secondary"
                          onClick={() => {
                            setStorageType('usb')
                            setShowBackupSettings(true)
                            queueMicrotask(() => destPathInputRef.current?.focus())
                          }}
                        >
                          Use a local or network folder
                        </button>
                      </div>
                    </div>
                  )}

                  {driveError && (
                    <div className="backup-callout backup-callout-error" role="alert">
                      <XCircle size={16} aria-hidden="true" />
                      <div className="backup-callout-content">
                        <span>{driveError}</span>
                        <button
                          type="button"
                          className="btn btn-secondary"
                          disabled={isBusy || gdriveAuth?.isConfigured === false}
                          onClick={() => void handleConnectGoogleDrive()}
                        >
                          Retry
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* Collapsible Backup settings (custom Drive folder, Local/USB/NAS) */}
              {showBackupSettings && (
                <div className="backup-location-panel" aria-label="Backup settings">
                  {destinations.length > 0 && (
                    <div>
                      <strong className="backup-settings-heading">Saved backup locations</strong>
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
                                <strong>{d.name}</strong> —{' '}
                                <code>{getDestinationLocationLabel(d)}</code>{' '}
                                {d.maxBytesPerSecond !== null
                                  ? `(${formatBytes(d.maxBytesPerSecond)}/s limit)`
                                  : '(full speed)'}
                                {d.dailyBudgetBytes !== null
                                  ? ` • ${formatBytes(d.dailyBudgetBytes)}/24h budget`
                                  : ''}
                              </span>
                            </label>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}

                  <div className="backup-form-grid">
                    <strong className="backup-settings-heading">
                      Add or customize a backup location
                    </strong>

                    <div className="backup-radio-group">
                      <label className="backup-radio-option">
                        <input
                          type="radio"
                          name="backup-storage-type"
                          checked={storageType === 'usb'}
                          onChange={() => {
                            setStorageType('usb')
                            if (
                              destName === 'NAS Backup Share' ||
                              destName === 'Google Drive Backup'
                            ) {
                              setDestName('Local Backup Folder')
                            }
                          }}
                        />
                        Local folder or USB drive (Full speed)
                      </label>
                      <label className="backup-radio-option">
                        <input
                          type="radio"
                          name="backup-storage-type"
                          checked={storageType === 'nas'}
                          onChange={() => {
                            setStorageType('nas')
                            if (
                              destName === 'Local Backup Folder' ||
                              destName === 'USB Backup Drive' ||
                              destName === 'Google Drive Backup'
                            ) {
                              setDestName('NAS Backup Share')
                            }
                          }}
                        />
                        NAS / Network Share (Speed-limited)
                      </label>
                      <label className="backup-radio-option">
                        <input
                          type="radio"
                          name="backup-storage-type"
                          checked={storageType === 'google_drive'}
                          onChange={() => {
                            setStorageType('google_drive')
                            if (
                              destName === 'Local Backup Folder' ||
                              destName === 'USB Backup Drive' ||
                              destName === 'NAS Backup Share'
                            ) {
                              setDestName('Google Drive Backup')
                            }
                            if (gdriveAuth?.status === 'connected' && gdriveFolders.length === 0) {
                              void loadGoogleDriveFolders()
                            }
                          }}
                        />
                        <Cloud size={14} aria-hidden="true" />
                        Custom Google Drive folder
                      </label>
                    </div>

                    <label>
                      Destination Name
                      <input
                        type="text"
                        value={destName}
                        onChange={(e) => setDestName(e.target.value)}
                        placeholder={
                          storageType === 'google_drive'
                            ? 'e.g. Google Drive Backup'
                            : 'e.g. Local Backup Folder or USB Backup Drive'
                        }
                        style={{ width: '100%' }}
                      />
                    </label>

                    {storageType === 'google_drive' ? (
                      <div className="backup-gdrive-panel">
                        {gdriveAuth?.status !== 'connected' ? (
                          <p className="backup-muted-note">
                            Connect your Google Drive account above to choose or create a custom
                            Drive folder.
                          </p>
                        ) : (
                          <>
                            <div className="backup-field-row">
                              <label style={{ flex: 1, minWidth: '220px' }}>
                                Google Drive Backup Folder
                                <select
                                  value={selectedDriveFolderId}
                                  onChange={(e) => setSelectedDriveFolderId(e.target.value)}
                                  style={{ width: '100%' }}
                                >
                                  {gdriveFolders.length === 0 ? (
                                    <option value="">No folders loaded</option>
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

                            <div className="backup-field-row">
                              <label style={{ flex: 1, minWidth: '220px' }}>
                                Or Create New Folder
                                <input
                                  type="text"
                                  value={newDriveFolderName}
                                  onChange={(e) => setNewDriveFolderName(e.target.value)}
                                  placeholder="Personal Vault Backup"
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

                            <div className="backup-field-row">
                              <label style={{ flex: 1, minWidth: '180px' }}>
                                Upload Speed Limit (MiB/s, optional)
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
                                24h Upload Budget (MiB, min 16)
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
                          </>
                        )}
                      </div>
                    ) : (
                      <>
                        <div className="backup-field-row">
                          <label style={{ flex: 1, minWidth: '220px' }}>
                            Destination Folder (Local, USB, or network path)
                            <input
                              ref={destPathInputRef}
                              type="text"
                              value={destPath}
                              onChange={(e) => setDestPath(e.target.value)}
                              placeholder="D:\PersonalVaultBackup or \\NAS\Backups\PersonalVault"
                              style={{ width: '100%' }}
                            />
                          </label>
                          <button
                            type="button"
                            className="btn btn-secondary"
                            onClick={() =>
                              void handleBrowseFolder(
                                'Select Backup Destination Folder',
                                setDestPath
                              )
                            }
                          >
                            <FolderOpen size={14} aria-hidden="true" /> Browse…
                          </button>
                        </div>

                        {storageType === 'nas' && (
                          <label>
                            NAS Transfer Speed Limit (MiB/s, min 64 KiB/s)
                            <input
                              type="number"
                              min="0.0625"
                              step="0.5"
                              value={nasRateCapMiB}
                              onChange={(e) => setNasRateCapMiB(e.target.value)}
                              style={{ width: '180px' }}
                            />
                          </label>
                        )}
                      </>
                    )}

                    <div className="backup-action-cluster">
                      <button
                        type="button"
                        className="btn btn-primary"
                        disabled={isBusy}
                        onClick={() => void handleSaveDestination()}
                      >
                        Save destination
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary"
                        onClick={() => setShowBackupSettings(false)}
                      >
                        Close
                      </button>
                    </div>

                    {settingsError && (
                      <div className="backup-callout backup-callout-error" role="alert">
                        <XCircle size={16} aria-hidden="true" />
                        <span>{settingsError}</span>
                      </div>
                    )}
                    {settingsConfirm && (
                      <div className="backup-inline-confirm" role="status">
                        <CheckCircle2 size={16} aria-hidden="true" />
                        <span>{settingsConfirm}</span>
                      </div>
                    )}
                  </div>
                </div>
              )}
            </article>

            {/* Step 2: Recovery key */}
            <article className="backup-step-card" aria-labelledby="backup-step-2-title">
              <div className="backup-step-header">
                <div className="backup-step-title-group">
                  <span
                    className={`backup-step-badge${step2State === 'done' ? ' backup-step-badge-done' : ''}`}
                  >
                    {step2State === 'done' ? <CheckCircle2 size={14} aria-hidden="true" /> : '2'}
                  </span>
                  <h3 id="backup-step-2-title">
                    Recovery key{' '}
                    <HelpPill
                      term="Recovery key"
                      explanation="Your recovery key scrambles your backup before it leaves your computer. Keep a saved or printed copy somewhere safe—you will need it if you lose this computer."
                    />
                  </h3>
                  <StepBadge state={step2State} />
                </div>
              </div>

              {!isStep1DestinationDone ? (
                <p className="backup-step-compact-note">
                  We’ll set up or ask for your recovery key after Step 1 is connected.
                </p>
              ) : !needsRecoveryKey ? (
                <div className="backup-inline-confirm" role="status">
                  <CheckCircle2 size={16} aria-hidden="true" />
                  <span>No recovery key needed for this unencrypted local folder.</span>
                </div>
              ) : (
                <div className="backup-step-body">
                  <p className="backup-step-guidance">
                    {isNewEncryptedSetup
                      ? 'Save or print this recovery key before starting. You will need it to recover your library if you lose this computer.'
                      : 'Enter your recovery key or original recovery phrase once. Personal Vault uses it for both this backup and its verification check.'}
                  </p>

                  {isNewEncryptedSetup && !useOwnKeyPhrase ? (
                    <div className="backup-recovery-key-box">
                      <div className="backup-recovery-key-row">
                        <KeyRound size={16} aria-hidden="true" />
                        <code
                          className="backup-recovery-key-code"
                          data-testid="generated-recovery-key-display"
                        >
                          {generatedRecoveryKey}
                        </code>
                      </div>

                      <div className="backup-action-cluster">
                        <button
                          type="button"
                          className="btn btn-primary"
                          onClick={() => void handleSaveRecoveryKeyToFile()}
                        >
                          <Save size={14} aria-hidden="true" /> Save key
                        </button>
                        <button
                          type="button"
                          className="btn btn-secondary"
                          onClick={handlePrintRecoveryKey}
                        >
                          <Printer size={14} aria-hidden="true" /> Print key
                        </button>
                        <button
                          type="button"
                          className="btn btn-secondary"
                          onClick={() => {
                            void navigator.clipboard?.writeText(generatedRecoveryKey)
                            setKeyCopied(true)
                          }}
                        >
                          <Copy size={14} aria-hidden="true" /> {keyCopied ? 'Copied' : 'Copy'}
                        </button>
                        {!keyConfirmedSaved && (
                          <button
                            type="button"
                            className="btn btn-secondary"
                            onClick={() => setKeyConfirmedSaved(true)}
                          >
                            I’ve saved this key
                          </button>
                        )}
                      </div>

                      {keySavedFilePath && (
                        <div className="backup-inline-confirm" role="status">
                          <CheckCircle2 size={15} aria-hidden="true" />
                          <span>Recovery key saved to {keySavedFilePath}</span>
                        </div>
                      )}
                      {!keySavedFilePath && keyConfirmedSaved && (
                        <div className="backup-inline-confirm" role="status">
                          <CheckCircle2 size={15} aria-hidden="true" />
                          <span>Recovery key ready for your backup.</span>
                        </div>
                      )}

                      <button
                        type="button"
                        className="backup-link-btn"
                        onClick={() => setUseOwnKeyPhrase(true)}
                      >
                        Use my own recovery phrase instead
                      </button>
                    </div>
                  ) : (
                    <div className="backup-key-entry">
                      <div className="backup-field-row">
                        <label style={{ flex: 1, minWidth: '240px' }}>
                          <span className="backup-field-label-inline">
                            <KeyRound size={14} aria-hidden="true" /> Recovery key or phrase
                          </span>
                          <div className="backup-password-wrap">
                            <input
                              ref={backupSecretInputRef}
                              type={showEnteredBackupKey ? 'text' : 'password'}
                              autoComplete="new-password"
                              data-testid="backup-recovery-secret-input"
                              value={backupRecoverySecret}
                              onChange={(e) => {
                                setBackupRecoverySecret(e.target.value)
                                if (keyStepError) setKeyStepError(null)
                              }}
                              placeholder="Enter your recovery key or original recovery phrase"
                              style={{ width: '100%' }}
                            />
                            <button
                              type="button"
                              className="btn btn-secondary backup-show-key-btn"
                              aria-label={
                                showEnteredBackupKey ? 'Hide recovery key' : 'Show recovery key'
                              }
                              onClick={() => setShowEnteredBackupKey((prev) => !prev)}
                            >
                              {showEnteredBackupKey ? (
                                <EyeOff size={14} aria-hidden="true" />
                              ) : (
                                <Eye size={14} aria-hidden="true" />
                              )}
                            </button>
                          </div>
                        </label>
                      </div>
                      {isNewEncryptedSetup && (
                        <button
                          type="button"
                          className="backup-link-btn"
                          onClick={() => setUseOwnKeyPhrase(false)}
                        >
                          Use generated recovery key instead
                        </button>
                      )}
                    </div>
                  )}

                  {keyStepError && (
                    <div className="backup-callout backup-callout-error" role="alert">
                      <XCircle size={16} aria-hidden="true" />
                      <span>{keyStepError}</span>
                    </div>
                  )}
                </div>
              )}
            </article>

            {/* Step 3: Check what's included */}
            <article className="backup-step-card" aria-labelledby="backup-step-3-title">
              <div className="backup-step-header">
                <div className="backup-step-title-group">
                  <span
                    className={`backup-step-badge${step3State === 'done' ? ' backup-step-badge-done' : ''}`}
                  >
                    {step3State === 'done' ? <CheckCircle2 size={14} aria-hidden="true" /> : '3'}
                  </span>
                  <h3 id="backup-step-3-title">
                    What’s included{' '}
                    <HelpPill
                      term="What’s included"
                      explanation="Backups copy files you have added to your Personal Vault, plus your catalog, ratings, tags, and collections. Files still only in original folders are never altered or backed up until imported."
                    />
                  </h3>
                  <StepBadge state={step3State} />
                </div>
              </div>

              {!step3Unlocked ? (
                <p className="backup-step-compact-note">
                  Save or confirm your recovery key in Step 2 to review files ready for backup.
                </p>
              ) : (
                <div className="backup-step-body">
                  {backupSummary && selectedDestination && (
                    <div
                      className="backup-summary-grid"
                      data-testid="backup-prestart-summary"
                      aria-label="What is included in this backup"
                    >
                      <div className="backup-metric" data-testid="backup-prestart-files">
                        <span className="backup-metric-label">Files in vault</span>
                        <span className="backup-metric-value">
                          {backupSummary.isCatalogOnly
                            ? '0 vault files (catalog only)'
                            : `${backupSummary.vaultFileCount} ${backupSummary.vaultFileCount === 1 ? 'vault file' : 'vault files'}`}
                        </span>
                        <span className="backup-metric-sub">
                          {backupSummary.excludedScannedOnlyCount > 0
                            ? `${backupSummary.excludedScannedOnlyCount} ${backupSummary.excludedScannedOnlyCount === 1 ? 'file is' : 'files are'} still only in their original folder`
                            : 'Catalog, tags, and ratings included'}
                        </span>
                      </div>

                      <div className="backup-metric" data-testid="backup-prestart-destination">
                        <span className="backup-metric-label">Destination</span>
                        <span className="backup-metric-value">{selectedDestination.name}</span>
                        <span className="backup-metric-sub">
                          {getDestinationLocationLabel(selectedDestination)}
                        </span>
                      </div>

                      <div className="backup-metric" data-testid="backup-prestart-size">
                        <span className="backup-metric-label">Estimated size</span>
                        <span className="backup-metric-value">
                          ~{formatBytes(backupSummary.estimatedTotalBytes)}
                        </span>
                        <span className="backup-metric-sub">
                          Vault files: {formatBytes(backupSummary.vaultLogicalBytes)} • Catalog:{' '}
                          {formatBytes(
                            backupSummary.catalogApproxBytes + backupSummary.annotationsApproxBytes
                          )}
                        </span>
                      </div>
                    </div>
                  )}

                  {backupSummary && backupSummary.excludedScannedOnlyCount > 0 && (
                    <div
                      className="backup-callout backup-callout-warning"
                      role="note"
                      data-testid="backup-prestart-catalog-only-warning"
                    >
                      <AlertTriangle size={18} aria-hidden="true" />
                      <div className="backup-callout-content">
                        <div>
                          <strong>
                            {backupSummary.excludedScannedOnlyCount}{' '}
                            {backupSummary.excludedScannedOnlyCount === 1
                              ? 'file is still only in its original folder'
                              : 'files are still only in their original folder'}
                          </strong>{' '}
                          and will not be copied in this backup. Add them to your vault first (your
                          originals stay untouched).
                        </div>
                        <button
                          type="button"
                          className="btn btn-primary"
                          disabled={isBusy || isImportingToVault}
                          onClick={() => void handleAddFilesToVault()}
                        >
                          {isImportingToVault ? (
                            <>
                              <Loader2 size={14} className="spin-icon" aria-hidden="true" /> Adding
                              files to the vault…
                            </>
                          ) : (
                            'Add those files to the vault'
                          )}
                        </button>
                      </div>
                    </div>
                  )}

                  {isImportingToVault && importProgress && (
                    <div className="backup-inline-confirm" role="status">
                      <Loader2 size={15} className="spin-icon" aria-hidden="true" />
                      <span>
                        Copying and verifying files into vault ({importProgress.verifiedFiles} of{' '}
                        {importProgress.totalFiles})… Originals remain untouched.
                      </span>
                    </div>
                  )}

                  {importResultNote && (
                    <div className="backup-inline-confirm" role="status">
                      <CheckCircle2 size={15} aria-hidden="true" />
                      <span>{importResultNote}</span>
                    </div>
                  )}

                  {importError && (
                    <div className="backup-callout backup-callout-error" role="alert">
                      <XCircle size={16} aria-hidden="true" />
                      <div className="backup-callout-content">
                        <span>{importError}</span>
                        <button
                          type="button"
                          className="btn btn-secondary"
                          disabled={isImportingToVault}
                          onClick={() => void handleAddFilesToVault()}
                        >
                          Retry
                        </button>
                      </div>
                    </div>
                  )}

                  {isStep3IncludedReady && (backupSummary?.vaultFileCount ?? 0) > 0 && (
                    <div className="backup-inline-confirm" role="status">
                      <CheckCircle2 size={15} aria-hidden="true" />
                      <span>
                        All {backupSummary?.vaultFileCount} vault files are ready to back up.
                      </span>
                    </div>
                  )}
                </div>
              )}
            </article>

            {/* Step 4: Back up & verify */}
            <article className="backup-step-card" aria-labelledby="backup-step-4-title">
              <div className="backup-step-header">
                <div className="backup-step-title-group">
                  <span
                    className={`backup-step-badge${
                      latestVerifiedInfo ? ' backup-step-badge-done' : ''
                    }`}
                  >
                    {latestVerifiedInfo ? <CheckCircle2 size={14} aria-hidden="true" /> : '4'}
                  </span>
                  <h3 id="backup-step-4-title">
                    Back up &amp; verify{' '}
                    <HelpPill
                      term="Backup verified"
                      explanation="After uploading finishes, Personal Vault reads back and checks the backup’s SHA-256 fingerprints so you know your copy can be restored intact."
                    />
                  </h3>
                  <StepBadge state={step4State} />
                </div>
              </div>

              {!step4Unlocked ? (
                <p className="backup-step-compact-note">
                  Complete Steps 1 and 2 to start your backup.
                </p>
              ) : (
                <div className="backup-step-body">
                  {/* Live stage indicator */}
                  {(isLatestPreparing || isLatestUploading || isCheckingBackup) && (
                    <div className="backup-stage-strip" role="status" aria-live="polite">
                      <div className="backup-stage-pills">
                        <span
                          className={`backup-stage-pill${
                            isLatestPreparing
                              ? ' backup-stage-pill-active'
                              : ' backup-stage-pill-done'
                          }`}
                        >
                          1. Preparing
                        </span>
                        <span
                          className={`backup-stage-pill${
                            isLatestUploading
                              ? ' backup-stage-pill-active'
                              : isCheckingBackup
                                ? ' backup-stage-pill-done'
                                : ''
                          }`}
                        >
                          2. Uploading
                        </span>
                        <span
                          className={`backup-stage-pill${
                            isCheckingBackup ? ' backup-stage-pill-active' : ''
                          }`}
                        >
                          3. Checking your backup
                        </span>
                      </div>

                      {isLatestPreparing && (
                        <div className="backup-metric-sub">
                          Preparing a safe snapshot of your catalog and vault files…
                        </div>
                      )}
                      {isLatestUploading && latestJob && (
                        <>
                          <div className="backup-progress-bar-track" aria-hidden="true">
                            <div
                              className="backup-progress-bar-fill"
                              style={{ width: `${progressPercent}%` }}
                            />
                          </div>
                          <div className="backup-metric-sub">
                            {latestJob.totalObjectCount > 0
                              ? `${latestJob.completedObjectCount} of ${latestJob.totalObjectCount} backup items uploaded (${formatBytes(latestJob.transferredBytes)})`
                              : 'Uploading encrypted backup items…'}
                          </div>
                        </>
                      )}
                      {isCheckingBackup && (
                        <div className="backup-metric-sub">
                          Checking your backup checksums and manifest…
                        </div>
                      )}
                    </div>
                  )}

                  {/* Primary action buttons */}
                  <div className="backup-action-cluster">
                    {isLatestRunning && latestJob && (
                      <>
                        <button
                          type="button"
                          className="btn btn-secondary"
                          onClick={() => void handlePauseJob(latestJob.id)}
                        >
                          <Pause size={14} aria-hidden="true" /> Pause
                        </button>
                        <button
                          type="button"
                          className="btn btn-secondary"
                          onClick={() => void handleCancelJob(latestJob.id)}
                        >
                          Cancel
                        </button>
                      </>
                    )}

                    {isLatestResumable && latestJob && (
                      <>
                        <button
                          type="button"
                          className="btn btn-primary"
                          disabled={isBusy || Boolean(activeJob)}
                          onClick={() => void handleResumeJob(latestJob.id)}
                        >
                          <Play size={14} aria-hidden="true" /> Resume
                        </button>
                        <button
                          type="button"
                          className="btn btn-secondary"
                          onClick={() => void handleCancelJob(latestJob.id)}
                        >
                          Cancel
                        </button>
                      </>
                    )}

                    {!isLatestRunning && !isLatestResumable && (
                      <>
                        <button
                          type="button"
                          className="btn btn-primary"
                          disabled={
                            isBusy ||
                            isCheckingBackup ||
                            !selectedDestId ||
                            Boolean(activeJob) ||
                            (needsRecoveryKey && !hasUsableRecoveryKey)
                          }
                          onClick={() => void handleStartBackup()}
                        >
                          <Play size={14} aria-hidden="true" /> Back up now
                        </button>

                        {latestSnapshotId && (
                          <button
                            type="button"
                            className="btn btn-secondary"
                            disabled={
                              isBusy ||
                              isCheckingBackup ||
                              !currentTargetKey ||
                              isDestinationDisconnected ||
                              (needsRecoveryKey && !hasUsableRecoveryKey)
                            }
                            onClick={() => void handleVerifyRecoveryPoint(latestSnapshotId)}
                          >
                            <ShieldCheck size={14} aria-hidden="true" /> Verify backup
                          </button>
                        )}
                      </>
                    )}
                  </div>

                  {!isLatestRunning &&
                    !isLatestResumable &&
                    needsRecoveryKey &&
                    !hasUsableRecoveryKey && (
                      <div className="backup-inline-hint">
                        Enter your recovery key in Step 2 above to enable Back up now.
                      </div>
                    )}

                  {backupRunError && (
                    <div className="backup-callout backup-callout-error" role="alert">
                      <XCircle size={16} aria-hidden="true" />
                      <div className="backup-callout-content">
                        <span>{backupRunError}</span>
                        <button
                          type="button"
                          className="btn btn-secondary"
                          disabled={isBusy}
                          onClick={() => void handleStartBackup()}
                        >
                          Retry
                        </button>
                      </div>
                    </div>
                  )}

                  {latestJob &&
                  driveReconnectedReady &&
                  isLatestResumable &&
                  selectedDestination?.kind === 'google_drive' ? (
                    <div className="backup-callout backup-callout-success" role="status">
                      <CheckCircle2 size={16} aria-hidden="true" />
                      <span>Google Drive reconnected. Click Resume to continue your backup.</span>
                    </div>
                  ) : (
                    latestJob &&
                    getPlainPauseOrFailureDetail(latestJob) && (
                      <div
                        className={`backup-callout ${
                          isLatestFailed ? 'backup-callout-error' : 'backup-callout-warning'
                        }`}
                        role={isLatestFailed ? 'alert' : 'status'}
                      >
                        {isLatestFailed ? (
                          <XCircle size={16} aria-hidden="true" />
                        ) : (
                          <AlertTriangle size={16} aria-hidden="true" />
                        )}
                        <div className="backup-callout-content">
                          <div>
                            <strong>{getPlainJobHeadline(latestJob)}</strong>
                            {': '}
                            <span>{getPlainPauseOrFailureDetail(latestJob)}</span>
                          </div>
                          {(gdriveAuth?.status === 'expired' ||
                            (latestJob.errorCode === 'destination_access_denied' &&
                              !isRateLimitedJobOrError(
                                latestJob.errorCode,
                                latestJob.errorMessage
                              ))) && (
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
                      </div>
                    )
                  )}

                  {/* Outcome status */}
                  {verificationFailure ? (
                    <div className="backup-split-outcome">
                      <div className="backup-callout backup-callout-success" role="status">
                        <CheckCircle2 size={16} aria-hidden="true" />
                        <span>Upload finished — your backup was saved.</span>
                      </div>
                      <div className="backup-callout backup-callout-error" role="alert">
                        <XCircle size={16} aria-hidden="true" />
                        <div className="backup-callout-content">
                          <span>Verification check failed: {verificationFailure.message}</span>
                          <button
                            type="button"
                            className="btn btn-secondary"
                            disabled={isBusy || isCheckingBackup}
                            onClick={() =>
                              void handleVerifyRecoveryPoint(verificationFailure.snapshotId)
                            }
                          >
                            Retry check
                          </button>
                        </div>
                      </div>
                    </div>
                  ) : (
                    (latestJob?.status === 'completed' || isLatestCompleted) && (
                      <div
                        className="backup-summary-headline backup-summary-headline-success backup-job-notice backup-job-notice-success"
                        role="status"
                      >
                        <CheckCircle2 size={18} aria-hidden="true" />
                        <span>
                          {latestJob
                            ? getPlainJobHeadline(latestJob)
                            : 'Backup completed successfully'}
                        </span>
                        {latestVerifiedInfo && (
                          <span className="backup-verified-pill">
                            <ShieldCheck size={14} aria-hidden="true" />
                            Backup verified on {formatTimestamp(latestVerifiedInfo.verifiedAtMs)}
                          </span>
                        )}
                      </div>
                    )
                  )}

                  {/* Latest backup summary + locked copy handling */}
                  {selectedDestination && (latestJob || latestRecoveryPoint) && (
                    <div className="backup-summary-grid">
                      <div className="backup-metric">
                        <span className="backup-metric-label">Latest backup</span>
                        <span className="backup-metric-value">
                          {formatTimestamp(latestTimestampMs)}
                        </span>
                      </div>
                      <div className="backup-metric">
                        <span className="backup-metric-label">Contents</span>
                        <span className="backup-metric-value">
                          {isDestinationDisconnected
                            ? 'Destination is disconnected'
                            : isLockedEncryptedSnapshot(matchedLatestRecoveryPoint) &&
                                !latestVerifiedInfo
                              ? 'Enter your recovery key to see what’s inside.'
                              : latestVerifiedInfo
                                ? `${latestVerifiedInfo.result.verifiedFileCount} verified items`
                                : formatVaultFileCount(latestVaultCopyCount, {
                                    isLockedEncrypted: isLockedEncryptedSnapshot(
                                      matchedLatestRecoveryPoint
                                    ),
                                    hasVaultName: matchedLatestRecoveryPoint?.vaultName !== null
                                  })}
                        </span>
                      </div>
                    </div>
                  )}

                  {isLatestCompleted &&
                    !isDestinationDisconnected &&
                    latestVaultCopyCount === 0 && (
                      <div className="backup-callout backup-callout-warning" role="status">
                        <AlertTriangle size={18} aria-hidden="true" />
                        <div>
                          <strong>No photos or documents were backed up.</strong> Scanned files must
                          be imported into the vault to be included in backups. This backup saved
                          your catalog and annotations only.
                        </div>
                      </div>
                    )}

                  {/* Technical Details collapsible */}
                  {(latestJob || latestRecoveryPoint || verificationFailure) && (
                    <div>
                      <button
                        type="button"
                        className="btn btn-secondary"
                        aria-expanded={showLatestDetails}
                        onClick={() => setShowLatestDetails((prev) => !prev)}
                      >
                        {showLatestDetails ? (
                          <ChevronDown size={14} aria-hidden="true" />
                        ) : (
                          <ChevronRight size={14} aria-hidden="true" />
                        )}
                        Details
                      </button>
                      {showLatestDetails && (
                        <div className="backup-details-drawer" style={{ marginTop: '8px' }}>
                          <div>
                            <span>Snapshot ID: </span>
                            <code>{latestSnapshotId ?? latestJob?.snapshotId ?? '—'}</code>
                          </div>
                          {latestJob && (
                            <>
                              <div>
                                <span>Items: </span>
                                <code>
                                  {latestJob.completedObjectCount}/{latestJob.totalObjectCount}
                                </code>
                              </div>
                              <div>
                                <span>Chunks: </span>
                                <code>
                                  written: {latestJob.writtenChunkCount}, reused:{' '}
                                  {latestJob.reusedChunkCount}
                                </code>
                              </div>
                              <div>
                                <span>Logical size: </span>
                                <code>{formatBytes(latestJob.totalLogicalBytes)}</code>
                              </div>
                              {latestJob.errorCode && (
                                <div>
                                  <span>Error code: </span>
                                  <code>{latestJob.errorCode}</code>
                                </div>
                              )}
                            </>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}
            </article>

            {/* Backup History (compact, technical counts inside Details) */}
            {selectedDestination && (
              <article className="backup-card" aria-labelledby="backup-history-heading">
                <div className="backup-card-header">
                  <div>
                    <h3 id="backup-history-heading">Backup History</h3>
                    <p className="backup-card-subtitle">
                      Past backups for {selectedDestination.name}
                    </p>
                  </div>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    disabled={repoLoadState === 'loading'}
                    onClick={() => {
                      void refreshState()
                      if (
                        selectedDestination.kind === 'google_drive' &&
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
                </div>

                {repoLoadState === 'error' && repoLoadError && (
                  <div className="backup-callout backup-callout-warning">
                    <AlertTriangle size={16} aria-hidden="true" />
                    <span>
                      {isRateLimitedJobOrError(null, repoLoadError)
                        ? getRateLimitUserMessage(repoLoadError)
                        : `Backup destination is currently disconnected (${repoLoadError}). Reconnect it to check past backups.`}
                    </span>
                  </div>
                )}

                {historyItems.length === 0 ? (
                  <p className="backup-muted-note">No backups recorded yet.</p>
                ) : (
                  <ul className="backup-history-list">
                    {historyItems.map((item) => {
                      const { job, rp, snapshotId } = item
                      const isExpanded = Boolean(expandedDetails[item.key])
                      const verifiedInfo = currentTargetKey
                        ? (verifiedByKey[`${currentTargetKey}::${snapshotId}`] ?? null)
                        : null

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
                                    Backup verified on {formatTimestamp(verifiedInfo.verifiedAtMs)}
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
                                  : 'Check destination connection to view contents'}
                              </div>
                            </div>

                            <div className="backup-history-actions">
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
            )}

            <div className="backup-scope-footnote" role="note">
              <ShieldAlert size={15} aria-hidden="true" />
              <span>
                <strong>Files outside the vault are excluded:</strong> backups save your catalog,
                annotations, and imported vault files only. Original source folders, thumbnails, and
                offline AI models are not copied.
              </span>
            </div>
          </div>
        )}

        {/* ================================================================ */}
        {/* RECOVER MY LIBRARY FLOW                                          */}
        {/* ================================================================ */}
        {activeMode === 'recover' && (
          <div className="backup-flow-steps">
            <div className="backup-callout" role="note">
              <ShieldCheck size={18} aria-hidden="true" />
              <span>
                <strong>Safe recovery:</strong> Your recovered library opens in a separate Personal
                Vault window and will not replace your current library.
              </span>
            </div>

            {/* Step 1: Choose a backup */}
            <article className="backup-step-card" aria-labelledby="recover-step-1-title">
              <div className="backup-step-header">
                <div className="backup-step-title-group">
                  <span
                    className={`backup-step-badge${
                      recoverStep1State === 'done' ? ' backup-step-badge-done' : ''
                    }`}
                  >
                    {recoverStep1State === 'done' ? (
                      <CheckCircle2 size={14} aria-hidden="true" />
                    ) : (
                      '1'
                    )}
                  </span>
                  <h3 id="recover-step-1-title">Choose a backup</h3>
                  <StepBadge state={recoverStep1State} />
                </div>

                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => {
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
                    ? 'Use connected backup destination'
                    : 'Choose another backup folder'}
                </button>
              </div>

              <div className="backup-step-body">
                {!useCustomRestoreSource &&
                  gdriveAuth?.status !== 'connected' &&
                  !selectedDestination && (
                    <div className="backup-action-cluster">
                      <button
                        type="button"
                        className="btn btn-primary"
                        disabled={isBusy || gdriveAuth?.isConfigured === false}
                        onClick={() => void handleConnectGoogleDrive()}
                      >
                        <LogIn size={14} aria-hidden="true" /> Connect Google Drive
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary"
                        onClick={() => setUseCustomRestoreSource(true)}
                      >
                        <FolderOpen size={14} aria-hidden="true" /> Recover from a local or USB
                        folder
                      </button>
                    </div>
                  )}

                {driveError && (
                  <div className="backup-callout backup-callout-error" role="alert">
                    <XCircle size={16} aria-hidden="true" />
                    <div className="backup-callout-content">
                      <span>{driveError}</span>
                      <button
                        type="button"
                        className="btn btn-secondary"
                        onClick={() => void handleConnectGoogleDrive()}
                      >
                        Retry
                      </button>
                    </div>
                  </div>
                )}

                {useCustomRestoreSource && (
                  <div className="backup-field-row">
                    <label style={{ flex: 1, minWidth: '220px' }}>
                      Backup folder on this PC, USB drive, or network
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
                        void handleBrowseFolder('Select Backup Folder to Recover From', (dir) => {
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

                {restoreSourceNeedsReload && (
                  <div className="backup-callout backup-callout-warning">
                    <AlertTriangle size={16} aria-hidden="true" />
                    <span>
                      Backup folder changed. Click <strong>Load backups</strong> to see backups in
                      that folder.
                    </span>
                  </div>
                )}

                {completeRestoreChoices.length === 0 ? (
                  <p className="backup-muted-note">
                    No complete backups loaded yet. Connect Google Drive or choose a backup folder
                    above.
                  </p>
                ) : (
                  <div className="backup-restore-choice-list">
                    {completeRestoreChoices.map((rp, index) => {
                      const isSelected = selectedRestoreSnapshotId === rp.snapshotId
                      const isLatest = index === 0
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
                          <div className="backup-restore-choice-main">
                            <input
                              type="radio"
                              name="restore-backup-choice"
                              checked={isSelected}
                              onChange={() => setSelectedRestoreSnapshotId(rp.snapshotId)}
                            />
                            <div>
                              <div className="backup-restore-choice-title">
                                <span>{formatTimestamp(rp.completedAtMs ?? rp.createdAtMs)}</span>
                                {isLatest && (
                                  <span className="backup-latest-pill">Latest backup</span>
                                )}
                              </div>
                              <div className="backup-restore-choice-sub">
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
                              Backup verified
                            </span>
                          )}
                        </label>
                      )
                    })}
                  </div>
                )}
              </div>
            </article>

            {/* Step 2: Enter your recovery key */}
            <article className="backup-step-card" aria-labelledby="recover-step-2-title">
              <div className="backup-step-header">
                <div className="backup-step-title-group">
                  <span
                    className={`backup-step-badge${
                      recoverStep2State === 'done' ? ' backup-step-badge-done' : ''
                    }`}
                  >
                    {recoverStep2State === 'done' ? (
                      <CheckCircle2 size={14} aria-hidden="true" />
                    ) : (
                      '2'
                    )}
                  </span>
                  <h3 id="recover-step-2-title">
                    Enter your recovery key{' '}
                    <HelpPill
                      term="Recovery key"
                      explanation="Encrypted backups require the recovery key or phrase you created when backing up. Personal Vault checks it once and keeps it out of logs and settings."
                    />
                  </h3>
                  <StepBadge state={recoverStep2State} />
                </div>
              </div>

              {!isRecoverStep1Done ? (
                <p className="backup-step-compact-note">Choose a backup in Step 1 first.</p>
              ) : !restoreRequiresKey ? (
                <div className="backup-inline-confirm" role="status">
                  <CheckCircle2 size={16} aria-hidden="true" />
                  <span>No recovery key needed for this unencrypted local backup.</span>
                </div>
              ) : (
                <div className="backup-step-body">
                  <p className="backup-step-guidance">
                    Enter the recovery key or original recovery phrase for this backup once to
                    unlock and verify your files.
                  </p>
                  <div className="backup-field-row">
                    <label style={{ flex: 1, minWidth: '240px' }}>
                      <span className="backup-field-label-inline">
                        <KeyRound size={14} aria-hidden="true" /> Recovery key or phrase
                      </span>
                      <div className="backup-password-wrap">
                        <input
                          ref={restoreSecretInputRef}
                          type={showRestoreKey ? 'text' : 'password'}
                          autoComplete="new-password"
                          data-testid="restore-recovery-secret-input"
                          value={restoreRecoverySecret}
                          onChange={(e) => {
                            setRestoreRecoverySecret(e.target.value)
                            if (restoreKeyError) setRestoreKeyError(null)
                          }}
                          placeholder="Enter your recovery key or phrase"
                          style={{ width: '100%' }}
                        />
                        <button
                          type="button"
                          className="btn btn-secondary backup-show-key-btn"
                          aria-label={showRestoreKey ? 'Hide recovery key' : 'Show recovery key'}
                          onClick={() => setShowRestoreKey((prev) => !prev)}
                        >
                          {showRestoreKey ? (
                            <EyeOff size={14} aria-hidden="true" />
                          ) : (
                            <Eye size={14} aria-hidden="true" />
                          )}
                        </button>
                      </div>
                    </label>
                  </div>

                  {restoreKeyError && (
                    <div className="backup-callout backup-callout-error" role="alert">
                      <XCircle size={16} aria-hidden="true" />
                      <span>{restoreKeyError}</span>
                    </div>
                  )}
                </div>
              )}
            </article>

            {/* Step 3: Recover & open recovered library */}
            <article className="backup-step-card" aria-labelledby="recover-step-3-title">
              <div className="backup-step-header">
                <div className="backup-step-title-group">
                  <span
                    className={`backup-step-badge${
                      recoverStep3State === 'done' ? ' backup-step-badge-done' : ''
                    }`}
                  >
                    {recoverStep3State === 'done' ? (
                      <CheckCircle2 size={14} aria-hidden="true" />
                    ) : (
                      '3'
                    )}
                  </span>
                  <h3 id="recover-step-3-title">
                    Recover &amp; open recovered library{' '}
                    <HelpPill
                      term="Open recovered library"
                      explanation="Launches a separate Personal Vault window pointing directly to your restored profile and vault so you can browse your recovered photos and documents without replacing your current library."
                    />
                  </h3>
                  <StepBadge state={recoverStep3State} />
                </div>
              </div>

              {!isRecoverStep1Done &&
              !useCustomRestoreSource &&
              completeRestoreChoices.length === 0 ? (
                <p className="backup-step-compact-note">
                  Complete Steps 1 and 2 to recover your library into a separate window.
                </p>
              ) : (
                <div className="backup-step-body">
                  <p className="backup-step-guidance">
                    Personal Vault will save your recovered library in its own separate app-managed
                    folder and open it in a new window.
                  </p>

                  <div>
                    <button
                      type="button"
                      className="backup-link-btn"
                      aria-expanded={useCustomRestorePath}
                      onClick={() => setUseCustomRestorePath((prev) => !prev)}
                    >
                      {useCustomRestorePath
                        ? 'Use automatic restore location'
                        : 'Advanced: Choose a custom restore location'}
                    </button>
                  </div>

                  {useCustomRestorePath && (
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
                  )}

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

                  <div className="backup-action-cluster">
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={
                        isBusy ||
                        !isRestoreSourceSynced ||
                        !selectedRestoreSnapshotId ||
                        (restoreRequiresKey && !restoreRecoverySecret.trim()) ||
                        (useCustomRestorePath && !restoreLocationDir.trim())
                      }
                      onClick={() => void handleRestoreFiles()}
                    >
                      {isBusy ? (
                        <>
                          <Loader2 size={14} className="spin-icon" aria-hidden="true" /> Recovering
                          library…
                        </>
                      ) : (
                        <>
                          <RotateCcw size={14} aria-hidden="true" /> Recover my library
                        </>
                      )}
                    </button>
                  </div>

                  {restoreRequiresKey && !restoreRecoverySecret.trim() && (
                    <div className="backup-inline-hint">
                      Enter your recovery key in Step 2 above to recover this backup.
                    </div>
                  )}

                  {restoreError && (
                    <div className="backup-callout backup-callout-error" role="alert">
                      <XCircle size={16} aria-hidden="true" />
                      <div className="backup-callout-content">
                        <span>{restoreError}</span>
                        <button
                          type="button"
                          className="btn btn-secondary"
                          disabled={isBusy}
                          onClick={() => void handleRestoreFiles()}
                        >
                          Retry
                        </button>
                      </div>
                    </div>
                  )}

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

                      <div className="backup-action-cluster">
                        <button
                          ref={openRecoveredBtnRef}
                          type="button"
                          className="btn btn-primary"
                          disabled={isBusy}
                          onClick={() => void handleOpenRecoveredLibrary()}
                        >
                          <ExternalLink size={14} aria-hidden="true" /> Open recovered library
                        </button>
                      </div>

                      {openLibraryConfirm && (
                        <div className="backup-inline-confirm" role="status">
                          <CheckCircle2 size={15} aria-hidden="true" />
                          <span>{openLibraryConfirm}</span>
                        </div>
                      )}

                      {openLibraryError && (
                        <div className="backup-callout backup-callout-error" role="alert">
                          <XCircle size={16} aria-hidden="true" />
                          <div className="backup-callout-content">
                            <span>{openLibraryError}</span>
                            <button
                              type="button"
                              className="btn btn-secondary"
                              onClick={() => void handleOpenRecoveredLibrary()}
                            >
                              Retry
                            </button>
                          </div>
                        </div>
                      )}

                      <div>
                        <button
                          type="button"
                          className="btn btn-secondary"
                          aria-expanded={showRestoreDetails}
                          onClick={() => setShowRestoreDetails((prev) => !prev)}
                        >
                          {showRestoreDetails ? (
                            <ChevronDown size={14} aria-hidden="true" />
                          ) : (
                            <ChevronRight size={14} aria-hidden="true" />
                          )}
                          Details
                        </button>
                        {showRestoreDetails && (
                          <div className="backup-details-drawer" style={{ marginTop: '8px' }}>
                            <div>
                              <span>Restored profile: </span>
                              <code>{restoreResult.restoredProfilePath}</code>
                            </div>
                            {restoreResult.restoredVaultPath && (
                              <div>
                                <span>Restored vault: </span>
                                <code>{restoreResult.restoredVaultPath}</code>
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </article>

            {/* Collapsible More recovery options (surviving vault catalog rebuild) */}
            <article className="backup-card" data-testid="recover-from-vault-section">
              <div className="backup-card-header">
                <div>
                  <h3>More recovery options</h3>
                  <p className="backup-card-subtitle">
                    Rebuild a catalog directly from a surviving vault folder if you do not have a
                    backup snapshot.
                  </p>
                </div>
                <button
                  type="button"
                  className="btn btn-secondary"
                  aria-expanded={showMoreRecoveryOptions}
                  onClick={() => setShowMoreRecoveryOptions((prev) => !prev)}
                >
                  {showMoreRecoveryOptions ? (
                    <ChevronDown size={14} aria-hidden="true" />
                  ) : (
                    <ChevronRight size={14} aria-hidden="true" />
                  )}
                  Recover from an existing vault
                </button>
              </div>

              {showMoreRecoveryOptions && (
                <div className="backup-restore-body">
                  <div className="backup-callout backup-callout-warning" role="note">
                    <AlertTriangle size={16} aria-hidden="true" />
                    <span>
                      <strong>Scope note:</strong> Recovering from an existing vault rebuilds
                      imported vault files and provenance only. Ratings, tags, and collections
                      require a full backup snapshot above.
                    </span>
                  </div>

                  <div className="backup-form-field">
                    <label htmlFor="recover-vault-dir-input">Surviving vault folder</label>
                    <div className="backup-field-row">
                      <input
                        id="recover-vault-dir-input"
                        data-testid="recover-vault-dir-input"
                        type="text"
                        placeholder="E:\PersonalVault"
                        value={recoverVaultDir}
                        onChange={(e) => setRecoverVaultDir(e.target.value)}
                        style={{ flex: 1, minWidth: '220px' }}
                      />
                      <button
                        type="button"
                        className="btn btn-secondary"
                        onClick={() =>
                          void handleBrowseFolder(
                            'Select Surviving Vault Folder',
                            setRecoverVaultDir
                          )
                        }
                      >
                        <FolderOpen size={14} aria-hidden="true" /> Browse…
                      </button>
                    </div>
                  </div>

                  <div className="backup-form-field">
                    <label htmlFor="recover-target-profile-input">New empty profile folder</label>
                    <div className="backup-field-row">
                      <input
                        id="recover-target-profile-input"
                        data-testid="recover-profile-dir-input"
                        type="text"
                        placeholder="D:\RecoveredProfile"
                        value={recoverTargetProfileDir}
                        onChange={(e) => setRecoverTargetProfileDir(e.target.value)}
                        style={{ flex: 1, minWidth: '220px' }}
                      />
                      <button
                        type="button"
                        className="btn btn-secondary"
                        onClick={() =>
                          void handleBrowseFolder(
                            'Select Empty Profile Folder for Recovery',
                            setRecoverTargetProfileDir
                          )
                        }
                      >
                        <FolderOpen size={14} aria-hidden="true" /> Browse…
                      </button>
                    </div>
                  </div>

                  <div className="backup-action-cluster">
                    <button
                      type="button"
                      className="btn btn-primary"
                      data-testid="recover-catalog-submit-btn"
                      disabled={
                        isBusy || !recoverVaultDir.trim() || !recoverTargetProfileDir.trim()
                      }
                      onClick={() => void handleRecoverFromVault()}
                    >
                      <RotateCcw size={14} aria-hidden="true" /> Recover catalog from vault
                    </button>
                  </div>

                  {recoverError && (
                    <div className="backup-callout backup-callout-error" role="alert">
                      <XCircle size={16} aria-hidden="true" />
                      <span>{recoverError}</span>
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
                          Recovered {recoverResult.recoveredVaultCopies} vault{' '}
                          {recoverResult.recoveredVaultCopies === 1 ? 'file' : 'files'} for{' '}
                          <strong>{recoverResult.vaultName}</strong>
                        </span>
                      </div>
                      <button
                        type="button"
                        className="btn btn-primary"
                        onClick={() =>
                          void window.api?.openRecoveredLibrary?.({
                            restoredProfilePath: recoverResult.targetProfileDir
                          })
                        }
                      >
                        <ExternalLink size={14} aria-hidden="true" /> Open recovered library
                      </button>
                    </div>
                  )}
                </div>
              )}
            </article>
          </div>
        )}
      </section>
    </div>
  )
}
