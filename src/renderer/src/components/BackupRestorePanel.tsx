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
  BackupDestinationStatusDto,
  BackupFreshnessStatusDto,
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
type BackupWizardStep =
  'overview' | 'choose_destination' | 'recovery_key' | 'review_backup' | 'verified'
type RecoverWizardStep = 'choose_backup' | 'enter_key' | 'confirm_restore' | 'recovered'
type DriveExistingKeyChoice = 'continue' | 'separate'
type StepVisualState =
  | 'done'
  | 'backup_verified'
  | 'action_needed'
  | 'ready'
  | 'checking_folder'
  | 'key_entered'
  | 'copying_photos'
  | 'backing_up'
  | 'checking_backup'
  | 'upcoming'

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
  readonly wasPartial?: boolean
  readonly missingCount?: number
  readonly totalLibraryCount?: number
  readonly isCatalogOnly?: boolean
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

function normalizeComparePath(raw: string): string {
  const trimmed = raw.trim()
  const replaced = trimmed.replace(/\//g, '\\').replace(/\\+$/, '')
  const restoredRoot = replaced === '' && trimmed.startsWith('\\') ? '\\' : replaced
  const withDriveSlash = /^[a-zA-Z]:$/.test(restoredRoot) ? `${restoredRoot}\\` : restoredRoot
  const isWinLike =
    (typeof process !== 'undefined' && process.platform === 'win32') ||
    /^[a-zA-Z]:/.test(withDriveSlash) ||
    withDriveSlash.startsWith('\\\\')
  return isWinLike ? withDriveSlash.toLowerCase() : withDriveSlash
}

function pathsOverlap(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a?.trim() || !b?.trim()) return false
  const na = normalizeComparePath(a)
  const nb = normalizeComparePath(b)
  if (!na || !nb) return false
  if (na === nb) return true
  const naPrefix = na.endsWith('\\') ? na : `${na}\\`
  const nbPrefix = nb.endsWith('\\') ? nb : `${nb}\\`
  return na.startsWith(nbPrefix) || nb.startsWith(naPrefix)
}

function formatLocalOverlapOrContainmentError(rawMessage: string): string {
  if (/registered vault|vault/i.test(rawMessage)) {
    return 'This backup folder overlaps the folder where Personal Vault keeps your photo copies. Saving backups inside your copy folder puts both copies at risk. Choose another folder.'
  }
  if (/source root/i.test(rawMessage)) {
    return 'This backup folder overlaps one of your original photo folders. Choose a separate folder so your originals stay safe.'
  }
  if (/app-owned data storage/i.test(rawMessage)) {
    return 'This folder is reserved for Personal Vault app files. Choose another folder for your backups.'
  }
  return rawMessage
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
    return `Google Drive · ${dest.name}`
  }
  return dest.targetPath ? `${dest.name} (${dest.targetPath})` : dest.name
}

const RECOVERY_KEY_HELP_TEXT =
  'A recovery key or phrase unlocks your encrypted Personal Vault backup and library database so you can restore photos and notes on a new PC. You created or entered it when setting up that encrypted backup folder (check saved files named personal-vault-recovery-key.txt, your password manager, or a printed copy). Example format: PVK-XXXX-XXXX-XXXX-XXXX-XXXX.'

function getConcreteVerifyExplanation(locationLabel: string): string {
  return `Personal Vault reads back the saved backup from ${locationLabel} (unlocking it with your recovery key if encrypted), compares every saved photo, document, and sidecar file against its recorded SHA-256 checksum and byte size, and opens the library database read-only to confirm its structure is intact. Restoring into a separate recovered library is a separate step.`
}

function getFreshnessBadgeMeta(freshness: BackupFreshnessStatusDto): {
  readonly label: string
  readonly className: string
} {
  switch (freshness) {
    case 'up_to_date':
      return {
        label: 'Up to date',
        className: 'backup-step-status backup-step-status-done'
      }
    case 'changes_to_back_up':
      return {
        label: 'Changes to back up',
        className: 'backup-step-status backup-step-status-action'
      }
    case 'disconnected':
      return {
        label: 'Connect this drive to check',
        className: 'backup-step-status backup-step-status-error'
      }
    case 'unknown':
      return {
        label: 'Freshness unknown',
        className: 'backup-step-status backup-step-status-neutral'
      }
    case 'never_backed_up':
    default:
      return {
        label: 'No backup here yet',
        className: 'backup-step-status backup-step-status-upcoming'
      }
  }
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
  switch (state) {
    case 'backup_verified':
      return (
        <span className="backup-step-status backup-step-status-done">
          <ShieldCheck size={14} aria-hidden="true" />
          Backup verified
        </span>
      )
    case 'done':
      return (
        <span className="backup-step-status backup-step-status-done">
          <CheckCircle2 size={14} aria-hidden="true" />
          Done
        </span>
      )
    case 'ready':
      return (
        <span className="backup-step-status backup-step-status-ready">
          <CheckCircle2 size={14} aria-hidden="true" />
          Ready
        </span>
      )
    case 'action_needed':
      return (
        <span className="backup-step-status backup-step-status-action">
          <AlertTriangle size={14} aria-hidden="true" />
          Action needed
        </span>
      )
    case 'checking_folder':
      return (
        <span className="backup-step-status backup-step-status-neutral">
          <Loader2 size={14} className="spin-icon" aria-hidden="true" />
          Checking folder
        </span>
      )
    case 'key_entered':
      return (
        <span className="backup-step-status backup-step-status-neutral">
          <KeyRound size={14} aria-hidden="true" />
          Key entered
        </span>
      )
    case 'copying_photos':
      return (
        <span className="backup-step-status backup-step-status-ready">
          <Loader2 size={14} className="spin-icon" aria-hidden="true" />
          Copying photos
        </span>
      )
    case 'backing_up':
      return (
        <span className="backup-step-status backup-step-status-ready">
          <Loader2 size={14} className="spin-icon" aria-hidden="true" />
          Backing up
        </span>
      )
    case 'checking_backup':
      return (
        <span className="backup-step-status backup-step-status-ready">
          <Loader2 size={14} className="spin-icon" aria-hidden="true" />
          Checking backup
        </span>
      )
    case 'upcoming':
      return <span className="backup-step-status backup-step-status-upcoming">Waiting</span>
  }
}

