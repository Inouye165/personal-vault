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
  Pause,
  Play,
  Printer,
  RefreshCw,
  RotateCcw,
  Save,
  Settings,
  ShieldCheck,
  XCircle
} from 'lucide-react'
import type {
  BackupDestinationRecordDto,
  BackupGoogleDriveAuthStatusDto,
  BackupGoogleDriveFolderDto,
  BackupInspectCopyFolderResponse,
  BackupJobRecordDto,
  BackupJobStatusDto,
  BackupRecoverCatalogResponse,
  BackupRecoveryKeySaveWarning,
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

type RepoLoadState = 'idle' | 'loading' | 'loaded' | 'error'
type StepVisualState = 'done' | 'action_needed' | 'ready' | 'upcoming'

const SELECTED_BACKUP_DEST_STORAGE_KEY = 'pv.backup.selectedDestinationId'
const INCLUDED_BACKUP_DESTS_STORAGE_KEY = 'pv.backup.includedDestinationIds'
const KEY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'

interface StoredBackupDestinationSelection {
  readonly id: string
  readonly selectedAtMs: number
}

interface VerifiedSnapshotInfo {
  readonly verifiedAtMs: number
  readonly result: BackupVerifyRecoveryPointResponse
}

interface VerificationFailureInfo {
  readonly snapshotId: string
  readonly message: string
}

interface BatchDestinationOutcome {
  readonly destinationId: string
  readonly destinationName: string
  readonly kind: BackupDestinationRecordDto['kind']
  readonly status: 'running' | 'checking' | 'verified' | 'paused' | 'failed'
  readonly snapshotId?: string
  readonly verifiedAtMs?: number
  readonly verifiedFileCount?: number
  readonly isCatalogOnly?: boolean
  readonly message?: string
  readonly errorCode?: string | null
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

function readStoredIncludedDestinations(): string[] | null {
  try {
    const raw = window.localStorage.getItem(INCLUDED_BACKUP_DESTS_STORAGE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as unknown
    if (Array.isArray(parsed) && parsed.every((x) => typeof x === 'string')) {
      return parsed
    }
    return null
  } catch {
    return null
  }
}

function writeStoredIncludedDestinations(ids: readonly string[]): void {
  try {
    window.localStorage.setItem(INCLUDED_BACKUP_DESTS_STORAGE_KEY, JSON.stringify(ids))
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

function formatSizeMbGb(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined) return '—'
  if (bytes === 0) return '0 MB'
  if (bytes >= 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
  }
  const mb = Math.max(0.1, bytes / (1024 * 1024))
  return `${mb.toFixed(1)} MB`
}

function formatTimestamp(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return '—'
  return new Date(ms).toLocaleString()
}

function getShortFileLocation(filePath: string): string {
  const normalized = filePath.replace(/\//g, '\\')
  const parts = normalized.split('\\').filter(Boolean)
  if (parts.length <= 3) return filePath
  return `...\\${parts.slice(-2).join('\\')}`
}

function getDestinationLocationLabel(dest: BackupDestinationRecordDto): string {
  if (dest.kind === 'google_drive') {
    return dest.name === 'Personal Vault Backup'
      ? 'Google Drive — Personal Vault Backup'
      : `Google Drive (${dest.name})`
  }
  return dest.targetPath ?? '—'
}

function getDestinationEncryptionLabel(dest: BackupDestinationRecordDto): string {
  if (dest.encryptionMode === 'aes-256-gcm-v1') {
    return 'Encrypted with your recovery key'
  }
  return 'Not encrypted (saved directly in this folder)'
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

function isGoogleDriveFeatureAvailable(auth: BackupGoogleDriveAuthStatusDto | null): boolean {
  if (!auth) return false
  if (auth.isFeatureEnabled === false) return false
  if (auth.isConfigured === false) return false
  return (
    auth.isFeatureEnabled === true ||
    auth.isConfigured === true ||
    auth.status === 'connected' ||
    auth.status === 'expired'
  )
}

function getMediaNoun(
  summary: BackupSummaryDto | null,
  count: number
): 'photo' | 'photos' | 'video' | 'videos' | 'document' | 'documents' | 'item' | 'items' {
  if (!summary || summary.photoCount === undefined) {
    return count === 1 ? 'photo' : 'photos'
  }
  const p = summary.photoCount ?? 0
  const v = summary.videoCount ?? 0
  const d = summary.documentCount ?? 0
  const nonZeroTypes = (p > 0 ? 1 : 0) + (v > 0 ? 1 : 0) + (d > 0 ? 1 : 0)
  if (nonZeroTypes > 1) return count === 1 ? 'item' : 'items'
  if (v > 0) return count === 1 ? 'video' : 'videos'
  if (d > 0) return count === 1 ? 'document' : 'documents'
  return count === 1 ? 'photo' : 'photos'
}

function formatTypedCountList(photos: number, videos: number, documents: number): string {
  const parts: string[] = []
  if (photos > 0) parts.push(`${photos} ${photos === 1 ? 'photo' : 'photos'}`)
  if (videos > 0) parts.push(`${videos} ${videos === 1 ? 'video' : 'videos'}`)
  if (documents > 0) parts.push(`${documents} ${documents === 1 ? 'document' : 'documents'}`)
  if (parts.length === 0) return '0 items'
  if (parts.length === 1) return parts[0]!
  if (parts.length === 2) return `${parts[0]} and ${parts[1]}`
  return `${parts[0]}, ${parts[1]}, and ${parts[2]}`
}

function isWrongRecoveryKeyErrorMessage(msg: string | null | undefined): boolean {
  if (!msg) return false
  return /wrong_recovery_secret|did not match|does not match|wrong.*recovery|recovery secret|recovery key|passphrase|unable to authenticate|auth tag|decryption failed/i.test(
    msg
  )
}

function suggestUniqueDriveFolderName(
  destinations: readonly BackupDestinationRecordDto[],
  folders: readonly BackupGoogleDriveFolderDto[]
): string {
  const usedNames = new Set([
    ...destinations.map((d) => d.name.trim().toLowerCase()),
    ...folders.map((f) => f.name.trim().toLowerCase())
  ])
  for (let i = 2; i < 100; i++) {
    const candidate = `Personal Vault Backup ${i}`
    if (!usedNames.has(candidate.toLowerCase())) {
      return candidate
    }
  }
  return `Personal Vault Backup ${new Date().toISOString().slice(0, 10)}`
}

function formatRecoveredSummaryHeadline(res: BackupRestoreResponse): string {
  const hasTypedCounts =
    res.recoveredPhotoCount !== undefined ||
    res.recoveredVideoCount !== undefined ||
    res.recoveredDocumentCount !== undefined
  if (!hasTypedCounts) {
    return `Restore complete — ${res.verifiedFileCount} files restored`
  }
  const photos = res.recoveredPhotoCount ?? 0
  const videos = res.recoveredVideoCount ?? 0
  const docs = res.recoveredDocumentCount ?? 0
  const totalTyped = photos + videos + docs
  if (totalTyped === 0) {
    return `Recovered library information (${res.verifiedFileCount} files restored)`
  }
  return `Recovered ${formatTypedCountList(photos, videos, docs)}`
}

type SnapshotVaultState = 'has_vault' | 'metadata_only' | 'unknown'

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
    return 'metadata_only'
  }
  return 'unknown'
}

function formatSavedCopyCount(
  count: number | null | undefined,
  options?: { readonly isLockedEncrypted?: boolean; readonly hasVaultName?: boolean }
): string {
  if (count === null || count === undefined) {
    return options?.isLockedEncrypted
      ? 'Enter your recovery key to see what’s inside.'
      : 'Details will load when this backup location is connected.'
  }
  if (count === 0) {
    return options?.hasVaultName ? '0 backed-up files' : 'Library information only (0 photo copies)'
  }
  return `${count} backed-up ${count === 1 ? 'copy' : 'copies'}`
}

function joinChildPath(parentDir: string, childName: string): string {
  const trimmed = parentDir.trim().replace(/[\\/]+$/, '')
  if (!trimmed) return ''
  const sep = trimmed.includes('\\') || /^[a-zA-Z]:/.test(trimmed) ? '\\' : '/'
  return `${trimmed}${sep}${childName}`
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

function getPlainJobHeadline(job: BackupJobRecordDto): string {
  if (job.status === 'paused' && job.errorCode === 'wrong_recovery_secret') {
    return 'Backup paused — recovery key did not match'
  }
  if (job.status === 'paused' && job.errorCode === 'recovery_secret_required') {
    return 'Backup paused — recovery key needed'
  }
  if (job.status === 'paused' && isRateLimitedJobOrError(job.errorCode, job.errorMessage)) {
    return 'Backup paused — Google Drive is busy'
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
      return 'Saving backup…'
    case 'paused':
      return 'Backup paused'
    case 'interrupted':
      return 'Backup interrupted'
    case 'completed':
      return 'Backup saved'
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
      return 'Paused while on a metered internet connection.'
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
  return <span className="backup-step-status backup-step-status-upcoming">Waiting</span>
}

function getRecoveryKeySaveWarningMessage(warning: BackupRecoveryKeySaveWarning): string {
  if (warning === 'temporary_location') {
    return 'This key was saved in a temporary folder that could be cleared later. Move it somewhere permanent.'
  }
  if (warning === 'scanned_folder') {
    return 'This key was saved inside a folder that is included in your photo library. Store a copy outside your library.'
  }
  return 'This key is stored on the same computer as your library. Also keep a copy somewhere else, like a password manager or printed paper.'
}

export function BackupRestorePanel({ initialMode = 'backup' }: BackupRestorePanelProps = {}) {
  const [activeMode, setActiveMode] = useState<BackupPanelMode>(initialMode)

  // Local folder setup + Advanced settings
  const [showLocalSetupForm, setShowLocalSetupForm] = useState<boolean>(false)
  const [showBackupSettings, setShowBackupSettings] = useState<boolean>(false)
  const [showDestinationSpeedAdvanced, setShowDestinationSpeedAdvanced] = useState<boolean>(false)
  const [storageMode, setStorageMode] = useState<'local' | 'google_drive'>('local')
  const [destName, setDestName] = useState<string>('USB drive or folder')
  const [destPath, setDestPath] = useState<string>('')
  const [localRateCapMB, setLocalRateCapMB] = useState<string>('')
  const [driveRateCapMB, setDriveRateCapMB] = useState<string>('')
  const [driveDailyBudgetMB, setDriveDailyBudgetMB] = useState<string>('1024')

  // Google Drive account & folder state
  const [gdriveAuth, setGdriveAuth] = useState<BackupGoogleDriveAuthStatusDto | null>(null)
  const [gdriveFolders, setGdriveFolders] = useState<readonly BackupGoogleDriveFolderDto[]>([])
  const [selectedDriveFolderId, setSelectedDriveFolderId] = useState<string>('')
  const [newDriveFolderName, setNewDriveFolderName] = useState<string>('')
  const [isLoadingDriveFolders, setIsLoadingDriveFolders] = useState<boolean>(false)
  const [driveError, setDriveError] = useState<string | null>(null)
  const [driveReconnectedReady, setDriveReconnectedReady] = useState<boolean>(false)
  const [settingsError, setSettingsError] = useState<string | null>(null)
  const [settingsConfirm, setSettingsConfirm] = useState<string | null>(null)

  // Recovery key state (strictly transient in memory)
  const [generatedRecoveryKey, setGeneratedRecoveryKey] = useState<string>(() =>
    generateReadableRecoveryKey()
  )
  const [useOwnKeyPhrase, setUseOwnKeyPhrase] = useState<boolean>(false)
  const [showKeyAdvanced, setShowKeyAdvanced] = useState<boolean>(false)
  const [backupRecoverySecret, setBackupRecoverySecret] = useState<string>('')
  const [showEnteredBackupKey, setShowEnteredBackupKey] = useState<boolean>(false)
  const [hasExportedGeneratedKey, setHasExportedGeneratedKey] = useState<boolean>(false)
  const [keySavedFilePath, setKeySavedFilePath] = useState<string | null>(null)
  const [keySaveWarnings, setKeySaveWarnings] = useState<readonly BackupRecoveryKeySaveWarning[]>(
    []
  )
  const [keyPrintRequested, setKeyPrintRequested] = useState<boolean>(false)
  const [keyConfirmedSaved, setKeyConfirmedSaved] = useState<boolean>(false)
  const [keyCopied, setKeyCopied] = useState<boolean>(false)
  const [keyStepError, setKeyStepError] = useState<string | null>(null)
  const [keyFailedForBackup, setKeyFailedForBackup] = useState<boolean>(false)
  const [showFileError, setShowFileError] = useState<string | null>(null)
  const [showAddAnotherDest, setShowAddAnotherDest] = useState<boolean>(false)
  const [showStartNewFolderForm, setShowStartNewFolderForm] = useState<boolean>(false)
  const [newSeparateFolderName, setNewSeparateFolderName] = useState<string>('')
  const [isCreatingSeparateFolder, setIsCreatingSeparateFolder] = useState<boolean>(false)
  const [separateFolderError, setSeparateFolderError] = useState<string | null>(null)
  const [showCopyFolderDetails, setShowCopyFolderDetails] = useState<boolean>(false)

  // Restore recovery key state (asked once)
  const [restoreRecoverySecret, setRestoreRecoverySecret] = useState<string>('')
  const [showRestoreKey, setShowRestoreKey] = useState<boolean>(false)
  const [restoreKeyError, setRestoreKeyError] = useState<string | null>(null)
  const [isRecovering, setIsRecovering] = useState<boolean>(false)

  // Destinations, multi-destination selection, summary, jobs
  const [destinations, setDestinations] = useState<readonly BackupDestinationRecordDto[]>([])
  const [selectedDestId, setSelectedDestId] = useState<string>('')
  const [includedDestIds, setIncludedDestIds] = useState<readonly string[]>([])
  const [backupSummary, setBackupSummary] = useState<BackupSummaryDto | null>(null)
  const [activeVault, setActiveVault] = useState<VaultRecord | null>(null)
  const [jobs, setJobs] = useState<readonly BackupJobRecordDto[]>([])
  const [activeJob, setActiveJob] = useState<BackupJobRecordDto | null>(null)
  const [requestedJob, setRequestedJob] = useState<BackupJobRecordDto | null>(null)
  const [batchOutcomes, setBatchOutcomes] = useState<Record<string, BatchDestinationOutcome>>({})
  const [isBatchRunning, setIsBatchRunning] = useState<boolean>(false)
  const refreshVersion = useRef(0)

  // First-time photo-copy folder flow & inline copying
  const [copyFolderInspection, setCopyFolderInspection] =
    useState<BackupInspectCopyFolderResponse | null>(null)
  const [copyFolderError, setCopyFolderError] = useState<string | null>(null)
  const [copyFolderCancelNote, setCopyFolderCancelNote] = useState<string | null>(null)
  const [importProgress, setImportProgress] = useState<VaultImportProgress | null>(null)
  const [isImportingCopies, setIsImportingCopies] = useState<boolean>(false)
  const [importOutcomeNote, setImportOutcomeNote] = useState<string | null>(null)
  const [importReadyNote, setImportReadyNote] = useState<string | null>(null)
  const [importError, setImportError] = useState<string | null>(null)
  const [allowMetadataOnlyBackup, setAllowMetadataOnlyBackup] = useState<boolean>(false)
  const [missingItemsPrompt, setMissingItemsPrompt] = useState<string | null>(null)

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

  // Advanced recovery from surviving photo-copy folder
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
  const lastInspectedDefaultEstimateRef = useRef<number>(-1)

  const pendingVerifyRef = useRef<{
    jobId: string | null
    snapshotId: string | null
    destinationId: string
    secret: string
  } | null>(null)
  const verifyInFlightSnapshotRef = useRef<string | null>(null)

  const pendingAutoBackupAfterImportRef = useRef<{
    secret: string
    destIds: readonly string[]
  } | null>(null)
  const importOutcomeWaiterRef = useRef<{
    resolve: (evt: VaultImportProgress) => void
  } | null>(null)

  const backupSecretInputRef = useRef<HTMLInputElement>(null)
  const destPathInputRef = useRef<HTMLInputElement>(null)
  const restoreSecretInputRef = useRef<HTMLInputElement>(null)
  const openRecoveredBtnRef = useRef<HTMLButtonElement>(null)
  const copyFolderBoxRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    return () => {
      pendingVerifyRef.current = null
      pendingAutoBackupAfterImportRef.current = null
    }
  }, [])

  const selectedDestination = useMemo(
    () => destinations.find((d) => d.id === selectedDestId) ?? null,
    [destinations, selectedDestId]
  )

  const includedDestinations = useMemo(() => {
    const picked = destinations.filter((d) => includedDestIds.includes(d.id))
    if (picked.length > 0) return picked
    return selectedDestination ? [selectedDestination] : []
  }, [destinations, includedDestIds, selectedDestination])

  const destinationsRef = useRef(destinations)
  const selectedDestIdRef = useRef(selectedDestId)
  const selectedDestinationRef = useRef(selectedDestination)
  const includedDestIdsRef = useRef(includedDestIds)
  const repoDirRef = useRef(repoDir)
  const useCustomRestoreSourceRef = useRef(useCustomRestoreSource)
  const backupSummaryRef = useRef<BackupSummaryDto | null>(null)

  useEffect(() => {
    destinationsRef.current = destinations
    selectedDestIdRef.current = selectedDestId
    selectedDestinationRef.current = selectedDestination
    includedDestIdsRef.current = includedDestIds
    repoDirRef.current = repoDir
    useCustomRestoreSourceRef.current = useCustomRestoreSource
    backupSummaryRef.current = backupSummary
  }, [
    destinations,
    selectedDestId,
    selectedDestination,
    includedDestIds,
    repoDir,
    useCustomRestoreSource,
    backupSummary
  ])

  const currentTargetKey = getDestinationTargetKey(selectedDestination, repoDir)
  const driveAvailable = isGoogleDriveFeatureAvailable(gdriveAuth)

  const isNewEncryptedSetup = Boolean(
    includedDestinations.some(
      (d) => d.encryptionMode === 'aes-256-gcm-v1' && d.repositoryId === null
    ) && recoveryPoints.length === 0
  )

  const clearDestinationScopedSecrets = useCallback(() => {
    pendingVerifyRef.current = null
    setBackupRecoverySecret('')
    setGeneratedRecoveryKey(generateReadableRecoveryKey())
    setHasExportedGeneratedKey(false)
    setKeySavedFilePath(null)
    setKeySaveWarnings([])
    setKeyPrintRequested(false)
    setKeyConfirmedSaved(false)
    setKeyCopied(false)
    setKeyStepError(null)
    setKeyFailedForBackup(false)
    setShowFileError(null)
    setVerificationFailure(null)
  }, [])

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
          lastAutoLoadedTargetRef.current = targetKey
          setRepoLoadState('loading')
          setRepoLoadError(null)
        }
        if (restoreSeq !== null) {
          setRestoreRecoveryPoints([])
          setRestoreLoadedRepoDir('')
          setSelectedRestoreSnapshotId('')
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
          const msg = err instanceof Error ? err.message : 'Backup location cannot be read'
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
        const safeDests = Array.isArray(destList) ? destList : []
        setDestinations(safeDests)
        setJobs(jobPage?.items ?? [])
        setActiveJob(currentActive ?? null)
        backupSummaryRef.current = summary ?? null
        setBackupSummary(summary ?? null)
        setActiveVault(vaultRes?.vault ?? null)
        if (authStatus) {
          setGdriveAuth(authStatus)
        }

        // Initialize included destinations cleanly without dropping newly added destinations
        if (safeDests.length > 0) {
          const validIds = new Set(safeDests.map((d) => d.id))
          const currentIncluded = includedDestIdsRef.current.filter((id) => validIds.has(id))
          if (currentIncluded.length === 0) {
            const stored = readStoredIncludedDestinations()?.filter((id) => validIds.has(id)) ?? []
            const initialIncluded = stored.length > 0 ? stored : safeDests.map((d) => d.id)
            includedDestIdsRef.current = initialIncluded
            setIncludedDestIds(initialIncluded)
          } else if (currentIncluded.length !== includedDestIdsRef.current.length) {
            includedDestIdsRef.current = currentIncluded
            setIncludedDestIds(currentIncluded)
          }
        }

        const currentSelectedId = selectedDestIdRef.current
        const currentRepo = repoDirRef.current
        let nextRepo = currentRepo
        let activeDest: BackupDestinationRecordDto | null =
          safeDests.find((d) => d.id === currentSelectedId) ?? null
        let activeDestId = currentSelectedId
        if (safeDests.length > 0 && !currentSelectedId) {
          const saved = readStoredDestinationSelection()
          const savedMatch = saved ? (safeDests.find((d) => d.id === saved.id) ?? null) : null
          const hasNewerDest = saved
            ? safeDests.some((d) => d.createdAtMs > saved.selectedAtMs)
            : false
          const chosen = savedMatch && !hasNewerDest ? savedMatch : safeDests[0]!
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
    ): Promise<BackupVerifyRecoveryPointResponse | null> => {
      const isDrive = dest?.kind === 'google_drive'
      const trimmedRepo = repoPath.trim()
      if (
        typeof window.api?.verifyRecoveryPoint !== 'function' ||
        (!isDrive && !trimmedRepo) ||
        (isDrive && !dest?.targetPath)
      ) {
        return null
      }
      if (verifyInFlightSnapshotRef.current === snapshotId) return null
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
        return res
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Verification check failed.'
        if (isWrongRecoveryKeyErrorMessage(msg)) {
          setKeyFailedForBackup(true)
          setKeyStepError(
            'That recovery key did not match this backup. Enter the matching key, or start a new backup in a new folder.'
          )
        }
        setVerifiedByKey((prev) => {
          if (!(key in prev)) return prev
          const next = { ...prev }
          delete next[key]
          return next
        })
        setVerificationFailure({ snapshotId, message: msg })
        return null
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
      if (job.status === 'paused' || job.status === 'failed' || job.status === 'cancelled') {
        setDriveReconnectedReady(false)
      }
      if (
        (job.status === 'paused' && job.errorCode === 'wrong_recovery_secret') ||
        (job.status === 'failed' && isWrongRecoveryKeyErrorMessage(job.errorMessage))
      ) {
        setKeyFailedForBackup(true)
        setKeyStepError(
          'That recovery key did not match this backup. Enter the matching recovery key, or start a new backup in a new folder.'
        )
      }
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
        setIsImportingCopies(false)
        if (importOutcomeWaiterRef.current) {
          const waiter = importOutcomeWaiterRef.current
          importOutcomeWaiterRef.current = null
          waiter.resolve(evt)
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

  // Compute Step 3 inclusion metrics cleanly from backupSummary
  const totalMediaCount = useMemo(() => {
    if (!backupSummary) return 0
    if (backupSummary.photoCount !== undefined) {
      return (
        (backupSummary.photoCount ?? 0) +
        (backupSummary.videoCount ?? 0) +
        (backupSummary.documentCount ?? 0)
      )
    }
    return backupSummary.catalogedFileCount
  }, [backupSummary])

  const totalUnimportedCount = useMemo(() => {
    if (!backupSummary) return 0
    return backupSummary.excludedScannedOnlyCount
  }, [backupSummary])

  const unavailableCount = backupSummary?.unavailableCount ?? 0
  const copyableMissingCount = Math.max(0, totalUnimportedCount - unavailableCount)
  const readyCopyCount = backupSummary?.vaultFileCount ?? 0
  const mediaNounAll = getMediaNoun(backupSummary, totalMediaCount || readyCopyCount)

  // Auto-inspect default copy folder when user has no copy folder yet and items need copies
  useEffect(() => {
    if (
      activeVault ||
      copyableMissingCount <= 0 ||
      typeof window.api?.inspectPhotoCopyFolder !== 'function'
    ) {
      return
    }
    const est = backupSummary?.estimatedTotalBytes ?? 0
    if (lastInspectedDefaultEstimateRef.current === est && copyFolderInspection) return
    lastInspectedDefaultEstimateRef.current = est
    let cancelled = false
    queueMicrotask(() => {
      void window.api
        .inspectPhotoCopyFolder({ estimatedBytes: est })
        .then((res) => {
          if (!cancelled) {
            setCopyFolderInspection(res)
          }
        })
        .catch(() => {
          // Best-effort preflight
        })
    })
    return () => {
      cancelled = true
    }
  }, [activeVault, copyableMissingCount, backupSummary?.estimatedTotalBytes, copyFolderInspection])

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
    setDriveReconnectedReady(false)
    setIsBusy(true)
    try {
      const status = await window.api.connectGoogleDrive()
      setGdriveAuth(status)
      if (status.status === 'connected') {
        const pausedDriveJob = jobs.find(
          (j) =>
            (j.status === 'paused' ||
              j.status === 'interrupted' ||
              j.status === 'queued_destination_unavailable') &&
            (destinationsRef.current.find((d) => d.id === j.destinationId)?.kind ===
              'google_drive' ||
              selectedDestinationRef.current?.kind === 'google_drive')
        )
        const pausedDriveDest = pausedDriveJob
          ? (destinationsRef.current.find((d) => d.id === pausedDriveJob.destinationId) ??
            (selectedDestinationRef.current?.kind === 'google_drive'
              ? selectedDestinationRef.current
              : null))
          : null

        if (
          pausedDriveJob &&
          pausedDriveDest?.targetPath &&
          typeof window.api?.verifyGoogleDriveDestinationAccess === 'function'
        ) {
          const accessCheck = await window.api.verifyGoogleDriveDestinationAccess({
            folderId: pausedDriveDest.targetPath
          })
          if (!accessCheck.accessible) {
            setDriveReconnectedReady(false)
            if (accessCheck.reasonCode === 'rate_limited') {
              setDriveError(getRateLimitUserMessage(accessCheck.message))
            } else {
              setDriveError(
                `You signed in to Google Drive, but this Google account can’t access the paused backup folder (‘${pausedDriveDest.name}’). Sign in with the Google account that owns that folder, or start a new backup in a new folder below.`
              )
            }
            await refreshState()
            return
          }
          setDriveReconnectedReady(true)
        } else {
          setDriveReconnectedReady(Boolean(pausedDriveJob))
        }

        if (typeof window.api?.prepareDefaultGoogleDriveDestination === 'function') {
          const prep = await window.api.prepareDefaultGoogleDriveDestination()
          setSelectedDestId(prep.destination.id)
          writeStoredDestinationSelection(prep.destination.id)
          const nextInc = Array.from(new Set([...includedDestIdsRef.current, prep.destination.id]))
          includedDestIdsRef.current = nextInc
          setIncludedDestIds(nextInc)
          writeStoredIncludedDestinations(nextInc)
          setRepoDir('')
          await refreshState()
          if (prep.destination.targetPath) {
            lastAutoLoadedTargetRef.current = `gdrive:${prep.destination.targetPath}`
            await loadRecoveryPointsForTarget({
              destinationKind: 'google_drive',
              driveFolderId: prep.destination.targetPath
            })
          }
        } else {
          await loadGoogleDriveFolders()
          await refreshState()
        }
      }
    } catch (err) {
      setDriveReconnectedReady(false)
      setDriveError(err instanceof Error ? err.message : 'Could not connect Google Drive.')
    } finally {
      setIsBusy(false)
    }
  }

  const handleStartNewSeparateDriveBackup = async (): Promise<void> => {
    if (
      typeof window.api?.createGoogleDriveFolder !== 'function' ||
      typeof window.api?.configureBackupDestination !== 'function'
    ) {
      return
    }
    const trimmed = newSeparateFolderName.trim()
    if (!trimmed) {
      setSeparateFolderError('Enter a name for the new Google Drive folder.')
      return
    }
    setSeparateFolderError(null)
    setKeyStepError(null)
    setBackupRunError(null)
    setIsCreatingSeparateFolder(true)
    try {
      const folder = await window.api.createGoogleDriveFolder({ name: trimmed })
      setGdriveFolders((prev) => [folder, ...prev.filter((f) => f.id !== folder.id)])
      const created = await window.api.configureBackupDestination({
        name: folder.name,
        kind: 'google_drive',
        targetPath: folder.id,
        encryptionMode: 'aes-256-gcm-v1'
      })
      setSelectedDestId(created.id)
      writeStoredDestinationSelection(created.id)
      const nextInc = [created.id]
      includedDestIdsRef.current = nextInc
      setIncludedDestIds(nextInc)
      writeStoredIncludedDestinations(nextInc)
      setRepoDir('')
      setRecoveryPoints([])
      setRepoLoadState('loaded')
      setRepoLoadError(null)
      lastAutoLoadedTargetRef.current = `gdrive:${folder.id}`
      clearDestinationScopedSecrets()
      setUseOwnKeyPhrase(false)
      setShowStartNewFolderForm(false)
      setNewSeparateFolderName('')
      await refreshState()
    } catch (err) {
      setSeparateFolderError(
        err instanceof Error ? err.message : 'Could not create the new Google Drive folder.'
      )
    } finally {
      setIsCreatingSeparateFolder(false)
    }
  }

  const handleDisconnectGoogleDrive = async (): Promise<void> => {
    if (typeof window.api?.disconnectGoogleDrive !== 'function') return
    setDriveError(null)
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
    setDriveError(null)
    setIsBusy(true)
    try {
      const folder = await window.api.createGoogleDriveFolder({ name: trimmed })
      setGdriveFolders((prev) => [folder, ...prev.filter((f) => f.id !== folder.id)])
      setSelectedDriveFolderId(folder.id)
      setNewDriveFolderName('')
      setDestName(folder.name)
    } catch (err) {
      setSettingsError(err instanceof Error ? err.message : 'Could not create Google Drive folder.')
    } finally {
      setIsBusy(false)
    }
  }

  const handleSelectPrimaryDestination = (dest: BackupDestinationRecordDto): void => {
    setSelectedDestId(dest.id)
    writeStoredDestinationSelection(dest.id)
    setBackupRunError(null)
    setVerificationFailure(null)
    setDriveReconnectedReady(false)
    if (!useCustomRestoreSource) {
      setRestoreRecoveryPoints([])
      setRestoreLoadedRepoDir('')
      setSelectedRestoreSnapshotId('')
    }
    if (dest.kind === 'google_drive') {
      setRepoDir('')
    } else if (dest.targetPath) {
      setRepoDir(dest.targetPath)
      if (!useCustomRestoreSource) {
        setRestoreRepoDir(dest.targetPath)
      }
    }
  }

  const handleToggleIncludedDestination = (destId: string): void => {
    const dest = destinationsRef.current.find((d) => d.id === destId)
    const currentlyIncluded = includedDestIdsRef.current.includes(destId)
    setIncludedDestIds((prev) => {
      const next = prev.includes(destId) ? prev.filter((id) => id !== destId) : [...prev, destId]
      includedDestIdsRef.current = next
      writeStoredIncludedDestinations(next)
      return next
    })
    if (!currentlyIncluded && dest) {
      handleSelectPrimaryDestination(dest)
    }
  }

  const handleSaveDestination = async (): Promise<void> => {
    if (typeof window.api?.configureBackupDestination !== 'function') return
    setSettingsError(null)
    setSettingsConfirm(null)
    const trimmedName = destName.trim()
    if (!trimmedName) {
      setSettingsError('Enter a name for this backup location.')
      return
    }
    setIsBusy(true)
    try {
      if (storageMode === 'google_drive') {
        if (!selectedDriveFolderId.trim()) {
          setSettingsError('Choose or create a Google Drive folder.')
          setIsBusy(false)
          return
        }
        let maxBytesPerSecond: number | null = null
        if (driveRateCapMB.trim()) {
          const mb = Number(driveRateCapMB)
          if (!Number.isFinite(mb) || mb <= 0) {
            setSettingsError('Upload speed limit must be a positive number in MB/s.')
            setIsBusy(false)
            return
          }
          maxBytesPerSecond = Math.round(mb * 1024 * 1024)
        }
        const dailyMb = Number(driveDailyBudgetMB)
        const dailyBudgetBytes =
          Number.isFinite(dailyMb) && dailyMb >= 16 ? Math.round(dailyMb * 1024 * 1024) : null
        const created = await window.api.configureBackupDestination({
          name: trimmedName,
          kind: 'google_drive',
          targetPath: selectedDriveFolderId.trim(),
          maxBytesPerSecond,
          dailyBudgetBytes,
          encryptionMode: 'aes-256-gcm-v1'
        })
        setSelectedDestId(created.id)
        writeStoredDestinationSelection(created.id)
        const nextInc = Array.from(new Set([...includedDestIdsRef.current, created.id]))
        includedDestIdsRef.current = nextInc
        setIncludedDestIds(nextInc)
        writeStoredIncludedDestinations(nextInc)
        setRepoDir('')
        clearDestinationScopedSecrets()
        setSettingsConfirm('Google Drive backup location saved.')
        setShowLocalSetupForm(false)
        setShowBackupSettings(false)
        await refreshState()
        if (created.targetPath) {
          await loadRecoveryPointsForTarget({
            destinationKind: 'google_drive',
            driveFolderId: created.targetPath
          })
        }
      } else {
        const trimmedTarget = destPath.trim()
        if (!trimmedTarget) {
          setSettingsError('Choose a USB drive or folder before saving.')
          setIsBusy(false)
          return
        }
        let maxBytesPerSecond: number | null = null
        if (localRateCapMB.trim()) {
          const mb = Number(localRateCapMB)
          if (!Number.isFinite(mb) || mb <= 0) {
            setSettingsError('Speed limit must be a positive number in MB/s.')
            setIsBusy(false)
            return
          }
          maxBytesPerSecond = Math.round(mb * 1024 * 1024)
        }
        const created = await window.api.configureBackupDestination({
          name: trimmedName,
          kind: 'local_fs',
          targetPath: trimmedTarget,
          maxBytesPerSecond,
          encryptionMode: 'none'
        })
        setSelectedDestId(created.id)
        writeStoredDestinationSelection(created.id)
        const nextInc = Array.from(new Set([...includedDestIdsRef.current, created.id]))
        includedDestIdsRef.current = nextInc
        setIncludedDestIds(nextInc)
        writeStoredIncludedDestinations(nextInc)
        setRepoDir(trimmedTarget)
        if (!useCustomRestoreSource) {
          setRestoreRepoDir(trimmedTarget)
        }
        clearDestinationScopedSecrets()
        setSettingsConfirm(`Saved ${created.name}.`)
        setShowLocalSetupForm(false)
        setShowBackupSettings(false)
        await refreshState()
        await loadRecoveryPointsForDir(trimmedTarget)
      }
    } catch (err) {
      setSettingsError(err instanceof Error ? err.message : 'Could not save backup location.')
    } finally {
      setIsBusy(false)
    }
  }

  const activeRecoveryKeyForBackup = useMemo(() => {
    if (isNewEncryptedSetup && !useOwnKeyPhrase) {
      return keyConfirmedSaved ? generatedRecoveryKey : ''
    }
    return backupRecoverySecret
  }, [
    isNewEncryptedSetup,
    useOwnKeyPhrase,
    keyConfirmedSaved,
    generatedRecoveryKey,
    backupRecoverySecret
  ])

  const handleSaveRecoveryKeyToFile = async (): Promise<void> => {
    if (typeof window.api?.saveRecoveryKeyFile !== 'function') return
    setKeyStepError(null)
    setShowFileError(null)
    try {
      const res = await window.api.saveRecoveryKeyFile({
        recoveryKey: generatedRecoveryKey,
        destinationName:
          includedDestinations.find((d) => d.encryptionMode === 'aes-256-gcm-v1')?.name ??
          'Google Drive Backup'
      })
      if (!res.canceled && res.filePath) {
        setKeySavedFilePath(res.filePath)
        setKeySaveWarnings(res.warnings ?? [])
        setHasExportedGeneratedKey(true)
      }
    } catch (err) {
      setKeyStepError(err instanceof Error ? err.message : 'Could not save recovery key file.')
    }
  }

  const handleShowSavedKeyFile = async (): Promise<void> => {
    if (!keySavedFilePath || typeof window.api?.showItemInFolder !== 'function') return
    setShowFileError(null)
    try {
      await window.api.showItemInFolder({ filePath: keySavedFilePath })
    } catch (err) {
      setShowFileError(err instanceof Error ? err.message : 'Could not open that folder.')
    }
  }

  const handlePrintRecoveryKey = (): void => {
    setKeyStepError(null)
    try {
      if (typeof window.print === 'function') {
        window.print()
        setKeyPrintRequested(true)
        setHasExportedGeneratedKey(true)
      } else {
        setKeyStepError('Printing is not available on this device.')
      }
    } catch (err) {
      setKeyStepError(err instanceof Error ? err.message : 'Could not send print request.')
    }
  }

  const handleCopyRecoveryKey = async (): Promise<void> => {
    setKeyStepError(null)
    try {
      if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
        throw new Error('Clipboard access is unavailable here.')
      }
      await navigator.clipboard.writeText(generatedRecoveryKey)
      setKeyCopied(true)
      setHasExportedGeneratedKey(true)
    } catch (err) {
      setKeyStepError(err instanceof Error ? err.message : 'Could not copy recovery key.')
    }
  }

  const runCopyToFolder = async (folderPath: string): Promise<boolean> => {
    if (typeof window.api?.startImport !== 'function') {
      throw new Error('Copying is not available in this window.')
    }
    setCopyFolderError(null)
    setCopyFolderCancelNote(null)
    setImportError(null)
    setImportOutcomeNote(null)
    setImportReadyNote(null)
    setMissingItemsPrompt(null)

    let targetVault = activeVault
    if (!targetVault) {
      if (
        typeof window.api?.inspectPhotoCopyFolder === 'function' &&
        copyFolderInspection?.targetFolderPath !== folderPath
      ) {
        const checked = await window.api.inspectPhotoCopyFolder({
          folderPath,
          estimatedBytes: backupSummary?.estimatedTotalBytes ?? 0
        })
        setCopyFolderInspection(checked)
        if (checked.blockingReason) {
          setCopyFolderError(checked.blockingReason)
          return false
        }
      } else if (copyFolderInspection?.blockingReason) {
        setCopyFolderError(copyFolderInspection.blockingReason)
        return false
      }

      if (
        typeof window.api?.initializeVault !== 'function' ||
        typeof window.api?.setActiveVault !== 'function'
      ) {
        throw new Error('Copy folder setup is not available in this window.')
      }
      try {
        const existing = await window.api.setActiveVault({ vaultPath: folderPath })
        targetVault = existing.vault
      } catch {
        await window.api.initializeVault({ vaultPath: folderPath, vaultName: 'Personal Vault' })
        const initialized = await window.api.setActiveVault({ vaultPath: folderPath })
        targetVault = initialized.vault
      }
      setActiveVault(targetVault)
    }

    if (!targetVault) {
      throw new Error('Could not set up the photo-copy folder.')
    }

    setIsImportingCopies(true)
    const outcomePromise = new Promise<VaultImportProgress>((resolveWaiter) => {
      importOutcomeWaiterRef.current = { resolve: resolveWaiter }
    })

    const res = await window.api.startImport({
      vaultId: targetVault.vaultId,
      selection: 'all_unimported'
    })
    const initialProgress: VaultImportProgress = {
      jobId: res.job.id,
      vaultId: res.job.vaultId,
      status: res.job.status,
      phase: 'copying',
      totalFiles: res.job.totalFiles,
      totalBytes: res.job.totalBytes,
      copiedFiles: res.job.copiedFiles,
      copiedBytes: res.job.copiedBytes,
      verifiedFiles: res.job.verifiedFiles,
      failedFiles: res.job.failedFiles,
      ...(res.job.errorMessage !== undefined ? { errorMessage: res.job.errorMessage } : {})
    }
    setImportProgress(initialProgress)

    const finalEvt =
      res.job.status === 'completed' ||
      res.job.status === 'failed' ||
      res.job.status === 'cancelled' ||
      res.job.status === 'interrupted'
        ? initialProgress
        : await outcomePromise

    setIsImportingCopies(false)
    importOutcomeWaiterRef.current = null
    await refreshState()

    const added = finalEvt.verifiedFiles
    const failed = finalEvt.failedFiles
    const skipped = Math.max(0, finalEvt.totalFiles - added - failed)

    if (finalEvt.status !== 'completed' || failed > 0) {
      const reason =
        finalEvt.errorMessage ??
        `${failed} ${getMediaNoun(backupSummary, failed)} failed while copying${skipped > 0 ? ` and ${skipped} skipped` : ''}.`
      setImportOutcomeNote(
        `Copied ${added}, skipped ${skipped}, failed ${failed}. No backup was started so your full backup is not silently partial.`
      )
      setImportError(reason)
      return false
    }

    const copiedNoun = getMediaNoun(backupSummary, added)
    const destLabel = includedDestinations.map((d) => d.name).join(' and ') || 'your backup'
    if (skipped > 0) {
      setImportOutcomeNote(
        `${added} ${copiedNoun} copied to ${targetVault.vaultPath} (${skipped} skipped).`
      )
      setImportReadyNote(
        `${added} ${copiedNoun} ready to back up · ${skipped} could not be included yet`
      )
      return false
    }

    setImportOutcomeNote(
      `${added} ${copiedNoun} copied to ${targetVault.vaultPath}. Next: back them up to ${destLabel}.`
    )
    setImportReadyNote(`${added} ${copiedNoun} ready to back up · 0 left behind`)
    return true
  }

  const executeBackupForDestinations = async (
    targets: readonly BackupDestinationRecordDto[],
    secret: string
  ): Promise<void> => {
    if (typeof window.api?.startBackup !== 'function' || targets.length === 0) return
    setBackupRunError(null)
    setKeyStepError(null)
    setVerificationFailure(null)
    setDriveReconnectedReady(false)
    setIsBusy(true)
    setIsBatchRunning(targets.length > 1)

    if (targets.length > 1) {
      const initialMap: Record<string, BatchDestinationOutcome> = {}
      for (const d of targets) {
        initialMap[d.id] = {
          destinationId: d.id,
          destinationName: d.name,
          kind: d.kind,
          status: 'running'
        }
      }
      setBatchOutcomes(initialMap)
    } else {
      setBatchOutcomes({})
    }

    const waitForTerminalJob = (jobId: string): Promise<BackupJobRecordDto> => {
      return new Promise((resolveJob) => {
        if (typeof window.api?.getBackupJob !== 'function') {
          resolveJob({
            id: jobId,
            destinationId: targets[0]!.id,
            snapshotId: '',
            repositoryId: null,
            status: 'completed',
            pauseReason: null,
            stagingDir: null,
            verificationScope: null,
            totalObjectCount: 0,
            completedObjectCount: 0,
            writtenChunkCount: 0,
            reusedChunkCount: 0,
            totalLogicalBytes: 0,
            totalStoredBytes: 0,
            transferredBytes: 0,
            manifestSha256: null,
            abandonedFromJobId: null,
            errorCode: null,
            errorMessage: null,
            createdAtMs: Date.now(),
            startedAtMs: Date.now(),
            updatedAtMs: Date.now(),
            completedAtMs: Date.now()
          })
          return
        }
        const poll = async (): Promise<void> => {
          for (let i = 0; i < 600; i++) {
            const cur = await window.api.getBackupJob(jobId)
            if (
              cur &&
              (cur.status === 'completed' ||
                cur.status === 'failed' ||
                cur.status === 'paused' ||
                cur.status === 'cancelled' ||
                cur.status === 'abandoned')
            ) {
              resolveJob(cur)
              return
            }
            await new Promise((r) => setTimeout(r, 150))
          }
        }
        void poll()
      })
    }

    try {
      for (let i = 0; i < targets.length; i++) {
        const dest = targets[i]!
        const destSecret = dest.encryptionMode === 'aes-256-gcm-v1' ? secret : ''
        if (targets.length === 1) {
          pendingVerifyRef.current = {
            jobId: null,
            snapshotId: null,
            destinationId: dest.id,
            secret: destSecret
          }
        }
        try {
          const started = await window.api.startBackup({
            destinationId: dest.id,
            ...(destSecret ? { recoverySecret: destSecret } : {})
          })
          if (targets.length === 1 && pendingVerifyRef.current) {
            pendingVerifyRef.current = {
              jobId: started.id,
              snapshotId: started.snapshotId,
              destinationId: dest.id,
              secret: destSecret
            }
          }
          setRequestedJob(started)

          // For single-destination async jobs, onBackupProgress drives live stages & verification.
          // For multi-destination batches, await each sequentially so one failure never blocks the next.
          const finalJob =
            started.status === 'completed' || targets.length > 1
              ? started.status === 'completed'
                ? started
                : await waitForTerminalJob(started.id)
              : null

          if (finalJob) {
            if (finalJob.status === 'completed') {
              setBatchOutcomes((prev) => ({
                ...prev,
                [dest.id]: {
                  destinationId: dest.id,
                  destinationName: dest.name,
                  kind: dest.kind,
                  status: 'checking',
                  snapshotId: finalJob.snapshotId
                }
              }))
              const verifyRes = await runVerificationForSnapshot(
                dest,
                dest.kind === 'google_drive' ? '' : (dest.targetPath ?? repoDir),
                finalJob.snapshotId,
                destSecret
              )
              const resolvedVerifiedCount =
                verifyRes?.verifiedFileCount ?? backupSummaryRef.current?.vaultFileCount ?? 0
              setBatchOutcomes((prev) => ({
                ...prev,
                [dest.id]: {
                  destinationId: dest.id,
                  destinationName: dest.name,
                  kind: dest.kind,
                  status: verifyRes ? 'verified' : 'failed',
                  snapshotId: finalJob.snapshotId,
                  verifiedAtMs: Date.now(),
                  verifiedFileCount: verifyRes?.verifiedFileCount,
                  isCatalogOnly:
                    resolvedVerifiedCount === 0 && Boolean(backupSummaryRef.current?.isCatalogOnly),
                  message: verifyRes
                    ? undefined
                    : 'Backup was saved, but verification could not complete.'
                }
              }))
            } else if (finalJob.status === 'paused') {
              if (
                finalJob.errorCode === 'wrong_recovery_secret' ||
                isWrongRecoveryKeyErrorMessage(finalJob.errorMessage)
              ) {
                setKeyFailedForBackup(true)
                setKeyStepError(
                  'That recovery key did not match this backup. Enter the matching recovery key, or start a new backup in a new folder.'
                )
              }
              setBatchOutcomes((prev) => ({
                ...prev,
                [dest.id]: {
                  destinationId: dest.id,
                  destinationName: dest.name,
                  kind: dest.kind,
                  status: 'paused',
                  snapshotId: finalJob.snapshotId,
                  errorCode: finalJob.errorCode,
                  message: getPlainPauseOrFailureDetail(finalJob) ?? 'Backup paused.'
                }
              }))
            } else {
              if (isWrongRecoveryKeyErrorMessage(finalJob.errorMessage)) {
                setKeyFailedForBackup(true)
                setKeyStepError(
                  'That recovery key did not match this backup. Enter the matching recovery key, or start a new backup in a new folder.'
                )
              }
              setBatchOutcomes((prev) => ({
                ...prev,
                [dest.id]: {
                  destinationId: dest.id,
                  destinationName: dest.name,
                  kind: dest.kind,
                  status: 'failed',
                  snapshotId: finalJob.snapshotId,
                  errorCode: finalJob.errorCode,
                  message: finalJob.errorMessage ?? 'Could not complete backup.'
                }
              }))
            }
          }
          await refreshState()
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Could not complete backup.'
          if (isWrongRecoveryKeyErrorMessage(msg)) {
            setKeyFailedForBackup(true)
            setKeyStepError(
              'That recovery key did not match this backup. Enter the matching recovery key, or start a new backup in a new folder.'
            )
          }
          if (targets.length === 1) {
            pendingVerifyRef.current = null
            setBackupRunError(msg)
          }
          setBatchOutcomes((prev) => ({
            ...prev,
            [dest.id]: {
              destinationId: dest.id,
              destinationName: dest.name,
              kind: dest.kind,
              status: 'failed',
              message: msg
            }
          }))
        }
      }
      if (targets.length === 1 && selectedDestination) {
        if (selectedDestination.kind === 'google_drive' && selectedDestination.targetPath) {
          await loadRecoveryPointsForTarget({
            destinationKind: 'google_drive',
            driveFolderId: selectedDestination.targetPath
          })
        } else if (repoDir.trim()) {
          await loadRecoveryPointsForDir(repoDir)
        }
      }
    } finally {
      setIsBusy(false)
      setIsBatchRunning(false)
    }
  }

  const handleUseRecommendedCopyFolder = async (): Promise<void> => {
    const recPath = copyFolderInspection?.recommendedFolderPath
    if (!recPath) return
    const ok = await runCopyToFolder(recPath)
    if (ok && includedDestinations.length > 0) {
      const secret = activeRecoveryKeyForBackup.trim()
      if (!needsRecoveryKey || secret) {
        await executeBackupForDestinations(includedDestinations, secret)
      }
    }
  }

  const handleChooseCustomCopyFolder = async (): Promise<void> => {
    if (typeof window.api?.selectVaultDirectory !== 'function') return
    setCopyFolderError(null)
    setCopyFolderCancelNote(null)
    const defaultPath = copyFolderInspection?.recommendedFolderPath
    const picked = await window.api.selectVaultDirectory({
      title: 'Choose a folder for your photo copies',
      ...(defaultPath ? { defaultPath } : {})
    })
    if (!picked.selectedDirectory) {
      setCopyFolderCancelNote('No folder chosen. Nothing was changed.')
      return
    }
    if (typeof window.api?.inspectPhotoCopyFolder === 'function') {
      const inspected = await window.api.inspectPhotoCopyFolder({
        folderPath: picked.selectedDirectory,
        estimatedBytes: backupSummary?.estimatedTotalBytes ?? 0
      })
      setCopyFolderInspection(inspected)
      if (inspected.blockingReason) {
        setCopyFolderError(inspected.blockingReason)
        return
      }
    }
    const ok = await runCopyToFolder(picked.selectedDirectory)
    if (ok && includedDestinations.length > 0) {
      const secret = activeRecoveryKeyForBackup.trim()
      if (!needsRecoveryKey || secret) {
        await executeBackupForDestinations(includedDestinations, secret)
      }
    }
  }

  const handlePrimaryBackupAction = async (): Promise<void> => {
    if (includedDestinations.length === 0) return
    const needsKey = includedDestinations.some((d) => d.encryptionMode === 'aes-256-gcm-v1')
    const secret = activeRecoveryKeyForBackup.trim()
    if (needsKey && !secret) {
      setKeyStepError('Save or enter your recovery key in Step 2 first.')
      backupSecretInputRef.current?.focus()
      return
    }
    setKeyStepError(null)
    setKeyFailedForBackup(false)
    setMissingItemsPrompt(null)

    if (copyableMissingCount > 0 && !allowMetadataOnlyBackup) {
      if (!activeVault) {
        if (copyFolderInspection?.recommendedFolderPath && !copyFolderInspection.blockingReason) {
          const ok = await runCopyToFolder(copyFolderInspection.recommendedFolderPath)
          if (!ok) return
        } else {
          setMissingItemsPrompt(
            `${copyableMissingCount} ${getMediaNoun(backupSummary, copyableMissingCount)} aren’t included yet. Add them first? Choose where to keep your photo copies in Step 3 above.`
          )
          copyFolderBoxRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'center' })
          return
        }
      } else {
        const ok = await runCopyToFolder(activeVault.vaultPath)
        if (!ok) {
          return
        }
      }
    }

    await executeBackupForDestinations(includedDestinations, secret)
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
    setKeyFailedForBackup(false)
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
      if (job.status === 'paused' && job.errorCode === 'wrong_recovery_secret') {
        setKeyFailedForBackup(true)
        setKeyStepError(
          'That recovery key did not match this backup. Enter the matching recovery key, or start a new backup in a new folder.'
        )
        backupSecretInputRef.current?.focus()
      }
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
      const msg = err instanceof Error ? err.message : 'Could not resume backup.'
      if (isWrongRecoveryKeyErrorMessage(msg)) {
        setKeyFailedForBackup(true)
        setKeyStepError(
          'That recovery key did not match this backup. Enter the matching recovery key, or start a new backup in a new folder.'
        )
        backupSecretInputRef.current?.focus()
      } else {
        setBackupRunError(msg)
      }
    } finally {
      setIsBusy(false)
    }
  }

  const handleCancelJob = async (jobId: string): Promise<void> => {
    if (typeof window.api?.cancelBackup !== 'function') return
    pendingVerifyRef.current = null
    setBackupRunError(null)
    setDriveReconnectedReady(false)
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
      ? chosenVaultState === 'metadata_only'
        ? null
        : joinChildPath(restoreLocationDir, 'vault')
      : undefined

    setRestoreRecoverySecret('')
    setRestoreResult(null)
    setIsRecovering(true)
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
      if (isWrongRecoveryKeyErrorMessage(msg)) {
        setRestoreKeyError(
          'That recovery key did not match this backup. Check the key and try again.'
        )
        restoreSecretInputRef.current?.focus()
      } else {
        setRestoreError(msg)
      }
    } finally {
      setIsRecovering(false)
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
        'Choose both your existing photo-copy folder and a new empty profile folder first.'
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
      setRecoverError(err instanceof Error ? err.message : 'Could not rebuild library information.')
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
  const isLatestRunning = isLatestPreparing || isLatestUploading || isBatchRunning
  const isLatestResumable =
    latestJob?.status === 'paused' ||
    latestJob?.status === 'interrupted' ||
    latestJob?.status === 'queued_destination_unavailable'
  const isLatestCompleted = Boolean(
    latestJob?.status === 'completed' || (!latestJob && latestRecoveryPoint?.isComplete)
  )
  const isLatestFailed = latestJob?.status === 'failed' || latestJob?.status === 'abandoned'
  const isDestinationDisconnected = repoLoadState === 'error' && Boolean(repoLoadError)

  const progressPercent =
    latestJob && latestJob.totalLogicalBytes > 0
      ? Math.min(100, Math.round((latestJob.transferredBytes / latestJob.totalLogicalBytes) * 100))
      : latestJob && latestJob.totalObjectCount > 0
        ? Math.min(
            100,
            Math.round((latestJob.completedObjectCount / latestJob.totalObjectCount) * 100)
          )
        : 0

  const selectedRestoreChoice =
    restoreRecoveryPoints.find((rp) => rp.snapshotId === selectedRestoreSnapshotId) ?? null
  const isRestoreSourceDisconnected =
    !useCustomRestoreSource && repoLoadState === 'error' && Boolean(repoLoadError)
  const desiredRestoreKey = useCustomRestoreSource
    ? restoreRepoDir.trim()
      ? `dir:${restoreRepoDir.trim()}`
      : ''
    : currentTargetKey
  const isRestoreSourceSynced = Boolean(
    desiredRestoreKey && restoreLoadedRepoDir === desiredRestoreKey
  )
  const restoreSourceNeedsReload = Boolean(
    useCustomRestoreSource
      ? restoreRepoDir.trim() && restoreLoadedRepoDir !== desiredRestoreKey
      : restoreLoadedRepoDir && desiredRestoreKey && !isRestoreSourceSynced
  )
  const restoreRequiresKey = Boolean(
    desiredRestoreKey.startsWith('gdrive:') ||
    selectedRestoreChoice?.integrityStatus === 'sealed_unverified' ||
    (!useCustomRestoreSource && selectedDestination?.encryptionMode === 'aes-256-gcm-v1')
  )

  const hasSavedDestination = destinations.length > 0 && includedDestinations.length > 0
  const needsRecoveryKey = includedDestinations.some((d) => d.encryptionMode === 'aes-256-gcm-v1')
  const selectedEncryptedDest =
    includedDestinations.find((d) => d.encryptionMode === 'aes-256-gcm-v1') ?? null
  const hasExistingEncryptedBackup = Boolean(needsRecoveryKey && !isNewEncryptedSetup)
  const isDriveConnected = gdriveAuth?.status === 'connected'

  const step1State: StepVisualState = hasSavedDestination ? 'done' : 'action_needed'
  const isStep1DestinationDone = hasSavedDestination

  const hasUsableRecoveryKey = Boolean(
    !needsRecoveryKey ||
    (isNewEncryptedSetup && !useOwnKeyPhrase
      ? keyConfirmedSaved
      : backupRecoverySecret.trim().length > 0)
  )

  const step2State: StepVisualState = !isStep1DestinationDone
    ? 'upcoming'
    : keyFailedForBackup
      ? 'action_needed'
      : !needsRecoveryKey || hasUsableRecoveryKey
        ? 'done'
        : 'action_needed'

  const step3NeedsFirstTimeFolder = Boolean(!activeVault && copyableMissingCount > 0)
  const canUseRecommendedCopyFolder = Boolean(
    step3NeedsFirstTimeFolder &&
    copyFolderInspection?.recommendedFolderPath &&
    !copyFolderInspection.blockingReason
  )
  const step3BlockedByMissingCopies = Boolean(
    step3NeedsFirstTimeFolder && !allowMetadataOnlyBackup && !canUseRecommendedCopyFolder
  )

  const step3State: StepVisualState = !isStep1DestinationDone
    ? 'upcoming'
    : isImportingCopies
      ? 'ready'
      : step3BlockedByMissingCopies
        ? 'action_needed'
        : step3NeedsFirstTimeFolder && canUseRecommendedCopyFolder
          ? 'ready'
          : totalMediaCount === 0 && readyCopyCount === 0 && !allowMetadataOnlyBackup
            ? 'ready'
            : 'done'

  const verifiedBatchEntries = Object.values(batchOutcomes).filter((o) => o.status === 'verified')
  const anyVerifiedSuccess = Boolean(latestVerifiedInfo || verifiedBatchEntries.length > 0)

  const canActuallyRunBackup = Boolean(
    isStep1DestinationDone &&
    hasUsableRecoveryKey &&
    !keyFailedForBackup &&
    !step3BlockedByMissingCopies &&
    !isImportingCopies
  )

  const step4State: StepVisualState =
    !isStep1DestinationDone ||
    (needsRecoveryKey && (!hasUsableRecoveryKey || keyFailedForBackup)) ||
    step3BlockedByMissingCopies
      ? 'upcoming'
      : anyVerifiedSuccess && !isLatestRunning && !isCheckingBackup && !verificationFailure
        ? 'done'
        : isLatestResumable || isLatestFailed || Boolean(verificationFailure)
          ? 'action_needed'
          : canActuallyRunBackup
            ? 'ready'
            : 'upcoming'

  // Recover Flow Step States
  const isRecoverStep1Done = Boolean(isRestoreSourceSynced && selectedRestoreChoice)
  const recoverStep1State: StepVisualState = isRecoverStep1Done ? 'done' : 'action_needed'
  const recoverStep2State: StepVisualState = !isRecoverStep1Done
    ? 'upcoming'
    : restoreResult || !restoreRequiresKey
      ? 'done'
      : restoreKeyError
        ? 'action_needed'
        : restoreRecoverySecret.trim()
          ? 'ready'
          : 'action_needed'
  const recoverStep3State: StepVisualState = !isRecoverStep1Done
    ? 'upcoming'
    : restoreResult
      ? 'done'
      : isRecovering
        ? 'ready'
        : restoreRequiresKey && !restoreRecoverySecret.trim()
          ? 'upcoming'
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
        destinationName: dest?.name ?? selectedDestination?.name ?? 'Backup location'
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

  const primaryActionCount =
    totalMediaCount > 0 && !allowMetadataOnlyBackup
      ? totalMediaCount - unavailableCount
      : readyCopyCount
  const typedAllLabel =
    backupSummary?.photoCount !== undefined
      ? formatTypedCountList(
          backupSummary.photoCount ?? 0,
          backupSummary.videoCount ?? 0,
          backupSummary.documentCount ?? 0
        )
      : `${totalMediaCount || readyCopyCount} ${mediaNounAll}`
  const primaryActionLabel =
    primaryActionCount > 0
      ? backupSummary?.photoCount !== undefined &&
        unavailableCount === 0 &&
        !allowMetadataOnlyBackup
        ? `Back up ${typedAllLabel}`
        : `Back up ${primaryActionCount} ${getMediaNoun(backupSummary, primaryActionCount)}`
      : 'Back up library information'
  const combinedEstimatedBytes = backupSummary
    ? backupSummary.estimatedTotalBytes + (backupSummary.unimportedLogicalBytes ?? 0)
    : 0
  const isEstimatePendingPreparation = Boolean(
    backupSummary && copyableMissingCount > 0 && backupSummary.unimportedLogicalBytes === undefined
  )

  const activeDriveDestination =
    destinations.find((d) => d.kind === 'google_drive' && d.id === selectedDestId) ??
    destinations.find((d) => d.kind === 'google_drive') ??
    null
  const driveHasCompletedBackup = Boolean(
    activeDriveDestination &&
    (activeDriveDestination.lastVerifiedSnapshotId !== null ||
      jobs.some((j) => j.destinationId === activeDriveDestination.id && j.status === 'completed') ||
      (selectedDestId === activeDriveDestination.id && recoveryPoints.length > 0))
  )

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
              Save a backup copy of your library or open a backed-up copy in a separate window.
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
            <HardDrive size={18} aria-hidden="true" />
            <span>
              <strong>Back up my library</strong>
              <small>
                {driveAvailable
                  ? 'Save your photos and info to a USB drive, folder, or Google Drive'
                  : 'Save your photos and info to a USB drive or folder'}
              </small>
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
            {/* Step 1: Choose where to save your backup */}
            <article className="backup-step-card" aria-labelledby="backup-step-1-title">
              <div className="backup-step-header">
                <div className="backup-step-title-group">
                  <span
                    className={`backup-step-badge${step1State === 'done' ? ' backup-step-badge-done' : ''}`}
                  >
                    {step1State === 'done' ? <CheckCircle2 size={14} aria-hidden="true" /> : '1'}
                  </span>
                  <h3 id="backup-step-1-title">Choose where to save your backup</h3>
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

              <div className="backup-step-body">
                {/* Saved destinations checklist for single or multi-destination backup */}
                {destinations.length > 0 && (
                  <>
                    <div>
                      <strong className="backup-settings-heading">This backup will save to:</strong>
                      <ul className="backup-dest-checklist">
                        {destinations.map((dest) => {
                          const isIncluded = includedDestIds.includes(dest.id)
                          const isFocused = selectedDestId === dest.id
                          return (
                            <li key={dest.id} className="backup-dest-check-row">
                              <label className="backup-dest-check-label">
                                <input
                                  type="checkbox"
                                  checked={isIncluded}
                                  onChange={() => handleToggleIncludedDestination(dest.id)}
                                />
                                <span className="backup-dest-meta-col">
                                  <span>
                                    <strong>{dest.name}</strong> —{' '}
                                    <code>{getDestinationLocationLabel(dest)}</code>
                                  </span>
                                  <span className="backup-metric-sub">
                                    {getDestinationEncryptionLabel(dest)}
                                  </span>
                                </span>
                              </label>
                              {destinations.length > 1 && (
                                <button
                                  type="button"
                                  className="backup-link-btn"
                                  onClick={() => handleSelectPrimaryDestination(dest)}
                                >
                                  {isFocused ? 'Viewing history' : 'View history'}
                                </button>
                              )}
                            </li>
                          )
                        })}
                      </ul>
                    </div>

                    {driveAvailable &&
                      isDriveConnected &&
                      activeDriveDestination &&
                      includedDestIds.includes(activeDriveDestination.id) && (
                        <div className="backup-muted-note">
                          Next: set up or enter your recovery key in Step 2 below.
                        </div>
                      )}
                  </>
                )}

                {/* Google Drive connected summary when Drive is available and connected */}
                {driveAvailable && isDriveConnected && (
                  <div className="backup-inline-confirm" role="status">
                    <CheckCircle2 size={16} aria-hidden="true" />
                    <div className="backup-callout-content">
                      <div className="backup-drive-account-row">
                        <strong>Connected</strong>
                        <span>
                          {gdriveAuth.accountEmail ??
                            gdriveAuth.accountDisplayName ??
                            'Google Account'}
                        </span>
                        <button
                          type="button"
                          className="backup-link-btn"
                          disabled={isBusy}
                          onClick={() => void handleDisconnectGoogleDrive()}
                        >
                          Disconnect
                        </button>
                      </div>
                      {activeDriveDestination && !driveHasCompletedBackup && (
                        <span>
                          Nothing has been backed up yet. Finish the steps below to start. We’ll
                          save your backup in a folder called ‘{activeDriveDestination.name}’ in
                          your Google Drive.
                        </span>
                      )}
                      {activeDriveDestination && driveHasCompletedBackup && (
                        <span>
                          We’ll save your backup in a folder called ‘{activeDriveDestination.name}’
                          in your Google Drive.
                        </span>
                      )}
                    </div>
                  </div>
                )}

                {/* Destination action choices: prominent on first setup, secondary once a destination exists */}
                {destinations.length === 0 ? (
                  <div className="backup-dest-choice-grid">
                    <div className="backup-dest-choice-card">
                      <span className="backup-tag-pill backup-tag-recommended">Recommended</span>
                      <button
                        type="button"
                        className="btn btn-primary"
                        disabled={isBusy}
                        onClick={() => {
                          setStorageMode('local')
                          setDestName('USB drive or folder')
                          setShowLocalSetupForm(true)
                          setSettingsError(null)
                          setSettingsConfirm(null)
                          queueMicrotask(() => destPathInputRef.current?.focus())
                        }}
                      >
                        <HardDrive size={14} aria-hidden="true" /> Back up to a USB drive or folder
                      </button>
                      <p className="backup-muted-note">
                        One verified local drive or folder is enough to count as backed up.
                      </p>
                    </div>

                    {driveAvailable && !isDriveConnected && (
                      <div className="backup-dest-choice-card">
                        <span className="backup-tag-pill backup-tag-optional">Optional</span>
                        <button
                          type="button"
                          className="btn btn-secondary"
                          disabled={isBusy}
                          onClick={() => void handleConnectGoogleDrive()}
                        >
                          <Cloud size={14} aria-hidden="true" /> Add Google Drive as an extra copy
                        </button>
                        <p className="backup-muted-note">
                          We’ll save your backup in a folder called ‘Personal Vault Backup’ in your
                          Google Drive.
                        </p>
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="backup-secondary-actions-box">
                    <div className="backup-drive-account-row">
                      <span className="backup-muted-note">
                        {driveAvailable
                          ? 'Want extra safety? Add another drive or Google Drive.'
                          : 'Want extra safety? Add another drive or folder.'}
                      </span>
                      <button
                        type="button"
                        className="backup-link-btn"
                        aria-expanded={showAddAnotherDest}
                        onClick={() => setShowAddAnotherDest((prev) => !prev)}
                      >
                        {showAddAnotherDest
                          ? 'Hide extra destination options'
                          : 'Add another backup location'}
                      </button>
                    </div>

                    {(showAddAnotherDest || (driveAvailable && !isDriveConnected)) && (
                      <div className="backup-dest-choice-grid">
                        {showAddAnotherDest && (
                          <div className="backup-dest-choice-card">
                            <span className="backup-tag-pill backup-tag-recommended">
                              Recommended
                            </span>
                            <button
                              type="button"
                              className="btn btn-secondary"
                              disabled={isBusy}
                              onClick={() => {
                                setStorageMode('local')
                                setDestName('Extra USB drive or folder')
                                setShowLocalSetupForm(true)
                                setSettingsError(null)
                                setSettingsConfirm(null)
                                queueMicrotask(() => destPathInputRef.current?.focus())
                              }}
                            >
                              <HardDrive size={14} aria-hidden="true" /> Back up to a USB drive or
                              folder
                            </button>
                            <p className="backup-muted-note">
                              One verified local drive or folder is enough to count as backed up.
                            </p>
                          </div>
                        )}

                        {driveAvailable && !isDriveConnected && (
                          <div className="backup-dest-choice-card">
                            <span className="backup-tag-pill backup-tag-optional">Optional</span>
                            <button
                              type="button"
                              className="btn btn-secondary"
                              disabled={isBusy}
                              onClick={() => void handleConnectGoogleDrive()}
                            >
                              <Cloud size={14} aria-hidden="true" /> Add Google Drive as an extra
                              copy
                            </button>
                            <p className="backup-muted-note">
                              We’ll save your backup in a folder called ‘Personal Vault Backup’ in
                              your Google Drive.
                            </p>
                          </div>
                        )}
                      </div>
                    )}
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
                        disabled={isBusy}
                        onClick={() => void handleConnectGoogleDrive()}
                      >
                        Retry
                      </button>
                    </div>
                  </div>
                )}

                {/* Add local folder inline panel OR Advanced Backup settings */}
                {(showLocalSetupForm || showBackupSettings) && (
                  <div className="backup-location-panel" aria-label="Backup settings">
                    <div className="backup-form-grid">
                      <strong className="backup-settings-heading">
                        {storageMode === 'google_drive'
                          ? 'Google Drive folder settings'
                          : 'Choose a USB drive or folder'}
                      </strong>

                      {driveAvailable && showBackupSettings && (
                        <div className="backup-radio-group">
                          <label className="backup-radio-option">
                            <input
                              type="radio"
                              name="backup-storage-type"
                              checked={storageMode === 'local'}
                              onChange={() => {
                                setStorageMode('local')
                                if (destName === 'Google Drive Backup') {
                                  setDestName('USB drive or folder')
                                }
                              }}
                            />
                            USB drive or folder
                          </label>
                          <label className="backup-radio-option">
                            <input
                              type="radio"
                              name="backup-storage-type"
                              checked={storageMode === 'google_drive'}
                              onChange={() => {
                                setStorageMode('google_drive')
                                if (destName === 'USB drive or folder') {
                                  setDestName('Google Drive Backup')
                                }
                                if (isDriveConnected && gdriveFolders.length === 0) {
                                  void loadGoogleDriveFolders()
                                }
                              }}
                            />
                            <Cloud size={14} aria-hidden="true" /> Custom Google Drive folder
                          </label>
                        </div>
                      )}

                      <label>
                        Location name
                        <input
                          type="text"
                          value={destName}
                          onChange={(e) => setDestName(e.target.value)}
                          placeholder="e.g. USB drive or folder"
                          style={{ width: '100%' }}
                        />
                      </label>

                      {storageMode === 'google_drive' ? (
                        <div className="backup-gdrive-panel">
                          {!isDriveConnected ? (
                            <p className="backup-muted-note">
                              Connect Google Drive above to choose or create a folder.
                            </p>
                          ) : (
                            <>
                              <div className="backup-field-row">
                                <label style={{ flex: 1, minWidth: '220px' }}>
                                  Google Drive folder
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
                                  Or create a new folder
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
                                  Upload speed limit (MB/s, optional)
                                  <input
                                    type="number"
                                    min="0.1"
                                    step="0.5"
                                    value={driveRateCapMB}
                                    onChange={(e) => setDriveRateCapMB(e.target.value)}
                                    placeholder="Unlimited"
                                    style={{ width: '100%' }}
                                  />
                                </label>
                                <label style={{ flex: 1, minWidth: '180px' }}>
                                  Daily upload limit (MB, min 16)
                                  <input
                                    type="number"
                                    min="16"
                                    step="64"
                                    value={driveDailyBudgetMB}
                                    onChange={(e) => setDriveDailyBudgetMB(e.target.value)}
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
                              Folder path (USB drive, external drive, or shared folder)
                              <input
                                ref={destPathInputRef}
                                type="text"
                                value={destPath}
                                onChange={(e) => setDestPath(e.target.value)}
                                placeholder="E:\PersonalVaultBackup"
                                style={{ width: '100%' }}
                              />
                            </label>
                            <button
                              type="button"
                              className="btn btn-secondary"
                              onClick={() =>
                                void handleBrowseFolder('Choose a USB drive or folder', setDestPath)
                              }
                            >
                              <FolderOpen size={14} aria-hidden="true" /> Browse…
                            </button>
                          </div>

                          <div>
                            <button
                              type="button"
                              className="backup-link-btn"
                              aria-expanded={showDestinationSpeedAdvanced}
                              onClick={() => setShowDestinationSpeedAdvanced((prev) => !prev)}
                            >
                              {showDestinationSpeedAdvanced
                                ? 'Hide speed option'
                                : 'Advanced: limit transfer speed'}
                            </button>
                            {showDestinationSpeedAdvanced && (
                              <label style={{ display: 'block', marginTop: '8px' }}>
                                Transfer speed limit (MB/s, optional)
                                <input
                                  type="number"
                                  min="0.1"
                                  step="0.5"
                                  value={localRateCapMB}
                                  onChange={(e) => setLocalRateCapMB(e.target.value)}
                                  placeholder="Full speed"
                                  style={{ width: '180px', display: 'block', marginTop: '4px' }}
                                />
                              </label>
                            )}
                          </div>
                        </>
                      )}

                      <div className="backup-action-cluster">
                        <button
                          type="button"
                          className="btn btn-primary"
                          disabled={isBusy}
                          onClick={() => void handleSaveDestination()}
                        >
                          Save location
                        </button>
                        <button
                          type="button"
                          className="btn btn-secondary"
                          onClick={() => {
                            setShowLocalSetupForm(false)
                            setShowBackupSettings(false)
                          }}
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
              </div>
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
                      explanation="A recovery key locks your encrypted backup so only you can open it. Keep a copy off this computer so you can still restore if something happens to your PC."
                    />
                  </h3>
                  <StepBadge state={step2State} />
                </div>
              </div>

              {!isStep1DestinationDone ? (
                <p className="backup-step-compact-note">
                  Waiting for Step 1. We’ll check whether you need a recovery key once you choose a
                  backup location.
                </p>
              ) : !needsRecoveryKey ? (
                <div className="backup-inline-confirm" role="status">
                  <CheckCircle2 size={16} aria-hidden="true" />
                  <span>
                    No recovery key needed. Your selected USB drive or folder stores unencrypted
                    copies directly.
                  </span>
                </div>
              ) : (
                <div className="backup-step-body">
                  <p className="backup-step-guidance">
                    <strong>
                      Without this key, your backup can’t be opened, and we can’t recover it for
                      you.
                    </strong>{' '}
                    Store it somewhere other than this computer, like a password manager or a
                    printed copy in a safe place.
                  </p>

                  {hasExistingEncryptedBackup && selectedEncryptedDest && (
                    <div className="backup-new-folder-box">
                      <span>
                        <strong>{selectedEncryptedDest.name}</strong> already has an encrypted
                        backup
                        {(() => {
                          const existingDateMs =
                            recoveryPoints[0]?.completedAtMs ??
                            recoveryPoints[0]?.createdAtMs ??
                            selectedEncryptedDest.lastVerifiedAtMs
                          return existingDateMs ? ` from ${formatTimestamp(existingDateMs)}` : ''
                        })()}
                        . Enter the recovery key you originally saved for that backup, or start a
                        separate backup in a new folder with its own new key.
                      </span>
                      <div className="backup-action-cluster">
                        <button
                          type="button"
                          className="btn btn-secondary"
                          onClick={() => {
                            setShowStartNewFolderForm(false)
                            setSeparateFolderError(null)
                            queueMicrotask(() => backupSecretInputRef.current?.focus())
                          }}
                        >
                          Use my existing recovery key
                        </button>
                        {selectedEncryptedDest.kind === 'google_drive' &&
                          typeof window.api?.createGoogleDriveFolder === 'function' && (
                            <button
                              type="button"
                              className="btn btn-secondary"
                              onClick={() => {
                                setShowStartNewFolderForm((prev) => !prev)
                                setSeparateFolderError(null)
                                setNewSeparateFolderName((curr) =>
                                  curr.trim()
                                    ? curr
                                    : suggestUniqueDriveFolderName(destinations, gdriveFolders)
                                )
                              }}
                            >
                              <FolderPlus size={14} aria-hidden="true" /> Start a new backup in a
                              new folder
                            </button>
                          )}
                      </div>

                      {showStartNewFolderForm && (
                        <div className="backup-step-body">
                          <div className="backup-field-row">
                            <label style={{ flex: 1, minWidth: '220px' }}>
                              New Google Drive folder name
                              <input
                                type="text"
                                data-testid="new-drive-folder-name-input"
                                value={newSeparateFolderName}
                                onChange={(e) => {
                                  setNewSeparateFolderName(e.target.value)
                                  if (separateFolderError) setSeparateFolderError(null)
                                }}
                                placeholder="Personal Vault Backup 2"
                                style={{ width: '100%' }}
                              />
                            </label>
                            <button
                              type="button"
                              className="btn btn-primary"
                              disabled={isCreatingSeparateFolder || !newSeparateFolderName.trim()}
                              onClick={() => void handleStartNewSeparateDriveBackup()}
                            >
                              {isCreatingSeparateFolder
                                ? 'Creating folder…'
                                : 'Create folder & new key'}
                            </button>
                          </div>
                          {separateFolderError && (
                            <div className="backup-callout backup-callout-error" role="alert">
                              <XCircle size={16} aria-hidden="true" />
                              <span>{separateFolderError}</span>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  )}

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
                          <Save size={14} aria-hidden="true" /> Save as a file
                        </button>
                        <button
                          type="button"
                          className="btn btn-secondary"
                          onClick={handlePrintRecoveryKey}
                        >
                          <Printer size={14} aria-hidden="true" /> Print
                        </button>
                        <button
                          type="button"
                          className="btn btn-secondary"
                          onClick={() => void handleCopyRecoveryKey()}
                        >
                          <Copy size={14} aria-hidden="true" /> {keyCopied ? 'Copied' : 'Copy'}
                        </button>
                        <button
                          type="button"
                          className="btn btn-secondary"
                          disabled={!hasExportedGeneratedKey}
                          onClick={() => {
                            setKeyConfirmedSaved(true)
                            setKeyFailedForBackup(false)
                            setKeyStepError(null)
                          }}
                        >
                          {keyConfirmedSaved ? 'Key saved' : 'I’ve saved this key'}
                        </button>
                      </div>

                      {!hasExportedGeneratedKey && (
                        <p className="backup-muted-note">
                          First save, print, or copy this key so you have a backup copy before
                          continuing.
                        </p>
                      )}

                      {keySavedFilePath && (
                        <div className="backup-inline-confirm" role="status">
                          <CheckCircle2 size={15} aria-hidden="true" />
                          <div className="backup-callout-content">
                            <span>Saved to {getShortFileLocation(keySavedFilePath)}</span>
                            <button
                              type="button"
                              className="btn btn-secondary"
                              onClick={() => void handleShowSavedKeyFile()}
                            >
                              <FolderOpen size={14} aria-hidden="true" /> Show me the file
                            </button>
                          </div>
                        </div>
                      )}

                      {keySaveWarnings.length > 0 && (
                        <div className="backup-callout backup-callout-warning" role="note">
                          <AlertTriangle size={16} aria-hidden="true" />
                          <div className="backup-callout-content">
                            {keySaveWarnings.map((w) => (
                              <span key={w}>{getRecoveryKeySaveWarningMessage(w)}</span>
                            ))}
                          </div>
                        </div>
                      )}

                      {!keySavedFilePath && keyPrintRequested && (
                        <div className="backup-inline-confirm" role="status">
                          <CheckCircle2 size={15} aria-hidden="true" />
                          <span>Print request sent. Keep that copy in a safe place.</span>
                        </div>
                      )}

                      {showFileError && (
                        <div className="backup-callout backup-callout-error" role="alert">
                          <XCircle size={16} aria-hidden="true" />
                          <span>{showFileError}</span>
                        </div>
                      )}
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
                                if (keyFailedForBackup) setKeyFailedForBackup(false)
                              }}
                              placeholder="Enter your recovery key or phrase"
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
                    </div>
                  )}

                  {keyStepError && (
                    <div className="backup-callout backup-callout-error" role="alert">
                      <XCircle size={16} aria-hidden="true" />
                      <div className="backup-callout-content">
                        <span>{keyStepError}</span>
                        {keyFailedForBackup && (
                          <div className="backup-action-cluster">
                            <button
                              type="button"
                              className="btn btn-secondary"
                              onClick={() => {
                                setBackupRecoverySecret('')
                                setKeyFailedForBackup(false)
                                setKeyStepError(null)
                                queueMicrotask(() => backupSecretInputRef.current?.focus())
                              }}
                            >
                              Try another key
                            </button>
                            {selectedEncryptedDest?.kind === 'google_drive' &&
                              typeof window.api?.createGoogleDriveFolder === 'function' && (
                                <button
                                  type="button"
                                  className="btn btn-secondary"
                                  onClick={() => {
                                    setShowStartNewFolderForm(true)
                                    setNewSeparateFolderName((curr) =>
                                      curr.trim()
                                        ? curr
                                        : suggestUniqueDriveFolderName(destinations, gdriveFolders)
                                    )
                                  }}
                                >
                                  Start a new backup in a new folder
                                </button>
                              )}
                          </div>
                        )}
                      </div>
                    </div>
                  )}

                  {isNewEncryptedSetup && (
                    <div>
                      <button
                        type="button"
                        className="btn btn-secondary"
                        aria-expanded={showKeyAdvanced}
                        onClick={() => setShowKeyAdvanced((prev) => !prev)}
                      >
                        {showKeyAdvanced ? (
                          <ChevronDown size={14} aria-hidden="true" />
                        ) : (
                          <ChevronRight size={14} aria-hidden="true" />
                        )}
                        Advanced
                      </button>
                      {showKeyAdvanced && (
                        <div style={{ marginTop: '8px' }}>
                          <button
                            type="button"
                            className="backup-link-btn"
                            onClick={() => {
                              setUseOwnKeyPhrase((prev) => !prev)
                              setKeyStepError(null)
                            }}
                          >
                            {useOwnKeyPhrase
                              ? 'Use generated recovery key instead'
                              : 'Use my own recovery phrase instead'}
                          </button>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}
            </article>

            {/* Step 3: Review what's included */}
            <article className="backup-step-card" aria-labelledby="backup-step-3-title">
              <div className="backup-step-header">
                <div className="backup-step-title-group">
                  <span
                    className={`backup-step-badge${step3State === 'done' ? ' backup-step-badge-done' : ''}`}
                  >
                    {step3State === 'done' ? <CheckCircle2 size={14} aria-hidden="true" /> : '3'}
                  </span>
                  <h3 id="backup-step-3-title">
                    Review what’s included{' '}
                    <HelpPill
                      term="What’s included"
                      explanation="Backups save verified local copies of your media along with your tags, ratings, and notes. Your original files stay untouched where they are."
                    />
                  </h3>
                  <StepBadge state={step3State} />
                </div>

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
                  Show details
                </button>
              </div>

              {backupSummary && (
                <div
                  className="backup-step-body"
                  style={{ marginBottom: isStep1DestinationDone ? 0 : '8px' }}
                >
                  <div className="backup-inline-confirm" data-testid="backup-prestart-files">
                    <CheckCircle2 size={16} aria-hidden="true" />
                    <span>
                      {totalMediaCount === 0 && readyCopyCount === 0
                        ? 'No photos have been added yet. Only your empty library information would be saved.'
                        : totalUnimportedCount === 0 && unavailableCount === 0
                          ? `${typedAllLabel} are ready to back up. Your originals won’t be moved or changed.`
                          : `${typedAllLabel} found: ${readyCopyCount} ready to back up, ${copyableMissingCount} need local copies first${unavailableCount > 0 ? `, ${unavailableCount} currently unavailable because their original folder is unreachable` : ''}.`}
                    </span>
                  </div>

                  {backupSummary.flaggedRecoveryKeyFiles &&
                    backupSummary.flaggedRecoveryKeyFiles.length > 0 && (
                      <div className="backup-callout backup-callout-warning" role="alert">
                        <AlertTriangle size={16} aria-hidden="true" />
                        <span>
                          <strong>Recovery key file found in your library:</strong>{' '}
                          {backupSummary.flaggedRecoveryKeyFiles.map((f) => f.fileName).join(', ')}.
                          Move recovery key files out of your photo folders before backing up so
                          your key isn’t saved inside the same backup.
                        </span>
                      </div>
                    )}

                  <div className="backup-summary-grid" data-testid="backup-prestart-summary">
                    {isStep1DestinationDone && (
                      <div className="backup-metric" data-testid="backup-prestart-destination">
                        <span className="backup-metric-label">Saving to</span>
                        <span className="backup-metric-value">
                          {includedDestinations.map((d) => d.name).join(', ')}
                        </span>
                      </div>
                    )}
                    <div className="backup-metric" data-testid="backup-prestart-size">
                      <span className="backup-metric-label">Estimated backup size</span>
                      <span className="backup-metric-value">
                        {formatSizeMbGb(combinedEstimatedBytes)}
                        {isEstimatePendingPreparation
                          ? ' (full estimate pending copy preparation)'
                          : ''}
                      </span>
                    </div>
                  </div>
                </div>
              )}

              {showLatestDetails && (backupSummary || latestJob || latestVerifiedInfo) && (
                <div className="backup-details-drawer" style={{ marginBottom: '8px' }}>
                  {backupSummary && (
                    <>
                      <div>
                        <span>Copies ready: </span>
                        <code>{backupSummary.vaultFileCount}</code>
                      </div>
                      <div>
                        <span>Waiting for local copy: </span>
                        <code>{backupSummary.excludedScannedOnlyCount}</code>
                      </div>
                      <div>
                        <span>Media size: </span>
                        <code>{formatSizeMbGb(backupSummary.vaultLogicalBytes)}</code>
                      </div>
                      {backupSummary.unimportedLogicalBytes !== undefined && (
                        <div>
                          <span>Files waiting to be prepared: </span>
                          <code>{formatSizeMbGb(backupSummary.unimportedLogicalBytes)}</code>
                        </div>
                      )}
                      <div>
                        <span>Library info &amp; notes: </span>
                        <code>
                          {formatSizeMbGb(
                            backupSummary.catalogApproxBytes + backupSummary.annotationsApproxBytes
                          )}
                        </code>
                      </div>
                    </>
                  )}
                  {latestJob && (
                    <>
                      <div>
                        <span>Backup ID: </span>
                        <code>{latestJob.snapshotId}</code>
                      </div>
                      <div>
                        <span>Items processed: </span>
                        <code>
                          {latestJob.completedObjectCount}/{latestJob.totalObjectCount} (new:{' '}
                          {latestJob.writtenChunkCount}, reused: {latestJob.reusedChunkCount})
                        </code>
                      </div>
                    </>
                  )}
                  {latestVerifiedInfo && (
                    <div>
                      <span>Checked items: </span>
                      <code>{latestVerifiedInfo.result.verifiedFileCount}</code>
                    </div>
                  )}
                </div>
              )}

              {!isStep1DestinationDone ? (
                <p className="backup-step-compact-note">
                  Waiting for Step 1. Choose where to save your backup first.
                </p>
              ) : (
                <div className="backup-step-body">
                  {/* First-time photo-copy folder flow */}
                  {step3NeedsFirstTimeFolder && (
                    <div className="backup-copy-folder-box" ref={copyFolderBoxRef}>
                      <strong>How Personal Vault prepares your copies</strong>
                      <p className="backup-step-guidance">
                        Personal Vault prepares local copies in the recommended folder on your
                        computer first, and saves your encrypted backup to{' '}
                        {includedDestinations.map((d) => d.name).join(', ')}. Your originals stay
                        untouched where they are.
                      </p>

                      {copyFolderInspection?.physicalDriveDetail && (
                        <div className="backup-quiet-note" role="note">
                          <span>{copyFolderInspection.physicalDriveDetail}</span>
                        </div>
                      )}

                      <div>
                        <button
                          type="button"
                          className="backup-link-btn"
                          aria-expanded={
                            showCopyFolderDetails || Boolean(copyFolderInspection?.blockingReason)
                          }
                          onClick={() => setShowCopyFolderDetails((prev) => !prev)}
                        >
                          {showCopyFolderDetails
                            ? 'Hide copy folder details'
                            : 'Advanced: copy folder details & location'}
                        </button>
                      </div>

                      {(showCopyFolderDetails || Boolean(copyFolderInspection?.blockingReason)) && (
                        <div className="backup-step-body">
                          {copyFolderInspection && (
                            <div className="backup-summary-grid">
                              <div className="backup-metric">
                                <span className="backup-metric-label">Recommended folder</span>
                                <span className="backup-metric-sub">
                                  <code>{copyFolderInspection.recommendedFolderPath}</code>
                                </span>
                              </div>
                              <div className="backup-metric">
                                <span className="backup-metric-label">Space check</span>
                                <span className="backup-metric-sub">
                                  Free space: {formatSizeMbGb(copyFolderInspection.availableBytes)}{' '}
                                  • Needed: {formatSizeMbGb(copyFolderInspection.estimatedBytes)}
                                </span>
                              </div>
                            </div>
                          )}

                          <div className="backup-action-cluster">
                            <button
                              type="button"
                              className="btn btn-secondary"
                              disabled={
                                isBusy ||
                                isImportingCopies ||
                                !copyFolderInspection?.recommendedFolderPath ||
                                Boolean(copyFolderInspection?.blockingReason)
                              }
                              onClick={() => void handleUseRecommendedCopyFolder()}
                            >
                              Use recommended folder
                            </button>
                            <button
                              type="button"
                              className="btn btn-secondary"
                              disabled={isBusy || isImportingCopies}
                              onClick={() => void handleChooseCustomCopyFolder()}
                            >
                              <FolderOpen size={14} aria-hidden="true" /> Choose a different folder
                            </button>
                          </div>
                        </div>
                      )}

                      {copyFolderCancelNote && (
                        <div className="backup-inline-hint" role="status">
                          {copyFolderCancelNote}
                        </div>
                      )}

                      {copyFolderError && (
                        <div className="backup-callout backup-callout-error" role="alert">
                          <XCircle size={16} aria-hidden="true" />
                          <span>{copyFolderError}</span>
                        </div>
                      )}
                    </div>
                  )}

                  {isImportingCopies && importProgress && (
                    <div className="backup-inline-confirm" role="status">
                      <Loader2 size={15} className="spin-icon" aria-hidden="true" />
                      <span>
                        Copying {importProgress.copiedFiles} of {importProgress.totalFiles}… Your
                        originals stay untouched.
                      </span>
                    </div>
                  )}

                  {importReadyNote && (
                    <div className="backup-inline-confirm" role="status">
                      <CheckCircle2 size={15} aria-hidden="true" />
                      <div className="backup-callout-content">
                        {importOutcomeNote && <span>{importOutcomeNote}</span>}
                        <span>{importReadyNote}</span>
                      </div>
                    </div>
                  )}

                  {!importReadyNote && importOutcomeNote && (
                    <div className="backup-callout backup-callout-warning" role="status">
                      <AlertTriangle size={16} aria-hidden="true" />
                      <span>{importOutcomeNote}</span>
                    </div>
                  )}

                  {importError && (
                    <div className="backup-callout backup-callout-error" role="alert">
                      <XCircle size={16} aria-hidden="true" />
                      <div className="backup-callout-content">
                        <span>{importError}</span>
                        {activeVault && (
                          <button
                            type="button"
                            className="btn btn-secondary"
                            disabled={isImportingCopies}
                            onClick={() => void runCopyToFolder(activeVault.vaultPath)}
                          >
                            Retry copying
                          </button>
                        )}
                      </div>
                    </div>
                  )}

                  {activeVault &&
                    copyableMissingCount > 0 &&
                    !step3NeedsFirstTimeFolder &&
                    !isImportingCopies &&
                    !allowMetadataOnlyBackup && (
                      <div className="backup-action-cluster">
                        <button
                          type="button"
                          className="btn btn-secondary"
                          disabled={isBusy || isImportingCopies}
                          onClick={() => void runCopyToFolder(activeVault.vaultPath)}
                        >
                          Copy {copyableMissingCount}{' '}
                          {getMediaNoun(backupSummary, copyableMissingCount)} first
                        </button>
                      </div>
                    )}

                  {missingItemsPrompt && (
                    <div className="backup-callout backup-callout-warning" role="alert">
                      <AlertTriangle size={16} aria-hidden="true" />
                      <div className="backup-callout-content">
                        <span>{missingItemsPrompt}</span>
                        <button
                          type="button"
                          className="backup-link-btn"
                          onClick={() => {
                            setAllowMetadataOnlyBackup(true)
                            setMissingItemsPrompt(null)
                          }}
                        >
                          Back up only library information instead
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </article>

            {/* Step 4: Back up and verify */}
            <article className="backup-step-card" aria-labelledby="backup-step-4-title">
              <div className="backup-step-header">
                <div className="backup-step-title-group">
                  <span
                    className={`backup-step-badge${step4State === 'done' ? ' backup-step-badge-done' : ''}`}
                  >
                    {step4State === 'done' ? <CheckCircle2 size={14} aria-hidden="true" /> : '4'}
                  </span>
                  <h3 id="backup-step-4-title">
                    Back up and verify{' '}
                    <HelpPill
                      term="Backup verified"
                      explanation="After saving your backup, Personal Vault checks each piece so you know it can be opened and restored cleanly."
                    />
                  </h3>
                  <StepBadge state={step4State} />
                </div>
              </div>

              {step4State === 'upcoming' &&
              !isLatestRunning &&
              !isLatestResumable &&
              !latestJob &&
              !verificationFailure ? (
                <p className="backup-step-compact-note">
                  Waiting for the steps above before your backup can start.
                </p>
              ) : (
                <div className="backup-step-body">
                  {/* Live stages indicator */}
                  {(isLatestRunning || isCheckingBackup || isImportingCopies) && (
                    <div className="backup-stage-strip" role="status" aria-live="polite">
                      <div className="backup-stage-pills">
                        <span
                          className={`backup-stage-pill${
                            isImportingCopies || isLatestPreparing
                              ? ' backup-stage-pill-active'
                              : ' backup-stage-pill-done'
                          }`}
                        >
                          1. {isImportingCopies ? 'Copying' : 'Preparing'}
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
                          2. {selectedDestination?.kind === 'google_drive' ? 'Uploading' : 'Saving'}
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
                        <div className="backup-metric-sub">Preparing your backup…</div>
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
                              ? `${latestJob.completedObjectCount} of ${latestJob.totalObjectCount} items saved (${formatSizeMbGb(latestJob.transferredBytes)})`
                              : 'Saving your backup…'}
                          </div>
                        </>
                      )}
                      {isCheckingBackup && (
                        <div className="backup-metric-sub">Checking every copy in your backup…</div>
                      )}
                    </div>
                  )}

                  {/* Primary & job controls */}
                  <div className="backup-action-cluster">
                    {isLatestRunning && latestJob ? (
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
                    ) : isLatestResumable && latestJob ? (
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
                    ) : (
                      <>
                        <button
                          type="button"
                          className="btn btn-primary"
                          disabled={
                            isBusy ||
                            isImportingCopies ||
                            !hasSavedDestination ||
                            Boolean(activeJob) ||
                            (needsRecoveryKey && (!hasUsableRecoveryKey || keyFailedForBackup))
                          }
                          onClick={() => void handlePrimaryBackupAction()}
                        >
                          <Play size={14} aria-hidden="true" /> {primaryActionLabel}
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
                        Save or enter your recovery key in Step 2 above first.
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
                          onClick={() => void handlePrimaryBackupAction()}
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

                  {/* Per-destination multi-copy outcomes */}
                  {Object.keys(batchOutcomes).length > 0 && (
                    <div className="backup-step-body">
                      {verifiedBatchEntries.length > 0 && (
                        <div className="backup-inline-confirm" role="status">
                          <ShieldCheck size={18} aria-hidden="true" />
                          <div className="backup-callout-content">
                            <strong>Saved to</strong>
                            {verifiedBatchEntries.map((entry) => {
                              const verifiedCount = entry.verifiedFileCount ?? readyCopyCount
                              const nWord = getMediaNoun(backupSummary, verifiedCount)
                              const includedLabel =
                                backupSummary?.photoCount !== undefined &&
                                unavailableCount === 0 &&
                                verifiedCount === totalMediaCount
                                  ? typedAllLabel
                                  : `${verifiedCount} ${nWord}`
                              return (
                                <span key={entry.destinationId}>
                                  {verifiedCount > 0 && !entry.isCatalogOnly
                                    ? `${includedLabel} backed up to ${entry.destinationName}. We checked each copy and all ${verifiedCount} match your originals.`
                                    : `Library information backed up to ${entry.destinationName}.`}
                                </span>
                              )
                            })}
                          </div>
                        </div>
                      )}

                      {Object.values(batchOutcomes).some((o) => o.status !== 'verified') && (
                        <ul className="backup-dest-outcome-list">
                          {Object.values(batchOutcomes)
                            .filter((o) => o.status !== 'verified')
                            .map((o) => (
                              <li key={o.destinationId} className="backup-dest-outcome-item">
                                <span>
                                  <strong>{o.destinationName}:</strong>{' '}
                                  {o.message ??
                                    (o.status === 'running'
                                      ? 'Saving…'
                                      : o.status === 'checking'
                                        ? 'Checking backup…'
                                        : 'Did not finish')}
                                </span>
                                {(o.status === 'failed' || o.status === 'paused') && (
                                  <button
                                    type="button"
                                    className="btn btn-secondary"
                                    disabled={isBusy}
                                    onClick={() => {
                                      const destObj = destinations.find(
                                        (d) => d.id === o.destinationId
                                      )
                                      if (destObj) {
                                        void executeBackupForDestinations(
                                          [destObj],
                                          activeRecoveryKeyForBackup.trim()
                                        )
                                      }
                                    }}
                                  >
                                    Retry
                                  </button>
                                )}
                              </li>
                            ))}
                        </ul>
                      )}
                    </div>
                  )}

                  {/* Single-destination / persisted outcome */}
                  {Object.keys(batchOutcomes).length === 0 && (
                    <>
                      {verificationFailure ? (
                        <div className="backup-split-outcome">
                          <div className="backup-callout backup-callout-success" role="status">
                            <CheckCircle2 size={16} aria-hidden="true" />
                            <span>Save finished — your backup was written.</span>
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
                              {latestVerifiedInfo &&
                              selectedDestination &&
                              readyCopyCount > 0 &&
                              !backupSummary?.isCatalogOnly
                                ? `${backupSummary?.photoCount !== undefined && unavailableCount === 0 && readyCopyCount === totalMediaCount ? typedAllLabel : `${readyCopyCount} ${getMediaNoun(backupSummary, readyCopyCount)}`} backed up to ${selectedDestination.name}. We checked each copy and all ${readyCopyCount} match your originals.`
                                : latestJob
                                  ? getPlainJobHeadline(latestJob)
                                  : 'Backup saved'}
                            </span>
                            {latestVerifiedInfo && (
                              <span className="backup-verified-pill">
                                <ShieldCheck size={14} aria-hidden="true" />
                                Backup verified on{' '}
                                {formatTimestamp(latestVerifiedInfo.verifiedAtMs)}
                              </span>
                            )}
                          </div>
                        )
                      )}
                    </>
                  )}
                </div>
              )}
            </article>

            {/* Backup History (compact, technical details under Show details) */}
            {selectedDestination && (
              <article className="backup-card" aria-labelledby="backup-history-heading">
                <div className="backup-card-header">
                  <div>
                    <h3 id="backup-history-heading">Backup History</h3>
                    <p className="backup-card-subtitle">
                      Past backups saved to {selectedDestination.name}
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
                        : `This backup location is currently disconnected (${repoLoadError}). Reconnect it to check past backups.`}
                    </span>
                  </div>
                )}

                {historyItems.length === 0 ? (
                  <p className="backup-muted-note">No backups saved here yet.</p>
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
                                    {rp?.isComplete ? 'Saved' : 'Incomplete'}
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
                                  ? formatSavedCopyCount(rp.vaultCopyCount, {
                                      isLockedEncrypted: isLockedEncryptedSnapshot(rp),
                                      hasVaultName: rp.vaultName !== null
                                    })
                                  : 'Connect this location to view saved copies'}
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
                                Show details
                              </button>
                            </div>
                          </div>

                          {isExpanded && (
                            <div className="backup-details-drawer">
                              <div>
                                <span>Backup ID: </span>
                                <code>{snapshotId}</code>
                              </div>
                              <div>
                                <span>Backup parts: </span>
                                <code>
                                  {job
                                    ? `${job.completedObjectCount}/${job.totalObjectCount}`
                                    : (rp?.totalObjectCount ?? '—')}
                                </code>
                              </div>
                              {job && (
                                <div>
                                  <span>New / Reused: </span>
                                  <code>
                                    new: {job.writtenChunkCount}, reused: {job.reusedChunkCount}
                                  </code>
                                </div>
                              )}
                              <div>
                                <span>Total size: </span>
                                <code>
                                  {formatSizeMbGb(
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
                    ? 'Use saved backup location'
                    : 'Choose another backup folder'}
                </button>
              </div>

              <div className="backup-step-body">
                {useCustomRestoreSource ? (
                  <div className="backup-field-row">
                    <label style={{ flex: 1, minWidth: '240px' }}>
                      Backup folder
                      <input
                        type="text"
                        value={restoreRepoDir}
                        onChange={(e) => {
                          setRestoreRepoDir(e.target.value)
                          restoreLoadSeqRef.current += 1
                          setRestoreRecoveryPoints([])
                          setRestoreLoadedRepoDir('')
                          setSelectedRestoreSnapshotId('')
                          setRestoreError(null)
                        }}
                        placeholder="E:\PersonalVaultBackup"
                        style={{ width: '100%' }}
                      />
                    </label>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={() =>
                        void handleBrowseFolder('Choose your backup folder', (dir) => {
                          setRestoreRepoDir(dir)
                          void loadRecoveryPointsForDir(dir, true)
                        })
                      }
                    >
                      <FolderOpen size={14} aria-hidden="true" /> Browse…
                    </button>
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={!restoreRepoDir.trim() || isBusy}
                      onClick={() => void loadRecoveryPointsForDir(restoreRepoDir, true)}
                    >
                      <RefreshCw size={14} aria-hidden="true" /> Load backups
                    </button>
                  </div>
                ) : selectedDestination ? (
                  <div className="backup-inline-confirm" role="status">
                    <CheckCircle2 size={15} aria-hidden="true" />
                    <span>
                      Checking backups in <strong>{selectedDestination.name}</strong> (
                      {getDestinationLocationLabel(selectedDestination)})
                    </span>
                  </div>
                ) : (
                  <div className="backup-action-cluster">
                    {driveAvailable && !isDriveConnected && (
                      <button
                        type="button"
                        className="btn btn-primary"
                        disabled={isBusy}
                        onClick={() => void handleConnectGoogleDrive()}
                      >
                        <LogIn size={14} aria-hidden="true" /> Connect Google Drive to find backups
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={() => setUseCustomRestoreSource(true)}
                    >
                      <FolderOpen size={14} aria-hidden="true" /> Choose a backup folder on this
                      computer
                    </button>
                  </div>
                )}

                {isRestoreSourceDisconnected && (
                  <div className="backup-callout backup-callout-error" role="alert">
                    <XCircle size={16} aria-hidden="true" />
                    <div className="backup-callout-content">
                      <span>
                        {isRateLimitedJobOrError(null, repoLoadError)
                          ? getRateLimitUserMessage(repoLoadError)
                          : `Backup location is disconnected (${repoLoadError}).`}
                      </span>
                      <button
                        type="button"
                        className="btn btn-secondary"
                        onClick={() => {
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
                      >
                        Retry
                      </button>
                    </div>
                  </div>
                )}

                {restoreSourceNeedsReload && (
                  <div className="backup-callout backup-callout-warning" role="status">
                    <AlertTriangle size={16} aria-hidden="true" />
                    <span>Click Load backups to view backups in this folder.</span>
                  </div>
                )}

                {isRestoreSourceSynced && restoreRecoveryPoints.length === 0 ? (
                  <p className="backup-muted-note">No backups found in this location yet.</p>
                ) : (
                  <div
                    className="backup-restore-choice-list"
                    role="radiogroup"
                    aria-label="Backups"
                  >
                    {restoreRecoveryPoints.map((rp, index) => {
                      const isSelected = rp.snapshotId === selectedRestoreSnapshotId
                      const verifiedInfo = desiredRestoreKey
                        ? (verifiedByKey[`${desiredRestoreKey}::${rp.snapshotId}`] ?? null)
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
                              name="restore-snapshot"
                              disabled={!rp.isComplete}
                              checked={isSelected}
                              onChange={() => {
                                setSelectedRestoreSnapshotId(rp.snapshotId)
                                setRestoreKeyError(null)
                                setRestoreError(null)
                              }}
                            />
                            <div>
                              <div className="backup-restore-choice-title">
                                <strong>
                                  {formatTimestamp(rp.completedAtMs ?? rp.createdAtMs)}
                                </strong>
                                {index === 0 && rp.isComplete && (
                                  <span className="backup-latest-pill">Latest backup</span>
                                )}
                              </div>
                              <div className="backup-restore-choice-sub">
                                {formatSavedCopyCount(rp.vaultCopyCount, {
                                  isLockedEncrypted: isLockedEncryptedSnapshot(rp),
                                  hasVaultName: rp.vaultName !== null
                                })}
                                {rp.vaultName ? ` (${rp.vaultName})` : ''} •{' '}
                                {formatSizeMbGb(rp.totalLogicalBytes)}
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
                      explanation="Encrypted backups require the recovery key or phrase created when backing up. Personal Vault checks it once and keeps it out of logs and settings."
                    />
                  </h3>
                  <StepBadge state={recoverStep2State} />
                </div>
              </div>

              {!isRecoverStep1Done ? (
                <p className="backup-step-compact-note">Choose a backup in Step 1 first.</p>
              ) : restoreResult ? (
                <div className="backup-inline-confirm" role="status">
                  <CheckCircle2 size={16} aria-hidden="true" />
                  <span>
                    <strong>Key accepted</strong>
                  </span>
                </div>
              ) : !restoreRequiresKey ? (
                <div className="backup-inline-confirm" role="status">
                  <CheckCircle2 size={16} aria-hidden="true" />
                  <span>No recovery key needed for this unencrypted local backup.</span>
                </div>
              ) : (
                <div className="backup-step-body">
                  <p className="backup-step-guidance">
                    Enter your recovery key or original recovery phrase once to unlock and verify
                    your backup.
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

                  {restoreRecoverySecret.trim() && !restoreKeyError && !isRecovering && (
                    <div className="backup-inline-confirm" role="status">
                      <CheckCircle2 size={15} aria-hidden="true" />
                      <span>Click Recover my library to check your key and open your backup.</span>
                    </div>
                  )}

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
                      explanation="Launches a separate Personal Vault window showing your recovered photos and library without changing or replacing your active library."
                    />
                  </h3>
                  <StepBadge state={recoverStep3State} />
                </div>
              </div>

              {!isRecoverStep1Done ? (
                <p className="backup-step-compact-note">Choose a backup in Step 1 first.</p>
              ) : (
                <div className="backup-step-body">
                  {!restoreResult && (
                    <>
                      <div className="backup-inline-confirm" role="status">
                        <CheckCircle2 size={15} aria-hidden="true" />
                        <span>
                          {useCustomRestorePath
                            ? 'Saving recovered library to your custom folder below.'
                            : 'Personal Vault will place the recovered library in a separate app-managed folder automatically.'}
                        </span>
                      </div>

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
                        <div className="backup-step-body">
                          <div className="backup-field-row">
                            <label style={{ flex: 1, minWidth: '240px' }}>
                              Restore Location
                              <input
                                type="text"
                                value={restoreLocationDir}
                                onChange={(e) => setRestoreLocationDir(e.target.value)}
                                placeholder="D:\PersonalVaultRestored"
                                style={{ width: '100%' }}
                              />
                            </label>
                            <button
                              type="button"
                              className="btn btn-secondary"
                              onClick={() =>
                                void handleBrowseFolder(
                                  'Choose an empty restore folder',
                                  setRestoreLocationDir
                                )
                              }
                            >
                              <FolderOpen size={14} aria-hidden="true" /> Browse…
                            </button>
                          </div>

                          {restoreLocationDir.trim() && (
                            <div className="backup-restore-subfolders">
                              <div>
                                <span>Profile: </span>
                                <code>{joinChildPath(restoreLocationDir, 'profile')}</code>
                              </div>
                              {getSnapshotVaultState(selectedRestoreChoice) !== 'metadata_only' && (
                                <div>
                                  <span>Photo copies: </span>
                                  <code>{joinChildPath(restoreLocationDir, 'vault')}</code>
                                </div>
                              )}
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
                            isRecovering ||
                            !isRestoreSourceSynced ||
                            !selectedRestoreSnapshotId ||
                            (restoreRequiresKey && !restoreRecoverySecret.trim()) ||
                            (useCustomRestorePath && !restoreLocationDir.trim())
                          }
                          onClick={() => void handleRestoreFiles()}
                        >
                          {isRecovering ? (
                            <>
                              <Loader2 size={14} className="spin-icon" aria-hidden="true" />{' '}
                              Checking your key and recovering…
                            </>
                          ) : (
                            <>
                              <RotateCcw size={14} aria-hidden="true" /> Recover my library
                            </>
                          )}
                        </button>
                      </div>

                      {isRecovering && (
                        <div className="backup-inline-confirm" role="status">
                          <Loader2 size={15} className="spin-icon" aria-hidden="true" />
                          <span>Checking your recovery key and restoring your library…</span>
                        </div>
                      )}

                      {restoreRequiresKey && !restoreRecoverySecret.trim() && !isRecovering && (
                        <div className="backup-inline-hint">
                          Enter your recovery key in Step 2 above to recover this backup.
                        </div>
                      )}
                    </>
                  )}

                  {restoreError && (
                    <div className="backup-callout backup-callout-error" role="alert">
                      <XCircle size={16} aria-hidden="true" />
                      <div className="backup-callout-content">
                        <span>{restoreError}</span>
                        <button
                          type="button"
                          className="btn btn-secondary"
                          disabled={isBusy || isRecovering}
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
                          <strong>{formatRecoveredSummaryHeadline(restoreResult)}</strong>
                        </span>
                      </div>

                      <p className="backup-muted-note">
                        Opens your recovered photos in a separate Personal Vault window. Your
                        original library stays intact.
                      </p>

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
                        <button
                          type="button"
                          className="backup-link-btn"
                          onClick={() => {
                            setRestoreResult(null)
                            setOpenLibraryConfirm(null)
                            setOpenLibraryError(null)
                            setRestoreKeyError(null)
                            setShowRestoreDetails(false)
                          }}
                        >
                          Recover another backup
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
                          Show details
                        </button>
                        {showRestoreDetails && (
                          <div className="backup-details-drawer" style={{ marginTop: '8px' }}>
                            <div>
                              <span>Files restored: </span>
                              <code>{restoreResult.verifiedFileCount} files restored</code>
                            </div>
                            <div>
                              <span>Restored profile: </span>
                              <code>{restoreResult.restoredProfilePath}</code>
                            </div>
                            {restoreResult.restoredVaultPath && (
                              <div>
                                <span>Restored folder: </span>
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

            {/* Collapsible More recovery options (existing photo-copy folder rebuild) */}
            <article className="backup-card" data-testid="recover-from-vault-section">
              <div className="backup-card-header">
                <div>
                  <h3>More recovery options</h3>
                  <p className="backup-card-subtitle">
                    Rebuild library information from an existing photo-copy folder if you do not
                    have a saved backup.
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
                  Recover from an existing folder
                </button>
              </div>

              {showMoreRecoveryOptions && (
                <div className="backup-restore-body">
                  <div className="backup-callout backup-callout-warning" role="note">
                    <AlertTriangle size={16} aria-hidden="true" />
                    <span>
                      <strong>Scope note:</strong> Rebuilding from an existing folder restores saved
                      copies and file facts only. Ratings, tags, and collections require a full
                      backup above.
                    </span>
                  </div>

                  <div className="backup-form-grid">
                    <div className="backup-field-row">
                      <label
                        htmlFor="recover-vault-dir-input"
                        style={{ flex: 1, minWidth: '220px' }}
                      >
                        Existing photo-copy folder
                        <input
                          id="recover-vault-dir-input"
                          data-testid="recover-vault-dir-input"
                          type="text"
                          placeholder="E:\PersonalVault"
                          value={recoverVaultDir}
                          onChange={(e) => setRecoverVaultDir(e.target.value)}
                          style={{ width: '100%' }}
                        />
                      </label>
                      <button
                        type="button"
                        className="btn btn-secondary"
                        onClick={() =>
                          void handleBrowseFolder(
                            'Choose existing photo-copy folder',
                            setRecoverVaultDir
                          )
                        }
                      >
                        <FolderOpen size={14} aria-hidden="true" /> Browse…
                      </button>
                    </div>

                    <div className="backup-field-row">
                      <label
                        htmlFor="recover-target-profile-input"
                        style={{ flex: 1, minWidth: '220px' }}
                      >
                        New empty profile folder
                        <input
                          id="recover-target-profile-input"
                          data-testid="recover-profile-dir-input"
                          type="text"
                          placeholder="D:\RecoveredProfile"
                          value={recoverTargetProfileDir}
                          onChange={(e) => setRecoverTargetProfileDir(e.target.value)}
                          style={{ width: '100%' }}
                        />
                      </label>
                      <button
                        type="button"
                        className="btn btn-secondary"
                        onClick={() =>
                          void handleBrowseFolder(
                            'Choose an empty folder for recovery',
                            setRecoverTargetProfileDir
                          )
                        }
                      >
                        <FolderOpen size={14} aria-hidden="true" /> Browse…
                      </button>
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
                        <RotateCcw size={14} aria-hidden="true" /> Rebuild library information
                      </button>
                    </div>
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
                          Recovered {recoverResult.recoveredVaultCopies} saved{' '}
                          {recoverResult.recoveredVaultCopies === 1 ? 'copy' : 'copies'} for{' '}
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