function CompletedStepBar({
  label,
  summary,
  onChange,
  changeLabel = 'Change',
  badge
}: {
  readonly label: string
  readonly summary: string
  readonly onChange?: () => void
  readonly changeLabel?: string
  readonly badge?: StepVisualState
}) {
  return (
    <div className="backup-summary-chip">
      <div className="backup-summary-chip-main">
        <CheckCircle2 size={16} className="backup-summary-chip-icon" aria-hidden="true" />
        <span>
          <strong>{label}:</strong> {summary}
        </span>
        {badge && <StepBadge state={badge} />}
      </div>
      {onChange && (
        <button type="button" className="backup-link-btn" onClick={onChange}>
          {changeLabel}
        </button>
      )}
    </div>
  )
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
  const [hasLoadedInitialState, setHasLoadedInitialState] = useState<boolean>(false)
  const [backupWizardStep, setBackupWizardStep] = useState<BackupWizardStep>('choose_destination')
  const [recoverWizardStep, setRecoverWizardStep] = useState<RecoverWizardStep>('choose_backup')

  // Local folder setup + Advanced settings
  const [showLocalSetupForm, setShowLocalSetupForm] = useState<boolean>(false)
  const [showBackupSettings, setShowBackupSettings] = useState<boolean>(false)
  const [showDestinationSpeedAdvanced, setShowDestinationSpeedAdvanced] = useState<boolean>(false)
  const [storageMode, setStorageMode] = useState<'local' | 'google_drive'>('local')
  const [localAddKind, setLocalAddKind] = useState<'usb' | 'another'>('usb')
  const [destName, setDestName] = useState<string>('Personal Vault Backup')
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
  const [generatedKeyCreatedAtMs, setGeneratedKeyCreatedAtMs] = useState<number>(() => Date.now())
  const [useOwnKeyPhrase, setUseOwnKeyPhrase] = useState<boolean>(false)
  const [showKeyAdvanced, setShowKeyAdvanced] = useState<boolean>(false)
  const [driveExistingKeyChoice, setDriveExistingKeyChoice] =
    useState<DriveExistingKeyChoice>('continue')
  const [showForgotKeyInfo, setShowForgotKeyInfo] = useState<boolean>(false)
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
  const [keyCopyError, setKeyCopyError] = useState<string | null>(null)
  const [keyStepError, setKeyStepError] = useState<string | null>(null)
  const [keyFailedForBackup, setKeyFailedForBackup] = useState<boolean>(false)
  const [showFileError, setShowFileError] = useState<string | null>(null)
  const [togglingExcludedSha, setTogglingExcludedSha] = useState<string | null>(null)
  const [exclusionError, setExclusionError] = useState<string | null>(null)
  const [newSeparateFolderName, setNewSeparateFolderName] = useState<string>('')
  const [isCreatingSeparateFolder, setIsCreatingSeparateFolder] = useState<boolean>(false)
  const [separateFolderError, setSeparateFolderError] = useState<string | null>(null)
  const [separateFolderConfirm, setSeparateFolderConfirm] = useState<string | null>(null)
  const [showCopyFolderDetails, setShowCopyFolderDetails] = useState<boolean>(false)

  // Restore recovery key state (asked once)
  const [restoreRecoverySecret, setRestoreRecoverySecret] = useState<string>('')
  const [showRestoreKey, setShowRestoreKey] = useState<boolean>(false)
  const [restoreKeyError, setRestoreKeyError] = useState<string | null>(null)
  const [isRecovering, setIsRecovering] = useState<boolean>(false)

  // Destinations, multi-destination selection, summary, jobs
  const [destinations, setDestinations] = useState<readonly BackupDestinationRecordDto[]>([])
  const [destinationStatuses, setDestinationStatuses] = useState<
    readonly BackupDestinationStatusDto[]
  >([])
  const [selectedDestId, setSelectedDestId] = useState<string>('')
  const [selectedRestoreDestId, setSelectedRestoreDestId] = useState<string>('')
  const [includedDestIds, setIncludedDestIds] = useState<readonly string[]>([])
  const [backupSummary, setBackupSummary] = useState<BackupSummaryDto | null>(null)
  const [activeVault, setActiveVault] = useState<VaultRecord | null>(null)
  const [jobs, setJobs] = useState<readonly BackupJobRecordDto[]>([])
  const [activeJob, setActiveJob] = useState<BackupJobRecordDto | null>(null)
  const [requestedJob, setRequestedJob] = useState<BackupJobRecordDto | null>(null)
  const [batchOutcomes, setBatchOutcomes] = useState<Record<string, BatchDestinationOutcome>>({})
  const [isBatchRunning, setIsBatchRunning] = useState<boolean>(false)
  const refreshVersion = useRef(0)

  // Pre-backup copy folder, missing files consent, & key-file exclusion
  const [copyFolderInspection, setCopyFolderInspection] =
    useState<BackupInspectCopyFolderResponse | null>(null)
  const [copyFolderError, setCopyFolderError] = useState<string | null>(null)
  const [copyFolderCancelNote, setCopyFolderCancelNote] = useState<string | null>(null)
  const [importProgress, setImportProgress] = useState<VaultImportProgress | null>(null)
  const [isImportingCopies, setIsImportingCopies] = useState<boolean>(false)
  const [importOutcomeNote, setImportOutcomeNote] = useState<string | null>(null)
  const [importReadyNote, setImportReadyNote] = useState<string | null>(null)
  const [importError, setImportError] = useState<string | null>(null)
  const [confirmPartialBackup, setConfirmPartialBackup] = useState<boolean>(false)
  const [excludedFlaggedKeyIds, setExcludedFlaggedKeyIds] = useState<readonly string[]>([])
  const [backupHistoryExpanded, setBackupHistoryExpanded] = useState<boolean>(false)

  // Recovery points & verification state
  const [repoDir, setRepoDir] = useState<string>('')
  const [repoLoadState, setRepoLoadState] = useState<RepoLoadState>('idle')
  const [repoLoadTargetKey, setRepoLoadTargetKey] = useState<string>('')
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
  const hasAutoInitializedStepRef = useRef<boolean>(false)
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
    wasPartial: boolean
    missingCount: number
    totalLibraryCount: number
    isCatalogOnly: boolean
  } | null>(null)
  const verifyInFlightSnapshotRef = useRef<string | null>(null)

  const importOutcomeWaiterRef = useRef<{
    resolve: (evt: VaultImportProgress) => void
  } | null>(null)

  // Focus refs for accessible step heading transitions & interactive controls
  const step1HeadingRef = useRef<HTMLHeadingElement>(null)
  const step2HeadingRef = useRef<HTMLHeadingElement>(null)
  const step3HeadingRef = useRef<HTMLHeadingElement>(null)
  const step4HeadingRef = useRef<HTMLHeadingElement>(null)
  const recoverStep1HeadingRef = useRef<HTMLHeadingElement>(null)
  const recoverStep2HeadingRef = useRef<HTMLHeadingElement>(null)
  const recoverStep3HeadingRef = useRef<HTMLHeadingElement>(null)
  const recoverStep4HeadingRef = useRef<HTMLHeadingElement>(null)
  const backupSecretInputRef = useRef<HTMLInputElement>(null)
  const destPathInputRef = useRef<HTMLInputElement>(null)
  const restoreSecretInputRef = useRef<HTMLInputElement>(null)
  const openRecoveredBtnRef = useRef<HTMLButtonElement>(null)
  const copyFolderBoxRef = useRef<HTMLDivElement>(null)

  const pendingFocusBackupStepRef = useRef<BackupWizardStep | null>(null)
  const pendingFocusRecoverStepRef = useRef<RecoverWizardStep | null>(null)

  const focusBackupStepHeading = useCallback((step: BackupWizardStep) => {
    pendingFocusBackupStepRef.current = step
  }, [])

  const focusRecoverStepHeading = useCallback((step: RecoverWizardStep) => {
    pendingFocusRecoverStepRef.current = step
  }, [])

  useEffect(() => {
    const target = pendingFocusBackupStepRef.current
    if (!target || target !== backupWizardStep) return
    pendingFocusBackupStepRef.current = null
    if (target === 'choose_destination') step1HeadingRef.current?.focus()
    else if (target === 'recovery_key') step2HeadingRef.current?.focus()
    else if (target === 'review_backup') step3HeadingRef.current?.focus()
    else if (target === 'verified') step4HeadingRef.current?.focus()
  }, [backupWizardStep, hasLoadedInitialState])

  useEffect(() => {
    const target = pendingFocusRecoverStepRef.current
    if (!target || target !== recoverWizardStep) return
    pendingFocusRecoverStepRef.current = null
    if (target === 'choose_backup') recoverStep1HeadingRef.current?.focus()
    else if (target === 'enter_key') recoverStep2HeadingRef.current?.focus()
    else if (target === 'confirm_restore') recoverStep3HeadingRef.current?.focus()
    else if (target === 'recovered') recoverStep4HeadingRef.current?.focus()
  }, [recoverWizardStep])

  useEffect(() => {
    return () => {
      pendingVerifyRef.current = null
    }
  }, [])

  const selectedDestination = useMemo(
    () => destinations.find((d) => d.id === selectedDestId) ?? null,
    [destinations, selectedDestId]
  )

  const selectedRestoreDest = useMemo(
    () => destinations.find((d) => d.id === selectedRestoreDestId) ?? selectedDestination,
    [destinations, selectedRestoreDestId, selectedDestination]
  )

  const destinationStatusById = useMemo(
    () => new Map(destinationStatuses.map((s) => [s.destinationId, s])),
    [destinationStatuses]
  )

  const getDestDisplayLabel = useCallback(
    (dest: BackupDestinationRecordDto | null | undefined): string => {
      if (!dest) return 'your backup location'
      return destinationStatusById.get(dest.id)?.displayLabel ?? getDestinationLocationLabel(dest)
    },
    [destinationStatusById]
  )

  const selectedDestStatus = selectedDestination
    ? (destinationStatusById.get(selectedDestination.id) ?? null)
    : null

  const includedDestinations = useMemo(() => {
    const picked = destinations.filter((d) => includedDestIds.includes(d.id))
    if (picked.length > 0) return picked
    return selectedDestination ? [selectedDestination] : []
  }, [destinations, includedDestIds, selectedDestination])

  const currentTargetKey = getDestinationTargetKey(selectedDestination, repoDir)
  const desiredRestoreKey = useCustomRestoreSource
    ? restoreRepoDir.trim()
      ? `dir:${restoreRepoDir.trim()}`
      : ''
    : getDestinationTargetKey(selectedRestoreDest, selectedRestoreDest?.targetPath ?? '')

  const destinationsRef = useRef(destinations)
  const selectedDestIdRef = useRef(selectedDestId)
  const selectedRestoreDestIdRef = useRef(selectedRestoreDestId)
  const selectedDestinationRef = useRef(selectedDestination)
  const includedDestIdsRef = useRef(includedDestIds)
  const repoDirRef = useRef(repoDir)
  const currentTargetKeyRef = useRef(currentTargetKey)
  const desiredRestoreKeyRef = useRef(desiredRestoreKey)
  const useCustomRestoreSourceRef = useRef(useCustomRestoreSource)
  const backupSummaryRef = useRef<BackupSummaryDto | null>(null)
  const backupWizardStepRef = useRef<BackupWizardStep>(backupWizardStep)

  useEffect(() => {
    destinationsRef.current = destinations
    selectedDestIdRef.current = selectedDestId
    selectedRestoreDestIdRef.current = selectedRestoreDestId
    selectedDestinationRef.current = selectedDestination
    includedDestIdsRef.current = includedDestIds
    repoDirRef.current = repoDir
    currentTargetKeyRef.current = currentTargetKey
    desiredRestoreKeyRef.current = desiredRestoreKey
    useCustomRestoreSourceRef.current = useCustomRestoreSource
    backupSummaryRef.current = backupSummary
    backupWizardStepRef.current = backupWizardStep
  }, [
    destinations,
    selectedDestId,
    selectedRestoreDestId,
    selectedDestination,
    includedDestIds,
    repoDir,
    currentTargetKey,
    desiredRestoreKey,
    useCustomRestoreSource,
    backupSummary,
    backupWizardStep
  ])

  const driveAvailable = isGoogleDriveFeatureAvailable(gdriveAuth)
  const isDriveConnected = gdriveAuth?.status === 'connected'

  // Candidate local copy folders used for overlap protection on selection, save, and reload
  const copyFolderOverlapRoots: string[] = []
  if (activeVault?.vaultPath?.trim()) copyFolderOverlapRoots.push(activeVault.vaultPath.trim())
  if (copyFolderInspection?.recommendedFolderPath?.trim()) {
    copyFolderOverlapRoots.push(copyFolderInspection.recommendedFolderPath.trim())
  }

  const detectLocalOverlapError = (candidatePath: string | null | undefined): string | null => {
    const trimmed = candidatePath?.trim()
    if (!trimmed) return null
    if (copyFolderOverlapRoots.some((root) => pathsOverlap(trimmed, root))) {
      return 'Choose another folder — this folder overlaps where Personal Vault keeps its photo copies. Saving a backup inside your copy folder puts both copies at risk.'
    }
    return null
  }

  const liveLocalInputOverlapError =
    storageMode === 'local' && (showLocalSetupForm || showBackupSettings)
      ? detectLocalOverlapError(destPath)
      : null

  const conflictingSavedLocalDest =
    includedDestinations.find(
      (d) =>
        (d.kind === 'local_fs' || d.kind === 'drive_for_desktop') &&
        Boolean(detectLocalOverlapError(d.targetPath))
    ) ?? null
  const savedLocalOverlapError = conflictingSavedLocalDest
    ? detectLocalOverlapError(conflictingSavedLocalDest.targetPath)
    : null

  const clearDestinationScopedSecrets = useCallback(() => {
    pendingVerifyRef.current = null
    setBackupRecoverySecret('')
    setGeneratedRecoveryKey(generateReadableRecoveryKey())
    setGeneratedKeyCreatedAtMs(Date.now())
    setHasExportedGeneratedKey(false)
    setKeySavedFilePath(null)
    setKeySaveWarnings([])
    setKeyPrintRequested(false)
    setKeyConfirmedSaved(false)
    setKeyCopied(false)
    setKeyCopyError(null)
    setKeyStepError(null)
    setKeyFailedForBackup(false)
    setShowFileError(null)
    setExclusionError(null)
    setDriveExistingKeyChoice('continue')
    setShowForgotKeyInfo(false)
    setSeparateFolderError(null)
    setSeparateFolderConfirm(null)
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
          const fallbackLoaded = Boolean(
            targetKey && typeof window.api?.listRecoveryPoints !== 'function'
          )
          if (
            repoSeq !== null &&
            repoSeq === repoLoadSeqRef.current &&
            (!targetKey || targetKey === currentTargetKeyRef.current)
          ) {
            setRecoveryPoints([])
            setRepoLoadTargetKey(targetKey)
            setRepoLoadState(fallbackLoaded ? 'loaded' : 'idle')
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
          setRepoLoadTargetKey(targetKey)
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
          // Ignore delayed responses if user has already switched to a different destination/folder
          if (
            repoSeq !== null &&
            repoSeq === repoLoadSeqRef.current &&
            targetKey === currentTargetKeyRef.current
          ) {
            setRecoveryPoints(res.recoveryPoints)
            setRepoLoadTargetKey(targetKey)
            setRepoLoadState('loaded')
            setRepoLoadError(null)
          }
          if (
            restoreSeq !== null &&
            restoreSeq === restoreLoadSeqRef.current &&
            targetKey === desiredRestoreKeyRef.current
          ) {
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
          if (
            repoSeq !== null &&
            repoSeq === repoLoadSeqRef.current &&
            targetKey === currentTargetKeyRef.current
          ) {
            setRecoveryPoints([])
            setRepoLoadTargetKey(targetKey)
            setRepoLoadState('error')
            setRepoLoadError(msg)
          }
          if (
            restoreSeq !== null &&
            restoreSeq === restoreLoadSeqRef.current &&
            targetKey === desiredRestoreKeyRef.current
          ) {
            setRestoreRecoveryPoints([])
            setRestoreLoadedRepoDir('')
            setSelectedRestoreSnapshotId('')
          }
          if (
            forRestoreOnly &&
            restoreSeq === restoreLoadSeqRef.current &&
            targetKey === desiredRestoreKeyRef.current
          ) {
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
        setHasLoadedInitialState(true)
        return
      }
      const version = ++refreshVersion.current
      try {
        const [destList, destStatusList, jobPage, currentActive, authStatus, summary, vaultRes] =
          await Promise.all([
            window.api.listBackupDestinations(),
            typeof window.api?.getBackupDestinationStatuses === 'function'
              ? window.api.getBackupDestinationStatuses()
              : Promise.resolve([]),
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
          ])
        if (signal?.aborted || version !== refreshVersion.current) return
        const safeDests = Array.isArray(destList) ? destList : []
        const safeStatuses = Array.isArray(destStatusList) ? destStatusList : []
        const safeJobs = jobPage?.items ?? []
        setDestinations(safeDests)
        setDestinationStatuses(safeStatuses)
        setJobs(safeJobs)
        setActiveJob(currentActive ?? null)
        backupSummaryRef.current = summary ?? null
        setBackupSummary(summary ?? null)
        setActiveVault(vaultRes?.vault ?? null)
        if (authStatus) {
          setGdriveAuth(authStatus)
        }

        // Sync copy-folder inspection if no active vault yet (also needed for overlap checks before first backup)
        if (
          !vaultRes?.vault &&
          typeof window.api?.inspectPhotoCopyFolder === 'function' &&
          !copyFolderInspection
        ) {
          try {
            const inspected = await window.api.inspectPhotoCopyFolder({
              estimatedBytes: summary?.estimatedTotalBytes ?? 0
            })
            if (!signal?.aborted && version === refreshVersion.current) {
              setCopyFolderInspection(inspected)
            }
          } catch {
            // Best effort
          }
        }

        // Initialize included destinations cleanly to the active primary selection by default
        if (safeDests.length > 0) {
          const validIds = new Set(safeDests.map((d) => d.id))
          const currentIncluded = includedDestIdsRef.current.filter((id) => validIds.has(id))
          if (currentIncluded.length === 0) {
            const stored = readStoredIncludedDestinations()?.filter((id) => validIds.has(id)) ?? []
            const savedSel = readStoredDestinationSelection()
            const savedSelMatch = savedSel ? safeDests.find((d) => d.id === savedSel.id) : null
            const hasNewerDest = savedSel
              ? safeDests.some((d) => d.createdAtMs > savedSel.selectedAtMs)
              : false
            const defaultPrimary = savedSelMatch && !hasNewerDest ? savedSelMatch : safeDests[0]!
            const initialIncluded = stored.length > 0 ? stored : [defaultPrimary.id]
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
          if (!selectedRestoreDestIdRef.current) {
            selectedRestoreDestIdRef.current = chosen.id
            setSelectedRestoreDestId(chosen.id)
          }
          if (chosen.kind !== 'google_drive' && chosen.targetPath) {
            nextRepo = chosen.targetPath
            repoDirRef.current = chosen.targetPath
            setRepoDir(chosen.targetPath)
            if (!useCustomRestoreSourceRef.current && !selectedRestoreDestIdRef.current) {
              setRestoreRepoDir(chosen.targetPath)
            }
          } else {
            nextRepo = ''
            repoDirRef.current = ''
            setRepoDir('')
          }
          currentTargetKeyRef.current = getDestinationTargetKey(chosen, nextRepo)
          if (!useCustomRestoreSourceRef.current) {
            const restoreDestObj =
              safeDests.find((d) => d.id === selectedRestoreDestIdRef.current) ?? chosen
            desiredRestoreKeyRef.current = getDestinationTargetKey(
              restoreDestObj,
              restoreDestObj.targetPath ?? ''
            )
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
          currentTargetKeyRef.current = getDestinationTargetKey(activeDest, nextRepo)
          if (!useCustomRestoreSourceRef.current) {
            const restoreDestObj =
              safeDests.find((d) => d.id === selectedRestoreDestIdRef.current) ?? activeDest
            desiredRestoreKeyRef.current = getDestinationTargetKey(
              restoreDestObj,
              restoreDestObj?.targetPath ?? nextRepo
            )
          }
        }

        // Route initial wizard landing screen once on first load
        if (!hasAutoInitializedStepRef.current) {
          hasAutoInitializedStepRef.current = true
          if (safeDests.length === 0) {
            setBackupWizardStep('choose_destination')
          } else {
            const focused = activeDest ?? safeDests[0]!
            const focusJobs = safeJobs.filter((j) => j.destinationId === focused.id)
            const topJob =
              currentActive && currentActive.destinationId === focused.id
                ? currentActive
                : (focusJobs[0] ?? null)
            const hasPausedOrFailed = Boolean(
              topJob &&
              (topJob.status === 'capturing' ||
                topJob.status === 'running' ||
                topJob.status === 'paused' ||
                topJob.status === 'interrupted' ||
                topJob.status === 'queued_destination_unavailable' ||
                topJob.status === 'failed' ||
                topJob.status === 'abandoned')
            )
            const vaultRoot = vaultRes?.vault?.vaultPath ?? null
            const overlapsLocal = Boolean(
              vaultRoot &&
              (focused.kind === 'local_fs' || focused.kind === 'drive_for_desktop') &&
              pathsOverlap(focused.targetPath, vaultRoot)
            )
            const anyIncludedEncrypted = safeDests.some(
              (d) =>
                (includedDestIdsRef.current.length === 0 ||
                  includedDestIdsRef.current.includes(d.id)) &&
                d.encryptionMode === 'aes-256-gcm-v1'
            )
            if (overlapsLocal) {
              setBackupWizardStep('choose_destination')
            } else if (
              hasPausedOrFailed ||
              (focused.kind === 'google_drive' && authStatus?.status === 'expired')
            ) {
              setBackupWizardStep('review_backup')
            } else if (focused.lastVerifiedSnapshotId !== null || topJob?.status === 'completed') {
              setBackupWizardStep('overview')
            } else if (anyIncludedEncrypted) {
              setBackupWizardStep('recovery_key')
            } else {
              setBackupWizardStep('review_backup')
            }
          }
          setHasLoadedInitialState(true)
        }

        const newestCompleted = safeJobs.find((j) => j.status === 'completed')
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
        setHasLoadedInitialState(true)
      }
    },
    [copyFolderInspection, loadRecoveryPointsForTarget]
  )

  const runVerificationForSnapshot = useCallback(
    async (
      dest: BackupDestinationRecordDto | null,
      repoPath: string,
      snapshotId: string,
      secretOverride?: string,
      meta?: {
        readonly wasPartial: boolean
        readonly missingCount: number
        readonly totalLibraryCount: number
        readonly isCatalogOnly: boolean
      }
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
      const pendingMeta =
        pendingVerifyRef.current?.snapshotId === snapshotId ? pendingVerifyRef.current : null
      const secret = secretOverride ?? pendingMeta?.secret ?? (isDrive ? backupRecoverySecret : '')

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
        const resolvedMeta = meta ?? {
          wasPartial: pendingMeta?.wasPartial ?? false,
          missingCount: pendingMeta?.missingCount ?? 0,
          totalLibraryCount: pendingMeta?.totalLibraryCount ?? res.verifiedFileCount,
          isCatalogOnly:
            pendingMeta?.isCatalogOnly ?? (!res.hasVault || res.verifiedFileCount === 0)
        }
        setVerifiedByKey((prev) => ({
          ...prev,
          [key]: {
            verifiedAtMs: Date.now(),
            result: res,
            ...resolvedMeta
          }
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
            'That recovery key did not match this backup. Enter the matching key, or start a separate backup in a new folder.'
          )
        }
        setVerifiedByKey((prev) => {
          if (!(key in prev)) return prev
          const next = { ...prev }
          delete next[key]
          return next
        })
        setVerificationFailure({ snapshotId, message: msg })
        if (backupWizardStepRef.current === 'verified') {
          setBackupWizardStep('review_backup')
        }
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
          'That recovery key did not match this backup. Enter the matching recovery key, or start a separate backup in a new folder.'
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
        void runVerificationForSnapshotRef
          .current(
            dest ?? null,
            dest?.kind === 'google_drive' ? '' : (dest?.targetPath ?? repoDirRef.current),
            job.snapshotId,
            pending.secret
          )
          .then((verifyRes) => {
            if (verifyRes && backupWizardStepRef.current === 'review_backup') {
              setBackupWizardStep('verified')
              focusBackupStepHeading('verified')
            }
          })
      }
      void refreshState(controller.signal)
    })
    return () => {
      controller.abort()
      unsubscribe?.()
    }
  }, [focusBackupStepHeading, refreshState])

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

  // Compute Step 3 inclusion metrics cleanly from backupSummary + excluded flagged key files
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

  const flaggedFiles = backupSummary?.flaggedRecoveryKeyFiles ?? []
  const excludedUnimportedFlaggedCount = flaggedFiles.filter(
    (f) => !f.isInVault && f.fileLocationId && excludedFlaggedKeyIds.includes(f.fileLocationId)
  ).length

  const totalUnimportedCount = useMemo(() => {
    if (!backupSummary) return 0
    return Math.max(0, backupSummary.excludedScannedOnlyCount - excludedUnimportedFlaggedCount)
  }, [backupSummary, excludedUnimportedFlaggedCount])

  const unavailableCount = backupSummary?.unavailableCount ?? 0
  const copyableMissingCount = Math.max(0, totalUnimportedCount - unavailableCount)
  const readyCopyCount = backupSummary?.vaultFileCount ?? 0
  const saveableMediaCount = readyCopyCount + copyableMissingCount

  const includedPhotoCount = backupSummary?.photoCount ?? 0
  const includedVideoCount = backupSummary?.videoCount ?? 0
  const includedDocCount = Math.max(
    0,
    (backupSummary?.documentCount ?? 0) - excludedUnimportedFlaggedCount
  )

  const typedIncludedAllLabel =
    backupSummary?.photoCount !== undefined
      ? formatTypedCountList(includedPhotoCount, includedVideoCount, includedDocCount)
      : `${Math.max(0, totalMediaCount - excludedUnimportedFlaggedCount)} ${getMediaNoun(backupSummary, totalMediaCount)}`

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
    setter: (dir: string) => void,
    options?: { readonly validateLocalBackupOverlap?: boolean }
  ): Promise<void> => {
    if (typeof window.api?.selectBackupDirectory !== 'function') return
    setSettingsError(null)
    setRestoreError(null)
    try {
      const res = await window.api.selectBackupDirectory({ title })
      if (!res.canceled && res.directoryPath) {
        setter(res.directoryPath)
        if (options?.validateLocalBackupOverlap) {
          const overlapMsg = detectLocalOverlapError(res.directoryPath)
          if (overlapMsg) {
            setSettingsError(overlapMsg)
          }
        }
      }
    } catch (err) {
      setSettingsError(err instanceof Error ? err.message : 'Could not select folder')
    }
  }

  const handleConnectGoogleDrive = async (): Promise<void> => {
    if (typeof window.api?.connectGoogleDrive !== 'function') return
    setDriveError(null)
    setSettingsError(null)
    setDriveReconnectedReady(false)
    setIsBusy(true)
    try {
      const status = await window.api.connectGoogleDrive()
      setGdriveAuth(status)
      if (status.status === 'connected') {
        const isResumableStatus = (s: BackupJobStatusDto): boolean =>
          s === 'paused' || s === 'interrupted' || s === 'queued_destination_unavailable'

        // Find paused Drive job with multiple destinations: prefer the currently selected Drive destination
        // first, otherwise find any paused/interrupted/unavailable job tied to a Drive destination.
        const currentSelectedDest =
          destinationsRef.current.find((d) => d.id === selectedDestIdRef.current) ??
          selectedDestinationRef.current
        const pausedSelectedDriveJob =
          currentSelectedDest?.kind === 'google_drive'
            ? jobs.find(
                (j) => j.destinationId === currentSelectedDest.id && isResumableStatus(j.status)
              )
            : undefined
        const pausedAnyDriveJob =
          pausedSelectedDriveJob ??
          jobs.find((j) => {
            if (!isResumableStatus(j.status)) return false
            const d = destinationsRef.current.find((item) => item.id === j.destinationId)
            return d?.kind === 'google_drive'
          })
        const pausedDriveDest = pausedAnyDriveJob
          ? (destinationsRef.current.find((d) => d.id === pausedAnyDriveJob.destinationId) ?? null)
          : currentSelectedDest?.kind === 'google_drive'
            ? currentSelectedDest
            : null

        if (pausedAnyDriveJob && pausedDriveDest?.targetPath) {
          // Always retain the paused job's exact destination rather than overwriting with default folder
          selectedDestIdRef.current = pausedDriveDest.id
          setSelectedDestId(pausedDriveDest.id)
          writeStoredDestinationSelection(pausedDriveDest.id)
          const nextInc = Array.from(new Set([...includedDestIdsRef.current, pausedDriveDest.id]))
          includedDestIdsRef.current = nextInc
          setIncludedDestIds(nextInc)
          writeStoredIncludedDestinations(nextInc)
          repoDirRef.current = ''
          setRepoDir('')
          currentTargetKeyRef.current = `gdrive:${pausedDriveDest.targetPath}`
          if (!useCustomRestoreSourceRef.current) {
            desiredRestoreKeyRef.current = currentTargetKeyRef.current
          }

          if (typeof window.api?.verifyGoogleDriveDestinationAccess === 'function') {
            const accessCheck = await window.api.verifyGoogleDriveDestinationAccess({
              folderId: pausedDriveDest.targetPath
            })
            if (!accessCheck.accessible) {
              setDriveReconnectedReady(false)
              if (accessCheck.reasonCode === 'rate_limited') {
                setDriveError(getRateLimitUserMessage(accessCheck.message))
              } else {
                setDriveError(
                  `You signed in to Google Drive, but this Google account can’t open the paused backup folder (‘${pausedDriveDest.name}’). Sign in with the Google account that owns that folder, or start a separate backup in a new folder.`
                )
              }
              await refreshState()
              return
            }
          }

          setDriveReconnectedReady(true)
          await refreshState()
          lastAutoLoadedTargetRef.current = `gdrive:${pausedDriveDest.targetPath}`
          await loadRecoveryPointsForTarget({
            destinationKind: 'google_drive',
            driveFolderId: pausedDriveDest.targetPath
          })
          return
        }

        // Not reconnecting an existing paused Drive job: prepare or reuse default Google Drive folder
        setDriveReconnectedReady(false)
        if (typeof window.api?.prepareDefaultGoogleDriveDestination === 'function') {
          const prep = await window.api.prepareDefaultGoogleDriveDestination()
          selectedDestIdRef.current = prep.destination.id
          setSelectedDestId(prep.destination.id)
          writeStoredDestinationSelection(prep.destination.id)
          const nextInc = [prep.destination.id]
          includedDestIdsRef.current = nextInc
          setIncludedDestIds(nextInc)
          writeStoredIncludedDestinations(nextInc)
          repoDirRef.current = ''
          setRepoDir('')
          currentTargetKeyRef.current = getDestinationTargetKey(prep.destination, '')
          if (!useCustomRestoreSourceRef.current) {
            desiredRestoreKeyRef.current = currentTargetKeyRef.current
          }
          clearDestinationScopedSecrets()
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
    setSeparateFolderConfirm(null)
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
      const newKey = `gdrive:${folder.id}`
      selectedDestIdRef.current = created.id
      setSelectedDestId(created.id)
      writeStoredDestinationSelection(created.id)
      const nextInc = [created.id]
      includedDestIdsRef.current = nextInc
      setIncludedDestIds(nextInc)
      writeStoredIncludedDestinations(nextInc)
      repoDirRef.current = ''
      setRepoDir('')
      currentTargetKeyRef.current = newKey
      if (!useCustomRestoreSourceRef.current) {
        desiredRestoreKeyRef.current = newKey
      }
      repoLoadSeqRef.current += 1
      lastAutoLoadedTargetRef.current = newKey
      setRecoveryPoints([])
      setRepoLoadTargetKey(newKey)
      setRepoLoadState('loaded')
      setRepoLoadError(null)
      clearDestinationScopedSecrets()
      setUseOwnKeyPhrase(false)
      setNewSeparateFolderName('')
      setSeparateFolderConfirm(
        `Created new folder ‘${folder.name}’. Save the new recovery key below to protect backups in this folder.`
      )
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

  const handleSelectPrimaryDestination = (
    dest: BackupDestinationRecordDto,
    options?: { readonly preserveMultiSelection?: boolean }
  ): void => {
    selectedDestIdRef.current = dest.id
    setSelectedDestId(dest.id)
    writeStoredDestinationSelection(dest.id)
    if (!options?.preserveMultiSelection) {
      const nextInc = [dest.id]
      includedDestIdsRef.current = nextInc
      setIncludedDestIds(nextInc)
      writeStoredIncludedDestinations(nextInc)
    }
    setBackupRunError(null)
    setVerificationFailure(null)
    setBatchOutcomes({})
    setRequestedJob(null)
    setDriveReconnectedReady(false)
    setDriveError(null)
    clearDestinationScopedSecrets()
    if (!useCustomRestoreSource) {
      setRestoreRecoveryPoints([])
      setRestoreLoadedRepoDir('')
      setSelectedRestoreSnapshotId('')
    }
    if (dest.kind === 'google_drive') {
      repoDirRef.current = ''
      setRepoDir('')
      currentTargetKeyRef.current = dest.targetPath ? `gdrive:${dest.targetPath}` : ''
    } else if (dest.targetPath) {
      repoDirRef.current = dest.targetPath
      setRepoDir(dest.targetPath)
      currentTargetKeyRef.current = `dir:${dest.targetPath}`
      if (!useCustomRestoreSource) {
        setRestoreRepoDir(dest.targetPath)
      }
    }
    if (!useCustomRestoreSource) {
      const restoreDestObj =
        destinationsRef.current.find((d) => d.id === selectedRestoreDestIdRef.current) ?? dest
      desiredRestoreKeyRef.current = getDestinationTargetKey(
        restoreDestObj,
        restoreDestObj.targetPath ?? ''
      )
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
      handleSelectPrimaryDestination(dest, { preserveMultiSelection: true })
    }
  }

  const handleStartFreshBackupFlow = (): void => {
    clearDestinationScopedSecrets()
    setBackupRunError(null)
    setBatchOutcomes({})
    setShowLocalSetupForm(false)
    setSettingsError(null)
    setSettingsConfirm(null)
    setBackupWizardStep('choose_destination')
    focusBackupStepHeading('choose_destination')
  }

  const handleOpenFreshAddLocation = (mode: 'google_drive' | 'usb' | 'another'): void => {
    setSettingsError(null)
    setSettingsConfirm(null)
    setBackupRunError(null)
    setBatchOutcomes({})
    clearDestinationScopedSecrets()
    setBackupWizardStep('choose_destination')
    if (mode === 'google_drive') {
      if (!isDriveConnected) {
        void handleConnectGoogleDrive()
        return
      }
      setStorageMode('google_drive')
      setDestName(suggestUniqueDriveFolderName(destinationsRef.current, gdriveFolders))
      setShowLocalSetupForm(true)
      if (gdriveFolders.length === 0) {
        void loadGoogleDriveFolders()
      }
      focusBackupStepHeading('choose_destination')
      return
    }
    setStorageMode('local')
    setLocalAddKind(mode)
    setDestName(mode === 'usb' ? 'Personal Vault Backup' : 'Another location')
    setDestPath('')
    setShowLocalSetupForm(true)
    focusBackupStepHeading('choose_destination')
    queueMicrotask(() => destPathInputRef.current?.focus())
  }

  const handleSelectRestoreDestination = (dest: BackupDestinationRecordDto): void => {
    setUseCustomRestoreSource(false)
    selectedRestoreDestIdRef.current = dest.id
    setSelectedRestoreDestId(dest.id)
    setRestoreRecoverySecret('')
    setRestoreKeyError(null)
    setRestoreError(null)
    setRestoreResult(null)
    setOpenLibraryConfirm(null)
    setOpenLibraryError(null)
    if (dest.kind !== 'google_drive' && dest.targetPath) {
      setRestoreRepoDir(dest.targetPath)
    }
    const nextKey = getDestinationTargetKey(dest, dest.targetPath ?? '')
    desiredRestoreKeyRef.current = nextKey
    const forRestoreOnly = dest.id !== selectedDestIdRef.current
    if (dest.kind === 'google_drive' && dest.targetPath) {
      void loadRecoveryPointsForTarget(
        { destinationKind: 'google_drive', driveFolderId: dest.targetPath },
        forRestoreOnly
      )
    } else if (dest.targetPath) {
      void loadRecoveryPointsForTarget({ backupRepoDir: dest.targetPath }, forRestoreOnly)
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

    if (storageMode === 'local') {
      const trimmedTarget = destPath.trim()
      if (!trimmedTarget) {
        setSettingsError('Choose a USB drive or folder before saving.')
        return
      }
      const overlapErr = detectLocalOverlapError(trimmedTarget)
      if (overlapErr) {
        setSettingsError(overlapErr)
        return
      }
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
        selectedDestIdRef.current = created.id
        setSelectedDestId(created.id)
        writeStoredDestinationSelection(created.id)
        const nextInc = showBackupSettings
          ? Array.from(new Set([...includedDestIdsRef.current, created.id]))
          : [created.id]
        includedDestIdsRef.current = nextInc
        setIncludedDestIds(nextInc)
        writeStoredIncludedDestinations(nextInc)
        repoDirRef.current = ''
        setRepoDir('')
        currentTargetKeyRef.current = getDestinationTargetKey(created, '')
        if (!useCustomRestoreSourceRef.current) {
          desiredRestoreKeyRef.current = currentTargetKeyRef.current
        }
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
        selectedDestIdRef.current = created.id
        setSelectedDestId(created.id)
        writeStoredDestinationSelection(created.id)
        const nextInc = showBackupSettings
          ? Array.from(new Set([...includedDestIdsRef.current, created.id]))
          : [created.id]
        includedDestIdsRef.current = nextInc
        setIncludedDestIds(nextInc)
        writeStoredIncludedDestinations(nextInc)
        repoDirRef.current = trimmedTarget
        setRepoDir(trimmedTarget)
        currentTargetKeyRef.current = `dir:${trimmedTarget}`
        if (!useCustomRestoreSourceRef.current) {
          setRestoreRepoDir(trimmedTarget)
          desiredRestoreKeyRef.current = currentTargetKeyRef.current
        }
        clearDestinationScopedSecrets()
        setSettingsConfirm(`Saved ${created.name}.`)
        setShowLocalSetupForm(false)
        setShowBackupSettings(false)
        await refreshState()
        await loadRecoveryPointsForDir(trimmedTarget)
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Could not save backup location.'
      setSettingsError(formatLocalOverlapOrContainmentError(msg))
    } finally {
      setIsBusy(false)
    }
  }

  // Destination & encryption key state classification (race-safe)
  const hasSavedDestination = destinations.length > 0 && includedDestinations.length > 0
  const needsRecoveryKey = includedDestinations.some((d) => d.encryptionMode === 'aes-256-gcm-v1')
  const selectedEncryptedDest =
    selectedDestination?.encryptionMode === 'aes-256-gcm-v1'
      ? selectedDestination
      : (includedDestinations.find((d) => d.encryptionMode === 'aes-256-gcm-v1') ?? null)

  const hasRecoveryListApi = typeof window.api?.listRecoveryPoints === 'function'
  const isTargetCheckSettled = Boolean(
    !needsRecoveryKey ||
    !currentTargetKey ||
    !hasRecoveryListApi ||
    (repoLoadTargetKey === currentTargetKey && repoLoadState === 'loaded')
  )
  const isDriveFolderCheckPending = Boolean(
    needsRecoveryKey &&
    currentTargetKey &&
    hasRecoveryListApi &&
    (repoLoadTargetKey !== currentTargetKey ||
      repoLoadState === 'loading' ||
      repoLoadState === 'idle')
  )
  const isDriveFolderCheckFailed = Boolean(
    needsRecoveryKey &&
    currentTargetKey &&
    repoLoadTargetKey === currentTargetKey &&
    repoLoadState === 'error'
  )

  const hasExistingEncryptedBackup = Boolean(
    needsRecoveryKey &&
    isTargetCheckSettled &&
    (recoveryPoints.length > 0 ||
      (selectedEncryptedDest &&
        selectedEncryptedDest.repositoryId !== null &&
        selectedEncryptedDest.lastVerifiedSnapshotId !== null))
  )
  const isNewEncryptedSetup = Boolean(
    needsRecoveryKey && isTargetCheckSettled && !hasExistingEncryptedBackup
  )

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
        destinationName: selectedEncryptedDest?.name ?? 'Google Drive Backup'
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

  const handleShowItemInFolder = async (filePath: string): Promise<void> => {
    if (!filePath || typeof window.api?.showItemInFolder !== 'function') return
    setShowFileError(null)
    try {
      await window.api.showItemInFolder({ filePath })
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
    setKeyCopyError(null)
    try {
      if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
        throw new Error('Clipboard access is unavailable here.')
      }
      await navigator.clipboard.writeText(generatedRecoveryKey)
      setKeyCopied(true)
      setHasExportedGeneratedKey(true)
    } catch {
      setKeyCopied(false)
      setKeyCopyError('Could not copy to your clipboard here. Use “Save as a file” to keep a copy.')
    }
  }

  const handleToggleVaultCopyExclusion = async (
    sha256: string,
    fileName: string,
    excluded: boolean
  ): Promise<void> => {
    if (typeof window.api?.setBackupVaultCopyExclusion !== 'function') return
    setExclusionError(null)
    setTogglingExcludedSha(sha256)
    try {
      await window.api.setBackupVaultCopyExclusion({ sha256, excluded, fileName })
      await refreshState()
    } catch (err) {
      setExclusionError(
        err instanceof Error ? err.message : 'Could not update exclusion for that file.'
      )
    } finally {
      setTogglingExcludedSha(null)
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

    let importPayload:
      | { readonly vaultId: string; readonly selection: 'all_unimported' }
      | { readonly vaultId: string; readonly fileLocationIds: number[] } = {
      vaultId: targetVault.vaultId,
      selection: 'all_unimported'
    }

    // Filter out flagged recovery-key files explicitly excluded by the user (originals stay untouched)
    if (excludedFlaggedKeyIds.length > 0 && typeof window.api?.getImportCandidates === 'function') {
      const excludedSet = new Set(excludedFlaggedKeyIds)
      const selectedIds: number[] = []
      let offset = 0
      const pageLimit = 500
      while (true) {
        const page = await window.api.getImportCandidates({
          vaultId: targetVault.vaultId,
          filter: 'unimported',
          limit: pageLimit,
          offset
        })
        for (const item of page.items) {
          if (!excludedSet.has(String(item.fileLocationId))) {
            selectedIds.push(item.fileLocationId)
          }
        }
        if (page.items.length < pageLimit || offset + page.items.length >= page.totalCount) {
          break
        }
        offset += page.items.length
      }
      if (selectedIds.length === 0) {
        return true
      }
      importPayload = {
        vaultId: targetVault.vaultId,
        fileLocationIds: selectedIds
      }
    }

    setIsImportingCopies(true)
    const outcomePromise = new Promise<VaultImportProgress>((resolveWaiter) => {
      importOutcomeWaiterRef.current = { resolve: resolveWaiter }
    })

    const res = await window.api.startImport(importPayload)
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

    const currentMissingCount = unavailableCount
    const currentTotalLibraryCount = Math.max(
      totalMediaCount - excludedUnimportedFlaggedCount,
      saveableMediaCount
    )
    const currentWasPartial = currentMissingCount > 0 && confirmPartialBackup
    const currentCatalogOnly = saveableMediaCount === 0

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

    let singleVerifiedSuccess = false
    let allBatchSucceeded = targets.length > 1

    try {
      for (let i = 0; i < targets.length; i++) {
        const dest = targets[i]!
        const destSecret = dest.encryptionMode === 'aes-256-gcm-v1' ? secret : ''
        if (targets.length === 1) {
          pendingVerifyRef.current = {
            jobId: null,
            snapshotId: null,
            destinationId: dest.id,
            secret: destSecret,
            wasPartial: currentWasPartial,
            missingCount: currentMissingCount,
            totalLibraryCount: currentTotalLibraryCount,
            isCatalogOnly: currentCatalogOnly
          }
        }
        try {
          const started = await window.api.startBackup({
            destinationId: dest.id,
            ...(destSecret ? { recoverySecret: destSecret } : {})
          })
          if (targets.length === 1 && pendingVerifyRef.current) {
            pendingVerifyRef.current = {
              ...pendingVerifyRef.current,
              jobId: started.id,
              snapshotId: started.snapshotId
            }
          }
          setRequestedJob(started)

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
                destSecret,
                {
                  wasPartial: currentWasPartial,
                  missingCount: currentMissingCount,
                  totalLibraryCount: currentTotalLibraryCount,
                  isCatalogOnly: currentCatalogOnly
                }
              )
              if (verifyRes && targets.length === 1) {
                singleVerifiedSuccess = true
              }
              if (!verifyRes) {
                allBatchSucceeded = false
              }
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
              allBatchSucceeded = false
              if (
                finalJob.errorCode === 'wrong_recovery_secret' ||
                isWrongRecoveryKeyErrorMessage(finalJob.errorMessage)
              ) {
                setKeyFailedForBackup(true)
                setKeyStepError(
                  'That recovery key did not match this backup. Enter the matching recovery key, or start a separate backup in a new folder.'
                )
                setBackupWizardStep('recovery_key')
                focusBackupStepHeading('recovery_key')
                queueMicrotask(() => backupSecretInputRef.current?.focus())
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
              allBatchSucceeded = false
              if (isWrongRecoveryKeyErrorMessage(finalJob.errorMessage)) {
                setKeyFailedForBackup(true)
                setKeyStepError(
                  'That recovery key did not match this backup. Enter the matching recovery key, or start a separate backup in a new folder.'
                )
                setBackupWizardStep('recovery_key')
                focusBackupStepHeading('recovery_key')
                queueMicrotask(() => backupSecretInputRef.current?.focus())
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
          allBatchSucceeded = false
          const rawMsg = err instanceof Error ? err.message : 'Could not complete backup.'
          const msg = formatLocalOverlapOrContainmentError(rawMsg)
          if (isWrongRecoveryKeyErrorMessage(rawMsg)) {
            setKeyFailedForBackup(true)
            setKeyStepError(
              'That recovery key did not match this backup. Enter the matching recovery key, or start a separate backup in a new folder.'
            )
            setBackupWizardStep('recovery_key')
            focusBackupStepHeading('recovery_key')
            queueMicrotask(() => backupSecretInputRef.current?.focus())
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
      if (
        (targets.length === 1 && singleVerifiedSuccess) ||
        (targets.length > 1 && allBatchSucceeded)
      ) {
        setBackupWizardStep('verified')
        focusBackupStepHeading('verified')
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
    if (ok && includedDestinations.length > 0 && (!unavailableCount || confirmPartialBackup)) {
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
    if (ok && includedDestinations.length > 0 && (!unavailableCount || confirmPartialBackup)) {
      const secret = activeRecoveryKeyForBackup.trim()
      if (!needsRecoveryKey || secret) {
        await executeBackupForDestinations(includedDestinations, secret)
      }
    }
  }

  const handlePrimaryBackupAction = async (): Promise<void> => {
    if (includedDestinations.length === 0) return
    if (savedLocalOverlapError) {
      setBackupRunError(savedLocalOverlapError)
      return
    }
    if (unavailableCount > 0 && !confirmPartialBackup) {
      return
    }
    const needsKey = includedDestinations.some((d) => d.encryptionMode === 'aes-256-gcm-v1')
    const secret = activeRecoveryKeyForBackup.trim()
    if (needsKey && !secret) {
      setKeyStepError('Save or enter your recovery key before backing up.')
      setBackupWizardStep('recovery_key')
      focusBackupStepHeading('recovery_key')
      queueMicrotask(() => backupSecretInputRef.current?.focus())
      return
    }
    setKeyStepError(null)
    setKeyFailedForBackup(false)

    if (copyableMissingCount > 0) {
      if (!activeVault) {
        if (copyFolderInspection?.recommendedFolderPath && !copyFolderInspection.blockingReason) {
          const ok = await runCopyToFolder(copyFolderInspection.recommendedFolderPath)
          if (!ok) return
        } else {
          setCopyFolderError(
            copyFolderInspection?.blockingReason ??
              'Choose where Personal Vault should keep its photo copies above before continuing.'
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
        secret,
        wasPartial: unavailableCount > 0,
        missingCount: unavailableCount,
        totalLibraryCount: Math.max(
          totalMediaCount - excludedUnimportedFlaggedCount,
          saveableMediaCount
        ),
        isCatalogOnly: saveableMediaCount === 0
      }
      setRequestedJob(job)
      if (job.status === 'paused' && job.errorCode === 'wrong_recovery_secret') {
        setKeyFailedForBackup(true)
        setKeyStepError(
          'That recovery key did not match this backup. Enter the matching recovery key, or start a separate backup in a new folder.'
        )
        setBackupWizardStep('recovery_key')
        focusBackupStepHeading('recovery_key')
        queueMicrotask(() => backupSecretInputRef.current?.focus())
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
        const verifyRes = await runVerificationForSnapshot(
          selectedDestination,
          selectedDestination?.kind === 'google_drive' ? '' : repoDir,
          job.snapshotId,
          secret
        )
        if (verifyRes) {
          setBackupWizardStep('verified')
          focusBackupStepHeading('verified')
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Could not resume backup.'
      if (isWrongRecoveryKeyErrorMessage(msg)) {
        setKeyFailedForBackup(true)
        setKeyStepError(
          'That recovery key did not match this backup. Enter the matching recovery key, or start a separate backup in a new folder.'
        )
        setBackupWizardStep('recovery_key')
        focusBackupStepHeading('recovery_key')
        queueMicrotask(() => backupSecretInputRef.current?.focus())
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
      setKeyStepError('Enter your recovery key to check this encrypted backup.')
      setBackupWizardStep('recovery_key')
      focusBackupStepHeading('recovery_key')
      queueMicrotask(() => backupSecretInputRef.current?.focus())
      return
    }
    setIsBusy(true)
    try {
      const verifyRes = await runVerificationForSnapshot(
        selectedDestination,
        trimmedRepo,
        snapshotId,
        secret
      )
      if (verifyRes) {
        setBackupWizardStep('verified')
        focusBackupStepHeading('verified')
      }
    } finally {
      setIsBusy(false)
    }
  }

  // Destination jobs & attempt status calculation (strictly separates historical backups from current attempt)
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

  // Current attempt snapshot: if latestJob exists and did NOT complete (e.g. failed/paused), NEVER substitute an older snapshot!
  const latestCompletedSnapshotId = latestJob
    ? latestJob.status === 'completed'
      ? latestJob.snapshotId
      : null
    : latestRecoveryPoint?.isComplete
      ? latestRecoveryPoint.snapshotId
      : null

  const previousVerifiedAtMs =
    selectedDestination?.lastVerifiedAtMs ??
    recoveryPoints.find((rp) => rp.isComplete)?.completedAtMs ??
    destJobs.find((j) => j.status === 'completed')?.completedAtMs ??
    null
  const hasPreviousVerifiedBackup = Boolean(
    selectedDestination?.lastVerifiedSnapshotId ||
    recoveryPoints.some((rp) => rp.isComplete) ||
    destJobs.some((j) => j.status === 'completed')
  )

  const latestVerifiedInfo =
    latestCompletedSnapshotId && currentTargetKey
      ? (verifiedByKey[`${currentTargetKey}::${latestCompletedSnapshotId}`] ?? null)
      : null

  const isLatestPreparing = latestJob?.status === 'capturing'
  const isLatestUploading = latestJob?.status === 'running'
  const isLatestRunning = isLatestPreparing || isLatestUploading || isBatchRunning
  const isLatestResumable =
    latestJob?.status === 'paused' ||
    latestJob?.status === 'interrupted' ||
    latestJob?.status === 'queued_destination_unavailable'
  const isLatestFailed = latestJob?.status === 'failed' || latestJob?.status === 'abandoned'
  const isDestinationDisconnected = repoLoadState === 'error' && Boolean(repoLoadError)

  const hasBatchFailures = Object.values(batchOutcomes).some(
    (o) => o.status === 'failed' || o.status === 'paused'
  )
  const hasCurrentAttemptIssue = Boolean(
    isLatestResumable ||
    isLatestFailed ||
    verificationFailure ||
    backupRunError ||
    hasBatchFailures ||
    savedLocalOverlapError
  )

  const verifiedBatchEntries = Object.values(batchOutcomes).filter((o) => o.status === 'verified')
  const anyVerifiedSuccess = Boolean(
    !hasCurrentAttemptIssue &&
    !isLatestRunning &&
    !isCheckingBackup &&
    (verifiedBatchEntries.length > 0 || latestVerifiedInfo !== null)
  )

  const progressPercent =
    latestJob && latestJob.totalLogicalBytes > 0
      ? Math.min(100, Math.round((latestJob.transferredBytes / latestJob.totalLogicalBytes) * 100))
      : latestJob && latestJob.totalObjectCount > 0
        ? Math.min(
            100,
            Math.round((latestJob.completedObjectCount / latestJob.totalObjectCount) * 100)
          )
        : 0

  // Restore derived state
  const selectedRestoreDestStatus = selectedRestoreDest
    ? (destinationStatusById.get(selectedRestoreDest.id) ?? null)
    : null
  const selectedRestoreChoice =
    restoreRecoveryPoints.find((rp) => rp.snapshotId === selectedRestoreSnapshotId) ?? null
  const isRestoreSourceDisconnected = Boolean(
    !useCustomRestoreSource &&
    ((selectedRestoreDestStatus &&
      selectedRestoreDest?.kind !== 'google_drive' &&
      !selectedRestoreDestStatus.isConnected) ||
      (selectedRestoreDest?.id === selectedDestId &&
        repoLoadState === 'error' &&
        Boolean(repoLoadError)))
  )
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
    (!useCustomRestoreSource && selectedRestoreDest?.encryptionMode === 'aes-256-gcm-v1')
  )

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
          : 'Choose a backup in Step 1 before restoring.'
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
      (!useCustomRestoreSource && selectedRestoreDest?.encryptionMode === 'aes-256-gcm-v1')

    const secret = restoreRecoverySecret.trim()
    if (isEncryptedRestore && !secret) {
      setRestoreKeyError('Enter your recovery key to unlock this backup.')
      setRecoverWizardStep('enter_key')
      focusRecoverStepHeading('enter_key')
      queueMicrotask(() => restoreSecretInputRef.current?.focus())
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
      // Clear key on success so sensitive input never lingers after recovery finishes
      setRestoreRecoverySecret('')
      setRestoreResult(res)
      setRecoverWizardStep('recovered')
      queueMicrotask(() => openRecoveredBtnRef.current?.focus())
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Recovery failed.'
      if (isWrongRecoveryKeyErrorMessage(msg)) {
        setRestoreKeyError(
          'That recovery key did not match this backup. Check the key and try again.'
        )
        setRecoverWizardStep('enter_key')
        focusRecoverStepHeading('enter_key')
        queueMicrotask(() => restoreSecretInputRef.current?.focus())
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

  // Backup wizard readiness checks
  const hasUsableRecoveryKey = Boolean(
    !needsRecoveryKey ||
    (isNewEncryptedSetup && !useOwnKeyPhrase
      ? keyConfirmedSaved
      : backupRecoverySecret.trim().length > 0 && driveExistingKeyChoice === 'continue')
  )
  const canContinueFromStep1 = Boolean(hasSavedDestination && !savedLocalOverlapError)

  const step3NeedsFirstTimeFolder = Boolean(!activeVault && copyableMissingCount > 0)
  const canUseRecommendedCopyFolder = Boolean(
    step3NeedsFirstTimeFolder &&
    copyFolderInspection?.recommendedFolderPath &&
    !copyFolderInspection.blockingReason
  )
  const step3BlockedByMissingCopies = Boolean(
    step3NeedsFirstTimeFolder && !canUseRecommendedCopyFolder
  )

  const isSelectedDestUpToDate = Boolean(
    includedDestinations.length === 1 &&
    selectedDestStatus?.freshnessStatus === 'up_to_date' &&
    !hasCurrentAttemptIssue &&
    !isLatestRunning &&
    !isCheckingBackup &&
    excludedUnimportedFlaggedCount === 0
  )

  const isSelectedDestDisconnected = Boolean(
    includedDestinations.length === 1 &&
    selectedDestination?.kind !== 'google_drive' &&
    (selectedDestStatus?.isConnected === false || isDestinationDisconnected)
  )

  const step3StatusBadge: StepVisualState = isImportingCopies
    ? 'copying_photos'
    : isLatestPreparing
      ? 'copying_photos'
      : isLatestUploading
        ? 'backing_up'
        : isCheckingBackup
          ? 'checking_backup'
          : hasCurrentAttemptIssue ||
              step3BlockedByMissingCopies ||
              (unavailableCount > 0 && !confirmPartialBackup)
            ? 'action_needed'
            : anyVerifiedSuccess
              ? 'backup_verified'
              : 'ready'

  const step2StatusBadge: StepVisualState = isDriveFolderCheckPending
    ? 'checking_folder'
    : isDriveFolderCheckFailed || keyFailedForBackup
      ? 'action_needed'
      : isNewEncryptedSetup
        ? keyConfirmedSaved || (useOwnKeyPhrase && backupRecoverySecret.trim())
          ? useOwnKeyPhrase
            ? 'key_entered'
            : 'done'
          : 'action_needed'
        : driveExistingKeyChoice === 'separate'
          ? 'action_needed'
          : backupRecoverySecret.trim()
            ? 'key_entered'
            : 'action_needed'

  const combinedEstimatedBytes = backupSummary
    ? backupSummary.estimatedTotalBytes + (backupSummary.unimportedLogicalBytes ?? 0)
    : 0
  const isEstimatePendingPreparation = Boolean(
    backupSummary && copyableMissingCount > 0 && backupSummary.unimportedLogicalBytes === undefined
  )

  // Primary button label reflecting exact saveable counts vs partial/catalog-only backup
  const primaryActionLabel = useMemo(() => {
    if (unavailableCount > 0) {
      if (saveableMediaCount > 0) {
        const noun = getMediaNoun(backupSummary, saveableMediaCount)
        return `Back up ${saveableMediaCount} available ${noun}`
      }
      return 'Back up library information only'
    }
    if (saveableMediaCount > 0) {
      return `Back up ${typedIncludedAllLabel}`
    }
    return 'Back up library information'
  }, [unavailableCount, saveableMediaCount, backupSummary, typedIncludedAllLabel])

  const activeDriveDestination =
    destinations.find((d) => d.kind === 'google_drive' && d.id === selectedDestId) ??
    destinations.find((d) => d.kind === 'google_drive') ??
    null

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

  const handleContinueFromStep1 = (): void => {
    if (!canContinueFromStep1) return
    const nextStep: BackupWizardStep = needsRecoveryKey ? 'recovery_key' : 'review_backup'
    setBackupWizardStep(nextStep)
    focusBackupStepHeading(nextStep)
  }

  const handleContinueFromStep2 = (): void => {
    if (!hasUsableRecoveryKey || keyFailedForBackup) {
      setKeyStepError(
        driveExistingKeyChoice === 'separate'
          ? 'Create your new Google Drive folder and save your new key before continuing.'
          : 'Save or enter your recovery key first.'
      )
      return
    }
    setKeyStepError(null)
    setBackupWizardStep('review_backup')
    focusBackupStepHeading('review_backup')
  }

  const handleSwitchToRecoverMode = (): void => {
    setActiveMode('recover')
    setRecoverWizardStep('choose_backup')
    setRestoreResult(null)
    setRestoreError(null)
    setRestoreKeyError(null)
    setOpenLibraryConfirm(null)
    setOpenLibraryError(null)
    if (!useCustomRestoreSource && selectedRestoreDest) {
      const targetKey = getDestinationTargetKey(
        selectedRestoreDest,
        selectedRestoreDest.targetPath ?? ''
      )
      desiredRestoreKeyRef.current = targetKey
      if (targetKey && restoreLoadedRepoDir !== targetKey) {
        const forRestoreOnly = selectedRestoreDest.id !== selectedDestId
        if (selectedRestoreDest.kind === 'google_drive' && selectedRestoreDest.targetPath) {
          void loadRecoveryPointsForTarget(
            {
              destinationKind: 'google_drive',
              driveFolderId: selectedRestoreDest.targetPath
            },
            forRestoreOnly
          )
        } else if (selectedRestoreDest.targetPath) {
          void loadRecoveryPointsForTarget(
            { backupRepoDir: selectedRestoreDest.targetPath },
            forRestoreOnly
          )
        }
      }
    }
    focusRecoverStepHeading('choose_backup')
  }

  // Reusable backup history drawer (kept collapsed by default so focus stays on the current decision)
  const renderHistoryDrawer = () =>
    selectedDestination && (
      <div className="backup-secondary-actions-box">
        <div>
          <button
            type="button"
            className="backup-link-btn"
            aria-expanded={backupHistoryExpanded}
            onClick={() => setBackupHistoryExpanded((prev) => !prev)}
          >
            {backupHistoryExpanded
              ? `Hide backup history (${historyItems.length})`
              : `View backup history (${historyItems.length})`}
          </button>
        </div>
        {backupHistoryExpanded && (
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
    )

  const renderSavedAndFreshChooser = (context: 'step1' | 'receipt') => {
    const isInitialEmpty = destinations.length === 0
    return (
      <div className="backup-step-body">
        {destinations.length > 0 && (
          <div className="backup-secondary-actions-box">
            <strong className="backup-settings-heading">
              {context === 'receipt' ? 'Back up to a saved location:' : 'Saved backup locations:'}
            </strong>
            <div className="backup-location-cards" role="list">
              {destinations.map((dest) => {
                const statusInfo = destinationStatusById.get(dest.id) ?? null
                const friendlyLabel = statusInfo?.displayLabel ?? getDestinationLocationLabel(dest)
                const freshness: BackupFreshnessStatusDto =
                  statusInfo?.freshnessStatus ??
                  (!dest.lastVerifiedSnapshotId || !dest.lastVerifiedAtMs
                    ? 'never_backed_up'
                    : 'unknown')
                const freshnessBadge = getFreshnessBadgeMeta(freshness)
                const latestDestJob = jobs.find((j) => j.destinationId === dest.id) ?? null
                const jobStatus = statusInfo?.latestJobStatus ?? latestDestJob?.status ?? null
                const jobId = statusInfo?.latestJobId ?? latestDestJob?.id ?? null
                const isDestResumable =
                  jobStatus === 'paused' ||
                  jobStatus === 'interrupted' ||
                  jobStatus === 'queued_destination_unavailable'
                const isDestFailed = jobStatus === 'failed' || jobStatus === 'abandoned'
                const isSelected = context === 'step1' && selectedDestId === dest.id

                return (
                  <div
                    key={dest.id}
                    role="listitem"
                    className={`backup-location-card${
                      isSelected ? ' backup-location-card-selected' : ''
                    }`}
                    data-testid={`backup-location-card-${dest.id}`}
                  >
                    <div className="backup-location-card-main">
                      <div className="backup-location-card-title-row">
                        {dest.kind === 'google_drive' ? (
                          <Cloud size={16} aria-hidden="true" />
                        ) : (
                          <HardDrive size={16} aria-hidden="true" />
                        )}
                        <strong>{friendlyLabel}</strong>
                        <span className={freshnessBadge.className}>{freshnessBadge.label}</span>
                      </div>

                      <div className="backup-location-card-meta">
                        {dest.lastVerifiedAtMs ? (
                          <span>Last verified: {formatTimestamp(dest.lastVerifiedAtMs)}</span>
                        ) : (
                          <span>No verified backup yet</span>
                        )}
                        {' • '}
                        <span>{getDestinationEncryptionLabel(dest)}</span>
                      </div>

                      {dest.kind !== 'google_drive' && dest.targetPath && (
                        <div className="backup-location-card-meta">
                          <span>Folder: </span>
                          <code>{dest.targetPath}</code>
                        </div>
                      )}

                      {isDestResumable && (
                        <div className="backup-location-card-meta">
                          <strong>Paused backup in this location</strong>
                          {statusInfo?.latestJobErrorMessage
                            ? ` — ${statusInfo.latestJobErrorMessage}`
                            : ''}
                        </div>
                      )}
                      {isDestFailed && (
                        <div className="backup-location-card-meta">
                          <strong>Last attempt did not finish</strong>
                          {statusInfo?.latestJobErrorMessage
                            ? ` — ${statusInfo.latestJobErrorMessage}`
                            : ''}
                        </div>
                      )}
                    </div>

                    <div className="backup-location-card-actions">
                      {isDestResumable && jobId && (
                        <button
                          type="button"
                          className="btn btn-secondary"
                          disabled={isBusy}
                          onClick={() => {
                            handleSelectPrimaryDestination(dest)
                            const nextStep: BackupWizardStep =
                              dest.encryptionMode === 'aes-256-gcm-v1'
                                ? 'recovery_key'
                                : 'review_backup'
                            setBackupWizardStep(nextStep)
                            focusBackupStepHeading(nextStep)
                          }}
                        >
                          <Play size={14} aria-hidden="true" /> Resume paused backup
                        </button>
                      )}
                      <button
                        type="button"
                        className={isSelected ? 'btn btn-primary' : 'btn btn-secondary'}
                        onClick={() => {
                          handleSelectPrimaryDestination(dest)
                          if (context === 'receipt') {
                            const nextStep: BackupWizardStep =
                              dest.encryptionMode === 'aes-256-gcm-v1'
                                ? 'recovery_key'
                                : 'review_backup'
                            setBackupWizardStep(nextStep)
                            focusBackupStepHeading(nextStep)
                          }
                        }}
                      >
                        {isSelected
                          ? 'Selected'
                          : context === 'receipt'
                            ? 'Back up here'
                            : 'Use this location'}
                      </button>
                    </div>
                  </div>
                )
              })}
            </div>
          </div>
        )}

        <div className="backup-secondary-actions-box">
          <strong className="backup-settings-heading">
            {isInitialEmpty
              ? 'Choose where to save your first backup:'
              : 'Add another backup location:'}
          </strong>
          <div className="backup-dest-choice-grid">
            <div className="backup-dest-choice-card">
              {isInitialEmpty && (
                <span className="backup-tag-pill backup-tag-recommended">Recommended</span>
              )}
              <button
                type="button"
                className={isInitialEmpty ? 'btn btn-primary' : 'btn btn-secondary'}
                disabled={isBusy}
                onClick={() => handleOpenFreshAddLocation('usb')}
              >
                <HardDrive size={14} aria-hidden="true" /> USB drive
              </button>
              <p className="backup-muted-note">
                Save unencrypted copies directly to a plugged-in USB flash drive or external USB
                hard drive.
              </p>
            </div>

            <div className="backup-dest-choice-card">
              <button
                type="button"
                className="btn btn-secondary"
                disabled={isBusy}
                onClick={() => handleOpenFreshAddLocation('another')}
              >
                <FolderOpen size={14} aria-hidden="true" /> Another location
              </button>
              <p className="backup-muted-note">
                Choose a folder on this PC, another drive, or a file server Windows can browse.
              </p>
            </div>

            {driveAvailable && (
              <div className="backup-dest-choice-card">
                <span className="backup-tag-pill backup-tag-optional">Cloud copy</span>
                <button
                  type="button"
                  className="btn btn-secondary"
                  disabled={isBusy}
                  onClick={() => handleOpenFreshAddLocation('google_drive')}
                >
                  <Cloud size={14} aria-hidden="true" /> Google Drive
                </button>
                <p className="backup-muted-note">
                  {isDriveConnected
                    ? 'Choose or create an encrypted folder in your Google Drive.'
                    : 'Opens Google sign-in in your browser and sets up an encrypted folder in Google Drive.'}
                </p>
              </div>
            )}
          </div>
        </div>
      </div>
    )
  }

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
            onClick={handleSwitchToRecoverMode}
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
            {!hasLoadedInitialState && (
              <div className="backup-step-card">
                <div className="backup-inline-confirm" role="status">
                  <Loader2 size={16} className="spin-icon" aria-hidden="true" />
                  <span>Loading your backup status…</span>
                </div>
              </div>
            )}

            {/* Return-visit overview when a verified backup already exists cleanly */}
            {hasLoadedInitialState && backupWizardStep === 'overview' && selectedDestination && (
              <article className="backup-overview-card" aria-labelledby="backup-overview-heading">
                <div className="backup-step-header">
                  <div className="backup-step-title-group">
                    <h3
                      id="backup-overview-heading"
                      className="backup-step-heading-focus"
                      tabIndex={-1}
                    >
                      Your library backup
                    </h3>
                    {selectedDestStatus?.freshnessStatus === 'up_to_date' ? (
                      <span className="backup-step-status backup-step-status-done">
                        <ShieldCheck size={14} aria-hidden="true" />
                        Up to date
                      </span>
                    ) : selectedDestStatus?.freshnessStatus === 'changes_to_back_up' ? (
                      <span className="backup-step-status backup-step-status-action">
                        <AlertTriangle size={14} aria-hidden="true" />
                        Changes to back up
                      </span>
                    ) : (
                      <StepBadge state="backup_verified" />
                    )}
                  </div>
                </div>

                <div className="backup-inline-confirm" role="status">
                  <ShieldCheck size={18} aria-hidden="true" />
                  <div className="backup-callout-content">
                    <span>
                      Latest verified backup saved to{' '}
                      <strong>{getDestDisplayLabel(selectedDestination)}</strong>
                      {previousVerifiedAtMs ? ` on ${formatTimestamp(previousVerifiedAtMs)}` : ''}.
                    </span>
                    {selectedDestStatus?.freshnessStatus === 'up_to_date' && (
                      <span>You’re up to date. Nothing new to back up here.</span>
                    )}
                    {backupSummary && totalMediaCount > 0 && (
                      <span className="backup-muted-note">
                        In your library today: {typedIncludedAllLabel}.
                      </span>
                    )}
                  </div>
                </div>

                <div className="backup-action-cluster">
                  {selectedDestStatus?.freshnessStatus !== 'up_to_date' && (
                    <button
                      type="button"
                      className="btn btn-primary"
                      onClick={() => {
                        const nextStep: BackupWizardStep = needsRecoveryKey
                          ? 'recovery_key'
                          : 'review_backup'
                        setBackupWizardStep(nextStep)
                        focusBackupStepHeading(nextStep)
                      }}
                    >
                      <Play size={14} aria-hidden="true" /> Back up now
                    </button>
                  )}
                  <button
                    type="button"
                    className={
                      selectedDestStatus?.freshnessStatus === 'up_to_date'
                        ? 'btn btn-primary'
                        : 'btn btn-secondary'
                    }
                    onClick={handleStartFreshBackupFlow}
                  >
                    Back up again
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={handleSwitchToRecoverMode}
                  >
                    <RotateCcw size={14} aria-hidden="true" /> Restore a backup
                  </button>
                  <button
                    type="button"
                    className="backup-link-btn"
                    onClick={handleStartFreshBackupFlow}
                  >
                    Change backup location
                  </button>
                </div>

                {renderHistoryDrawer()}
              </article>
            )}

            {/* Completed choice summary bar above expanded step */}
            {hasLoadedInitialState &&
              backupWizardStep !== 'overview' &&
              backupWizardStep !== 'choose_destination' &&
              selectedDestination && (
                <div className="backup-completed-summary" aria-label="Completed steps">
                  <CompletedStepBar
                    label="1. Save to"
                    summary={includedDestinations.map((d) => getDestDisplayLabel(d)).join(' and ')}
                    badge={savedLocalOverlapError ? 'action_needed' : 'done'}
                    onChange={handleStartFreshBackupFlow}
                  />

                  {backupWizardStep !== 'recovery_key' && (
                    <CompletedStepBar
                      label="2. Recovery key"
                      summary={
                        !needsRecoveryKey
                          ? 'Skipped (not needed for USB drive or folder)'
                          : isNewEncryptedSetup
                            ? 'New recovery key saved'
                            : 'Key entered — will be checked when backup starts'
                      }
                      badge={
                        !needsRecoveryKey ? 'done' : isNewEncryptedSetup ? 'done' : 'key_entered'
                      }
                      onChange={
                        needsRecoveryKey
                          ? () => {
                              setBackupWizardStep('recovery_key')
                              focusBackupStepHeading('recovery_key')
                            }
                          : undefined
                      }
                    />
                  )}

                  {backupWizardStep === 'verified' && (
                    <CompletedStepBar
                      label="3. Included items"
                      summary={
                        latestVerifiedInfo?.wasPartial
                          ? `${latestVerifiedInfo.result.verifiedFileCount} copies verified (partial backup)`
                          : latestVerifiedInfo?.isCatalogOnly
                            ? 'Library information backed up'
                            : `${typedIncludedAllLabel}`
                      }
                      badge="done"
                    />
                  )}
                </div>
              )}

            {/* STEP 1: Choose where to save */}
            {hasLoadedInitialState && backupWizardStep === 'choose_destination' && (
              <article className="backup-step-card" aria-labelledby="backup-step-1-title">
                <div className="backup-step-header">
                  <div className="backup-step-title-group">
                    <span
                      className={`backup-step-badge${
                        canContinueFromStep1 ? ' backup-step-badge-done' : ''
                      }`}
                    >
                      {canContinueFromStep1 ? <CheckCircle2 size={14} aria-hidden="true" /> : '1'}
                    </span>
                    <h3
                      id="backup-step-1-title"
                      ref={step1HeadingRef}
                      className="backup-step-heading-focus"
                      tabIndex={-1}
                    >
                      Choose where to save your backup
                    </h3>
                    <StepBadge state={canContinueFromStep1 ? 'ready' : 'action_needed'} />
                  </div>

                  <button
                    type="button"
                    className="btn btn-secondary"
                    aria-expanded={showBackupSettings}
                    onClick={() => setShowBackupSettings((prev) => !prev)}
                  >
                    <Settings size={14} aria-hidden="true" />{' '}
                    {showBackupSettings ? 'Hide settings' : 'Backup settings'}
                  </button>
                </div>

                <div className="backup-step-body">
                  {/* Conflict banner if a saved local destination overlaps the active photo-copy folder */}
                  {savedLocalOverlapError && conflictingSavedLocalDest && (
                    <div className="backup-callout backup-callout-error" role="alert">
                      <XCircle size={16} aria-hidden="true" />
                      <div className="backup-callout-content">
                        <span>
                          <strong>{conflictingSavedLocalDest.name}:</strong>{' '}
                          {savedLocalOverlapError}
                        </span>
                        <button
                          type="button"
                          className="btn btn-secondary"
                          onClick={() => {
                            setStorageMode('local')
                            setDestName(conflictingSavedLocalDest.name)
                            setDestPath('')
                            setShowLocalSetupForm(true)
                            setSettingsError(null)
                            queueMicrotask(() => destPathInputRef.current?.focus())
                          }}
                        >
                          <FolderOpen size={14} aria-hidden="true" /> Choose another folder
                        </button>
                      </div>
                    </div>
                  )}

                  {/* Selected / Saved destinations */}
                  {destinations.length > 0 && !savedLocalOverlapError && (
                    <div className="backup-inline-confirm" role="status">
                      <CheckCircle2 size={16} aria-hidden="true" />
                      <div className="backup-callout-content">
                        <span>
                          <strong>Next backup will save to:</strong>{' '}
                          {includedDestinations.map((d) => getDestDisplayLabel(d)).join(', ')}
                        </span>
                        {selectedDestination && (
                          <span className="backup-muted-note">
                            {getDestinationEncryptionLabel(selectedDestination)}
                          </span>
                        )}
                      </div>
                    </div>
                  )}

                  {/* Google Drive connected account notice when connected */}
                  {driveAvailable && isDriveConnected && (
                    <div className="backup-inline-confirm" role="status">
                      <CheckCircle2 size={16} aria-hidden="true" />
                      <div className="backup-callout-content">
                        <div className="backup-drive-account-row">
                          <strong>Connected to Google Drive</strong>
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
                        {activeDriveDestination && (
                          <span>
                            Your encrypted backup goes into a folder called ‘
                            {activeDriveDestination.name}’ in your Google Drive.
                          </span>
                        )}
                      </div>
                    </div>
                  )}

                  {/* Saved locations quick chooser + fresh add buttons (USB drive, Another location, Google Drive) */}
                  {renderSavedAndFreshChooser('step1')}

                  {showBackupSettings && destinations.length > 1 && (
                    <div className="backup-secondary-actions-box">
                      <strong className="backup-settings-heading">
                        Advanced: back up to more than one location at the same time
                      </strong>
                      <ul className="backup-dest-checklist">
                        {destinations.map((dest) => {
                          const isIncluded = includedDestIds.includes(dest.id)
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
                                    <strong>{getDestDisplayLabel(dest)}</strong>
                                  </span>
                                  <span className="backup-metric-sub">
                                    {getDestinationEncryptionLabel(dest)}
                                  </span>
                                </span>
                              </label>
                            </li>
                          )
                        })}
                      </ul>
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
                          Try again
                        </button>
                      </div>
                    </div>
                  )}

                  {/* Folder form & advanced backup settings */}
                  {(showLocalSetupForm || showBackupSettings) && (
                    <div className="backup-location-panel" aria-label="Backup settings">
                      <div className="backup-form-grid">
                        <strong className="backup-settings-heading">
                          {storageMode === 'google_drive'
                            ? 'Google Drive folder settings'
                            : localAddKind === 'another'
                              ? 'Choose a folder on this PC, another drive, or a file server'
                              : 'Choose a USB drive'}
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
                                  setSettingsError(null)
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
                                  setSettingsError(null)
                                  if (destName === 'USB drive or folder') {
                                    setDestName('Google Drive Backup')
                                  }
                                  if (isDriveConnected && gdriveFolders.length === 0) {
                                    void loadGoogleDriveFolders()
                                  }
                                }}
                              />
                              <Cloud size={14} aria-hidden="true" /> Google Drive folder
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
                                Sign in to Google Drive above before choosing or creating a folder.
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
                                {localAddKind === 'another'
                                  ? 'Folder or file server path (PC folder, drive letter, or \\\\server\\share)'
                                  : 'USB drive folder path'}
                                <input
                                  ref={destPathInputRef}
                                  type="text"
                                  value={destPath}
                                  onChange={(e) => {
                                    setDestPath(e.target.value)
                                    if (settingsError) setSettingsError(null)
                                  }}
                                  placeholder={
                                    localAddKind === 'another'
                                      ? 'D:\\Backups or \\\\FileServer\\PhotoBackups'
                                      : 'E:\\PersonalVaultBackup'
                                  }
                                  style={{ width: '100%' }}
                                />
                              </label>
                              <button
                                type="button"
                                className="btn btn-secondary"
                                onClick={() =>
                                  void handleBrowseFolder(
                                    'Choose a USB drive or folder',
                                    setDestPath,
                                    {
                                      validateLocalBackupOverlap: true
                                    }
                                  )
                                }
                              >
                                <FolderOpen size={14} aria-hidden="true" /> Browse…
                              </button>
                            </div>

                            {(liveLocalInputOverlapError || settingsError) && (
                              <div className="backup-callout backup-callout-error" role="alert">
                                <XCircle size={16} aria-hidden="true" />
                                <div className="backup-callout-content">
                                  <span>{liveLocalInputOverlapError ?? settingsError}</span>
                                  <button
                                    type="button"
                                    className="btn btn-secondary"
                                    onClick={() =>
                                      void handleBrowseFolder(
                                        'Choose a USB drive or folder',
                                        setDestPath,
                                        { validateLocalBackupOverlap: true }
                                      )
                                    }
                                  >
                                    <FolderOpen size={14} aria-hidden="true" /> Choose another
                                    folder
                                  </button>
                                </div>
                              </div>
                            )}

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

                        {storageMode === 'google_drive' && settingsError && (
                          <div className="backup-callout backup-callout-error" role="alert">
                            <XCircle size={16} aria-hidden="true" />
                            <span>{settingsError}</span>
                          </div>
                        )}

                        <div className="backup-action-cluster">
                          <button
                            type="button"
                            className="btn btn-primary"
                            disabled={isBusy || Boolean(liveLocalInputOverlapError)}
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

                        {settingsConfirm && (
                          <div className="backup-inline-confirm" role="status">
                            <CheckCircle2 size={16} aria-hidden="true" />
                            <span>{settingsConfirm}</span>
                          </div>
                        )}
                      </div>
                    </div>
                  )}

                  {/* Primary Step 1 Continue button */}
                  {canContinueFromStep1 && !showLocalSetupForm && !showBackupSettings && (
                    <div className="backup-action-cluster">
                      <button
                        type="button"
                        className="btn btn-primary"
                        onClick={handleContinueFromStep1}
                      >
                        Continue
                      </button>
                      <span className="backup-inline-hint">
                        {needsRecoveryKey
                          ? 'Next: set up or enter your recovery key.'
                          : 'Next: review what will be backed up.'}
                      </span>
                    </div>
                  )}
                </div>
              </article>
            )}

            {/* STEP 2: Recovery key (only shown when destination is encrypted) */}
            {hasLoadedInitialState && backupWizardStep === 'recovery_key' && needsRecoveryKey && (
              <article className="backup-step-card" aria-labelledby="backup-step-2-title">
                <div className="backup-step-header">
                  <div className="backup-step-title-group">
                    <span
                      className={`backup-step-badge${
                        hasUsableRecoveryKey && !keyFailedForBackup ? ' backup-step-badge-done' : ''
                      }`}
                    >
                      2
                    </span>
                    <h3
                      id="backup-step-2-title"
                      ref={step2HeadingRef}
                      className="backup-step-heading-focus"
                      tabIndex={-1}
                    >
                      Recovery key{' '}
                      <HelpPill
                        term="Recovery key"
                        explanation="A recovery key locks your encrypted backup so only you can open it. Keep a copy off this computer so you can still restore if something happens to your PC."
                      />
                    </h3>
                    <StepBadge state={step2StatusBadge} />
                  </div>
                </div>

                <div className="backup-step-body">
                  {/* State A: Checking Drive folder */}
                  {isDriveFolderCheckPending ? (
                    <div className="backup-quiet-note" role="status" aria-live="polite">
                      <Loader2 size={16} className="spin-icon" aria-hidden="true" />
                      <span>
                        Checking{' '}
                        <strong>{selectedEncryptedDest?.name ?? 'your Google Drive folder'}</strong>{' '}
                        for an existing backup…
                      </span>
                    </div>
                  ) : isDriveFolderCheckFailed ? (
                    /* State B: Folder check failed */
                    <div className="backup-callout backup-callout-error" role="alert">
                      <XCircle size={16} aria-hidden="true" />
                      <div className="backup-callout-content">
                        <span>
                          {isRateLimitedJobOrError(null, repoLoadError)
                            ? getRateLimitUserMessage(repoLoadError)
                            : `Could not check ${selectedEncryptedDest?.name ?? 'your backup folder'}: ${repoLoadError}`}
                        </span>
                        <div className="backup-action-cluster">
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
                              }
                            }}
                          >
                            Try again
                          </button>
                          <button
                            type="button"
                            className="btn btn-secondary"
                            onClick={() => {
                              setBackupWizardStep('choose_destination')
                              focusBackupStepHeading('choose_destination')
                            }}
                          >
                            Choose another folder
                          </button>
                        </div>
                      </div>
                    </div>
                  ) : hasExistingEncryptedBackup && selectedEncryptedDest ? (
                    /* State C: Existing encrypted backup found */
                    <div className="backup-step-body">
                      <p className="backup-step-guidance">
                        We found a Personal Vault backup in{' '}
                        <strong>{getDestDisplayLabel(selectedEncryptedDest)}</strong>
                        {(() => {
                          const existingDateMs =
                            recoveryPoints[0]?.completedAtMs ??
                            recoveryPoints[0]?.createdAtMs ??
                            selectedEncryptedDest.lastVerifiedAtMs
                          return existingDateMs
                            ? ` (backup date: ${formatTimestamp(existingDateMs)})`
                            : ''
                        })()}
                        .
                      </p>

                      <div
                        className="backup-choice-panel-group"
                        role="radiogroup"
                        aria-label="Recovery key option"
                      >
                        {/* Primary Choice: Continue with this backup */}
                        <div
                          className={`backup-choice-option-card${
                            driveExistingKeyChoice === 'continue'
                              ? ' backup-choice-option-card-selected'
                              : ''
                          }`}
                        >
                          <label className="backup-choice-option-header">
                            <input
                              type="radio"
                              name="drive-existing-key-choice"
                              checked={driveExistingKeyChoice === 'continue'}
                              onChange={() => {
                                setDriveExistingKeyChoice('continue')
                                setSeparateFolderError(null)
                                queueMicrotask(() => backupSecretInputRef.current?.focus())
                              }}
                            />
                            <div>
                              <strong>Continue with this backup</strong>
                              <p className="backup-muted-note">
                                Enter the recovery key you originally saved for this folder.
                              </p>
                            </div>
                          </label>

                          {driveExistingKeyChoice === 'continue' && (
                            <div className="backup-key-entry">
                              <div className="backup-field-row">
                                <label style={{ flex: 1, minWidth: '240px' }}>
                                  <span className="backup-field-label-inline">
                                    <KeyRound size={14} aria-hidden="true" /> Recovery key or phrase{' '}
                                    <HelpPill
                                      term="Recovery key or phrase"
                                      explanation={RECOVERY_KEY_HELP_TEXT}
                                    />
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
                                        showEnteredBackupKey
                                          ? 'Hide recovery key'
                                          : 'Show recovery key'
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

                              {backupRecoverySecret.trim() &&
                                !keyFailedForBackup &&
                                !keyStepError && (
                                  <div className="backup-quiet-note" role="status">
                                    <KeyRound size={14} aria-hidden="true" />
                                    <span>
                                      Personal Vault will check it when your backup starts.
                                    </span>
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
                                            queueMicrotask(() =>
                                              backupSecretInputRef.current?.focus()
                                            )
                                          }}
                                        >
                                          Try another key
                                        </button>
                                        {selectedEncryptedDest.kind === 'google_drive' &&
                                          typeof window.api?.createGoogleDriveFolder ===
                                            'function' && (
                                            <button
                                              type="button"
                                              className="btn btn-secondary"
                                              onClick={() => {
                                                setDriveExistingKeyChoice('separate')
                                                setNewSeparateFolderName((curr) =>
                                                  curr.trim()
                                                    ? curr
                                                    : suggestUniqueDriveFolderName(
                                                        destinations,
                                                        gdriveFolders
                                                      )
                                                )
                                              }}
                                            >
                                              Start a separate backup
                                            </button>
                                          )}
                                      </div>
                                    )}
                                  </div>
                                </div>
                              )}
                            </div>
                          )}
                        </div>

                        {/* Secondary Choice: Start a separate backup */}
                        {selectedEncryptedDest.kind === 'google_drive' &&
                          typeof window.api?.createGoogleDriveFolder === 'function' && (
                            <div
                              className={`backup-choice-option-card${
                                driveExistingKeyChoice === 'separate'
                                  ? ' backup-choice-option-card-selected'
                                  : ''
                              }`}
                            >
                              <label className="backup-choice-option-header">
                                <input
                                  type="radio"
                                  name="drive-existing-key-choice"
                                  checked={driveExistingKeyChoice === 'separate'}
                                  onChange={() => {
                                    setDriveExistingKeyChoice('separate')
                                    setKeyStepError(null)
                                    setSeparateFolderError(null)
                                    setNewSeparateFolderName((curr) =>
                                      curr.trim()
                                        ? curr
                                        : suggestUniqueDriveFolderName(destinations, gdriveFolders)
                                    )
                                  }}
                                />
                                <div>
                                  <strong>Start a separate backup</strong>
                                  <p className="backup-muted-note">
                                    Create a new Google Drive folder with a brand-new recovery key.
                                    Your older backup stays intact.
                                  </p>
                                </div>
                              </label>

                              {driveExistingKeyChoice === 'separate' && (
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
                                      disabled={
                                        isCreatingSeparateFolder || !newSeparateFolderName.trim()
                                      }
                                      onClick={() => void handleStartNewSeparateDriveBackup()}
                                    >
                                      {isCreatingSeparateFolder
                                        ? 'Creating folder…'
                                        : 'Create folder & new key'}
                                    </button>
                                  </div>
                                  {separateFolderError && (
                                    <div
                                      className="backup-callout backup-callout-error"
                                      role="alert"
                                    >
                                      <XCircle size={16} aria-hidden="true" />
                                      <span>{separateFolderError}</span>
                                    </div>
                                  )}
                                </div>
                              )}
                            </div>
                          )}
                      </div>

                      {/* Forgot my key? disclosure */}
                      <div>
                        <button
                          type="button"
                          className="backup-link-btn"
                          aria-expanded={showForgotKeyInfo}
                          onClick={() => setShowForgotKeyInfo((prev) => !prev)}
                        >
                          Forgot my key?
                        </button>
                        {showForgotKeyInfo && (
                          <div className="backup-new-folder-box" style={{ marginTop: '8px' }}>
                            <p className="backup-step-guidance">
                              Your earlier backup in <strong>{selectedEncryptedDest.name}</strong>{' '}
                              still needs its original recovery key to be unlocked, and Personal
                              Vault will keep that old backup intact. All photos and documents
                              available on this computer today can still be saved into a new Google
                              Drive folder protected by a new recovery key.
                            </p>
                            {selectedEncryptedDest.kind === 'google_drive' &&
                              typeof window.api?.createGoogleDriveFolder === 'function' && (
                                <button
                                  type="button"
                                  className="btn btn-secondary"
                                  onClick={() => {
                                    setDriveExistingKeyChoice('separate')
                                    setNewSeparateFolderName((curr) =>
                                      curr.trim()
                                        ? curr
                                        : suggestUniqueDriveFolderName(destinations, gdriveFolders)
                                    )
                                  }}
                                >
                                  <FolderPlus size={14} aria-hidden="true" /> Switch to Start a
                                  separate backup
                                </button>
                              )}
                          </div>
                        )}
                      </div>
                    </div>
                  ) : (
                    /* State D: Confirmed empty encrypted folder — create & save new key */
                    <div className="backup-step-body">
                      {separateFolderConfirm && (
                        <div className="backup-inline-confirm" role="status">
                          <CheckCircle2 size={16} aria-hidden="true" />
                          <span>{separateFolderConfirm}</span>
                        </div>
                      )}

                      <p className="backup-step-guidance">
                        <strong>
                          Without this key, your backup can’t be opened, and we can’t recover it for
                          you.
                        </strong>{' '}
                        Store it somewhere other than this computer, like a separate folder,
                        password manager, or a printed copy in a safe place.
                      </p>

                      {!useOwnKeyPhrase ? (
                        <div className="backup-recovery-key-box">
                          <div className="backup-field-label-inline">
                            <strong>Recovery key or phrase</strong>
                            <HelpPill
                              term="Recovery key or phrase"
                              explanation={RECOVERY_KEY_HELP_TEXT}
                            />
                          </div>
                          <div className="backup-recovery-key-row">
                            <KeyRound size={16} aria-hidden="true" />
                            <code
                              className="backup-recovery-key-code"
                              data-testid="generated-recovery-key-display"
                            >
                              {generatedRecoveryKey}
                            </code>
                          </div>
                          <span className="backup-muted-note">
                            Key created: {formatTimestamp(generatedKeyCreatedAtMs)}
                          </span>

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

                          {keyCopied && (
                            <div className="backup-inline-confirm" role="status">
                              <CheckCircle2 size={15} aria-hidden="true" />
                              <span>
                                Copied to clipboard. Keep it in a safe place off this computer.
                              </span>
                            </div>
                          )}

                          {keyCopyError && (
                            <div className="backup-callout backup-callout-error" role="alert">
                              <XCircle size={16} aria-hidden="true" />
                              <div className="backup-callout-content">
                                <span>{keyCopyError}</span>
                                <div className="backup-copy-feedback-row">
                                  <button
                                    type="button"
                                    className="btn btn-secondary"
                                    onClick={() => void handleSaveRecoveryKeyToFile()}
                                  >
                                    <Save size={14} aria-hidden="true" /> Save as a file
                                  </button>
                                </div>
                              </div>
                            </div>
                          )}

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
                                  onClick={() => void handleShowItemInFolder(keySavedFilePath)}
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
                                <KeyRound size={14} aria-hidden="true" /> Recovery key or phrase{' '}
                                <HelpPill
                                  term="Recovery key or phrase"
                                  explanation={RECOVERY_KEY_HELP_TEXT}
                                />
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
                          {backupRecoverySecret.trim() && (
                            <div className="backup-quiet-note" role="status">
                              <KeyRound size={14} aria-hidden="true" />
                              <span>Keep a safe copy off this computer.</span>
                            </div>
                          )}
                        </div>
                      )}

                      {keyStepError && (
                        <div className="backup-callout backup-callout-error" role="alert">
                          <XCircle size={16} aria-hidden="true" />
                          <span>{keyStepError}</span>
                        </div>
                      )}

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
                    </div>
                  )}

                  {/* Step 2 Footer navigation */}
                  <div className="backup-action-cluster">
                    {!isDriveFolderCheckPending && !isDriveFolderCheckFailed && (
                      <button
                        type="button"
                        className="btn btn-primary"
                        disabled={!hasUsableRecoveryKey || keyFailedForBackup}
                        onClick={handleContinueFromStep2}
                      >
                        Continue
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={() => {
                        setBackupWizardStep('choose_destination')
                        focusBackupStepHeading('choose_destination')
                      }}
                    >
                      Back
                    </button>
                  </div>
                </div>
              </article>
            )}

            {/* STEP 3: Review and back up */}
            {hasLoadedInitialState && backupWizardStep === 'review_backup' && (
              <article className="backup-step-card" aria-labelledby="backup-step-3-title">
                <div className="backup-step-header">
                  <div className="backup-step-title-group">
                    <span className="backup-step-badge">3</span>
                    <h3
                      id="backup-step-3-title"
                      ref={step3HeadingRef}
                      className="backup-step-heading-focus"
                      tabIndex={-1}
                    >
                      Review and back up{' '}
                      <HelpPill
                        term="What’s included"
                        explanation="Backups save verified local copies of your media along with your tags, ratings, and notes. Your original files stay untouched where they are."
                      />
                    </h3>
                    <StepBadge state={step3StatusBadge} />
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

                <div className="backup-step-body">
                  {/* Counts by type + Destination + Estimated size */}
                  {backupSummary && (
                    <>
                      <div className="backup-inline-confirm" data-testid="backup-prestart-files">
                        <CheckCircle2 size={16} aria-hidden="true" />
                        <span>
                          {totalMediaCount === 0 && readyCopyCount === 0
                            ? 'No photos have been added yet. Only your empty library information would be saved.'
                            : totalUnimportedCount === 0 && unavailableCount === 0
                              ? `${typedIncludedAllLabel} ready to back up. Your originals stay untouched.`
                              : unavailableCount === 0 && copyableMissingCount > 0
                                ? `Personal Vault will prepare these ${typedIncludedAllLabel} when you start the backup.`
                                : `${saveableMediaCount} ${getMediaNoun(backupSummary, saveableMediaCount)} can be saved${unavailableCount > 0 ? `, ${unavailableCount} currently unreachable` : ''}.`}
                        </span>
                      </div>

                      {/* Flagged recovery-key document actionable warning */}
                      {flaggedFiles.length > 0 && (
                        <div className="backup-callout backup-callout-warning" role="alert">
                          <AlertTriangle size={16} aria-hidden="true" />
                          <div className="backup-callout-content">
                            <span>
                              <strong>Recovery key file found in your library:</strong> Storing your
                              recovery key inside the same backup could weaken encryption safety.
                              Your original file stays untouched.
                            </span>
                            <ul className="backup-flagged-key-list">
                              {flaggedFiles.map((f) => {
                                const isExcluded = f.isInVault
                                  ? Boolean(f.isExcludedFromBackup)
                                  : Boolean(
                                      f.fileLocationId &&
                                      excludedFlaggedKeyIds.includes(f.fileLocationId)
                                    )
                                return (
                                  <li
                                    key={`${f.filePath}:${f.isInVault ? 'v' : 's'}`}
                                    className="backup-flagged-key-item"
                                  >
                                    <div>
                                      <strong>{f.fileName}</strong>
                                      {isExcluded &&
                                        (f.isInVault
                                          ? ' — Excluded from next backup'
                                          : ' — Excluded from this backup')}
                                    </div>
                                    <div className="backup-action-cluster">
                                      <button
                                        type="button"
                                        className="btn btn-secondary"
                                        onClick={() => void handleShowItemInFolder(f.filePath)}
                                      >
                                        <FolderOpen size={14} aria-hidden="true" /> Show me the file
                                      </button>
                                      {!f.isInVault && f.fileLocationId && (
                                        <button
                                          type="button"
                                          className="btn btn-secondary"
                                          onClick={() => {
                                            const id = f.fileLocationId!
                                            setExcludedFlaggedKeyIds((prev) =>
                                              prev.includes(id)
                                                ? prev.filter((item) => item !== id)
                                                : [...prev, id]
                                            )
                                          }}
                                        >
                                          {isExcluded
                                            ? 'Include anyway'
                                            : 'Exclude from this backup'}
                                        </button>
                                      )}
                                      {f.isInVault && f.sha256 && (
                                        <button
                                          type="button"
                                          className="btn btn-secondary"
                                          disabled={togglingExcludedSha === f.sha256}
                                          onClick={() =>
                                            void handleToggleVaultCopyExclusion(
                                              f.sha256!,
                                              f.fileName,
                                              !isExcluded
                                            )
                                          }
                                        >
                                          {isExcluded
                                            ? 'Include in next backup'
                                            : 'Exclude from next backup'}
                                        </button>
                                      )}
                                      {f.isInVault && (
                                        <span className="backup-muted-note">
                                          Already copied into your library folder. Moving your
                                          original file alone will not remove it from backups or
                                          recovered libraries. Excluding it keeps your original file
                                          untouched and omits it from your next backup and restored
                                          libraries.
                                        </span>
                                      )}
                                    </div>
                                  </li>
                                )
                              })}
                            </ul>
                            {exclusionError && (
                              <span className="backup-inline-hint">{exclusionError}</span>
                            )}
                            {showFileError && (
                              <span className="backup-inline-hint">{showFileError}</span>
                            )}
                          </div>
                        </div>
                      )}

                      {/* Missing / unreachable originals: explicit choice required */}
                      {unavailableCount > 0 && (
                        <div className="backup-callout backup-callout-warning" role="alert">
                          <AlertTriangle size={16} aria-hidden="true" />
                          <div className="backup-callout-content">
                            <span>
                              {saveableMediaCount > 0
                                ? `${saveableMediaCount} ${getMediaNoun(backupSummary, saveableMediaCount)} can be saved now. ${unavailableCount} ${unavailableCount === 1 ? 'file is' : 'files are'} missing or unreachable and would be left out.`
                                : `None of your ${totalMediaCount} ${getMediaNoun(backupSummary, totalMediaCount)} can be reached right now (${unavailableCount} missing or unreachable).`}
                            </span>
                            <div className="backup-action-cluster">
                              <button
                                type="button"
                                className="btn btn-secondary"
                                disabled={isBusy}
                                onClick={() => void refreshState()}
                              >
                                <RefreshCw size={14} aria-hidden="true" /> Check again
                              </button>
                            </div>
                            <label className="backup-partial-consent-label">
                              <input
                                type="checkbox"
                                checked={confirmPartialBackup}
                                onChange={(e) => setConfirmPartialBackup(e.target.checked)}
                              />
                              <span>
                                {saveableMediaCount > 0
                                  ? `Back up only the ${saveableMediaCount} available ${getMediaNoun(backupSummary, saveableMediaCount)} and leave out the ${unavailableCount} missing ${unavailableCount === 1 ? 'file' : 'files'}.`
                                  : 'Back up library information only without the missing files.'}
                              </span>
                            </label>
                          </div>
                        </div>
                      )}

                      <div className="backup-summary-grid" data-testid="backup-prestart-summary">
                        <div className="backup-metric" data-testid="backup-prestart-destination">
                          <span className="backup-metric-label">Saving to</span>
                          <span className="backup-metric-value">
                            {includedDestinations.map((d) => getDestDisplayLabel(d)).join(', ')}
                          </span>
                        </div>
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

                      {isSelectedDestUpToDate && (
                        <div className="backup-inline-confirm" role="status">
                          <ShieldCheck size={16} aria-hidden="true" />
                          <div className="backup-callout-content">
                            <span>
                              <strong>You’re up to date. Nothing new to back up.</strong>
                            </span>
                            {previousVerifiedAtMs && (
                              <span className="backup-muted-note">
                                Last verified in {getDestDisplayLabel(selectedDestination)} on{' '}
                                {formatTimestamp(previousVerifiedAtMs)}.
                              </span>
                            )}
                          </div>
                        </div>
                      )}

                      {!isSelectedDestUpToDate &&
                        !hasCurrentAttemptIssue &&
                        selectedDestStatus?.freshnessStatus === 'unknown' &&
                        hasPreviousVerifiedBackup && (
                          <div className="backup-quiet-note" role="note">
                            <AlertTriangle size={15} aria-hidden="true" />
                            <span>
                              Personal Vault cannot tell whether anything changed since the last
                              backup in {getDestDisplayLabel(selectedDestination)}. You can verify
                              the existing backup or save a new one.
                            </span>
                          </div>
                        )}

                      {isSelectedDestDisconnected && !isLatestResumable && (
                        <div className="backup-callout backup-callout-warning" role="alert">
                          <AlertTriangle size={16} aria-hidden="true" />
                          <div className="backup-callout-content">
                            <span>
                              <strong>Connect this drive to check:</strong>{' '}
                              {getDestDisplayLabel(selectedDestination)} is not reachable right now.
                              Plug it in and check again, or choose another location.
                            </span>
                            <div className="backup-action-cluster">
                              <button
                                type="button"
                                className="btn btn-secondary"
                                disabled={isBusy}
                                onClick={() => void refreshState()}
                              >
                                <RefreshCw size={14} aria-hidden="true" /> Check again
                              </button>
                              <button
                                type="button"
                                className="btn btn-secondary"
                                onClick={handleStartFreshBackupFlow}
                              >
                                Choose another location
                              </button>
                            </div>
                          </div>
                        </div>
                      )}
                    </>
                  )}

                  {/* First-time photo-copy folder notice / blocked picker */}
                  {step3NeedsFirstTimeFolder && (
                    <div className="backup-copy-folder-box" ref={copyFolderBoxRef}>
                      <strong>Choose where Personal Vault should keep its photo copies</strong>
                      <p className="backup-step-guidance">
                        Personal Vault prepares local copies on your computer first, and saves your
                        backup to{' '}
                        <strong>{includedDestinations.map((d) => d.name).join(', ')}</strong>. Your
                        original files stay untouched where they are.
                      </p>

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
                            : 'Copy folder location & details'}
                        </button>
                      </div>

                      {(showCopyFolderDetails || Boolean(copyFolderInspection?.blockingReason)) && (
                        <div className="backup-step-body">
                          {copyFolderInspection && (
                            <div className="backup-summary-grid">
                              <div className="backup-metric">
                                <span className="backup-metric-label">Photo copies folder</span>
                                <span className="backup-metric-sub">
                                  <code>{copyFolderInspection.recommendedFolderPath}</code>
                                </span>
                              </div>
                              <div className="backup-metric">
                                <span className="backup-metric-label">Free space</span>
                                <span className="backup-metric-sub">
                                  Available: {formatSizeMbGb(copyFolderInspection.availableBytes)} •
                                  Needed: {formatSizeMbGb(copyFolderInspection.estimatedBytes)}
                                </span>
                              </div>
                            </div>
                          )}

                          {copyFolderInspection?.physicalDriveDetail && (
                            <div className="backup-quiet-note" role="note">
                              <span>{copyFolderInspection.physicalDriveDetail}</span>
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

                  {/* Details drawer (metrics, older completed note when current attempt failed, etc.) */}
                  {showLatestDetails && (
                    <div className="backup-details-drawer">
                      {backupSummary && (
                        <>
                          <div>
                            <span>Copies ready: </span>
                            <code>{backupSummary.vaultFileCount}</code>
                          </div>
                          <div>
                            <span>Waiting for local copy: </span>
                            <code>{totalUnimportedCount}</code>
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
                                backupSummary.catalogApproxBytes +
                                  backupSummary.annotationsApproxBytes
                              )}
                            </code>
                          </div>
                        </>
                      )}
                      {hasPreviousVerifiedBackup && hasCurrentAttemptIssue && (
                        <div>
                          <span>Earlier backup on record: </span>
                          <code>
                            {previousVerifiedAtMs
                              ? formatTimestamp(previousVerifiedAtMs)
                              : 'Completed earlier'}
                          </code>
                        </div>
                      )}
                      {latestJob && (
                        <div>
                          <span>Latest attempt ID: </span>
                          <code>{latestJob.snapshotId}</code>
                        </div>
                      )}
                    </div>
                  )}

                  {/* Copying progress */}
                  {isImportingCopies && importProgress && (
                    <div className="backup-inline-confirm" role="status">
                      <Loader2 size={15} className="spin-icon" aria-hidden="true" />
                      <span>
                        Copying photos ({importProgress.copiedFiles} of {importProgress.totalFiles}
                        )… Your originals stay untouched.
                      </span>
                    </div>
                  )}

                  {importReadyNote && !isImportingCopies && (
                    <div className="backup-inline-confirm" role="status">
                      <CheckCircle2 size={15} aria-hidden="true" />
                      <span>{importReadyNote}</span>
                    </div>
                  )}

                  {importError && (
                    <div className="backup-callout backup-callout-error" role="alert">
                      <XCircle size={16} aria-hidden="true" />
                      <div className="backup-callout-content">
                        <span>{importError}</span>
                        {importOutcomeNote && <span>{importOutcomeNote}</span>}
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

                  {/* Active progress stages */}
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
                          1. Copying photos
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
                          2. Backing up
                        </span>
                        <span
                          className={`backup-stage-pill${
                            isCheckingBackup ? ' backup-stage-pill-active' : ''
                          }`}
                        >
                          3. Checking backup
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
                        <div className="backup-metric-sub">
                          Checking {getDestDisplayLabel(selectedDestination)}: reading back the
                          saved backup, comparing every file’s SHA-256 checksum and byte size, and
                          opening the library database…
                        </div>
                      )}
                    </div>
                  )}

                  {/* Reconnected notice / Paused or Failed notice (never green if current attempt has issues!) */}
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

                  {driveError && (
                    <div className="backup-callout backup-callout-error" role="alert">
                      <XCircle size={16} aria-hidden="true" />
                      <div className="backup-callout-content">
                        <span>{driveError}</span>
                        <div className="backup-action-cluster">
                          <button
                            type="button"
                            className="btn btn-secondary"
                            disabled={isBusy}
                            onClick={() => void handleConnectGoogleDrive()}
                          >
                            <LogIn size={14} aria-hidden="true" /> Sign in with another Google
                            account
                          </button>
                          <button
                            type="button"
                            className="btn btn-secondary"
                            onClick={() => {
                              setDriveExistingKeyChoice('separate')
                              setBackupWizardStep('recovery_key')
                              focusBackupStepHeading('recovery_key')
                            }}
                          >
                            Start a separate backup
                          </button>
                        </div>
                      </div>
                    </div>
                  )}

                  {backupRunError && (
                    <div className="backup-callout backup-callout-error" role="alert">
                      <XCircle size={16} aria-hidden="true" />
                      <div className="backup-callout-content">
                        <span>{backupRunError}</span>
                        {savedLocalOverlapError ? (
                          <button
                            type="button"
                            className="btn btn-secondary"
                            onClick={() => {
                              setBackupWizardStep('choose_destination')
                              focusBackupStepHeading('choose_destination')
                            }}
                          >
                            Choose another folder
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="btn btn-secondary"
                            disabled={isBusy}
                            onClick={() => void handlePrimaryBackupAction()}
                          >
                            Retry
                          </button>
                        )}
                      </div>
                    </div>
                  )}

                  {verificationFailure && (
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
                  )}

                  {/* Batch failure retry outcomes */}
                  {Object.values(batchOutcomes).some(
                    (o) => o.status === 'failed' || o.status === 'paused'
                  ) && (
                    <ul className="backup-dest-outcome-list">
                      {Object.values(batchOutcomes)
                        .filter((o) => o.status !== 'verified')
                        .map((o) => (
                          <li key={o.destinationId} className="backup-dest-outcome-item">
                            <span>
                              <strong>{o.destinationName}:</strong> {o.message ?? 'Did not finish'}
                            </span>
                            {(o.status === 'failed' || o.status === 'paused') && (
                              <button
                                type="button"
                                className="btn btn-secondary"
                                disabled={isBusy}
                                onClick={() => {
                                  const destObj = destinations.find((d) => d.id === o.destinationId)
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
                    ) : isSelectedDestUpToDate ? (
                      <>
                        {latestCompletedSnapshotId && (
                          <button
                            type="button"
                            className="btn btn-primary"
                            disabled={
                              isBusy ||
                              isCheckingBackup ||
                              !currentTargetKey ||
                              isDestinationDisconnected ||
                              (needsRecoveryKey && !hasUsableRecoveryKey)
                            }
                            onClick={() =>
                              void handleVerifyRecoveryPoint(latestCompletedSnapshotId)
                            }
                          >
                            <ShieldCheck size={14} aria-hidden="true" /> Verify this backup
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn btn-secondary"
                          onClick={handleStartFreshBackupFlow}
                        >
                          Choose another location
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
                            Boolean(savedLocalOverlapError) ||
                            Boolean(activeJob) ||
                            isSelectedDestDisconnected ||
                            step3BlockedByMissingCopies ||
                            (unavailableCount > 0 && !confirmPartialBackup) ||
                            (needsRecoveryKey && (!hasUsableRecoveryKey || keyFailedForBackup))
                          }
                          onClick={() => void handlePrimaryBackupAction()}
                        >
                          <Play size={14} aria-hidden="true" /> {primaryActionLabel}
                        </button>

                        {latestCompletedSnapshotId && !hasCurrentAttemptIssue && (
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
                            onClick={() =>
                              void handleVerifyRecoveryPoint(latestCompletedSnapshotId)
                            }
                          >
                            <ShieldCheck size={14} aria-hidden="true" /> Verify backup
                          </button>
                        )}
                      </>
                    )}
                  </div>

                  {renderHistoryDrawer()}
                </div>
              </article>
            )}

            {/* STEP 4: Backup verified */}
            {hasLoadedInitialState && backupWizardStep === 'verified' && (
              <article className="backup-step-card" aria-labelledby="backup-step-4-title">
                <div className="backup-step-header">
                  <div className="backup-step-title-group">
                    <span className="backup-step-badge backup-step-badge-done">
                      <CheckCircle2 size={14} aria-hidden="true" />
                    </span>
                    <h3
                      id="backup-step-4-title"
                      ref={step4HeadingRef}
                      className="backup-step-heading-focus"
                      tabIndex={-1}
                    >
                      Backup verified{' '}
                      <HelpPill
                        term="Backup verified"
                        explanation={getConcreteVerifyExplanation(
                          getDestDisplayLabel(selectedDestination)
                        )}
                      />
                    </h3>
                    <StepBadge state="backup_verified" />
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

                <div className="backup-step-body">
                  {verifiedBatchEntries.length > 0 ? (
                    <div
                      className="backup-summary-headline backup-summary-headline-success backup-job-notice backup-job-notice-success"
                      role="status"
                    >
                      <CheckCircle2 size={18} aria-hidden="true" />
                      <div className="backup-callout-content">
                        {verifiedBatchEntries.map((entry) => {
                          const destObj = destinations.find((d) => d.id === entry.destinationId)
                          const entryLabel = destObj
                            ? getDestDisplayLabel(destObj)
                            : entry.destinationName
                          const vCount = entry.verifiedFileCount ?? readyCopyCount
                          const nWord = getMediaNoun(backupSummary, vCount)
                          return (
                            <span key={entry.destinationId}>
                              {vCount > 0 && !entry.isCatalogOnly
                                ? `${vCount} ${nWord} saved to ${entryLabel}.`
                                : `Library information saved to ${entryLabel}.`}{' '}
                              {entry.verifiedAtMs
                                ? `Verified ${formatTimestamp(entry.verifiedAtMs)}.`
                                : ''}
                            </span>
                          )
                        })}
                      </div>
                      <span className="backup-verified-pill">
                        <ShieldCheck size={14} aria-hidden="true" />
                        Backup verified
                      </span>
                    </div>
                  ) : (
                    <div
                      className="backup-summary-headline backup-summary-headline-success backup-job-notice backup-job-notice-success"
                      role="status"
                    >
                      <CheckCircle2 size={18} aria-hidden="true" />
                      <div className="backup-callout-content">
                        <span>
                          {(() => {
                            const vCount =
                              latestVerifiedInfo?.result.verifiedFileCount ?? readyCopyCount
                            const destNameLabel = getDestDisplayLabel(selectedDestination)
                            if (latestVerifiedInfo?.isCatalogOnly || vCount === 0) {
                              return `Saved to ${destNameLabel} (library information only, 0 photo copies).`
                            }
                            if (latestVerifiedInfo?.wasPartial) {
                              const leftOut = latestVerifiedInfo.missingCount ?? unavailableCount
                              return `${vCount} ${getMediaNoun(backupSummary, vCount)} saved to ${destNameLabel} (${leftOut} unreachable ${leftOut === 1 ? 'file was' : 'files were'} not included).`
                            }
                            return `${vCount} ${getMediaNoun(backupSummary, vCount)} saved to ${destNameLabel}.`
                          })()}
                        </span>
                      </div>
                      {latestVerifiedInfo && (
                        <span className="backup-verified-pill">
                          <ShieldCheck size={14} aria-hidden="true" />
                          Backup verified on {formatTimestamp(latestVerifiedInfo.verifiedAtMs)}
                        </span>
                      )}
                    </div>
                  )}

                  <p className="backup-muted-note">
                    {getConcreteVerifyExplanation(getDestDisplayLabel(selectedDestination))}
                  </p>

                  {showLatestDetails && latestVerifiedInfo && (
                    <div className="backup-details-drawer">
                      <div>
                        <span>Checked files: </span>
                        <code>{latestVerifiedInfo.result.verifiedFileCount}</code>
                      </div>
                      {latestCompletedSnapshotId && (
                        <div>
                          <span>Backup ID: </span>
                          <code>{latestCompletedSnapshotId}</code>
                        </div>
                      )}
                    </div>
                  )}

                  <div className="backup-action-cluster">
                    <button
                      type="button"
                      className="btn btn-primary"
                      onClick={handleStartFreshBackupFlow}
                    >
                      Back up again
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={handleSwitchToRecoverMode}
                    >
                      <RotateCcw size={14} aria-hidden="true" /> Restore a backup
                    </button>
                  </div>

                  {/* Fresh chooser directly on the receipt screen so the user can make another copy right away */}
                  <div className="backup-receipt-next-box" data-testid="backup-receipt-chooser">
                    <strong className="backup-settings-heading">
                      Save another copy somewhere else
                    </strong>
                    {renderSavedAndFreshChooser('receipt')}
                  </div>

                  {renderHistoryDrawer()}
                </div>
              </article>
            )}

            {/* Compact upcoming steps below the active Backup step */}
            {hasLoadedInitialState &&
              backupWizardStep !== 'overview' &&
              backupWizardStep !== 'verified' && (
                <div className="backup-completed-summary" aria-label="Upcoming steps">
                  {backupWizardStep === 'choose_destination' &&
                    (!hasSavedDestination || needsRecoveryKey) && (
                      <div className="backup-summary-chip">
                        <div className="backup-summary-chip-main">
                          <span>
                            <strong>2. Recovery key (when required)</strong>{' '}
                            <HelpPill term="Recovery key" explanation={RECOVERY_KEY_HELP_TEXT} />
                          </span>
                        </div>
                        <StepBadge state="upcoming" />
                      </div>
                    )}

                  {(backupWizardStep === 'choose_destination' ||
                    backupWizardStep === 'recovery_key') && (
                    <div className="backup-summary-chip">
                      <div className="backup-summary-chip-main">
                        <span>
                          <strong>3. Review and back up</strong>{' '}
                          <HelpPill
                            term="What’s included"
                            explanation="Backups save verified local copies of your media along with your tags, ratings, and notes. Your original files stay untouched where they are."
                          />
                        </span>
                      </div>
                      <StepBadge state="upcoming" />
                    </div>
                  )}

                  <div className="backup-summary-chip">
                    <div className="backup-summary-chip-main">
                      <span>
                        <strong>4. Backup verified</strong>{' '}
                        <HelpPill
                          term="Backup verified"
                          explanation={getConcreteVerifyExplanation(
                            getDestDisplayLabel(selectedDestination)
                          )}
                        />
                      </span>
                    </div>
                    <StepBadge state="upcoming" />
                  </div>
                </div>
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

            {/* Completed Restore summary bars above expanded step */}
            {recoverWizardStep !== 'choose_backup' && selectedRestoreChoice && (
              <div className="backup-completed-summary" aria-label="Completed restore steps">
                <CompletedStepBar
                  label="1. Backup"
                  summary={`${formatTimestamp(selectedRestoreChoice.completedAtMs ?? selectedRestoreChoice.createdAtMs)} from ${
                    useCustomRestoreSource
                      ? restoreRepoDir
                      : selectedRestoreDest
                        ? getDestDisplayLabel(selectedRestoreDest)
                        : restoreLoadedRepoDir
                  }`}
                  badge="done"
                  onChange={
                    recoverWizardStep === 'recovered'
                      ? undefined
                      : () => {
                          setRecoverWizardStep('choose_backup')
                          focusRecoverStepHeading('choose_backup')
                        }
                  }
                />

                {(recoverWizardStep === 'confirm_restore' || recoverWizardStep === 'recovered') && (
                  <CompletedStepBar
                    label="2. Recovery key"
                    summary={
                      recoverWizardStep === 'recovered'
                        ? 'Key accepted'
                        : !restoreRequiresKey
                          ? 'Skipped (unencrypted backup)'
                          : 'Key entered — will check when restoring'
                    }
                    badge={
                      recoverWizardStep === 'recovered' || !restoreRequiresKey
                        ? 'done'
                        : 'key_entered'
                    }
                    onChange={
                      recoverWizardStep !== 'recovered' && restoreRequiresKey
                        ? () => {
                            setRecoverWizardStep('enter_key')
                            focusRecoverStepHeading('enter_key')
                          }
                        : undefined
                    }
                  />
                )}
              </div>
            )}

            {/* RECOVER STEP 1: Choose a backup */}
            {recoverWizardStep === 'choose_backup' && (
              <article className="backup-step-card" aria-labelledby="recover-step-1-title">
                <div className="backup-step-header">
                  <div className="backup-step-title-group">
                    <span className="backup-step-badge">1</span>
                    <h3
                      id="recover-step-1-title"
                      ref={recoverStep1HeadingRef}
                      className="backup-step-heading-focus"
                      tabIndex={-1}
                    >
                      Choose a backup
                    </h3>
                    <StepBadge
                      state={
                        isRestoreSourceSynced && selectedRestoreChoice ? 'ready' : 'action_needed'
                      }
                    />
                  </div>

                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => {
                      setUseCustomRestoreSource((prev) => {
                        const next = !prev
                        restoreLoadSeqRef.current += 1
                        if (!next) {
                          if (selectedRestoreDest) {
                            handleSelectRestoreDestination(selectedRestoreDest)
                          } else {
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
                      : 'Browse for another backup folder'}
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
                            desiredRestoreKeyRef.current = `dir:${dir}`
                            void loadRecoveryPointsForDir(dir, true)
                          })
                        }
                      >
                        <FolderOpen size={14} aria-hidden="true" /> Browse…
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary"
                        disabled={!restoreRepoDir.trim() || isBusy}
                        onClick={() => {
                          desiredRestoreKeyRef.current = `dir:${restoreRepoDir.trim()}`
                          void loadRecoveryPointsForDir(restoreRepoDir, true)
                        }}
                      >
                        <RefreshCw size={14} aria-hidden="true" /> Load backups
                      </button>
                    </div>
                  ) : destinations.length > 0 ? (
                    <div className="backup-step-body">
                      <div className="backup-secondary-actions-box">
                        <strong className="backup-settings-heading">Saved backup locations:</strong>
                        <div className="backup-location-cards" role="list">
                          {destinations.map((dest) => {
                            const statusInfo = destinationStatusById.get(dest.id) ?? null
                            const friendlyLabel =
                              statusInfo?.displayLabel ?? getDestinationLocationLabel(dest)
                            const isRestoreSelected = selectedRestoreDest?.id === dest.id
                            const isOffline =
                              dest.kind !== 'google_drive' && statusInfo?.isConnected === false
                            return (
                              <div
                                key={dest.id}
                                role="listitem"
                                className={`backup-location-card${
                                  isRestoreSelected ? ' backup-location-card-selected' : ''
                                }`}
                                data-testid={`restore-location-card-${dest.id}`}
                              >
                                <div className="backup-location-card-main">
                                  <div className="backup-location-card-title-row">
                                    {dest.kind === 'google_drive' ? (
                                      <Cloud size={16} aria-hidden="true" />
                                    ) : (
                                      <HardDrive size={16} aria-hidden="true" />
                                    )}
                                    <strong>{friendlyLabel}</strong>
                                    {isOffline && (
                                      <span className="backup-step-status backup-step-status-error">
                                        Connect this drive to check
                                      </span>
                                    )}
                                  </div>
                                  <div className="backup-location-card-meta">
                                    {dest.lastVerifiedAtMs ? (
                                      <span>
                                        Last verified backup:{' '}
                                        {formatTimestamp(dest.lastVerifiedAtMs)}
                                      </span>
                                    ) : (
                                      <span>No verified backup recorded yet</span>
                                    )}
                                  </div>
                                  {dest.kind !== 'google_drive' && dest.targetPath && (
                                    <div className="backup-location-card-meta">
                                      <span>Folder: </span>
                                      <code>{dest.targetPath}</code>
                                    </div>
                                  )}
                                </div>
                                <div className="backup-location-card-actions">
                                  <button
                                    type="button"
                                    className={
                                      isRestoreSelected ? 'btn btn-primary' : 'btn btn-secondary'
                                    }
                                    onClick={() => handleSelectRestoreDestination(dest)}
                                  >
                                    {isRestoreSelected ? 'Selected' : 'View backups'}
                                  </button>
                                </div>
                              </div>
                            )
                          })}
                        </div>
                      </div>

                      {selectedRestoreDest && (
                        <div className="backup-inline-confirm" role="status">
                          <CheckCircle2 size={15} aria-hidden="true" />
                          <span>
                            Looking for backups in{' '}
                            <strong>{getDestDisplayLabel(selectedRestoreDest)}</strong>
                          </span>
                        </div>
                      )}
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
                          <LogIn size={14} aria-hidden="true" /> Connect Google Drive to find
                          backups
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
                            : repoLoadError
                              ? `Backup location is disconnected (${repoLoadError}).`
                              : 'Connect this drive or folder to check its backups.'}
                        </span>
                        <button
                          type="button"
                          className="btn btn-secondary"
                          onClick={() => {
                            if (
                              selectedRestoreDest?.kind === 'google_drive' &&
                              selectedRestoreDest.targetPath
                            ) {
                              void loadRecoveryPointsForTarget(
                                {
                                  destinationKind: 'google_drive',
                                  driveFolderId: selectedRestoreDest.targetPath
                                },
                                selectedRestoreDest.id !== selectedDestId
                              )
                            } else if (selectedRestoreDest?.targetPath) {
                              void loadRecoveryPointsForTarget(
                                { backupRepoDir: selectedRestoreDest.targetPath },
                                selectedRestoreDest.id !== selectedDestId
                              )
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

                  <div className="backup-action-cluster">
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={!isRestoreSourceSynced || !selectedRestoreChoice}
                      onClick={() => {
                        const nextStep: RecoverWizardStep = restoreRequiresKey
                          ? 'enter_key'
                          : 'confirm_restore'
                        setRecoverWizardStep(nextStep)
                        focusRecoverStepHeading(nextStep)
                      }}
                    >
                      Continue
                    </button>
                    <span className="backup-inline-hint">
                      {restoreRequiresKey
                        ? 'Next: enter your recovery key to unlock this backup.'
                        : 'Next: choose where to restore and open your recovered library.'}
                    </span>
                  </div>
                </div>
              </article>
            )}

            {/* RECOVER STEP 2: Enter recovery key (only when encrypted) */}
            {recoverWizardStep === 'enter_key' && restoreRequiresKey && (
              <article className="backup-step-card" aria-labelledby="recover-step-2-title">
                <div className="backup-step-header">
                  <div className="backup-step-title-group">
                    <span className="backup-step-badge">2</span>
                    <h3
                      id="recover-step-2-title"
                      ref={recoverStep2HeadingRef}
                      className="backup-step-heading-focus"
                      tabIndex={-1}
                    >
                      Enter your recovery key{' '}
                      <HelpPill
                        term="Recovery key"
                        explanation="Encrypted backups require the recovery key or phrase created when backing up. Personal Vault checks it once and keeps it out of logs and settings."
                      />
                    </h3>
                    <StepBadge
                      state={
                        restoreKeyError
                          ? 'action_needed'
                          : restoreRecoverySecret.trim()
                            ? 'key_entered'
                            : 'action_needed'
                      }
                    />
                  </div>
                </div>

                <div className="backup-step-body">
                  <p className="backup-step-guidance">
                    Enter your recovery key or original phrase. Personal Vault will verify it when
                    you restore.
                  </p>
                  <div className="backup-field-row">
                    <label style={{ flex: 1, minWidth: '240px' }}>
                      <span className="backup-field-label-inline">
                        <KeyRound size={14} aria-hidden="true" /> Recovery key or phrase{' '}
                        <HelpPill
                          term="Recovery key or phrase"
                          explanation={RECOVERY_KEY_HELP_TEXT}
                        />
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
                    <div className="backup-quiet-note" role="status">
                      <KeyRound size={14} aria-hidden="true" />
                      <span>Click Continue, then Recover my library to check your key.</span>
                    </div>
                  )}

                  {restoreKeyError && (
                    <div className="backup-callout backup-callout-error" role="alert">
                      <XCircle size={16} aria-hidden="true" />
                      <span>{restoreKeyError}</span>
                    </div>
                  )}

                  <div className="backup-action-cluster">
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={!restoreRecoverySecret.trim() || Boolean(restoreKeyError)}
                      onClick={() => {
                        setRecoverWizardStep('confirm_restore')
                        focusRecoverStepHeading('confirm_restore')
                      }}
                    >
                      Continue
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={() => {
                        setRecoverWizardStep('choose_backup')
                        focusRecoverStepHeading('choose_backup')
                      }}
                    >
                      Back
                    </button>
                  </div>
                </div>
              </article>
            )}

            {/* RECOVER STEP 3: Restore backup */}
            {recoverWizardStep === 'confirm_restore' && (
              <article className="backup-step-card" aria-labelledby="recover-step-3-title">
                <div className="backup-step-header">
                  <div className="backup-step-title-group">
                    <span className="backup-step-badge">{restoreRequiresKey ? '3' : '2'}</span>
                    <h3
                      id="recover-step-3-title"
                      ref={recoverStep3HeadingRef}
                      className="backup-step-heading-focus"
                      tabIndex={-1}
                    >
                      Restore backup{' '}
                      <HelpPill
                        term="Open recovered library"
                        explanation="Launches a separate Personal Vault window showing your recovered photos and library without changing or replacing your active library."
                      />
                    </h3>
                    <StepBadge state={isRecovering ? 'copying_photos' : 'ready'} />
                  </div>
                </div>

                <div className="backup-step-body">
                  <div className="backup-inline-confirm" role="status">
                    <CheckCircle2 size={15} aria-hidden="true" />
                    <span>
                      {useCustomRestorePath
                        ? 'Saving recovered library to your custom folder below.'
                        : 'Personal Vault will restore into a separate automatic folder so your current library stays untouched.'}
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

                  <p className="backup-step-guidance">
                    Clicking <strong>Recover my library</strong>{' '}
                    {restoreRequiresKey
                      ? 'checks your recovery key and restores your backed-up library into a new window.'
                      : 'restores your backed-up library into a new window.'}
                  </p>

                  {isRecovering && (
                    <div className="backup-inline-confirm" role="status">
                      <Loader2 size={15} className="spin-icon" aria-hidden="true" />
                      <span>
                        {restoreRequiresKey
                          ? 'Checking your recovery key and restoring your library…'
                          : 'Restoring your library…'}
                      </span>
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
                          disabled={isBusy || isRecovering}
                          onClick={() => void handleRestoreFiles()}
                        >
                          Retry
                        </button>
                      </div>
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
                      <RotateCcw size={14} aria-hidden="true" /> Recover my library
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      disabled={isRecovering}
                      onClick={() => {
                        const prevStep: RecoverWizardStep = restoreRequiresKey
                          ? 'enter_key'
                          : 'choose_backup'
                        setRecoverWizardStep(prevStep)
                        focusRecoverStepHeading(prevStep)
                      }}
                    >
                      Back
                    </button>
                  </div>
                </div>
              </article>
            )}

            {/* RECOVER STEP 4: Recovered & Open in separate window */}
            {recoverWizardStep === 'recovered' && restoreResult && (
              <article className="backup-step-card" aria-labelledby="recover-step-4-title">
                <div className="backup-step-header">
                  <div className="backup-step-title-group">
                    <span className="backup-step-badge backup-step-badge-done">
                      <CheckCircle2 size={14} aria-hidden="true" />
                    </span>
                    <h3
                      id="recover-step-4-title"
                      ref={recoverStep4HeadingRef}
                      className="backup-step-heading-focus"
                      tabIndex={-1}
                    >
                      Library recovered
                    </h3>
                    <StepBadge state="done" />
                  </div>
                </div>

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
                    Click <strong>Open recovered library</strong> to open these recovered files in a
                    separate Personal Vault window. Your current library stays untouched.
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
                        setRecoverWizardStep('choose_backup')
                        focusRecoverStepHeading('choose_backup')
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
              </article>
            )}

            {/* Compact upcoming steps below the active Recover step */}
            {recoverWizardStep !== 'recovered' && (
              <div className="backup-completed-summary" aria-label="Upcoming recovery steps">
                {recoverWizardStep === 'choose_backup' && restoreRequiresKey && (
                  <div className="backup-summary-chip">
                    <div className="backup-summary-chip-main">
                      <span>
                        <strong>2. Enter your recovery key</strong>{' '}
                        <HelpPill
                          term="Recovery key"
                          explanation="Encrypted backups require the recovery key or phrase created when backing up. Personal Vault checks it once and keeps it out of logs and settings."
                        />
                      </span>
                    </div>
                    <StepBadge state="upcoming" />
                  </div>
                )}

                {(recoverWizardStep === 'choose_backup' || recoverWizardStep === 'enter_key') && (
                  <div className="backup-summary-chip">
                    <div className="backup-summary-chip-main">
                      <span>
                        <strong>Restore &amp; open recovered library</strong>{' '}
                        <HelpPill
                          term="Open recovered library"
                          explanation="Launches a separate Personal Vault window showing your recovered photos and library without changing or replacing your active library."
                        />
                      </span>
                    </div>
                    <StepBadge state="upcoming" />
                  </div>
                )}
              </div>
            )}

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
