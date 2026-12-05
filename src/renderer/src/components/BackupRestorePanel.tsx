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
  AttachedUsbDriveDto,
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
  BackupVerifyProgressEvent,
  BackupVerifyRecoveryPointResponse,
  RecoveredLibraryEntryDto
} from '../../../shared/validation/backup-ipc-schemas'
import type { VaultImportProgress, VaultRecord } from '../../../shared/validation/ipc-schemas'
import { HelpPill } from './HelpPill'

export type BackupPanelMode = 'backup' | 'recover'

export interface BackupRestorePanelProps {
  readonly initialMode?: BackupPanelMode
  readonly onModeChange?: (mode: BackupPanelMode) => void
  readonly onNavigateToPhotos?: () => void
}

type RepoLoadState = 'idle' | 'loading' | 'loaded' | 'error'
type RestoreSearchState = 'idle' | 'loading' | 'loaded' | 'unavailable' | 'error'
type RestoreKeyCheckStatus = 'not_checked' | 'checking' | 'verified' | 'failed'
type RestoreExecutionPhase = 'checking_key' | 'restoring'
type BackupWizardStep =
  'overview' | 'choose_destination' | 'recovery_key' | 'review_backup' | 'verified'
type RecoverWizardStep = 'choose_backup' | 'enter_key' | 'confirm_restore' | 'recovered'
type DriveExistingKeyChoice = 'continue' | 'separate'
type StepVisualState =
  | 'done'
  | 'backup_verified'
  | 'action_needed'
  | 'ready'
  | 'ready_to_restore'
  | 'checking_folder'
  | 'not_checked'
  | 'checking_key'
  | 'key_entered'
  | 'key_verified'
  | 'copying_photos'
  | 'backing_up'
  | 'checking_backup'
  | 'restoring'

const SELECTED_BACKUP_DEST_STORAGE_KEY = 'pv.backup.selectedDestinationId'
const INCLUDED_BACKUP_DESTS_STORAGE_KEY = 'pv.backup.includedDestinationIds'
const BACKUP_SETUP_PROGRESS_STORAGE_KEY = 'pv.backup.setupState.v1'
const KEY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'

type SetupStage = 'choosing_key' | 'folder_created' | 'key_saved'

interface StoredSetupProgress {
  readonly destinationId: string
  readonly targetPath: string
  readonly folderName: string
  readonly stage: SetupStage
  readonly keySavedFilePath?: string | null
  readonly updatedAtMs: number
}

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
  readonly detail?: string | null
}

interface BatchDestinationOutcome {
  readonly destinationId: string
  readonly destinationName: string
  readonly kind: BackupDestinationRecordDto['kind']
  readonly status: 'running' | 'checking' | 'verified' | 'paused' | 'failed'
  readonly snapshotId?: string
  readonly verifiedAtMs?: number
  readonly verifiedFileCount?: number
  readonly verifiedPhotoCount?: number
  readonly verifiedVideoCount?: number
  readonly verifiedDocumentCount?: number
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

function readStoredSetupProgress(): StoredSetupProgress | null {
  try {
    const raw = window.localStorage.getItem(BACKUP_SETUP_PROGRESS_STORAGE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<StoredSetupProgress> | null
    if (
      parsed &&
      typeof parsed.destinationId === 'string' &&
      parsed.destinationId.length > 0 &&
      typeof parsed.folderName === 'string' &&
      (parsed.stage === 'choosing_key' ||
        parsed.stage === 'folder_created' ||
        parsed.stage === 'key_saved')
    ) {
      return {
        destinationId: parsed.destinationId,
        targetPath: typeof parsed.targetPath === 'string' ? parsed.targetPath : '',
        folderName: parsed.folderName,
        stage: parsed.stage,
        keySavedFilePath:
          typeof parsed.keySavedFilePath === 'string' ? parsed.keySavedFilePath : null,
        updatedAtMs: typeof parsed.updatedAtMs === 'number' ? parsed.updatedAtMs : Date.now()
      }
    }
    return null
  } catch {
    return null
  }
}

function writeStoredSetupProgress(progress: Omit<StoredSetupProgress, 'updatedAtMs'>): void {
  try {
    // Strictly non-secret setup progress only; never store keys or passphrases.
    const safePayload: StoredSetupProgress = {
      destinationId: progress.destinationId,
      targetPath: progress.targetPath,
      folderName: progress.folderName,
      stage: progress.stage,
      keySavedFilePath: progress.keySavedFilePath ?? null,
      updatedAtMs: Date.now()
    }
    window.localStorage.setItem(BACKUP_SETUP_PROGRESS_STORAGE_KEY, JSON.stringify(safePayload))
  } catch {
    // ignore storage errors
  }
}

function clearStoredSetupProgress(): void {
  try {
    window.localStorage.removeItem(BACKUP_SETUP_PROGRESS_STORAGE_KEY)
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
  return new Date(ms).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit'
  })
}

function getFolderNameFromPath(targetPath: string | null | undefined): string {
  const cleaned = (targetPath ?? '').trim().replace(/[\\/]+$/, '')
  if (!cleaned) return ''
  if (/^[A-Za-z]:$/.test(cleaned)) return cleaned.toUpperCase()
  const parts = cleaned.split(/[\\/]/).filter(Boolean)
  return parts.length > 0 ? parts[parts.length - 1]! : cleaned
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
  'A recovery key unlocks your protected Personal Vault backup so you can restore your photos and notes later. You created it when setting up that backup (check personal-vault-recovery-key.txt, your password manager, or a printout). App-generated keys look like PVK-ABCD-EFGH-JKLM-NPQR-STUV; a personally chosen phrase looks like “blue-cedar-morning-train”.'

const BACKUP_VERIFY_HELP_TEXT =
  'Personal Vault checks that the saved backup can be read and restored. Choose Show details to see what it checks.'

function getConcreteVerifyExplanation(locationLabel: string): string {
  return `Personal Vault reads back the saved backup from ${locationLabel} (using your recovery key if required), compares every saved photo, document, and sidecar file against its recorded SHA-256 checksum and byte size, and opens the library database read-only to confirm its structure is intact. Restoring into a separate recovered library is a separate step.`
}

function getDestinationTypeLabel(
  dest: BackupDestinationRecordDto,
  statusInfo?: BackupDestinationStatusDto | null
): string {
  if (dest.kind === 'google_drive') return 'Google Drive folder'
  if (statusInfo?.locationType === 'usb_drive') return 'USB drive'
  if (statusInfo?.locationType === 'file_server') return 'File server'
  return 'Folder on this PC'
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

function getDestinationEncryptionLabel(
  dest: BackupDestinationRecordDto,
  statusInfo?: BackupDestinationStatusDto | null
): string {
  if (dest.encryptionMode === 'aes-256-gcm-v1') {
    return 'You’ll need your recovery key to open this backup'
  }
  if (statusInfo?.locationType === 'usb_drive') {
    return 'Anyone with access to this drive can open these files'
  }
  if (statusInfo?.locationType === 'file_server') {
    return 'Anyone with access to this location can open these files'
  }
  return 'Anyone with access to this folder can open these files'
}

type DestinationCardStatusKind =
  | 'checking'
  | 'unable_to_check'
  | 'disconnected'
  | 'saved_unverified'
  | 'verified'
  | 'existing_backup'
  | 'empty'
  | 'unchecked_remote'

interface DestinationCardState {
  readonly kind: DestinationCardStatusKind
  readonly title: string
  readonly description: string
  readonly statusText: string
  readonly badgeClassName: string
  readonly badgeText: string
  readonly canContinue: boolean
  readonly showRetryCheck: boolean
}

function resolveDestinationCardState(
  dest: BackupDestinationRecordDto,
  statusInfo: BackupDestinationStatusDto | null,
  ctx: {
    readonly isSelected: boolean
    readonly isDriveConnected: boolean
    readonly gdriveAuthStatus: string | undefined
    readonly repoLoadState: 'idle' | 'loading' | 'loaded' | 'error'
    readonly repoLoadTargetKey: string
    readonly repoLoadError: string | null
    readonly recoveryPoints: readonly BackupRecoveryPointSummary[]
    readonly jobs: readonly BackupJobRecordDto[]
    readonly hasRecoveryListApi: boolean
  }
): DestinationCardState {
  const title =
    dest.kind === 'google_drive'
      ? dest.name
      : (statusInfo?.displayLabel ?? getDestinationLocationLabel(dest))
  const description =
    dest.kind === 'google_drive'
      ? 'Folder in your Google Drive'
      : getDestinationTypeLabel(dest, statusInfo)

  const latestDestJob = ctx.jobs.find((j) => j.destinationId === dest.id) ?? null
  const isSavedUnverified = Boolean(
    latestDestJob &&
    latestDestJob.status === 'completed' &&
    latestDestJob.verifiedAtMs == null &&
    !dest.verifiedSnapshots?.[latestDestJob.snapshotId] &&
    dest.lastVerifiedSnapshotId !== latestDestJob.snapshotId
  )
  const isVerified = dest.lastVerifiedSnapshotId !== null && dest.lastVerifiedAtMs !== null
  const freshness: BackupFreshnessStatusDto =
    statusInfo?.freshnessStatus ?? (isVerified ? 'unknown' : 'never_backed_up')
  const freshnessMeta = getFreshnessBadgeMeta(freshness)

  if (dest.kind === 'google_drive') {
    if (!ctx.isDriveConnected || ctx.gdriveAuthStatus === 'expired') {
      return {
        kind: 'disconnected',
        title,
        description,
        statusText: 'Sign in to Google Drive to check this folder.',
        badgeClassName: 'backup-step-status backup-step-status-error',
        badgeText: 'Sign-in needed',
        canContinue: false,
        showRetryCheck: false
      }
    }
    if (isSavedUnverified) {
      return {
        kind: 'saved_unverified',
        title,
        description,
        statusText: 'Backup saved, waiting to be checked.',
        badgeClassName: 'backup-step-status backup-step-status-action',
        badgeText: 'Waiting for check',
        canContinue: true,
        showRetryCheck: false
      }
    }
    if (isVerified) {
      const verifiedLabel = formatTimestamp(dest.lastVerifiedAtMs)
      return {
        kind: 'verified',
        title,
        description,
        statusText:
          freshness === 'up_to_date'
            ? `Up to date · Last verified ${verifiedLabel}`
            : freshness === 'changes_to_back_up'
              ? `Changes to back up · Last verified ${verifiedLabel}`
              : `Last verified ${verifiedLabel}`,
        badgeClassName: freshnessMeta.className,
        badgeText:
          freshness === 'up_to_date' || freshness === 'changes_to_back_up'
            ? freshnessMeta.label
            : 'Verified',
        canContinue: true,
        showRetryCheck: false
      }
    }

    const destKey = dest.targetPath ? `gdrive:${dest.targetPath}` : ''
    if (ctx.isSelected && ctx.hasRecoveryListApi && destKey) {
      if (
        ctx.repoLoadTargetKey !== destKey ||
        ctx.repoLoadState === 'loading' ||
        ctx.repoLoadState === 'idle'
      ) {
        return {
          kind: 'checking',
          title,
          description,
          statusText: 'Checking this folder…',
          badgeClassName: 'backup-step-status backup-step-status-neutral',
          badgeText: 'Checking…',
          canContinue: false,
          showRetryCheck: false
        }
      }
      if (ctx.repoLoadState === 'error') {
        return {
          kind: 'unable_to_check',
          title,
          description,
          statusText: ctx.repoLoadError
            ? `Could not check this folder: ${ctx.repoLoadError}`
            : 'Could not check this folder.',
          badgeClassName: 'backup-step-status backup-step-status-error',
          badgeText: 'Check failed',
          canContinue: false,
          showRetryCheck: true
        }
      }
      if (ctx.recoveryPoints.some((rp) => rp.isComplete)) {
        return {
          kind: 'existing_backup',
          title,
          description,
          statusText:
            'Older backup found. You can enter its key or start a new backup in the next step.',
          badgeClassName: 'backup-step-status backup-step-status-neutral',
          badgeText: 'Older backup found',
          canContinue: true,
          showRetryCheck: false
        }
      }
      return {
        kind: 'empty',
        title,
        description,
        statusText: 'No backup here yet. You’ll create a recovery key in the next step.',
        badgeClassName: 'backup-step-status backup-step-status-upcoming',
        badgeText: 'No backup here yet',
        canContinue: true,
        showRetryCheck: false
      }
    }

    if (!ctx.hasRecoveryListApi) {
      return {
        kind: 'empty',
        title,
        description,
        statusText: 'No backup here yet. You’ll create a recovery key in the next step.',
        badgeClassName: 'backup-step-status backup-step-status-upcoming',
        badgeText: 'No backup here yet',
        canContinue: true,
        showRetryCheck: false
      }
    }

    return {
      kind: 'unchecked_remote',
      title,
      description,
      statusText: 'Choose this folder to check what’s inside.',
      badgeClassName: 'backup-step-status backup-step-status-neutral',
      badgeText: 'Not checked yet',
      canContinue: false,
      showRetryCheck: false
    }
  }

  // Local / USB destinations
  if (statusInfo?.isConnected === false) {
    return {
      kind: 'disconnected',
      title,
      description,
      statusText: 'Connect this drive to check.',
      badgeClassName: 'backup-step-status backup-step-status-error',
      badgeText: 'Disconnected',
      canContinue: true,
      showRetryCheck: false
    }
  }
  if (isSavedUnverified) {
    return {
      kind: 'saved_unverified',
      title,
      description,
      statusText: 'Backup saved, waiting to be checked.',
      badgeClassName: 'backup-step-status backup-step-status-action',
      badgeText: 'Waiting for check',
      canContinue: true,
      showRetryCheck: false
    }
  }
  if (isVerified) {
    const verifiedLabel = formatTimestamp(dest.lastVerifiedAtMs)
    return {
      kind: 'verified',
      title,
      description,
      statusText: `Last verified ${verifiedLabel}`,
      badgeClassName: freshnessMeta.className,
      badgeText: freshnessMeta.label,
      canContinue: true,
      showRetryCheck: false
    }
  }
  const localKey = dest.targetPath ? `dir:${dest.targetPath}` : ''
  if (
    ctx.isSelected &&
    ctx.hasRecoveryListApi &&
    localKey &&
    ctx.repoLoadTargetKey === localKey &&
    ctx.repoLoadState === 'loaded' &&
    ctx.recoveryPoints.some((rp) => rp.isComplete)
  ) {
    return {
      kind: 'existing_backup',
      title,
      description,
      statusText: 'Older backup found in this folder.',
      badgeClassName: 'backup-step-status backup-step-status-neutral',
      badgeText: 'Older backup found',
      canContinue: true,
      showRetryCheck: false
    }
  }
  return {
    kind: 'empty',
    title,
    description,
    statusText: 'No backup here yet.',
    badgeClassName: 'backup-step-status backup-step-status-upcoming',
    badgeText: 'No backup here yet',
    canContinue: true,
    showRetryCheck: false
  }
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
      ? 'Item count will appear after the key is checked.'
      : 'Details will load when this backup location is connected.'
  }
  if (count === 0) {
    return options?.hasVaultName ? '0 backed-up files' : 'Library information only (0 photo copies)'
  }
  return `${count} backed-up ${count === 1 ? 'copy' : 'copies'}`
}

function sanitizeBackupOrRestoreError(
  rawMsg: string | null | undefined,
  context: 'backup' | 'copy' | 'restore' | 'search'
): { readonly summary: string; readonly detail: string | null } {
  const trimmed = rawMsg?.trim() ?? ''
  if (!trimmed) {
    const fallback = {
      backup: 'Personal Vault could not finish this backup. Try again.',
      copy: 'Personal Vault could not prepare some photo copies.',
      restore: 'Personal Vault could not finish restoring this backup.',
      search: 'Personal Vault could not check this backup location right now.'
    }[context]
    return { summary: fallback, detail: null }
  }
  if (isRateLimitedJobOrError(null, trimmed)) {
    return {
      summary: 'Google Drive is temporarily limiting requests. Wait a moment, then try again.',
      detail: trimmed
    }
  }
  if (isWrongRecoveryKeyErrorMessage(trimmed)) {
    return {
      summary:
        'That key doesn’t match this backup. Check for typos and try again. Your current library is unchanged.',
      detail: null
    }
  }
  if (
    /expired|not connected|reconnect|401|unauthorized|invalid_grant|access_denied/i.test(trimmed)
  ) {
    return {
      summary: 'Google Drive sign-in expired or needs permission. Reconnect and try again.',
      detail: trimmed
    }
  }
  if (
    /ENOENT|ENOTDIR|EACCES|EPERM|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|network|offline|repository missing|does not exist|disconnected/i.test(
      trimmed
    )
  ) {
    return {
      summary:
        'Could not reach this backup location right now. Check that the folder or drive is connected, then try again.',
      detail: trimmed
    }
  }
  if (
    /incomplete|corrupt|hash mismatch|sha-256 mismatch|missing backup chunk|invalid manifest|manifest_invalid|catalog_corrupt|unsupported.*version/i.test(
      trimmed
    )
  ) {
    return {
      summary: 'This backup appears incomplete or damaged and could not be verified.',
      detail: trimmed
    }
  }
  const summary = {
    backup: 'Personal Vault could not finish this backup. Check Details or try again.',
    copy: 'Personal Vault could not prepare some photo copies.',
    restore: 'Personal Vault could not finish restoring this backup.',
    search: 'Personal Vault could not check this backup location right now.'
  }[context]
  return {
    summary,
    detail: trimmed !== summary ? trimmed : null
  }
}

function getGeneratedKeyTypoHint(rawKey: string): string | null {
  const trimmed = rawKey.trim()
  if (!trimmed || !/^pvk/i.test(trimmed)) return null
  if (/^PVK-[A-HJ-NP-Z2-9]{4}(-[A-HJ-NP-Z2-9]{4}){4}$/.test(trimmed)) return null
  return 'Hint: Generated keys start with PVK- followed by five groups of four characters (for example, PVK-ABCD-EFGH-JKLM-NPQR-STUV) without 0, 1, I, L, or O. If you used a custom phrase, click Check key and continue.'
}

function formatVerifiedReceiptHeadline(
  info: VerifiedSnapshotInfo | null,
  fallbackSummary: BackupSummaryDto | null
): string {
  const vPhotos = info?.result.verifiedPhotoCount
  const vVideos = info?.result.verifiedVideoCount
  const vDocs = info?.result.verifiedDocumentCount
  if (vPhotos !== undefined || vVideos !== undefined || vDocs !== undefined) {
    const photos = vPhotos ?? 0
    const videos = vVideos ?? 0
    const docs = vDocs ?? 0
    const total = photos + videos + docs
    if (total === 0 || info?.isCatalogOnly) {
      return 'All set. Your library information was backed up and checked.'
    }
    const countText = formatTypedCountList(photos, videos, docs)
    if (info?.wasPartial && (info.missingCount ?? 0) > 0) {
      const leftOut = info.missingCount!
      return `All set. ${countText} ${total === 1 ? 'was' : 'were'} backed up and checked (${leftOut} unreachable ${leftOut === 1 ? 'file was' : 'files were'} left out).`
    }
    return `All set. Your ${countText} ${total === 1 ? 'was' : 'were'} backed up and checked.`
  }
  const hasSummaryMedia = fallbackSummary?.photoCount !== undefined
  if (hasSummaryMedia && !info?.isCatalogOnly) {
    let photos = fallbackSummary.photoCount ?? 0
    const videos = fallbackSummary.videoCount ?? 0
    const docs = fallbackSummary.documentCount ?? 0
    if (info?.wasPartial && (info.missingCount ?? 0) > 0 && videos === 0 && docs === 0) {
      photos = Math.max(0, photos - info.missingCount!)
    }
    const total = photos + videos + docs
    if (total > 0) {
      const countText = formatTypedCountList(photos, videos, docs)
      if (info?.wasPartial && (info.missingCount ?? 0) > 0) {
        const leftOut = info.missingCount!
        return `All set. ${countText} ${total === 1 ? 'was' : 'were'} backed up and checked (${leftOut} unreachable ${leftOut === 1 ? 'file was' : 'files were'} left out).`
      }
      return `All set. Your ${countText} ${total === 1 ? 'was' : 'were'} backed up and checked.`
    }
  }
  if (info?.isCatalogOnly || (fallbackSummary?.vaultFileCount ?? 0) === 0) {
    return 'All set. Your library information was backed up and checked.'
  }
  const count = fallbackSummary?.vaultFileCount ?? 0
  return `All set. Your ${count} ${getMediaNoun(fallbackSummary, count)} ${count === 1 ? 'was' : 'were'} backed up and checked.`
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

type DriveConnectionRetry = 'sign-in' | 'backup-location' | 'folder-list' | 'disconnect'

type DriveConnectionNotice = {
  readonly message: string
  readonly action: 'retry' | 'local' | 'account'
  readonly canceled?: boolean
  readonly retry?: DriveConnectionRetry
}

function getDriveConnectionNotice(
  error: unknown,
  retry: DriveConnectionRetry = 'sign-in'
): DriveConnectionNotice {
  const detail = typeof error === 'string' ? error : error instanceof Error ? error.message : ''
  if (
    /\b(?:not configured|Google Drive sign-in is not available in this session|Google Drive auth service is not initialized|Google Drive backup is disabled)\b/i.test(
      detail
    )
  ) {
    return {
      message:
        'Google Drive is unavailable in this copy of Personal Vault. You can still use a USB drive or a folder.',
      action: 'local'
    }
  }
  if (
    retry === 'sign-in' &&
    /OAuth error:\s*access_denied\b|\b(?:user_cancelled|user_canceled|sign-in was cancel(?:l)?ed|canceled)\b/i.test(
      detail
    )
  ) {
    return {
      message: 'Google sign-in was canceled. You can try again whenever you’re ready.',
      action: 'retry',
      canceled: true,
      retry
    }
  }
  if (isRateLimitedJobOrError(null, detail)) {
    return {
      message: 'Google Drive is busy. Wait a moment, then try again.',
      action: 'retry',
      retry
    }
  }
  if (
    /\b(?:fetch failed|network(?: error| request failed)?|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|timed out)\b/i.test(
      detail
    )
  ) {
    return {
      message: 'Could not reach Google Drive. Check your internet connection, then try again.',
      action: 'retry',
      retry
    }
  }
  const message = {
    'sign-in':
      'Could not connect to Google Drive. Try again. You can also use a USB drive or a folder.',
    'backup-location':
      'You signed in, but Personal Vault could not open your Google Drive backup location. Try again.',
    'folder-list': 'Could not load your Google Drive folders. Try again.',
    disconnect: 'Could not disconnect Google Drive. Try again.'
  }[retry]
  return { message, action: 'retry', retry }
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

function getPlainPauseOrFailureInfo(job: BackupJobRecordDto): {
  readonly summary: string | null
  readonly detail: string | null
} {
  if (job.errorCode === 'wrong_recovery_secret') {
    return {
      summary:
        'That recovery key did not match this backup. Enter the matching recovery key or phrase, then click Resume.',
      detail: null
    }
  }
  if (job.errorCode === 'recovery_secret_required') {
    return {
      summary: 'Enter your recovery key or phrase, then click Resume.',
      detail: null
    }
  }
  if (isRateLimitedJobOrError(job.errorCode, job.errorMessage)) {
    return {
      summary: getRateLimitUserMessage(job.errorMessage),
      detail: job.errorMessage ?? null
    }
  }
  if (job.errorCode === 'destination_access_denied') {
    if (
      job.errorMessage &&
      /expired|not connected|reconnect|401|unauthorized|invalid_grant/i.test(job.errorMessage)
    ) {
      return {
        summary:
          'Google Drive sign-in expired or needs permission. Click Reconnect Google Drive, then click Resume.',
        detail: job.errorMessage
      }
    }
    return {
      summary:
        'Personal Vault could not access this backup location. Check permissions and try again.',
      detail: job.errorMessage ?? null
    }
  }
  if (
    job.status === 'queued_destination_unavailable' ||
    (job.status === 'paused' && job.pauseReason === 'destination_unavailable')
  ) {
    return {
      summary: 'The backup drive or folder is disconnected. Reconnect it, then click Resume.',
      detail: job.errorMessage ?? null
    }
  }
  if (job.status === 'paused') {
    if (job.pauseReason === 'daily_budget_exhausted') {
      return {
        summary:
          'Paused because the 24-hour upload limit was reached. Resume later or adjust the limit in Backup settings.',
        detail: null
      }
    }
    if (job.pauseReason === 'metered_network') {
      return {
        summary: 'Paused while on a metered internet connection.',
        detail: null
      }
    }
    if (job.pauseReason === 'provider_quota') {
      return {
        summary: 'Paused because the destination storage is full.',
        detail: job.errorMessage ?? null
      }
    }
    return {
      summary:
        'Backup is paused. Click Resume when you are ready to continue, or Cancel to stop this attempt.',
      detail: null
    }
  }
  if (job.status === 'interrupted') {
    return {
      summary:
        'This backup stopped before finishing. Click Resume to continue from where it left off.',
      detail: null
    }
  }
  if (job.status === 'failed') {
    const sanitized = sanitizeBackupOrRestoreError(job.errorMessage, 'backup')
    return {
      summary: sanitized.summary,
      detail: sanitized.detail
    }
  }
  if (job.status === 'abandoned') {
    return {
      summary: 'This backup could not resume. Start a new backup instead.',
      detail: job.errorMessage ?? null
    }
  }
  return { summary: null, detail: null }
}

function getPlainPauseOrFailureDetail(job: BackupJobRecordDto): string | null {
  return getPlainPauseOrFailureInfo(job).summary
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
    case 'key_verified':
      return (
        <span className="backup-step-status backup-step-status-done">
          <ShieldCheck size={14} aria-hidden="true" />
          Key verified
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
    case 'ready_to_restore':
      return (
        <span className="backup-step-status backup-step-status-ready">
          <CheckCircle2 size={14} aria-hidden="true" />
          Ready to restore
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
    case 'not_checked':
      return (
        <span className="backup-step-status backup-step-status-neutral">
          <KeyRound size={14} aria-hidden="true" />
          Not checked yet
        </span>
      )
    case 'checking_key':
      return (
        <span className="backup-step-status backup-step-status-neutral">
          <Loader2 size={14} className="spin-icon" aria-hidden="true" />
          Checking your key…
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
    case 'restoring':
      return (
        <span className="backup-step-status backup-step-status-ready">
          <Loader2 size={14} className="spin-icon" aria-hidden="true" />
          Restoring files
        </span>
      )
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

export function BackupRestorePanel({
  initialMode = 'backup',
  onModeChange,
  onNavigateToPhotos
}: BackupRestorePanelProps = {}) {
  const [activeMode, setActiveMode] = useState<BackupPanelMode>(initialMode)
  useEffect(() => {
    onModeChange?.(activeMode)
  }, [activeMode, onModeChange])
  const [hasLoadedInitialState, setHasLoadedInitialState] = useState<boolean>(false)
  const [backupWizardStep, setBackupWizardStep] = useState<BackupWizardStep>('choose_destination')
  const [recoverWizardStep, setRecoverWizardStep] = useState<RecoverWizardStep>('choose_backup')

  // Local folder setup + Advanced settings
  const [showLocalSetupForm, setShowLocalSetupForm] = useState<boolean>(false)
  const [showAddAnotherLocation, setShowAddAnotherLocation] = useState<boolean>(false)
  const [showReceiptMoreOptions, setShowReceiptMoreOptions] = useState<boolean>(false)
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
  const [driveError, setDriveError] = useState<DriveConnectionNotice | null>(null)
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
  const [newSeparateFolderName, setNewSeparateFolderName] = useState<string>('')
  const [showEditSeparateFolderName, setShowEditSeparateFolderName] = useState<boolean>(false)
  const [isCreatingSeparateFolder, setIsCreatingSeparateFolder] = useState<boolean>(false)
  const [separateFolderLookupState, setSeparateFolderLookupState] = useState<
    'idle' | 'loading' | 'loaded' | 'error'
  >('idle')
  const [separateFolderLookupError, setSeparateFolderLookupError] = useState<string | null>(null)
  const [separateFolderCollision, setSeparateFolderCollision] = useState<{
    readonly existingName: string
    readonly suggestedName: string
  } | null>(null)
  const [separateFolderError, setSeparateFolderError] = useState<string | null>(null)
  const [separateFolderConfirm, setSeparateFolderConfirm] = useState<string | null>(null)
  const separateFolderLookupSeqRef = useRef(0)
  const creatingSeparateFolderRef = useRef(false)
  const [backupKeyCheckStatus, setBackupKeyCheckStatus] = useState<
    'not_checked' | 'checking' | 'verified' | 'wrong_key' | 'connection_failed' | 'backup_damaged'
  >('not_checked')
  const [backupKeyCheckTargetKey, setBackupKeyCheckTargetKey] = useState<string>('')
  const [backupKeyCheckError, setBackupKeyCheckError] = useState<string | null>(null)
  const [backupKeyCheckDetail, setBackupKeyCheckDetail] = useState<string | null>(null)
  const [showBackupKeyErrorDetails, setShowBackupKeyErrorDetails] = useState<boolean>(false)
  const [showWhereFindKey, setShowWhereFindKey] = useState<boolean>(false)
  const [showOlderBackupDetails, setShowOlderBackupDetails] = useState<boolean>(false)
  const [resumedSetupNotice, setResumedSetupNotice] = useState<{
    readonly stage: SetupStage
    readonly folderName: string
    readonly keySavedFilePath: string | null
  } | null>(null)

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
  const [backupHistoryExpanded, setBackupHistoryExpanded] = useState<boolean>(false)

  // Recovery points & verification state
  const [repoDir, setRepoDir] = useState<string>('')
  const [repoLoadState, setRepoLoadState] = useState<RepoLoadState>('idle')
  const [repoLoadTargetKey, setRepoLoadTargetKey] = useState<string>('')
  const [repoLoadError, setRepoLoadError] = useState<string | null>(null)
  const [recoveryPoints, setRecoveryPoints] = useState<readonly BackupRecoveryPointSummary[]>([])
  const [verifiedByKey, setVerifiedByKey] = useState<Record<string, VerifiedSnapshotInfo>>({})
  const [jobTransferTiming, setJobTransferTiming] = useState<{
    readonly jobId: string
    readonly startedAtMs: number
    readonly baselineBytes: number
  } | null>(null)
  const [verificationInProgress, setVerificationInProgress] = useState<{
    readonly locationLabel: string
    readonly newlySaved: boolean
  } | null>(null)
  const [verifyProgress, setVerifyProgress] = useState<BackupVerifyProgressEvent | null>(null)
  const isCheckingBackup = verificationInProgress !== null
  const [verificationFailure, setVerificationFailure] = useState<VerificationFailureInfo | null>(
    null
  )
  const [backupRunError, setBackupRunError] = useState<string | null>(null)
  const [backupRunErrorDetail, setBackupRunErrorDetail] = useState<string | null>(null)
  const [importErrorDetail, setImportErrorDetail] = useState<string | null>(null)
  const [showLatestDetails, setShowLatestDetails] = useState<boolean>(false)
  const [expandedErrorJobId, setExpandedErrorJobId] = useState<string | null>(null)
  const [expandedDetails, setExpandedDetails] = useState<Record<string, boolean>>({})

  // Guided Restore state
  const [restoreRepoDir, setRestoreRepoDir] = useState<string>('')
  const [restoreLoadedRepoDir, setRestoreLoadedRepoDir] = useState<string>('')
  const [useCustomRestoreSource, setUseCustomRestoreSource] = useState<boolean>(false)
  const [restoreRecoveryPoints, setRestoreRecoveryPoints] = useState<
    readonly BackupRecoveryPointSummary[]
  >([])
  const [selectedRestoreSnapshotId, setSelectedRestoreSnapshotId] = useState<string>('')
  const [restoreSearchState, setRestoreSearchState] = useState<RestoreSearchState>('idle')
  const [restoreSearchError, setRestoreSearchError] = useState<string | null>(null)
  const [restoreSearchDetail, setRestoreSearchDetail] = useState<string | null>(null)
  const [showRestoreSearchDetails, setShowRestoreSearchDetails] = useState<boolean>(false)
  const [showCantFindBackup, setShowCantFindBackup] = useState<boolean>(false)
  const [restoreKeyCheckStatus, setRestoreKeyCheckStatus] =
    useState<RestoreKeyCheckStatus>('not_checked')
  const [restoreKeyCheckTargetKey, setRestoreKeyCheckTargetKey] = useState<string>('')
  const [restoreKeyErrorDetail, setRestoreKeyErrorDetail] = useState<string | null>(null)
  const [showRestoreKeyDetails, setShowRestoreKeyDetails] = useState<boolean>(false)
  const [restoreVerifiedManifestInfo, setRestoreVerifiedManifestInfo] = useState<{
    readonly targetKey: string
    readonly vaultName: string | null
    readonly vaultCopyCount: number | null
  } | null>(null)
  const [restorePhase, setRestorePhase] = useState<RestoreExecutionPhase>('restoring')
  const [useCustomRestorePath, setUseCustomRestorePath] = useState<boolean>(false)
  const [restoreLocationDir, setRestoreLocationDir] = useState<string>('')
  const [restoreResult, setRestoreResult] = useState<BackupRestoreResponse | null>(null)
  const [restoreError, setRestoreError] = useState<string | null>(null)
  const [restoreErrorDetail, setRestoreErrorDetail] = useState<string | null>(null)
  const [showRestoreAttemptDetails, setShowRestoreAttemptDetails] = useState<boolean>(false)
  const [showRestoreDetails, setShowRestoreDetails] = useState<boolean>(false)
  const [openLibraryError, setOpenLibraryError] = useState<string | null>(null)
  const [openLibraryConfirm, setOpenLibraryConfirm] = useState<string | null>(null)
  const [attachedUsbDrives, setAttachedUsbDrives] = useState<readonly AttachedUsbDriveDto[]>([])
  const [usbDriveScanState, setUsbDriveScanState] = useState<'idle' | 'loading' | 'loaded'>('idle')
  const [selectedUsbDriveLetter, setSelectedUsbDriveLetter] = useState<string>('')
  const [recoveredLibraries, setRecoveredLibraries] = useState<readonly RecoveredLibraryEntryDto[]>(
    []
  )
  const [defaultRestoreBaseDir, setDefaultRestoreBaseDir] = useState<string>('')
  const [showAllRestoreOptions, setShowAllRestoreOptions] = useState<boolean>(false)
  const [showRestoreLocationDetails, setShowRestoreLocationDetails] = useState<boolean>(false)
  const [exploreError, setExploreError] = useState<string | null>(null)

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
  const restoreKeyCheckSeqRef = useRef(0)
  const backupKeyCheckSeqRef = useRef(0)
  const restoreInFlightRef = useRef(false)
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
  const selectedRestoreSnapshotIdRef = useRef(selectedRestoreSnapshotId)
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
    selectedRestoreSnapshotIdRef.current = selectedRestoreSnapshotId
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
    selectedRestoreSnapshotId,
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
    backupKeyCheckSeqRef.current += 1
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
    setDriveExistingKeyChoice('continue')
    setShowWhereFindKey(false)
    setShowOlderBackupDetails(false)
    setShowEditSeparateFolderName(false)
    setBackupKeyCheckStatus('not_checked')
    setBackupKeyCheckTargetKey('')
    setBackupKeyCheckError(null)
    setBackupKeyCheckDetail(null)
    setShowBackupKeyErrorDetails(false)
    separateFolderLookupSeqRef.current += 1
    setSeparateFolderLookupState('idle')
    setSeparateFolderLookupError(null)
    setSeparateFolderCollision(null)
    setSeparateFolderError(null)
    setSeparateFolderConfirm(null)
    setVerificationFailure(null)
  }, [])

  const invalidateRestoreKeyCheck = useCallback((options?: { readonly clearSecret?: boolean }) => {
    restoreKeyCheckSeqRef.current += 1
    if (options?.clearSecret) {
      setRestoreRecoverySecret('')
    }
    setRestoreKeyCheckStatus('not_checked')
    setRestoreKeyCheckTargetKey('')
    setRestoreKeyError(null)
    setRestoreKeyErrorDetail(null)
    setShowRestoreKeyDetails(false)
    setRestoreVerifiedManifestInfo(null)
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
            setRestoreSearchState(fallbackLoaded ? 'loaded' : 'idle')
            setRestoreSearchError(null)
            setRestoreSearchDetail(null)
            setShowRestoreSearchDetails(false)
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
          setRestoreSearchState('loading')
          setRestoreSearchError(null)
          setRestoreSearchDetail(null)
          setShowRestoreSearchDetails(false)
          setRestoreError(null)
          setRestoreErrorDetail(null)
          setShowRestoreAttemptDetails(false)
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
            setRestoreSearchState('loaded')
            setRestoreSearchError(null)
            setRestoreSearchDetail(null)
            setShowRestoreSearchDetails(false)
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
          const detail = err instanceof Error ? err.message : ''
          const sanitized = sanitizeBackupOrRestoreError(detail, 'search')
          const isUnavailableErr =
            isRateLimitedJobOrError(null, detail) ||
            /ENOENT|ENOTDIR|network|offline|not connected|expired|reconnect|401|unauthorized|does not exist|disconnected/i.test(
              detail
            )
          const msg = isDrive
            ? isRateLimitedJobOrError(null, detail)
              ? 'Google Drive is temporarily limiting requests. Wait a moment, then try again.'
              : sanitized.summary
            : detail || 'Backup location cannot be read'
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
            setRestoreSearchState(isUnavailableErr ? 'unavailable' : 'error')
            setRestoreSearchError(sanitized.summary)
            setRestoreSearchDetail(sanitized.detail)
            setShowRestoreSearchDetails(false)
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
    setDriveError(null)
    setIsLoadingDriveFolders(true)
    try {
      const folders = await window.api.listGoogleDriveFolders({})
      setGdriveFolders(folders)
      setSelectedDriveFolderId((prev) => {
        if (prev && folders.some((f) => f.id === prev)) return prev
        return folders[0]?.id ?? ''
      })
    } catch (err) {
      setDriveError(getDriveConnectionNotice(err, 'folder-list'))
    } finally {
      setIsLoadingDriveFolders(false)
    }
  }, [])

  const refreshAttachedUsbDrives = useCallback(async (forceRefresh = false): Promise<void> => {
    if (typeof window.api?.listUsbDrives !== 'function') return
    setUsbDriveScanState((prev) => (prev === 'loaded' ? prev : 'loading'))
    try {
      const res = await window.api.listUsbDrives({ forceRefresh })
      const drives = Array.isArray(res?.drives) ? res.drives : []
      setAttachedUsbDrives(drives)
      setSelectedUsbDriveLetter((prev) => {
        if (drives.length === 1) return drives[0]!.driveLetter
        if (prev && drives.some((d) => d.driveLetter === prev)) return prev
        return drives[0]?.driveLetter ?? ''
      })
    } catch {
      setAttachedUsbDrives([])
    } finally {
      setUsbDriveScanState('loaded')
    }
  }, [])

  const refreshRecoveredLibraries = useCallback(async (): Promise<void> => {
    if (typeof window.api?.listRecoveredLibraries !== 'function') return
    try {
      const res = await window.api.listRecoveredLibraries()
      if (res?.defaultRestoreBaseDir) {
        setDefaultRestoreBaseDir(res.defaultRestoreBaseDir)
      }
      setRecoveredLibraries(Array.isArray(res?.libraries) ? res.libraries : [])
    } catch {
      // Best effort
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
        void refreshRecoveredLibraries()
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
            const topJobSavedUnverified = Boolean(
              topJob &&
              topJob.status === 'completed' &&
              topJob.verifiedAtMs == null &&
              !focused.verifiedSnapshots?.[topJob.snapshotId] &&
              focused.lastVerifiedSnapshotId !== topJob.snapshotId
            )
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
              topJobSavedUnverified ||
              (focused.kind === 'google_drive' && authStatus?.status === 'expired')
            ) {
              setBackupWizardStep('review_backup')
            } else if (focused.lastVerifiedSnapshotId !== null) {
              clearStoredSetupProgress()
              setResumedSetupNotice(null)
              setBackupWizardStep('overview')
            } else if (anyIncludedEncrypted) {
              const storedSetup = readStoredSetupProgress()
              if (focused.kind === 'google_drive' && authStatus?.status === 'connected') {
                const matchedStored =
                  storedSetup &&
                  (storedSetup.destinationId === focused.id ||
                    (focused.targetPath && storedSetup.targetPath === focused.targetPath))
                    ? storedSetup
                    : null
                setResumedSetupNotice({
                  stage: matchedStored?.stage ?? 'choosing_key',
                  folderName: matchedStored?.folderName || focused.name,
                  keySavedFilePath: matchedStored?.keySavedFilePath ?? null
                })
                if (matchedStored?.keySavedFilePath) {
                  setKeySavedFilePath(matchedStored.keySavedFilePath)
                }
              }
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
    [copyFolderInspection, loadRecoveryPointsForTarget, refreshRecoveredLibraries]
  )

  const runVerificationForSnapshot = useCallback(
    async (
      dest: BackupDestinationRecordDto | null,
      repoPath: string,
      snapshotId: string,
      secretOverride?: string,
      options?: {
        readonly newlySaved: true
        readonly meta?: {
          readonly wasPartial: boolean
          readonly missingCount: number
          readonly totalLibraryCount: number
          readonly isCatalogOnly: boolean
        }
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
      if (verifyInFlightSnapshotRef.current !== null) return null
      verifyInFlightSnapshotRef.current = snapshotId

      const targetKey = getDestinationTargetKey(dest, trimmedRepo)
      const key = `${targetKey}::${snapshotId}`
      const pendingMeta =
        pendingVerifyRef.current?.snapshotId === snapshotId ? pendingVerifyRef.current : null
      const secret = secretOverride ?? pendingMeta?.secret ?? (isDrive ? backupRecoverySecret : '')

      setVerificationInProgress({
        locationLabel: dest ? getDestDisplayLabel(dest) : trimmedRepo,
        newlySaved: Boolean(options?.newlySaved)
      })
      setVerifyProgress(null)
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
        const resolvedMeta = options?.meta ?? {
          wasPartial: pendingMeta?.wasPartial ?? false,
          missingCount: pendingMeta?.missingCount ?? 0,
          totalLibraryCount: pendingMeta?.totalLibraryCount ?? res.verifiedFileCount,
          isCatalogOnly:
            pendingMeta?.isCatalogOnly ?? (!res.hasVault || res.verifiedFileCount === 0)
        }
        const resolvedVerifiedAtMs = res.verifiedAtMs ?? Date.now()
        setVerifiedByKey((prev) => ({
          ...prev,
          [key]: {
            verifiedAtMs: resolvedVerifiedAtMs,
            result: res,
            ...resolvedMeta
          }
        }))
        setVerificationFailure(null)
        clearStoredSetupProgress()
        setResumedSetupNotice(null)
        if (pendingVerifyRef.current?.snapshotId === snapshotId) {
          pendingVerifyRef.current = null
        }
        await refreshState()
        return res
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Verification check failed.'
        if (isWrongRecoveryKeyErrorMessage(msg)) {
          setKeyFailedForBackup(true)
          setKeyStepError(
            'That recovery key did not match this backup. Enter the matching key, or start a separate backup in a new folder.'
          )
        }
        const sanitizedVerifyErr = sanitizeBackupOrRestoreError(msg, 'backup')
        setVerifiedByKey((prev) => {
          if (!(key in prev)) return prev
          const next = { ...prev }
          delete next[key]
          return next
        })
        setVerificationFailure({
          snapshotId,
          message: sanitizedVerifyErr.summary,
          detail: sanitizedVerifyErr.detail
        })
        if (backupWizardStepRef.current === 'verified') {
          setBackupWizardStep('review_backup')
        }
        return null
      } finally {
        verifyInFlightSnapshotRef.current = null
        setVerificationInProgress(null)
        setVerifyProgress(null)
      }
    },
    [backupRecoverySecret, getDestDisplayLabel, refreshState]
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
      setRequestedJob((previous) =>
        !previous || previous.id === job.id || job.status === 'completed' ? job : previous
      )
      if (job.status === 'running') {
        setJobTransferTiming((prev) =>
          prev?.jobId === job.id
            ? prev
            : {
                jobId: job.id,
                startedAtMs: Date.now(),
                baselineBytes: job.transferredBytes
              }
        )
      } else if (job.status !== 'capturing') {
        setJobTransferTiming((prev) => (prev?.jobId === job.id ? null : prev))
      }

      const isPendingUiVerify = Boolean(
        pendingVerifyRef.current &&
        (pendingVerifyRef.current.jobId === job.id ||
          (pendingVerifyRef.current.jobId === null &&
            pendingVerifyRef.current.destinationId === job.destinationId))
      )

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
      if ((job.status === 'failed' || job.status === 'cancelled') && isPendingUiVerify) {
        pendingVerifyRef.current = null
      } else if (job.status === 'completed' && isPendingUiVerify && pendingVerifyRef.current) {
        const pending = pendingVerifyRef.current
        const dest =
          destinationsRef.current.find((d) => d.id === pending.destinationId) ??
          selectedDestinationRef.current
        void runVerificationForSnapshotRef
          .current(
            dest ?? null,
            dest?.kind === 'google_drive' ? '' : (dest?.targetPath ?? repoDirRef.current),
            job.snapshotId,
            pending.secret,
            { newlySaved: true }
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
    const unsubscribeVerify = window.api?.onBackupVerifyProgress?.((evt) => {
      setVerifyProgress(evt)
    })
    return () => {
      controller.abort()
      unsubscribe?.()
      unsubscribeVerify?.()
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
  const totalUnimportedCount = backupSummary?.excludedScannedOnlyCount ?? 0
  const unavailableCount = backupSummary?.unavailableCount ?? 0
  const copyableMissingCount = Math.max(0, totalUnimportedCount - unavailableCount)
  const readyCopyCount = backupSummary?.vaultFileCount ?? 0
  const saveableMediaCount = readyCopyCount + copyableMissingCount

  const includedPhotoCount = backupSummary?.photoCount ?? 0
  const includedVideoCount = backupSummary?.videoCount ?? 0
  const includedDocCount = backupSummary?.documentCount ?? 0

  const typedIncludedAllLabel =
    backupSummary?.photoCount !== undefined
      ? formatTypedCountList(includedPhotoCount, includedVideoCount, includedDocCount)
      : `${totalMediaCount} ${getMediaNoun(backupSummary, totalMediaCount)}`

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

  // Auto-refresh attached USB drives every 3s while the USB chooser is open
  useEffect(() => {
    if (!(showLocalSetupForm && storageMode === 'local' && localAddKind === 'usb')) return
    if (typeof window.api?.listUsbDrives !== 'function') return
    let cancelled = false
    queueMicrotask(() => {
      if (!cancelled) {
        void refreshAttachedUsbDrives(true)
      }
    })
    const timer = window.setInterval(() => {
      if (!cancelled) {
        void refreshAttachedUsbDrives(true)
      }
    }, 3000)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [showLocalSetupForm, storageMode, localAddKind, refreshAttachedUsbDrives])

  const handleBrowseFolder = async (
    title: string,
    setter: (dir: string) => void,
    options?: {
      readonly validateLocalBackupOverlap?: boolean
      readonly onPicked?: (dir: string) => void | Promise<void>
    }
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
            return
          }
        }
        if (options?.onPicked) {
          await options.onPicked(res.directoryPath)
        }
      }
    } catch (err) {
      setSettingsError(err instanceof Error ? err.message : 'Could not select folder')
    }
  }

  const handleConnectGoogleDrive = async (reuseConnection = false): Promise<void> => {
    const connect = window.api?.connectGoogleDrive
    if (!reuseConnection && typeof connect !== 'function') return
    setDriveError(null)
    setSettingsError(null)
    setDriveReconnectedReady(false)
    setIsBusy(true)
    let signedIn = false
    try {
      const status = reuseConnection ? gdriveAuth : await connect()
      if (!status) return
      setGdriveAuth(status)
      signedIn = status.status === 'connected'
      if (signedIn) {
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
                setDriveError(getDriveConnectionNotice('rate limit exceeded', 'backup-location'))
              } else {
                setDriveError({
                  message: `You signed in to Google Drive, but this Google account can’t open the paused backup folder (‘${pausedDriveDest.name}’). Sign in with the Google account that owns that folder, or start a separate backup in a new folder.`,
                  action: 'account'
                })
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
          if (prep.destination.lastVerifiedSnapshotId === null) {
            writeStoredSetupProgress({
              destinationId: prep.destination.id,
              targetPath: prep.destination.targetPath ?? '',
              folderName: prep.destination.name,
              stage: 'choosing_key',
              keySavedFilePath: null
            })
            setResumedSetupNotice(null)
          }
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
      } else if (!isGoogleDriveFeatureAvailable(status)) {
        setDriveError(getDriveConnectionNotice('not configured'))
      } else if (status.status === 'disconnected' && !status.lastError) {
        setDriveError(getDriveConnectionNotice('canceled'))
      } else {
        setDriveError(getDriveConnectionNotice(status.lastError))
      }
    } catch (err) {
      setDriveReconnectedReady(false)
      setDriveError(getDriveConnectionNotice(err, signedIn ? 'backup-location' : 'sign-in'))
    } finally {
      setIsBusy(false)
    }
  }

  const prepareStartNewSeparateDriveBackup = async (options?: {
    readonly preserveCurrentName?: boolean
  }): Promise<void> => {
    setDriveExistingKeyChoice('separate')
    setKeyStepError(null)
    setBackupKeyCheckError(null)
    setSeparateFolderError(null)
    setSeparateFolderCollision(null)
    setSeparateFolderLookupError(null)
    if (!options?.preserveCurrentName) {
      setShowEditSeparateFolderName(false)
    }
    if (typeof window.api?.listGoogleDriveFolders !== 'function') {
      setSeparateFolderLookupState('loaded')
      setNewSeparateFolderName((curr) =>
        options?.preserveCurrentName && curr.trim()
          ? curr
          : suggestUniqueDriveFolderName(destinationsRef.current, gdriveFolders)
      )
      return
    }
    const seq = ++separateFolderLookupSeqRef.current
    setSeparateFolderLookupState('loading')
    try {
      const freshFolders = await window.api.listGoogleDriveFolders({})
      if (seq !== separateFolderLookupSeqRef.current) return
      setGdriveFolders(freshFolders)
      const suggested = suggestUniqueDriveFolderName(destinationsRef.current, freshFolders)
      setNewSeparateFolderName((curr) => {
        if (options?.preserveCurrentName && curr.trim()) {
          const exists = freshFolders.some(
            (f) => f.name.trim().toLowerCase() === curr.trim().toLowerCase()
          )
          if (!exists) return curr
        }
        return suggested
      })
      setSeparateFolderLookupState('loaded')
    } catch {
      if (seq !== separateFolderLookupSeqRef.current) return
      setSeparateFolderLookupState('error')
      setSeparateFolderLookupError(
        'Could not check your Google Drive folders to pick an unused folder name. Try again once Google Drive is reachable.'
      )
    }
  }

  const handleStartNewSeparateDriveBackup = async (): Promise<void> => {
    if (
      creatingSeparateFolderRef.current ||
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
    creatingSeparateFolderRef.current = true
    separateFolderLookupSeqRef.current += 1
    setSeparateFolderLookupError(null)
    setSeparateFolderCollision(null)
    setSeparateFolderError(null)
    setSeparateFolderConfirm(null)
    setKeyStepError(null)
    setBackupRunError(null)
    setIsCreatingSeparateFolder(true)
    try {
      let folder: BackupGoogleDriveFolderDto | null = null
      let reusedExistingEmpty = false
      let existingFolders: readonly BackupGoogleDriveFolderDto[] = gdriveFolders
      if (typeof window.api?.listGoogleDriveFolders === 'function') {
        try {
          existingFolders = await window.api.listGoogleDriveFolders({})
          setGdriveFolders(existingFolders)
          setSeparateFolderLookupState('loaded')
        } catch {
          setSeparateFolderLookupState('error')
          setSeparateFolderLookupError(
            'Could not check your Google Drive folders before creating a new folder. Try again once connected.'
          )
          return
        }
      }

      const matchingFolder = existingFolders.find(
        (f) => f.name.trim().toLowerCase() === trimmed.toLowerCase()
      )
      if (matchingFolder) {
        const suggested = suggestUniqueDriveFolderName(destinationsRef.current, existingFolders)
        if (typeof window.api?.listRecoveryPoints !== 'function') {
          setSeparateFolderCollision({ existingName: trimmed, suggestedName: suggested })
          setSeparateFolderError(
            `‘${trimmed}’ already exists in Google Drive. Choose another folder name so existing files stay untouched.`
          )
          return
        }
        let check: Awaited<ReturnType<NonNullable<typeof window.api>['listRecoveryPoints']>>
        try {
          check = await window.api.listRecoveryPoints({
            destinationKind: 'google_drive',
            driveFolderId: matchingFolder.id
          })
        } catch {
          setSeparateFolderCollision({ existingName: trimmed, suggestedName: suggested })
          setSeparateFolderError(
            `‘${trimmed}’ already exists in Google Drive, and Personal Vault could not check if it is empty. Try another name or try again.`
          )
          return
        }
        if (check.recoveryPoints.some((rp) => rp.isComplete) || check.repositoryId !== null) {
          setSeparateFolderCollision({ existingName: trimmed, suggestedName: suggested })
          setSeparateFolderError(
            `‘${trimmed}’ already contains an older backup. Your older backup stays untouched—choose a different folder name.`
          )
          return
        }
        folder = matchingFolder
        reusedExistingEmpty = true
      } else {
        folder = await window.api.createGoogleDriveFolder({ name: trimmed })
      }

      setGdriveFolders((prev) => [folder!, ...prev.filter((f) => f.id !== folder!.id)])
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
      setResumedSetupNotice(null)
      writeStoredSetupProgress({
        destinationId: created.id,
        targetPath: folder.id,
        folderName: folder.name,
        stage: 'folder_created',
        keySavedFilePath: null
      })
      setSeparateFolderConfirm(
        reusedExistingEmpty
          ? `Using existing empty folder ‘${folder.name}’. Save the new recovery key below to protect backups in this folder.`
          : `Created new folder ‘${folder.name}’. Save the new recovery key below to protect backups in this folder.`
      )
      await refreshState()
    } catch (err) {
      setSeparateFolderError(
        err instanceof Error ? err.message : 'Could not create the new Google Drive folder.'
      )
    } finally {
      creatingSeparateFolderRef.current = false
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
      setDriveError(getDriveConnectionNotice(err, 'disconnect'))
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
      if (typeof window.api?.listGoogleDriveFolders === 'function') {
        const freshFolders = await window.api.listGoogleDriveFolders({})
        setGdriveFolders(freshFolders)
        const existingMatch = freshFolders.find(
          (f) => f.name.trim().toLowerCase() === trimmed.toLowerCase()
        )
        if (existingMatch) {
          setSelectedDriveFolderId(existingMatch.id)
          const suggested = suggestUniqueDriveFolderName(destinationsRef.current, freshFolders)
          setSettingsError(
            `‘${existingMatch.name}’ already exists in Google Drive. Pick it from the list above or enter a different name (such as ‘${suggested}’).`
          )
          return
        }
      }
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
      if (dest.targetPath && isDriveConnected) {
        void loadRecoveryPointsForTarget({
          destinationKind: 'google_drive',
          driveFolderId: dest.targetPath
        })
      }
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
    clearStoredSetupProgress()
    setResumedSetupNotice(null)
    setBackupRunError(null)
    setBackupRunErrorDetail(null)
    setBatchOutcomes({})
    setShowLocalSetupForm(false)
    setShowAddAnotherLocation(false)
    setShowReceiptMoreOptions(false)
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
    if (mode === 'usb') {
      void refreshAttachedUsbDrives(true)
    }
    focusBackupStepHeading('choose_destination')
    queueMicrotask(() => destPathInputRef.current?.focus())
  }

  const renderDriveConnectionNotice = (forRestore = false): React.JSX.Element | null => {
    if (!driveError) return null
    const { action, canceled, message, retry } = driveError
    return (
      <div
        className={canceled ? 'backup-muted-note' : 'backup-callout backup-callout-error'}
        role={canceled ? 'status' : 'alert'}
      >
        {!canceled && <XCircle size={16} aria-hidden="true" />}
        <div className="backup-callout-content">
          <span>{message}</span>
          <div className="backup-action-cluster">
            {action === 'local' ? (
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => {
                  setDriveError(null)
                  if (forRestore) setUseCustomRestoreSource(true)
                  else handleOpenFreshAddLocation('another')
                }}
              >
                Choose a local folder
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-secondary"
                disabled={isBusy}
                onClick={() => {
                  if (retry === 'folder-list') void loadGoogleDriveFolders()
                  else if (retry === 'disconnect') void handleDisconnectGoogleDrive()
                  else void handleConnectGoogleDrive(retry === 'backup-location')
                }}
              >
                {action === 'account' ? 'Sign in with another Google account' : 'Try again'}
              </button>
            )}
            {action === 'account' && !forRestore && (
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => {
                  setBackupWizardStep('recovery_key')
                  focusBackupStepHeading('recovery_key')
                  void prepareStartNewSeparateDriveBackup()
                }}
              >
                Start a separate backup
              </button>
            )}
          </div>
        </div>
      </div>
    )
  }

  const handleSelectRestoreDestination = (dest: BackupDestinationRecordDto): void => {
    setUseCustomRestoreSource(false)
    selectedRestoreDestIdRef.current = dest.id
    setSelectedRestoreDestId(dest.id)
    invalidateRestoreKeyCheck({ clearSecret: true })
    setRestoreError(null)
    setRestoreErrorDetail(null)
    setShowRestoreAttemptDetails(false)
    setRestoreResult(null)
    setOpenLibraryConfirm(null)
    setOpenLibraryError(null)
    if (dest.kind !== 'google_drive' && dest.targetPath) {
      setRestoreRepoDir(dest.targetPath)
    }
    const nextKey = getDestinationTargetKey(dest, dest.targetPath ?? '')
    desiredRestoreKeyRef.current = nextKey
    const statusInfo = destinationStatusById.get(dest.id) ?? null
    if (dest.kind !== 'google_drive' && statusInfo?.isConnected === false) {
      restoreLoadSeqRef.current += 1
      setRestoreRecoveryPoints([])
      setRestoreLoadedRepoDir('')
      setSelectedRestoreSnapshotId('')
      setRestoreSearchState('unavailable')
      setRestoreSearchError('This drive isn’t connected right now. Plug it in and try again.')
      setRestoreSearchDetail(null)
      setShowRestoreSearchDetails(false)
      return
    }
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

  const saveAndContinueLocalDestination = async (input: {
    readonly targetPath: string
    readonly name: string
    readonly createFolderIfMissing?: boolean
    readonly expectedVolumeSerial?: string | null
    readonly advanceToConfirm?: boolean
  }): Promise<void> => {
    if (typeof window.api?.configureBackupDestination !== 'function') return
    setSettingsError(null)
    setSettingsConfirm(null)
    const trimmedTarget = input.targetPath.trim()
    const trimmedName = input.name.trim() || 'Backup folder'
    if (!trimmedTarget) {
      setSettingsError('Choose a USB drive or folder before saving.')
      return
    }
    const overlapErr = detectLocalOverlapError(trimmedTarget)
    if (overlapErr) {
      setSettingsError(overlapErr)
      return
    }

    let maxBytesPerSecond: number | null = null
    if (localRateCapMB.trim()) {
      const mb = Number(localRateCapMB)
      if (!Number.isFinite(mb) || mb <= 0) {
        setSettingsError('Speed limit must be a positive number in MB/s.')
        return
      }
      maxBytesPerSecond = Math.round(mb * 1024 * 1024)
    }

    setIsBusy(true)
    try {
      const created = await window.api.configureBackupDestination({
        name: trimmedName,
        kind: 'local_fs',
        targetPath: trimmedTarget,
        maxBytesPerSecond,
        encryptionMode: 'none',
        ...(input.createFolderIfMissing ? { createFolderIfMissing: true } : {}),
        ...(input.expectedVolumeSerial !== undefined
          ? { expectedVolumeSerial: input.expectedVolumeSerial }
          : {})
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
      clearStoredSetupProgress()
      setResumedSetupNotice(null)
      setShowLocalSetupForm(false)
      setShowBackupSettings(false)
      await refreshState()
      await loadRecoveryPointsForDir(trimmedTarget)
      const createdStatus =
        destinationStatuses.find((s) => s.destinationId === created.id) ??
        destinationStatusById.get(created.id) ??
        null
      setSettingsConfirm(
        `Your ${createdStatus?.displayLabel ?? getDestinationLocationLabel(created)}.`
      )
      if (input.advanceToConfirm !== false && !showBackupSettings) {
        setBackupWizardStep('review_backup')
        focusBackupStepHeading('review_backup')
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Could not save backup location.'
      setSettingsError(formatLocalOverlapOrContainmentError(msg))
    } finally {
      setIsBusy(false)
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
      const inferredName =
        trimmedName === 'Another location' || trimmedName === 'Personal Vault Backup'
          ? getFolderNameFromPath(trimmedTarget) || trimmedName
          : trimmedName
      await saveAndContinueLocalDestination({
        targetPath: trimmedTarget,
        name: inferredName,
        advanceToConfirm: !showBackupSettings
      })
      return
    }

    setIsBusy(true)
    try {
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
  const includeKeyStepInNumbers = !hasSavedDestination
    ? !(showLocalSetupForm && storageMode === 'local')
    : needsRecoveryKey
  const reviewStepNum = includeKeyStepInNumbers ? 3 : 2
  const completeStepNum = includeKeyStepInNumbers ? 4 : 3
  const reviewDestLabel =
    includedDestinations.map((d) => getDestDisplayLabel(d)).join(' and ') || 'your backup location'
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
      if (res.warnings?.includes('scanned_folder') && !res.filePath) {
        setKeyStepError(
          'Your key was not saved. Choose a folder outside your scanned folders and library copies. Select Save as a file to choose another folder.'
        )
      } else if (res.warnings?.includes('file_already_exists') && !res.filePath) {
        setKeyStepError(
          'There is already a file with that name. Select Save as a file and give this key a different name.'
        )
      }
      if (!res.canceled && res.filePath) {
        setKeySavedFilePath(res.filePath)
        setKeySaveWarnings(res.warnings ?? [])
        setHasExportedGeneratedKey(true)
        if (selectedEncryptedDest) {
          writeStoredSetupProgress({
            destinationId: selectedEncryptedDest.id,
            targetPath: selectedEncryptedDest.targetPath ?? '',
            folderName: selectedEncryptedDest.name,
            stage: 'key_saved',
            keySavedFilePath: res.filePath
          })
        }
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

  const runCopyToFolder = async (
    folderPath: string,
    options?: { readonly excludeFileLocationIds?: readonly string[] }
  ): Promise<boolean> => {
    if (typeof window.api?.startImport !== 'function') {
      throw new Error('Copying is not available in this window.')
    }
    setCopyFolderError(null)
    setCopyFolderCancelNote(null)
    setImportError(null)
    setImportErrorDetail(null)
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

    // Leave recognized recovery-key files and user-approved missing files out of copy preparation.
    const excludedSet = new Set([
      ...flaggedFiles.flatMap((file) => (file.fileLocationId ? [file.fileLocationId] : [])),
      ...(options?.excludeFileLocationIds ??
        (confirmPartialBackup ? (backupSummary?.unavailableFileLocationIds ?? []) : []))
    ])
    if (excludedSet.size > 0) {
      if (typeof window.api?.getImportCandidates !== 'function') {
        setImportError(
          'Personal Vault could not leave recovery-key files out. Reopen Backup & Restore and try again.'
        )
        return false
      }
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
      const sanitizedCopyErr = finalEvt.errorMessage
        ? sanitizeBackupOrRestoreError(finalEvt.errorMessage, 'copy')
        : {
            summary: `${failed} ${getMediaNoun(backupSummary, failed)} failed while copying${skipped > 0 ? ` and ${skipped} skipped` : ''}.`,
            detail: null
          }
      setImportOutcomeNote(
        `Copied ${added}, skipped ${skipped}, failed ${failed}. No backup was started so your full backup is not silently partial.`
      )
      setImportError(sanitizedCopyErr.summary)
      setImportErrorDetail(sanitizedCopyErr.detail)
      return false
    }

    const copiedNoun = getMediaNoun(backupSummary, added)
    const destLabel =
      includedDestinations.map((d) => getDestDisplayLabel(d)).join(' and ') ||
      'your backup location'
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
    const needsMissingEncryptionKey = targets.some(
      (d) => d.encryptionMode === 'aes-256-gcm-v1' && !secret.trim()
    )
    if (needsMissingEncryptionKey) {
      setKeyFailedForBackup(true)
      setKeyStepError('Enter or save your recovery key before starting this encrypted backup.')
      setBackupWizardStep('recovery_key')
      return
    }
    setBackupRunError(null)
    setKeyStepError(null)
    setVerificationFailure(null)
    setDriveReconnectedReady(false)
    setIsBusy(true)
    setIsBatchRunning(targets.length > 1)

    const currentMissingCount = unavailableCount
    const currentTotalLibraryCount = Math.max(totalMediaCount, saveableMediaCount)
    const currentWasPartial = currentMissingCount > 0 && confirmPartialBackup
    const currentCatalogOnly = saveableMediaCount === 0

    if (targets.length > 1) {
      const initialMap: Record<string, BatchDestinationOutcome> = {}
      for (const d of targets) {
        initialMap[d.id] = {
          destinationId: d.id,
          destinationName: getDestDisplayLabel(d),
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
          setRequestedJob((previous) =>
            previous &&
            previous.id === started.id &&
            (previous.status === 'completed' ||
              previous.status === 'failed' ||
              previous.status === 'cancelled')
              ? previous
              : started
          )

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
                  destinationName: getDestDisplayLabel(dest),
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
                  newlySaved: true,
                  meta: {
                    wasPartial: currentWasPartial,
                    missingCount: currentMissingCount,
                    totalLibraryCount: currentTotalLibraryCount,
                    isCatalogOnly: currentCatalogOnly
                  }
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
                  destinationName: getDestDisplayLabel(dest),
                  kind: dest.kind,
                  status: verifyRes ? 'verified' : 'failed',
                  snapshotId: finalJob.snapshotId,
                  verifiedAtMs: verifyRes?.verifiedAtMs ?? Date.now(),
                  verifiedFileCount: verifyRes?.verifiedFileCount,
                  verifiedPhotoCount: verifyRes?.verifiedPhotoCount,
                  verifiedVideoCount: verifyRes?.verifiedVideoCount,
                  verifiedDocumentCount: verifyRes?.verifiedDocumentCount,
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
                  destinationName: getDestDisplayLabel(dest),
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
                  destinationName: getDestDisplayLabel(dest),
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
            const sanitizedRunErr = sanitizeBackupOrRestoreError(rawMsg, 'backup')
            setBackupRunError(savedLocalOverlapError ? msg : sanitizedRunErr.summary)
            setBackupRunErrorDetail(savedLocalOverlapError ? null : sanitizedRunErr.detail)
          }
          setBatchOutcomes((prev) => ({
            ...prev,
            [dest.id]: {
              destinationId: dest.id,
              destinationName: getDestDisplayLabel(dest),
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

  const handleRetryBatchDestination = (destinationId: string): void => {
    const destObj = destinations.find((d) => d.id === destinationId)
    if (destObj) {
      void executeBackupForDestinations([destObj], activeRecoveryKeyForBackup.trim())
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
    if (needsKey && (!secret || !hasUsableRecoveryKey || keyFailedForBackup)) {
      setKeyStepError(
        hasExistingBackupKeyCheckApi && secret
          ? 'Check your recovery key in Step 2 before backing up.'
          : 'Save or enter your recovery key before backing up.'
      )
      setBackupWizardStep('recovery_key')
      focusBackupStepHeading('recovery_key')
      queueMicrotask(() => backupSecretInputRef.current?.focus())
      return
    }
    setKeyStepError(null)
    setKeyFailedForBackup(false)

    if (copyableMissingCount > 0) {
      const partialExcludedIds = confirmPartialBackup
        ? (backupSummary?.unavailableFileLocationIds ?? [])
        : []
      if (!activeVault) {
        if (copyFolderInspection?.recommendedFolderPath && !copyFolderInspection.blockingReason) {
          const ok = await runCopyToFolder(copyFolderInspection.recommendedFolderPath, {
            excludeFileLocationIds: partialExcludedIds
          })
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
        const ok = await runCopyToFolder(activeVault.vaultPath, {
          excludeFileLocationIds: partialExcludedIds
        })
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
        totalLibraryCount: Math.max(totalMediaCount, saveableMediaCount),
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
          secret,
          { newlySaved: true }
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
    if (selectedDestination?.encryptionMode === 'aes-256-gcm-v1' && !secret) {
      setKeyStepError('Enter your recovery key to check this backup.')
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

  const isLatestJobErrorDetailsOpen = Boolean(latestJob && expandedErrorJobId === latestJob.id)

  const latestRecoveryPoint = recoveryPoints[0] ?? null

  // Current attempt snapshot: if latestJob exists and did NOT complete (e.g. failed/paused), NEVER substitute an older snapshot!
  const latestCompletedSnapshotId = latestJob
    ? latestJob.status === 'completed'
      ? latestJob.snapshotId
      : null
    : latestRecoveryPoint?.isComplete
      ? latestRecoveryPoint.snapshotId
      : null

  const latestVerifiedInfo =
    latestCompletedSnapshotId && currentTargetKey
      ? (verifiedByKey[`${currentTargetKey}::${latestCompletedSnapshotId}`] ?? null)
      : null

  const previousVerifiedAtMs =
    latestVerifiedInfo?.verifiedAtMs ?? selectedDestination?.lastVerifiedAtMs ?? null
  const hasPreviousVerifiedBackup = Boolean(
    latestVerifiedInfo || selectedDestination?.lastVerifiedSnapshotId
  )

  const isLatestPreparing = latestJob?.status === 'capturing'
  const isLatestUploading = latestJob?.status === 'running'
  const isLatestRunning = isLatestPreparing || isLatestUploading || isBatchRunning
  const isLatestResumable =
    latestJob?.status === 'paused' ||
    latestJob?.status === 'interrupted' ||
    latestJob?.status === 'queued_destination_unavailable'
  const isLatestFailed = latestJob?.status === 'failed' || latestJob?.status === 'abandoned'
  const isLatestJobPersistedVerified = Boolean(
    latestJob?.status === 'completed' &&
    selectedDestination &&
    ((latestJob.verifiedAtMs !== null && latestJob.verifiedAtMs !== undefined) ||
      selectedDestination.verifiedSnapshots?.[latestJob.snapshotId] !== undefined ||
      selectedDestination.lastVerifiedSnapshotId === latestJob.snapshotId ||
      Boolean(currentTargetKey && verifiedByKey[`${currentTargetKey}::${latestJob.snapshotId}`]))
  )
  const isSavedButUnverified = Boolean(
    latestJob?.status === 'completed' &&
    !isLatestRunning &&
    !isCheckingBackup &&
    !isLatestJobPersistedVerified
  )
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
  const selectedRestoreChoice =
    restoreRecoveryPoints.find((rp) => rp.snapshotId === selectedRestoreSnapshotId) ?? null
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

  const handleCheckRestoreKeyAndContinue = async (): Promise<void> => {
    const secret = restoreRecoverySecret.trim()
    if (!secret) {
      setRestoreKeyError('Enter your recovery key or phrase to unlock this backup.')
      return
    }
    const activeRestoreTarget = restoreLoadedRepoDir.trim()
    if (!isRestoreSourceSynced || !activeRestoreTarget || !selectedRestoreSnapshotId) {
      setRestoreKeyError('Choose a backup in Step 1 first.')
      return
    }
    const snapshotKey = `${activeRestoreTarget}::${selectedRestoreSnapshotId}`
    if (restoreKeyCheckStatus === 'verified' && restoreKeyCheckTargetKey === snapshotKey) {
      setRestoreKeyError(null)
      setRestoreKeyErrorDetail(null)
      setShowRestoreKeyDetails(false)
      setRecoverWizardStep('confirm_restore')
      focusRecoverStepHeading('confirm_restore')
      return
    }
    if (typeof window.api?.checkBackupRecoveryKey !== 'function') {
      setRestoreKeyCheckStatus('not_checked')
      setRestoreKeyError(null)
      setRestoreKeyErrorDetail(null)
      setRecoverWizardStep('confirm_restore')
      focusRecoverStepHeading('confirm_restore')
      return
    }

    const checkSeq = ++restoreKeyCheckSeqRef.current
    setRestoreKeyCheckStatus('checking')
    setRestoreKeyError(null)
    setRestoreKeyErrorDetail(null)
    setShowRestoreKeyDetails(false)
    setRestoreVerifiedManifestInfo(null)

    const isDriveTarget = activeRestoreTarget.startsWith('gdrive:')
    const restoreDriveFolderId = isDriveTarget ? activeRestoreTarget.slice('gdrive:'.length) : ''
    const restoreBackupRepoDir = activeRestoreTarget.startsWith('dir:')
      ? activeRestoreTarget.slice('dir:'.length)
      : activeRestoreTarget

    try {
      const res = await window.api.checkBackupRecoveryKey({
        ...(isDriveTarget
          ? { destinationKind: 'google_drive', driveFolderId: restoreDriveFolderId }
          : { backupRepoDir: restoreBackupRepoDir }),
        snapshotId: selectedRestoreSnapshotId,
        recoverySecret: secret
      })
      if (
        checkSeq !== restoreKeyCheckSeqRef.current ||
        `${desiredRestoreKeyRef.current}::${selectedRestoreSnapshotIdRef.current}` !== snapshotKey
      ) {
        return
      }
      if (res.valid) {
        setRestoreKeyCheckStatus('verified')
        setRestoreKeyCheckTargetKey(snapshotKey)
        setRestoreVerifiedManifestInfo({
          targetKey: snapshotKey,
          vaultName: res.vaultName,
          vaultCopyCount: res.vaultCopyCount
        })
        setRecoverWizardStep('confirm_restore')
        focusRecoverStepHeading('confirm_restore')
      } else {
        setRestoreKeyCheckStatus('failed')
        setRestoreKeyCheckTargetKey('')
        setRestoreKeyError(
          res.message ??
            'That key doesn’t match this backup. Check for typos and try again. Your current library is unchanged.'
        )
        setRestoreKeyErrorDetail(
          res.reasonCode !== 'wrong_key' ? (res.diagnosticDetail ?? null) : null
        )
        queueMicrotask(() => restoreSecretInputRef.current?.focus())
      }
    } catch (err) {
      if (
        checkSeq !== restoreKeyCheckSeqRef.current ||
        `${desiredRestoreKeyRef.current}::${selectedRestoreSnapshotIdRef.current}` !== snapshotKey
      ) {
        return
      }
      const sanitized = sanitizeBackupOrRestoreError(
        err instanceof Error ? err.message : String(err),
        'search'
      )
      setRestoreKeyCheckStatus('failed')
      setRestoreKeyCheckTargetKey('')
      setRestoreKeyError(sanitized.summary)
      setRestoreKeyErrorDetail(sanitized.detail)
      queueMicrotask(() => restoreSecretInputRef.current?.focus())
    }
  }

  const handleRestoreFiles = async (): Promise<void> => {
    if (restoreInFlightRef.current || typeof window.api?.restoreRecoveryPoint !== 'function') return
    const activeRestoreTarget = restoreLoadedRepoDir.trim()
    setRestoreError(null)
    setRestoreErrorDetail(null)
    setShowRestoreAttemptDetails(false)
    setRestoreKeyError(null)
    setRestoreKeyErrorDetail(null)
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

    const snapshotKey = `${activeRestoreTarget}::${selectedRestoreSnapshotId}`
    const alreadyChecked =
      restoreKeyCheckStatus === 'verified' && restoreKeyCheckTargetKey === snapshotKey

    const chosenVaultState = getSnapshotVaultState(selectedRestoreChoice)
    const customProfileDir = useCustomRestorePath
      ? joinChildPath(restoreLocationDir, 'profile')
      : ''
    const customVaultDir = useCustomRestorePath
      ? chosenVaultState === 'metadata_only'
        ? null
        : joinChildPath(restoreLocationDir, 'vault')
      : undefined

    restoreInFlightRef.current = true
    setRestoreResult(null)
    setRestorePhase(isEncryptedRestore && !alreadyChecked ? 'checking_key' : 'restoring')
    setIsRecovering(true)
    setIsBusy(true)
    try {
      if (
        isEncryptedRestore &&
        !alreadyChecked &&
        typeof window.api?.checkBackupRecoveryKey === 'function'
      ) {
        const keyCheck = await window.api.checkBackupRecoveryKey({
          ...(isDriveTarget
            ? { destinationKind: 'google_drive', driveFolderId: restoreDriveFolderId }
            : { backupRepoDir: restoreBackupRepoDir }),
          snapshotId: selectedRestoreSnapshotId,
          recoverySecret: secret
        })
        if (!keyCheck.valid) {
          if (keyCheck.reasonCode === 'wrong_key') {
            setRestoreKeyCheckStatus('failed')
            setRestoreKeyCheckTargetKey('')
            setRestoreKeyError(
              keyCheck.message ??
                'That key doesn’t match this backup. Check for typos and try again. Your current library is unchanged.'
            )
            setRecoverWizardStep('enter_key')
            focusRecoverStepHeading('enter_key')
            queueMicrotask(() => restoreSecretInputRef.current?.focus())
          } else {
            setRestoreError(
              keyCheck.message ?? 'Personal Vault could not finish restoring this backup.'
            )
            setRestoreErrorDetail(keyCheck.diagnosticDetail ?? null)
          }
          return
        }
        setRestoreKeyCheckStatus('verified')
        setRestoreKeyCheckTargetKey(snapshotKey)
        setRestoreVerifiedManifestInfo({
          targetKey: snapshotKey,
          vaultName: keyCheck.vaultName,
          vaultCopyCount: keyCheck.vaultCopyCount
        })
        setRestorePhase('restoring')
      }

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
      invalidateRestoreKeyCheck({ clearSecret: true })
      setRestoreResult(res)
      setRecoverWizardStep('recovered')
      void refreshRecoveredLibraries()
      queueMicrotask(() => openRecoveredBtnRef.current?.focus())
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Recovery failed.'
      if (isWrongRecoveryKeyErrorMessage(msg)) {
        setRestoreKeyCheckStatus('failed')
        setRestoreKeyCheckTargetKey('')
        setRestoreKeyError(
          'That key doesn’t match this backup. Check for typos and try again. Your current library is unchanged.'
        )
        setRecoverWizardStep('enter_key')
        focusRecoverStepHeading('enter_key')
        queueMicrotask(() => restoreSecretInputRef.current?.focus())
      } else {
        const sanitized = sanitizeBackupOrRestoreError(msg, 'restore')
        setRestoreError(sanitized.summary)
        setRestoreErrorDetail(sanitized.detail)
      }
    } finally {
      restoreInFlightRef.current = false
      setIsRecovering(false)
      setIsBusy(false)
    }
  }

  const handleOpenRecoveredLibraryAt = async (profilePath: string): Promise<void> => {
    if (typeof window.api?.openRecoveredLibrary !== 'function') return
    setOpenLibraryError(null)
    setOpenLibraryConfirm(null)
    setIsBusy(true)
    try {
      await window.api.openRecoveredLibrary({
        restoredProfilePath: profilePath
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

  const handleOpenRecoveredLibrary = async (): Promise<void> => {
    if (!restoreResult) return
    await handleOpenRecoveredLibraryAt(restoreResult.restoredProfilePath)
  }

  const handleShowRecoveredInExplorer = async (folderPath: string): Promise<void> => {
    if (typeof window.api?.showItemInFolder !== 'function') return
    setExploreError(null)
    try {
      await window.api.showItemInFolder({ filePath: folderPath })
    } catch (err) {
      setExploreError(
        err instanceof Error ? err.message : 'Could not open this folder in File Explorer.'
      )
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
  const existingVerifySnapshotId =
    recoveryPoints.find((rp) => rp.isComplete)?.snapshotId ??
    selectedEncryptedDest?.lastVerifiedSnapshotId ??
    null
  const existingVerifyTargetKey =
    currentTargetKey && existingVerifySnapshotId
      ? `${currentTargetKey}::${existingVerifySnapshotId}`
      : ''
  const hasExistingBackupKeyCheckApi = Boolean(
    hasExistingEncryptedBackup &&
    existingVerifySnapshotId &&
    typeof window.api?.checkBackupRecoveryKey === 'function'
  )
  const isBackupKeyVerifiedForTarget = Boolean(
    existingVerifyTargetKey &&
    backupKeyCheckStatus === 'verified' &&
    backupKeyCheckTargetKey === existingVerifyTargetKey
  )
  const hasUsableRecoveryKey = Boolean(
    !needsRecoveryKey ||
    (isNewEncryptedSetup && !useOwnKeyPhrase
      ? keyConfirmedSaved
      : driveExistingKeyChoice === 'continue' &&
        backupRecoverySecret.trim().length > 0 &&
        (!hasExistingBackupKeyCheckApi || isBackupKeyVerifiedForTarget))
  )
  const selectedDestCardState = selectedDestination
    ? resolveDestinationCardState(
        selectedDestination,
        destinationStatusById.get(selectedDestination.id) ?? null,
        {
          isSelected: true,
          isDriveConnected,
          gdriveAuthStatus: gdriveAuth?.status,
          repoLoadState,
          repoLoadTargetKey,
          repoLoadError,
          recoveryPoints,
          jobs,
          hasRecoveryListApi
        }
      )
    : null
  const canContinueFromStep1 = Boolean(
    hasSavedDestination &&
    !savedLocalOverlapError &&
    (includedDestinations.length !== 1 ||
      !selectedDestCardState ||
      selectedDestCardState.canContinue)
  )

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
    !isCheckingBackup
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
          : isSavedButUnverified ||
              hasCurrentAttemptIssue ||
              step3BlockedByMissingCopies ||
              (unavailableCount > 0 && !confirmPartialBackup)
            ? 'action_needed'
            : anyVerifiedSuccess
              ? 'backup_verified'
              : 'ready'

  const step2StatusBadge: StepVisualState = isDriveFolderCheckPending
    ? 'checking_folder'
    : backupKeyCheckStatus === 'checking'
      ? 'checking_key'
      : isDriveFolderCheckFailed ||
          keyFailedForBackup ||
          backupKeyCheckStatus === 'wrong_key' ||
          backupKeyCheckStatus === 'connection_failed' ||
          backupKeyCheckStatus === 'backup_damaged'
        ? 'action_needed'
        : isNewEncryptedSetup
          ? keyConfirmedSaved || (useOwnKeyPhrase && backupRecoverySecret.trim())
            ? useOwnKeyPhrase
              ? 'key_entered'
              : 'done'
            : 'ready'
          : driveExistingKeyChoice === 'separate'
            ? 'ready'
            : hasExistingBackupKeyCheckApi
              ? isBackupKeyVerifiedForTarget
                ? 'key_verified'
                : 'ready'
              : backupRecoverySecret.trim()
                ? 'key_entered'
                : 'ready'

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

  const historyItems = useMemo(() => {
    if (!selectedDestination || !currentTargetKey) return []
    const bySnapshot = new Map<
      string,
      {
        key: string
        snapshotId: string
        job: BackupJobRecordDto | null
        rp: BackupRecoveryPointSummary | null
        timestampMs: number
        verifiedAtMs: number | null
        destinationName: string
      }
    >()

    const resolvePersistedVerifiedAtMs = (
      snapshotId: string,
      job: BackupJobRecordDto | null
    ): number | null => {
      const entryKey = `${currentTargetKey}::${snapshotId}`
      if (verificationFailure?.snapshotId === snapshotId) return null
      if (verificationInProgress && latestCompletedSnapshotId === snapshotId) return null
      if (verifiedByKey[entryKey]) return verifiedByKey[entryKey].verifiedAtMs
      if (job?.verifiedAtMs !== null && job?.verifiedAtMs !== undefined) return job.verifiedAtMs
      const perSnapshotVerifiedAt = selectedDestination.verifiedSnapshots?.[snapshotId]
      if (perSnapshotVerifiedAt !== undefined) return perSnapshotVerifiedAt
      if (
        selectedDestination.lastVerifiedSnapshotId === snapshotId &&
        selectedDestination.lastVerifiedAtMs !== null
      ) {
        return selectedDestination.lastVerifiedAtMs
      }
      return null
    }

    for (const job of destJobs) {
      if (job.status !== 'completed') continue
      const resolvedVerifiedAtMs = resolvePersistedVerifiedAtMs(job.snapshotId, job)
      if (resolvedVerifiedAtMs === null) continue
      const dest = destinations.find((d) => d.id === job.destinationId)
      const rp = recoveryPoints.find((r) => r.snapshotId === job.snapshotId) ?? null
      bySnapshot.set(job.snapshotId, {
        key: job.snapshotId,
        snapshotId: job.snapshotId,
        job,
        rp,
        timestampMs: resolvedVerifiedAtMs,
        verifiedAtMs: resolvedVerifiedAtMs,
        destinationName: dest ? getDestDisplayLabel(dest) : getDestDisplayLabel(selectedDestination)
      })
    }

    for (const rp of recoveryPoints) {
      if (!rp.isComplete || bySnapshot.has(rp.snapshotId)) continue
      const resolvedVerifiedAtMs = resolvePersistedVerifiedAtMs(rp.snapshotId, null)
      if (resolvedVerifiedAtMs === null) continue
      bySnapshot.set(rp.snapshotId, {
        key: rp.snapshotId,
        snapshotId: rp.snapshotId,
        job: null,
        rp,
        timestampMs: resolvedVerifiedAtMs,
        verifiedAtMs: resolvedVerifiedAtMs,
        destinationName: getDestDisplayLabel(selectedDestination)
      })
    }

    return Array.from(bySnapshot.values()).sort((a, b) => b.timestampMs - a.timestampMs)
  }, [
    currentTargetKey,
    destJobs,
    destinations,
    getDestDisplayLabel,
    latestCompletedSnapshotId,
    recoveryPoints,
    selectedDestination,
    verificationFailure,
    verificationInProgress,
    verifiedByKey
  ])

  const handleContinueFromStep1 = (): void => {
    if (!canContinueFromStep1) return
    const nextStep: BackupWizardStep = needsRecoveryKey ? 'recovery_key' : 'review_backup'
    setBackupWizardStep(nextStep)
    focusBackupStepHeading(nextStep)
  }

  const handleCheckExistingBackupKey = async (): Promise<void> => {
    if (!selectedEncryptedDest || !existingVerifySnapshotId) return
    if (typeof window.api?.checkBackupRecoveryKey !== 'function') return
    const trimmedSecret = backupRecoverySecret.trim()
    if (!trimmedSecret) {
      setKeyStepError('Enter your recovery key or phrase first.')
      return
    }
    const seq = ++backupKeyCheckSeqRef.current
    const checkTargetKey = existingVerifyTargetKey
    setBackupKeyCheckStatus('checking')
    setKeyStepError(null)
    setBackupKeyCheckError(null)
    setBackupKeyCheckDetail(null)
    setShowBackupKeyErrorDetails(false)
    setKeyFailedForBackup(false)
    try {
      const res = await window.api.checkBackupRecoveryKey({
        ...(selectedEncryptedDest.kind === 'google_drive' && selectedEncryptedDest.targetPath
          ? { destinationKind: 'google_drive', driveFolderId: selectedEncryptedDest.targetPath }
          : { backupRepoDir: selectedEncryptedDest.targetPath ?? repoDir }),
        snapshotId: existingVerifySnapshotId,
        recoverySecret: trimmedSecret
      })
      if (seq !== backupKeyCheckSeqRef.current) return
      if (res.valid) {
        setBackupKeyCheckStatus('verified')
        setBackupKeyCheckTargetKey(checkTargetKey)
        setKeyFailedForBackup(false)
        setKeyStepError(null)
        setBackupKeyCheckError(null)
        return
      }
      if (res.reasonCode === 'wrong_key') {
        setBackupKeyCheckStatus('wrong_key')
        setBackupKeyCheckTargetKey('')
        setKeyFailedForBackup(true)
        setBackupKeyCheckError(
          'That recovery key doesn’t match this backup. Check for typos and try again, or choose “Start a new backup”.'
        )
        setKeyStepError(null)
      } else if (res.reasonCode === 'backup_damaged') {
        setBackupKeyCheckStatus('backup_damaged')
        setBackupKeyCheckTargetKey('')
        setBackupKeyCheckError(
          'This older backup appears incomplete or damaged. Choose “Start a new backup” to save a new backup in a new folder instead.'
        )
        setBackupKeyCheckDetail(res.diagnosticDetail ?? res.message ?? null)
      } else {
        setBackupKeyCheckStatus('connection_failed')
        setBackupKeyCheckTargetKey('')
        setBackupKeyCheckError(
          'Could not reach Google Drive to check your key right now. Check your internet connection and try again.'
        )
        setBackupKeyCheckDetail(res.diagnosticDetail ?? res.message ?? null)
      }
    } catch (err) {
      if (seq !== backupKeyCheckSeqRef.current) return
      const detail = err instanceof Error ? err.message : null
      setBackupKeyCheckStatus('connection_failed')
      setBackupKeyCheckTargetKey('')
      setBackupKeyCheckError(
        isRateLimitedJobOrError(null, detail)
          ? getRateLimitUserMessage(detail)
          : 'Could not reach Google Drive to check your key right now. Check your internet connection and try again.'
      )
      setBackupKeyCheckDetail(detail)
    }
  }

  const handleContinueFromStep2 = (): void => {
    if (!hasUsableRecoveryKey || keyFailedForBackup) {
      setKeyStepError(
        driveExistingKeyChoice === 'separate'
          ? 'Create your new Google Drive folder and save your new key before continuing.'
          : hasExistingBackupKeyCheckApi && backupRecoverySecret.trim().length > 0
            ? 'Check your recovery key against this backup before continuing.'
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
    setRestoreErrorDetail(null)
    setShowRestoreAttemptDetails(false)
    setShowAllRestoreOptions(false)
    setShowRestoreLocationDetails(false)
    setExploreError(null)
    invalidateRestoreKeyCheck()
    setShowCantFindBackup(false)
    setOpenLibraryConfirm(null)
    setOpenLibraryError(null)
    void refreshRecoveredLibraries()
    if (!useCustomRestoreSource && selectedRestoreDest) {
      const targetKey = getDestinationTargetKey(
        selectedRestoreDest,
        selectedRestoreDest.targetPath ?? ''
      )
      desiredRestoreKeyRef.current = targetKey
      const statusInfo = destinationStatusById.get(selectedRestoreDest.id) ?? null
      if (selectedRestoreDest.kind !== 'google_drive' && statusInfo?.isConnected === false) {
        setRestoreRecoveryPoints([])
        setRestoreLoadedRepoDir('')
        setSelectedRestoreSnapshotId('')
        setRestoreSearchState('unavailable')
        setRestoreSearchError('This drive isn’t connected right now. Plug it in and try again.')
        setRestoreSearchDetail(null)
        setShowRestoreSearchDetails(false)
      } else if (targetKey && restoreLoadedRepoDir !== targetKey) {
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

  // Reusable backup history drawer (shown only once at least one backup has finished and passed verification)
  const renderHistoryDrawer = () =>
    selectedDestination &&
    historyItems.length > 0 && (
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
                  Past backups saved to {getDestDisplayLabel(selectedDestination)}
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
                            {item.verifiedAtMs !== null && (
                              <span className="backup-verified-pill">
                                <ShieldCheck size={12} aria-hidden="true" />
                                Checked on {formatTimestamp(item.verifiedAtMs)}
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
    const visibleDestinations =
      context === 'receipt'
        ? destinations.filter(
            (d) =>
              d.id === selectedDestId ||
              d.lastVerifiedSnapshotId !== null ||
              jobs.some(
                (j) =>
                  j.destinationId === d.id &&
                  j.status === 'completed' &&
                  (j.verifiedAtMs != null || Boolean(d.verifiedSnapshots?.[j.snapshotId]))
              )
          )
        : destinations
    const isInitialEmpty = destinations.length === 0
    return (
      <div className="backup-step-body">
        {visibleDestinations.length > 0 && (
          <div className="backup-secondary-actions-box">
            <strong className="backup-settings-heading">
              {context === 'receipt' ? 'Back up to a saved location:' : 'Saved backup locations:'}
            </strong>
            <div className="backup-location-cards" role="list">
              {visibleDestinations.map((dest) => {
                const statusInfo = destinationStatusById.get(dest.id) ?? null
                const isSelected = context === 'step1' && selectedDestId === dest.id
                const cardState = resolveDestinationCardState(dest, statusInfo, {
                  isSelected,
                  isDriveConnected,
                  gdriveAuthStatus: gdriveAuth?.status,
                  repoLoadState,
                  repoLoadTargetKey,
                  repoLoadError,
                  recoveryPoints,
                  jobs,
                  hasRecoveryListApi
                })
                const latestDestJob = jobs.find((j) => j.destinationId === dest.id) ?? null
                const jobStatus = statusInfo?.latestJobStatus ?? latestDestJob?.status ?? null
                const jobId = statusInfo?.latestJobId ?? latestDestJob?.id ?? null
                const isDestResumable =
                  jobStatus === 'paused' ||
                  jobStatus === 'interrupted' ||
                  jobStatus === 'queued_destination_unavailable'
                const isDestFailed = jobStatus === 'failed' || jobStatus === 'abandoned'
                const isDriveReconnectNeeded =
                  dest.kind === 'google_drive' && gdriveAuth?.status === 'expired'
                const cardIssueSummary = statusInfo?.latestJobErrorMessage
                  ? sanitizeBackupOrRestoreError(statusInfo.latestJobErrorMessage, 'backup').summary
                  : null
                const hasMultipleVisible = visibleDestinations.length > 1

                const selectThisCard = (advanceAfterSelect: boolean): void => {
                  handleSelectPrimaryDestination(dest)
                  if (advanceAfterSelect) {
                    const nextStep: BackupWizardStep =
                      dest.encryptionMode === 'aes-256-gcm-v1' ? 'recovery_key' : 'review_backup'
                    setBackupWizardStep(nextStep)
                    focusBackupStepHeading(nextStep)
                  }
                }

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
                        {hasMultipleVisible && context === 'step1' && (
                          <label className="backup-location-radio-label">
                            <input
                              type="radio"
                              name="backup-primary-destination"
                              aria-label={`Select ${cardState.title}`}
                              checked={isSelected}
                              onChange={() => selectThisCard(false)}
                            />
                          </label>
                        )}
                        {dest.kind === 'google_drive' ? (
                          <Cloud size={16} aria-hidden="true" />
                        ) : (
                          <HardDrive size={16} aria-hidden="true" />
                        )}
                        <strong>{cardState.title}</strong>
                      </div>

                      <div className="backup-location-card-meta">
                        <span>{cardState.description}</span>
                      </div>

                      <div className="backup-location-card-meta" role="status">
                        <span>{cardState.statusText}</span>
                      </div>

                      {dest.kind !== 'google_drive' && dest.targetPath && showBackupSettings && (
                        <div className="backup-location-card-meta">
                          <span>Path: </span>
                          <code>{dest.targetPath}</code>
                        </div>
                      )}

                      {statusInfo?.deviceMismatchReason && (
                        <div className="backup-location-card-meta">
                          <strong>Different USB drive detected:</strong>{' '}
                          {statusInfo.deviceMismatchReason}
                        </div>
                      )}

                      {isDestResumable && (
                        <div className="backup-location-card-meta">
                          <strong>Paused backup in this location</strong>
                          {cardIssueSummary ? ` — ${cardIssueSummary}` : ''}
                        </div>
                      )}
                      {isDestFailed && (
                        <div className="backup-location-card-meta">
                          <strong>Last attempt did not finish</strong>
                          {cardIssueSummary ? ` — ${cardIssueSummary}` : ''}
                        </div>
                      )}
                    </div>

                    <div className="backup-location-card-actions">
                      {isDriveReconnectNeeded && (
                        <button
                          type="button"
                          className="btn btn-secondary"
                          disabled={isBusy}
                          onClick={() => void handleConnectGoogleDrive()}
                        >
                          <LogIn size={14} aria-hidden="true" /> Reconnect Google Drive
                        </button>
                      )}
                      {cardState.showRetryCheck &&
                        dest.kind === 'google_drive' &&
                        dest.targetPath && (
                          <button
                            type="button"
                            className="btn btn-secondary"
                            disabled={isBusy}
                            onClick={() => {
                              if (dest.targetPath) {
                                void loadRecoveryPointsForTarget({
                                  destinationKind: 'google_drive',
                                  driveFolderId: dest.targetPath
                                })
                              }
                            }}
                          >
                            <RefreshCw size={14} aria-hidden="true" /> Try again
                          </button>
                        )}
                      {isDestResumable && jobId && (
                        <button
                          type="button"
                          className="btn btn-secondary"
                          disabled={isBusy}
                          onClick={() => selectThisCard(true)}
                        >
                          <Play size={14} aria-hidden="true" /> Resume paused backup
                        </button>
                      )}
                      {(context === 'receipt' || (hasMultipleVisible && !isSelected)) && (
                        <button
                          type="button"
                          className="btn btn-secondary"
                          onClick={() =>
                            selectThisCard(
                              context === 'receipt' ||
                                (!showBackupSettings && !savedLocalOverlapError)
                            )
                          }
                        >
                          {context === 'receipt' ? 'Back up here' : 'Use this location'}
                        </button>
                      )}
                    </div>
                  </div>
                )
              })}
            </div>
          </div>
        )}

        <div className="backup-secondary-actions-box">
          {!isInitialEmpty && (
            <div>
              <button
                type="button"
                className="btn btn-secondary"
                aria-expanded={showAddAnotherLocation || showLocalSetupForm}
                onClick={() => setShowAddAnotherLocation((prev) => !prev)}
              >
                {showAddAnotherLocation || showLocalSetupForm ? (
                  <ChevronDown size={14} aria-hidden="true" />
                ) : (
                  <ChevronRight size={14} aria-hidden="true" />
                )}
                Add another location (optional)
              </button>
            </div>
          )}

          {(isInitialEmpty || showAddAnotherLocation || showLocalSetupForm) && (
            <>
              <strong className="backup-settings-heading">
                {isInitialEmpty
                  ? 'Choose where to save your first backup:'
                  : 'Add another location (optional):'}
              </strong>
              <div className="backup-dest-choice-grid">
                {driveAvailable && (
                  <div className="backup-dest-choice-card">
                    <span className="backup-tag-pill backup-tag-optional">Cloud copy</span>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      disabled={isBusy}
                      onClick={() => handleOpenFreshAddLocation('google_drive')}
                    >
                      <Cloud size={14} aria-hidden="true" />{' '}
                      {isDriveConnected ? 'Choose another Google Drive folder' : 'Google Drive'}
                    </button>
                    <p className="backup-muted-note">
                      {isDriveConnected
                        ? 'Choose or create a folder in your connected Google account — no sign-in needed. You’ll need your recovery key to open this backup.'
                        : 'Save an encrypted copy to Google Drive, even without a USB drive plugged in. You’ll need your recovery key to open it later.'}
                    </p>
                  </div>
                )}

                <div className="backup-dest-choice-card">
                  <button
                    type="button"
                    className="btn btn-secondary"
                    disabled={isBusy}
                    onClick={() => handleOpenFreshAddLocation('usb')}
                  >
                    <HardDrive size={14} aria-hidden="true" /> USB drive
                  </button>
                  <p className="backup-muted-note">
                    Save copies directly to a plugged-in USB flash drive or external USB hard drive.
                    Anyone with access to this drive can open these files.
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
                    Choose a folder on this computer, another drive, or a file server. Files on this
                    computer stay on the same PC, unlike an external drive or cloud copy.
                  </p>
                </div>
              </div>
            </>
          )}
        </div>
      </div>
    )
  }

  const activeRestoreKey = restoreLoadedRepoDir.trim()
  const activeSnapshotKey =
    activeRestoreKey && selectedRestoreSnapshotId
      ? `${activeRestoreKey}::${selectedRestoreSnapshotId}`
      : ''
  const isRestoreKeyVerifiedForSelection = Boolean(
    !restoreRequiresKey ||
    (activeSnapshotKey &&
      restoreKeyCheckStatus === 'verified' &&
      restoreKeyCheckTargetKey === activeSnapshotKey)
  )
  const hasListedUsableBackups =
    restoreSearchState === 'loaded' && restoreRecoveryPoints.some((rp) => rp.isComplete)
  const completedBackupCount = restoreRecoveryPoints.filter((rp) => rp.isComplete).length
  const restoreTargetCountMap = new Map<string, number>()
  for (const d of destinations) {
    const lbl = (
      destinationStatusById.get(d.id)?.displayLabel ?? getDestinationLocationLabel(d)
    ).trim()
    restoreTargetCountMap.set(lbl, (restoreTargetCountMap.get(lbl) ?? 0) + 1)
  }
  const showFallbackDirectly =
    recoverWizardStep === 'choose_backup' &&
    (destinations.length === 0 || (restoreSearchState === 'loaded' && !hasListedUsableBackups))
  const shouldShowRebuildSection =
    recoverWizardStep === 'choose_backup' && (showFallbackDirectly || showCantFindBackup)
  const reachableRestoreDestinations = destinations.filter((d) => {
    if (d.kind === 'google_drive') return driveAvailable && isDriveConnected
    const st = destinationStatusById.get(d.id)
    return st ? st.isConnected && !st.deviceMismatchReason : true
  })
  const selectedRestoreChoiceIsVerified = Boolean(
    selectedRestoreChoice &&
    selectedRestoreDest &&
    (selectedRestoreDest.lastVerifiedSnapshotId === selectedRestoreChoice.snapshotId ||
      selectedRestoreDest.verifiedSnapshots?.[selectedRestoreChoice.snapshotId] !== undefined ||
      Boolean(
        desiredRestoreKey &&
        verifiedByKey[`${desiredRestoreKey}::${selectedRestoreChoice.snapshotId}`]
      ) ||
      jobs.some(
        (j) =>
          j.destinationId === selectedRestoreDest.id &&
          j.snapshotId === selectedRestoreChoice.snapshotId &&
          j.verifiedAtMs != null
      ))
  )
  const canShowSingleBackupCard = Boolean(
    recoverWizardStep === 'choose_backup' &&
    !useCustomRestoreSource &&
    !showAllRestoreOptions &&
    reachableRestoreDestinations.length === 1 &&
    selectedRestoreDest &&
    selectedRestoreDest.id === reachableRestoreDestinations[0]!.id &&
    isRestoreSourceSynced &&
    restoreSearchState === 'loaded' &&
    completedBackupCount === 1 &&
    selectedRestoreChoice?.isComplete &&
    selectedRestoreChoiceIsVerified
  )
  const step2RestoreBadge: StepVisualState =
    restoreKeyCheckStatus === 'checking'
      ? 'checking_key'
      : restoreKeyCheckStatus === 'failed' || Boolean(restoreKeyError)
        ? 'action_needed'
        : activeSnapshotKey &&
            restoreKeyCheckStatus === 'verified' &&
            restoreKeyCheckTargetKey === activeSnapshotKey
          ? 'key_verified'
          : 'not_checked'
  const generatedTypoHint = getGeneratedKeyTypoHint(restoreRecoverySecret)
  const verifiedManifestForSelection =
    restoreVerifiedManifestInfo &&
    activeSnapshotKey &&
    restoreVerifiedManifestInfo.targetKey === activeSnapshotKey
      ? restoreVerifiedManifestInfo
      : null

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

        {/* Two clear entry points (hidden on recovery result screen to keep finish view focused) */}
        {!(activeMode === 'recover' && recoverWizardStep === 'recovered' && restoreResult) ? (
          <div className="backup-mode-switcher" role="group" aria-label="Choose Backup or Recover">
            <button
              type="button"
              className={`backup-mode-btn${activeMode === 'backup' ? ' backup-mode-btn-active' : ''}`}
              aria-pressed={activeMode === 'backup'}
              disabled={isRecovering}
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
              disabled={isRecovering}
              onClick={handleSwitchToRecoverMode}
            >
              <RotateCcw size={18} aria-hidden="true" />
              <span>
                <strong>Recover my library</strong>
                <small>Open a backed-up library without replacing this one</small>
              </span>
            </button>
          </div>
        ) : (
          <div>
            <button
              type="button"
              className="backup-link-btn"
              onClick={() => {
                setRestoreResult(null)
                setOpenLibraryConfirm(null)
                setOpenLibraryError(null)
                setExploreError(null)
                setShowRestoreDetails(false)
                setRecoverWizardStep('choose_backup')
                setShowAllRestoreOptions(false)
              }}
            >
              Back to Backup &amp; Restore
            </button>
          </div>
        )}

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
                    label="1. Choose a backup location"
                    summary={includedDestinations.map((d) => getDestDisplayLabel(d)).join(' and ')}
                    badge={savedLocalOverlapError ? 'action_needed' : 'done'}
                    onChange={handleStartFreshBackupFlow}
                  />

                  {needsRecoveryKey && backupWizardStep !== 'recovery_key' && (
                    <CompletedStepBar
                      label="2. Recovery key"
                      summary={
                        isNewEncryptedSetup
                          ? 'New recovery key saved'
                          : backupWizardStep === 'verified' || isBackupKeyVerifiedForTarget
                            ? 'Recovery key verified'
                            : 'Key entered — will be checked when backup starts'
                      }
                      badge={
                        isNewEncryptedSetup ||
                        backupWizardStep === 'verified' ||
                        isBackupKeyVerifiedForTarget
                          ? 'done'
                          : 'key_entered'
                      }
                      onChange={() => {
                        setBackupWizardStep('recovery_key')
                        focusBackupStepHeading('recovery_key')
                      }}
                    />
                  )}

                  {backupWizardStep === 'verified' && (
                    <CompletedStepBar
                      label={`${reviewStepNum}. Backed up`}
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
                      {hasSavedDestination ? 'Your backup location' : 'Choose a backup location'}
                    </h3>
                    <StepBadge state={canContinueFromStep1 ? 'ready' : 'action_needed'} />
                  </div>

                  <div className="backup-settings-wrap">
                    <button
                      type="button"
                      className="btn btn-secondary"
                      aria-expanded={showBackupSettings}
                      aria-describedby="backup-settings-hint"
                      onClick={() => setShowBackupSettings((prev) => !prev)}
                    >
                      <Settings size={14} aria-hidden="true" />{' '}
                      {showBackupSettings ? 'Hide settings' : 'Backup settings'}
                    </button>
                    <span id="backup-settings-hint" className="backup-settings-hint">
                      Speed, upload limits, and multi-location backups
                    </span>
                  </div>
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
                          <FolderOpen size={14} aria-hidden="true" /> Choose a different folder
                        </button>
                      </div>
                    </div>
                  )}

                  {/* Selected / Saved destinations summary (only needed when multiple locations are included) */}
                  {includedDestinations.length > 1 && !savedLocalOverlapError && (
                    <div className="backup-inline-confirm" role="status">
                      <CheckCircle2 size={16} aria-hidden="true" />
                      <div className="backup-callout-content">
                        <span>
                          <strong>Next backup will save to:</strong>{' '}
                          {includedDestinations.map((d) => getDestDisplayLabel(d)).join(', ')}
                        </span>
                        {selectedDestination && needsRecoveryKey && (
                          <span className="backup-muted-note">
                            {getDestinationEncryptionLabel(selectedDestination, selectedDestStatus)}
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
                          <strong>Google Drive connected</strong>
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
                        <span className="backup-muted-note">
                          Disconnecting signs Personal Vault out of Google Drive. Existing backups
                          in Google Drive stay safe and untouched.
                        </span>
                      </div>
                    </div>
                  )}

                  {driveAvailable && gdriveAuth?.status === 'expired' && !driveError && (
                    <div className="backup-callout backup-callout-warning" role="alert">
                      <AlertTriangle size={16} aria-hidden="true" />
                      <div className="backup-callout-content">
                        <span>
                          Your saved Google Drive connection needs to be signed in again before it
                          can be reached.
                        </span>
                        <button
                          type="button"
                          className="btn btn-secondary"
                          disabled={isBusy}
                          onClick={() => void handleConnectGoogleDrive()}
                        >
                          <LogIn size={14} aria-hidden="true" /> Reconnect Google Drive
                        </button>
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

                  {renderDriveConnectionNotice()}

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
                        ) : localAddKind === 'usb' &&
                          !showBackupSettings &&
                          typeof window.api?.listUsbDrives === 'function' ? (
                          <div className="backup-step-body">
                            {usbDriveScanState !== 'loaded' && attachedUsbDrives.length === 0 ? (
                              <div className="backup-inline-confirm" role="status">
                                <Loader2 size={15} className="spin-icon" aria-hidden="true" />
                                <span>Looking for attached USB drives…</span>
                              </div>
                            ) : attachedUsbDrives.length === 0 ? (
                              <div className="backup-callout backup-callout-warning" role="status">
                                <HardDrive size={16} aria-hidden="true" />
                                <div className="backup-callout-content">
                                  <span>
                                    <strong>Plug in a USB drive</strong> to save a backup copy.
                                    Personal Vault automatically checks for flash drives and
                                    external USB hard drives.
                                  </span>
                                  <div className="backup-action-cluster">
                                    <button
                                      type="button"
                                      className="btn btn-primary"
                                      disabled={isBusy}
                                      onClick={() => void refreshAttachedUsbDrives(true)}
                                    >
                                      <RefreshCw size={14} aria-hidden="true" /> Check again
                                    </button>
                                    <button
                                      type="button"
                                      className="btn btn-secondary"
                                      disabled={isBusy}
                                      onClick={() =>
                                        void handleBrowseFolder(
                                          'Choose a USB drive folder',
                                          setDestPath,
                                          {
                                            validateLocalBackupOverlap: true,
                                            onPicked: (dir) =>
                                              saveAndContinueLocalDestination({
                                                targetPath: dir,
                                                name: getFolderNameFromPath(dir) || 'USB backup'
                                              })
                                          }
                                        )
                                      }
                                    >
                                      <FolderOpen size={14} aria-hidden="true" /> Choose a different
                                      folder
                                    </button>
                                    {driveAvailable && (
                                      <button
                                        type="button"
                                        className="btn btn-secondary"
                                        disabled={isBusy}
                                        onClick={() => handleOpenFreshAddLocation('google_drive')}
                                      >
                                        <Cloud size={14} aria-hidden="true" /> Google Drive
                                      </button>
                                    )}
                                    <button
                                      type="button"
                                      className="btn btn-secondary"
                                      disabled={isBusy}
                                      onClick={() => handleOpenFreshAddLocation('another')}
                                    >
                                      Another location
                                    </button>
                                    <button
                                      type="button"
                                      className="btn btn-secondary"
                                      onClick={() => setShowLocalSetupForm(false)}
                                    >
                                      Close
                                    </button>
                                  </div>
                                </div>
                              </div>
                            ) : (
                              <>
                                {attachedUsbDrives.length === 1 ? (
                                  <div className="backup-location-cards" role="list">
                                    {(() => {
                                      const drive = attachedUsbDrives[0]!
                                      return (
                                        <div
                                          role="listitem"
                                          className="backup-location-card backup-location-card-selected"
                                          data-testid={`usb-drive-option-${drive.driveLetter}`}
                                        >
                                          <div className="backup-location-card-main">
                                            <div className="backup-location-card-title-row">
                                              <HardDrive size={16} aria-hidden="true" />
                                              <strong>{drive.friendlyName}</strong>
                                              <span className="backup-step-status backup-step-status-done">
                                                Free space: {formatSizeMbGb(drive.availableBytes)}
                                              </span>
                                            </div>
                                            <div className="backup-location-card-meta">
                                              <span>
                                                Suggested folder:{' '}
                                                <strong>Personal Vault Backup</strong> (
                                                <code>{drive.suggestedFolderPath}</code>)
                                              </span>
                                            </div>
                                          </div>
                                        </div>
                                      )
                                    })()}
                                  </div>
                                ) : (
                                  <div
                                    className="backup-location-cards"
                                    role="radiogroup"
                                    aria-label="Choose a USB drive"
                                  >
                                    {attachedUsbDrives.map((drive) => {
                                      const isSelectedUsb =
                                        (selectedUsbDriveLetter ||
                                          attachedUsbDrives[0]?.driveLetter) === drive.driveLetter
                                      return (
                                        <label
                                          key={drive.driveLetter}
                                          className={`backup-location-card${
                                            isSelectedUsb ? ' backup-location-card-selected' : ''
                                          }`}
                                          data-testid={`usb-drive-option-${drive.driveLetter}`}
                                          style={{ cursor: 'pointer' }}
                                        >
                                          <div className="backup-location-card-main">
                                            <div className="backup-location-card-title-row">
                                              <input
                                                type="radio"
                                                name="usb-drive-choice"
                                                checked={isSelectedUsb}
                                                onChange={() =>
                                                  setSelectedUsbDriveLetter(drive.driveLetter)
                                                }
                                              />
                                              <HardDrive size={16} aria-hidden="true" />
                                              <strong>{drive.friendlyName}</strong>
                                              <span className="backup-step-status backup-step-status-done">
                                                Free space: {formatSizeMbGb(drive.availableBytes)}
                                              </span>
                                            </div>
                                            <div className="backup-location-card-meta">
                                              <span>
                                                Folder: <strong>Personal Vault Backup</strong> (
                                                <code>{drive.suggestedFolderPath}</code>)
                                              </span>
                                            </div>
                                          </div>
                                        </label>
                                      )
                                    })}
                                  </div>
                                )}

                                {settingsError && (
                                  <div className="backup-callout backup-callout-error" role="alert">
                                    <XCircle size={16} aria-hidden="true" />
                                    <span>{settingsError}</span>
                                  </div>
                                )}

                                <div className="backup-action-cluster">
                                  {(() => {
                                    const chosenDrive =
                                      attachedUsbDrives.find(
                                        (d) => d.driveLetter === selectedUsbDriveLetter
                                      ) ?? attachedUsbDrives[0]
                                    return (
                                      <button
                                        type="button"
                                        className="btn btn-primary"
                                        disabled={isBusy || !chosenDrive}
                                        onClick={() => {
                                          if (!chosenDrive) return
                                          void saveAndContinueLocalDestination({
                                            targetPath: chosenDrive.suggestedFolderPath,
                                            name: 'Personal Vault Backup',
                                            createFolderIfMissing: true,
                                            expectedVolumeSerial: chosenDrive.volumeSerial
                                          })
                                        }}
                                      >
                                        Use this folder
                                      </button>
                                    )
                                  })()}
                                  <button
                                    type="button"
                                    className="btn btn-secondary"
                                    disabled={isBusy}
                                    onClick={() =>
                                      void handleBrowseFolder(
                                        'Choose a folder on your USB drive',
                                        setDestPath,
                                        {
                                          validateLocalBackupOverlap: true,
                                          onPicked: (dir) =>
                                            saveAndContinueLocalDestination({
                                              targetPath: dir,
                                              name: getFolderNameFromPath(dir) || 'USB backup'
                                            })
                                        }
                                      )
                                    }
                                  >
                                    <FolderOpen size={14} aria-hidden="true" /> Choose a different
                                    folder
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
                                      validateLocalBackupOverlap: true,
                                      onPicked:
                                        !showBackupSettings && storageMode === 'local'
                                          ? (dir) =>
                                              saveAndContinueLocalDestination({
                                                targetPath: dir,
                                                name:
                                                  getFolderNameFromPath(dir) ||
                                                  (localAddKind === 'usb'
                                                    ? 'USB backup'
                                                    : 'Backup folder')
                                              })
                                          : undefined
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
                                        {
                                          validateLocalBackupOverlap: true,
                                          onPicked:
                                            !showBackupSettings && storageMode === 'local'
                                              ? (dir) =>
                                                  saveAndContinueLocalDestination({
                                                    targetPath: dir,
                                                    name:
                                                      getFolderNameFromPath(dir) || 'Backup folder'
                                                  })
                                              : undefined
                                        }
                                      )
                                    }
                                  >
                                    <FolderOpen size={14} aria-hidden="true" /> Choose a different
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

                        {(storageMode === 'google_drive' ||
                          showBackupSettings ||
                          localAddKind !== 'usb' ||
                          typeof window.api?.listUsbDrives !== 'function') && (
                          <div className="backup-action-cluster">
                            <button
                              type="button"
                              className="btn btn-primary"
                              disabled={isBusy || Boolean(liveLocalInputOverlapError)}
                              onClick={() => void handleSaveDestination()}
                            >
                              {showBackupSettings ? 'Save location' : 'Use this folder'}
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

                  {/* Primary Step 1 Continue button */}
                  {hasSavedDestination &&
                    !savedLocalOverlapError &&
                    !showLocalSetupForm &&
                    !showBackupSettings && (
                      <div className="backup-action-cluster">
                        <button
                          type="button"
                          className="btn btn-primary"
                          disabled={!canContinueFromStep1}
                          onClick={handleContinueFromStep1}
                        >
                          {needsRecoveryKey ? 'Continue to recovery key' : 'Continue'}
                        </button>
                        {isDriveConnected && selectedDestination?.kind === 'google_drive' && (
                          <button
                            type="button"
                            className="backup-link-btn backup-quiet-action"
                            disabled={isBusy}
                            onClick={() => handleOpenFreshAddLocation('google_drive')}
                          >
                            Choose a different Google Drive folder
                          </button>
                        )}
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
                  {/* Interrupted setup notice on reopen */}
                  {resumedSetupNotice && !isDriveFolderCheckPending && (
                    <div className="backup-callout backup-callout-warning" role="status">
                      <AlertTriangle size={16} aria-hidden="true" />
                      <div className="backup-callout-content">
                        <span>
                          {resumedSetupNotice.stage === 'key_saved' ? (
                            <>
                              <strong>Setup was interrupted before backup review.</strong> Google
                              Drive is still signed in and{' '}
                              <strong>{resumedSetupNotice.folderName}</strong> is selected. Personal
                              Vault doesn’t store your recovery key, so enter your saved key or save
                              a new one below.
                            </>
                          ) : resumedSetupNotice.stage === 'folder_created' ? (
                            <>
                              <strong>Resuming setup for ‘{resumedSetupNotice.folderName}’.</strong>{' '}
                              Google Drive is still signed in and your folder is ready. Save a
                              recovery key below to continue.
                            </>
                          ) : (
                            <>
                              <strong>Resuming setup for ‘{resumedSetupNotice.folderName}’.</strong>{' '}
                              Google Drive sign-in and your destination were preserved. Enter your
                              recovery key or start a new backup below.
                            </>
                          )}
                        </span>
                        <div className="backup-action-cluster">
                          {resumedSetupNotice.stage === 'key_saved' &&
                            isNewEncryptedSetup &&
                            !useOwnKeyPhrase && (
                              <button
                                type="button"
                                className="btn btn-secondary"
                                onClick={() => {
                                  setUseOwnKeyPhrase(true)
                                  setKeyStepError(null)
                                  queueMicrotask(() => backupSecretInputRef.current?.focus())
                                }}
                              >
                                Enter the key I already saved
                              </button>
                            )}
                          {resumedSetupNotice.keySavedFilePath && (
                            <button
                              type="button"
                              className="btn btn-secondary"
                              onClick={() =>
                                void handleShowItemInFolder(resumedSetupNotice.keySavedFilePath!)
                              }
                            >
                              <FolderOpen size={14} aria-hidden="true" /> Show saved key file
                            </button>
                          )}
                          <button
                            type="button"
                            className="backup-link-btn"
                            onClick={handleStartFreshBackupFlow}
                          >
                            Start over
                          </button>
                        </div>
                      </div>
                    </div>
                  )}

                  {/* State A: Checking Drive folder */}
                  {isDriveFolderCheckPending ? (
                    <div className="backup-quiet-note" role="status" aria-live="polite">
                      <Loader2 size={16} className="spin-icon" aria-hidden="true" />
                      <span>
                        Checking this folder… (
                        <strong>{selectedEncryptedDest?.name ?? 'your Google Drive folder'}</strong>
                        )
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
                            Choose a different folder
                          </button>
                        </div>
                      </div>
                    </div>
                  ) : hasExistingEncryptedBackup && selectedEncryptedDest ? (
                    /* State C: Existing protected backup found */
                    <div className="backup-step-body">
                      {(() => {
                        const existingDateMs =
                          recoveryPoints[0]?.completedAtMs ??
                          recoveryPoints[0]?.createdAtMs ??
                          selectedEncryptedDest.lastVerifiedAtMs
                        const isVerificationUnknown =
                          !selectedEncryptedDest.lastVerifiedSnapshotId &&
                          !(
                            currentTargetKey &&
                            recoveryPoints[0]?.snapshotId &&
                            verifiedByKey[`${currentTargetKey}::${recoveryPoints[0].snapshotId}`]
                          )
                        return (
                          <div className="backup-quiet-note" role="status">
                            <KeyRound size={15} aria-hidden="true" />
                            <div className="backup-callout-content">
                              <span>
                                An older backup
                                {existingDateMs
                                  ? ` from ${formatTimestamp(existingDateMs)}`
                                  : ''}{' '}
                                is already in{' '}
                                <strong>{getDestDisplayLabel(selectedEncryptedDest)}</strong>.
                              </span>
                              <div>
                                <button
                                  type="button"
                                  className="backup-link-btn"
                                  aria-expanded={showOlderBackupDetails}
                                  onClick={() => setShowOlderBackupDetails((prev) => !prev)}
                                >
                                  {showOlderBackupDetails ? 'Hide details' : 'Show details'}
                                </button>
                              </div>
                              {showOlderBackupDetails && (
                                <div className="backup-details-drawer">
                                  <div>
                                    <span>
                                      {isVerificationUnknown
                                        ? 'Verification status hasn’t been checked in this copy of Personal Vault yet.'
                                        : 'Backup verification has been checked in this copy of Personal Vault.'}
                                    </span>
                                  </div>
                                  {recoveryPoints[0]?.snapshotId && (
                                    <div>
                                      <span>Backup ID: </span>
                                      <code>{recoveryPoints[0].snapshotId}</code>
                                    </div>
                                  )}
                                </div>
                              )}
                            </div>
                          </div>
                        )
                      })()}

                      <div
                        className="backup-choice-panel-group"
                        role="radiogroup"
                        aria-label="Recovery key option"
                      >
                        {/* Choice 1: Use my existing recovery key */}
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
                              <strong>Use my existing recovery key</strong>
                              <p className="backup-muted-note">
                                Enter the recovery key from when this backup was created.
                              </p>
                            </div>
                          </label>

                          {driveExistingKeyChoice === 'continue' && (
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
                                        backupKeyCheckSeqRef.current += 1
                                        setBackupKeyCheckStatus('not_checked')
                                        setBackupKeyCheckTargetKey('')
                                        setBackupKeyCheckError(null)
                                        setBackupKeyCheckDetail(null)
                                        setShowBackupKeyErrorDetails(false)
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
                                        <>
                                          <EyeOff size={14} aria-hidden="true" /> Hide
                                        </>
                                      ) : (
                                        <>
                                          <Eye size={14} aria-hidden="true" /> Show
                                        </>
                                      )}
                                    </button>
                                  </div>
                                </label>
                              </div>

                              <div>
                                <button
                                  type="button"
                                  className="backup-link-btn"
                                  aria-expanded={showWhereFindKey}
                                  onClick={() => setShowWhereFindKey((prev) => !prev)}
                                >
                                  Where do I find my key?
                                </button>
                                {showWhereFindKey && (
                                  <div
                                    className="backup-quiet-note"
                                    style={{ marginTop: '6px' }}
                                    role="region"
                                    aria-label="Where to find your recovery key"
                                  >
                                    <span>
                                      Check any saved <code>personal-vault-recovery-key.txt</code>{' '}
                                      file, your password manager, or a printout from when this
                                      backup was created. App-generated keys look like{' '}
                                      <code>PVK-…</code>, or you may have entered your own phrase.
                                    </span>
                                  </div>
                                )}
                              </div>

                              {hasExistingBackupKeyCheckApi && (
                                <div className="backup-action-cluster">
                                  <button
                                    type="button"
                                    className={
                                      isBackupKeyVerifiedForTarget
                                        ? 'btn btn-secondary'
                                        : 'btn btn-primary'
                                    }
                                    disabled={
                                      !backupRecoverySecret.trim() ||
                                      backupKeyCheckStatus === 'checking'
                                    }
                                    onClick={() => void handleCheckExistingBackupKey()}
                                  >
                                    {backupKeyCheckStatus === 'checking' ? (
                                      <>
                                        <Loader2
                                          size={14}
                                          className="spin-icon"
                                          aria-hidden="true"
                                        />{' '}
                                        Checking recovery key…
                                      </>
                                    ) : isBackupKeyVerifiedForTarget ? (
                                      'Check key again'
                                    ) : (
                                      'Check recovery key'
                                    )}
                                  </button>
                                </div>
                              )}

                              {isBackupKeyVerifiedForTarget && (
                                <div className="backup-inline-confirm" role="status">
                                  <CheckCircle2 size={15} aria-hidden="true" />
                                  <span>Recovery key verified. You can continue to review.</span>
                                </div>
                              )}

                              {(backupKeyCheckError || keyStepError) && (
                                <div className="backup-callout backup-callout-error" role="alert">
                                  <XCircle size={16} aria-hidden="true" />
                                  <div className="backup-callout-content">
                                    <span>{backupKeyCheckError ?? keyStepError}</span>
                                    <div className="backup-action-cluster">
                                      {backupKeyCheckStatus === 'connection_failed' ? (
                                        <button
                                          type="button"
                                          className="btn btn-secondary"
                                          disabled={!backupRecoverySecret.trim()}
                                          onClick={() => void handleCheckExistingBackupKey()}
                                        >
                                          Try again
                                        </button>
                                      ) : (
                                        <>
                                          <button
                                            type="button"
                                            className="btn btn-secondary"
                                            onClick={() => {
                                              setBackupRecoverySecret('')
                                              setKeyFailedForBackup(false)
                                              setKeyStepError(null)
                                              setBackupKeyCheckError(null)
                                              setBackupKeyCheckStatus('not_checked')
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
                                                  void prepareStartNewSeparateDriveBackup()
                                                }}
                                              >
                                                Start a new backup
                                              </button>
                                            )}
                                        </>
                                      )}
                                      {backupKeyCheckDetail && (
                                        <button
                                          type="button"
                                          className="backup-link-btn"
                                          aria-expanded={showBackupKeyErrorDetails}
                                          onClick={() =>
                                            setShowBackupKeyErrorDetails((prev) => !prev)
                                          }
                                        >
                                          {showBackupKeyErrorDetails
                                            ? 'Hide details'
                                            : 'Show details'}
                                        </button>
                                      )}
                                    </div>
                                    {showBackupKeyErrorDetails && backupKeyCheckDetail && (
                                      <div className="backup-details-drawer">
                                        <code>{backupKeyCheckDetail}</code>
                                      </div>
                                    )}
                                  </div>
                                </div>
                              )}
                            </div>
                          )}
                        </div>

                        {/* Choice 2: Start a new backup */}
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
                                    void prepareStartNewSeparateDriveBackup()
                                  }}
                                />
                                <div>
                                  <strong>Start a new backup</strong>
                                  <p className="backup-muted-note">
                                    Your older backup stays in Google Drive.
                                  </p>
                                </div>
                              </label>

                              {driveExistingKeyChoice === 'separate' && (
                                <div className="backup-step-body">
                                  {separateFolderLookupState === 'loading' ? (
                                    <div className="backup-quiet-note" role="status">
                                      <Loader2 size={15} className="spin-icon" aria-hidden="true" />
                                      <span>Checking your Google Drive folders…</span>
                                    </div>
                                  ) : separateFolderLookupState === 'error' &&
                                    separateFolderLookupError ? (
                                    <div
                                      className="backup-callout backup-callout-error"
                                      role="alert"
                                    >
                                      <XCircle size={16} aria-hidden="true" />
                                      <div className="backup-callout-content">
                                        <span>{separateFolderLookupError}</span>
                                        <div className="backup-action-cluster">
                                          <button
                                            type="button"
                                            className="btn btn-secondary"
                                            onClick={() =>
                                              void prepareStartNewSeparateDriveBackup()
                                            }
                                          >
                                            <RefreshCw size={14} aria-hidden="true" /> Try again
                                          </button>
                                        </div>
                                      </div>
                                    </div>
                                  ) : (
                                    <>
                                      <div className="backup-action-cluster">
                                        <span>
                                          New Google Drive folder:{' '}
                                          <strong>
                                            {newSeparateFolderName ||
                                              suggestUniqueDriveFolderName(
                                                destinations,
                                                gdriveFolders
                                              )}
                                          </strong>
                                        </span>
                                        <button
                                          type="button"
                                          className="backup-link-btn"
                                          aria-expanded={showEditSeparateFolderName}
                                          onClick={() =>
                                            setShowEditSeparateFolderName((prev) => !prev)
                                          }
                                        >
                                          {showEditSeparateFolderName
                                            ? 'Hide name field'
                                            : 'Change name'}
                                        </button>
                                      </div>

                                      {showEditSeparateFolderName && (
                                        <div className="backup-field-row">
                                          <label style={{ flex: 1, minWidth: '220px' }}>
                                            New Google Drive folder name
                                            <input
                                              type="text"
                                              data-testid="new-drive-folder-name-input"
                                              value={newSeparateFolderName}
                                              onChange={(e) => {
                                                setNewSeparateFolderName(e.target.value)
                                                setSeparateFolderCollision(null)
                                                if (separateFolderError)
                                                  setSeparateFolderError(null)
                                              }}
                                              placeholder="Personal Vault Backup 2"
                                              style={{ width: '100%' }}
                                            />
                                          </label>
                                        </div>
                                      )}
                                    </>
                                  )}

                                  <div className="backup-action-cluster">
                                    <button
                                      type="button"
                                      className="btn btn-primary"
                                      disabled={
                                        isCreatingSeparateFolder ||
                                        separateFolderLookupState === 'loading' ||
                                        separateFolderLookupState === 'error' ||
                                        !newSeparateFolderName.trim()
                                      }
                                      onClick={() => void handleStartNewSeparateDriveBackup()}
                                    >
                                      {isCreatingSeparateFolder
                                        ? 'Creating folder…'
                                        : 'Create folder & new key'}
                                    </button>
                                  </div>

                                  {(separateFolderCollision || separateFolderError) && (
                                    <div
                                      className="backup-callout backup-callout-error"
                                      role="alert"
                                    >
                                      <XCircle size={16} aria-hidden="true" />
                                      <div className="backup-callout-content">
                                        <span>
                                          {separateFolderError ??
                                            `‘${separateFolderCollision?.existingName}’ already exists in Google Drive.`}
                                        </span>
                                        {separateFolderCollision && (
                                          <div className="backup-action-cluster">
                                            <button
                                              type="button"
                                              className="btn btn-secondary"
                                              onClick={() => {
                                                setNewSeparateFolderName(
                                                  separateFolderCollision.suggestedName
                                                )
                                                setSeparateFolderCollision(null)
                                                setSeparateFolderError(null)
                                              }}
                                            >
                                              Use “{separateFolderCollision.suggestedName}” instead
                                            </button>
                                            <button
                                              type="button"
                                              className="btn btn-secondary"
                                              onClick={() =>
                                                void prepareStartNewSeparateDriveBackup({
                                                  preserveCurrentName: true
                                                })
                                              }
                                            >
                                              Refresh folders
                                            </button>
                                          </div>
                                        )}
                                      </div>
                                    </div>
                                  )}
                                </div>
                              )}
                            </div>
                          )}
                      </div>
                    </div>
                  ) : (
                    /* State D: Confirmed empty protected folder — create & save new key */
                    <div className="backup-step-body">
                      {separateFolderConfirm && (
                        <div className="backup-inline-confirm" role="status">
                          <CheckCircle2 size={16} aria-hidden="true" />
                          <span>{separateFolderConfirm}</span>
                        </div>
                      )}

                      <p className="backup-step-guidance">
                        <strong>
                          You’ll need this recovery key to unlock your backup later—keep a copy in a
                          password manager, a printout, or on another device.
                        </strong>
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
                              className={keySavedFilePath ? 'btn btn-secondary' : 'btn btn-primary'}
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
                          </div>

                          {keyCopied && (
                            <div className="backup-inline-confirm" role="status">
                              <CheckCircle2 size={15} aria-hidden="true" />
                              <span>
                                Copied to clipboard. Save it somewhere safe, such as a password
                                manager, before continuing.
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

                          {keySavedFilePath && (
                            <div className="backup-inline-confirm" role="status">
                              <CheckCircle2 size={15} aria-hidden="true" />
                              <div className="backup-callout-content">
                                <span>
                                  <strong>Key file saved</strong> to{' '}
                                  {getShortFileLocation(keySavedFilePath)}.
                                  {keySaveWarnings.includes('same_computer') &&
                                    ' This file is on this PC—make sure you also keep a copy you can reach without this computer.'}
                                </span>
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

                          {keySaveWarnings.filter(
                            (w) => !(keySavedFilePath && w === 'same_computer')
                          ).length > 0 && (
                            <div className="backup-callout backup-callout-warning" role="note">
                              <AlertTriangle size={16} aria-hidden="true" />
                              <div className="backup-callout-content">
                                {keySaveWarnings
                                  .filter((w) => !(keySavedFilePath && w === 'same_computer'))
                                  .map((w) => (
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
                          <p className="backup-muted-note">
                            Enter your recovery phrase (or paste a saved recovery key). You’ll need
                            this exact key to unlock this backup later.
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
                                    <>
                                      <EyeOff size={14} aria-hidden="true" /> Hide
                                    </>
                                  ) : (
                                    <>
                                      <Eye size={14} aria-hidden="true" /> Show
                                    </>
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
                          Advanced key options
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

                  {/* Recovery key saved confirmation checkbox directly above Continue to review */}
                  {!isDriveFolderCheckPending &&
                    !isDriveFolderCheckFailed &&
                    isNewEncryptedSetup &&
                    !useOwnKeyPhrase && (
                      <div
                        className={`backup-key-confirm-row${
                          hasExportedGeneratedKey ||
                          keySavedFilePath ||
                          keyCopied ||
                          keyPrintRequested
                            ? ' backup-key-confirm-row-next'
                            : ''
                        }`}
                      >
                        <label
                          className="backup-key-confirm-label"
                          htmlFor="backup-key-confirm-checkbox"
                        >
                          <input
                            id="backup-key-confirm-checkbox"
                            type="checkbox"
                            checked={keyConfirmedSaved}
                            onChange={(e) => {
                              const nextChecked = e.target.checked
                              setKeyConfirmedSaved(nextChecked)
                              setKeyFailedForBackup(false)
                              setKeyStepError(null)
                              if (nextChecked && selectedEncryptedDest) {
                                writeStoredSetupProgress({
                                  destinationId: selectedEncryptedDest.id,
                                  targetPath: selectedEncryptedDest.targetPath ?? '',
                                  folderName: selectedEncryptedDest.name,
                                  stage: 'key_saved',
                                  keySavedFilePath
                                })
                              }
                            }}
                          />
                          <span>I’ve saved a copy I can access without this computer.</span>
                        </label>
                      </div>
                    )}

                  {/* Step 2 Footer navigation */}
                  <div className="backup-action-cluster">
                    {!isDriveFolderCheckPending &&
                      !isDriveFolderCheckFailed &&
                      (isNewEncryptedSetup || driveExistingKeyChoice === 'continue') && (
                        <button
                          type="button"
                          className="btn btn-primary"
                          disabled={
                            !hasUsableRecoveryKey ||
                            keyFailedForBackup ||
                            backupKeyCheckStatus === 'checking'
                          }
                          onClick={handleContinueFromStep2}
                        >
                          Continue to review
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
                    {!isDriveFolderCheckPending &&
                      !isDriveFolderCheckFailed &&
                      !(isNewEncryptedSetup && !useOwnKeyPhrase) &&
                      (!hasUsableRecoveryKey || keyFailedForBackup) && (
                        <span className="backup-inline-hint">
                          {driveExistingKeyChoice === 'separate'
                            ? 'Click “Create folder & new key” above to set up a fresh folder and key.'
                            : hasExistingBackupKeyCheckApi && backupRecoverySecret.trim()
                              ? 'Check your recovery key above before continuing to review.'
                              : 'Enter your recovery key above to continue.'}
                        </span>
                      )}
                  </div>
                </div>
              </article>
            )}

            {/* STEP 3: Review and back up */}
            {hasLoadedInitialState &&
              backupWizardStep === 'review_backup' &&
              (() => {
                const isBackupWorkActive = isImportingCopies || isLatestRunning || isCheckingBackup
                const hasSavedBackup = latestJob?.status === 'completed'
                const pauseOrFailInfo = latestJob
                  ? getPlainPauseOrFailureInfo(latestJob)
                  : { summary: null, detail: null }
                const batchEntries = Object.values(batchOutcomes)
                const batchAttentionEntries = batchEntries.filter((o) => o.status !== 'verified')
                const measuredEtaLabel = (() => {
                  if (
                    !isLatestUploading ||
                    !latestJob ||
                    !jobTransferTiming ||
                    jobTransferTiming.jobId !== latestJob.id ||
                    latestJob.totalLogicalBytes <= 0
                  ) {
                    return null
                  }
                  const elapsedSec = (Date.now() - jobTransferTiming.startedAtMs) / 1000
                  const deltaBytes = latestJob.transferredBytes - jobTransferTiming.baselineBytes
                  const remainingBytes = latestJob.totalLogicalBytes - latestJob.transferredBytes
                  if (elapsedSec < 3 || deltaBytes <= 0 || remainingBytes <= 0) return null
                  const bytesPerSec = deltaBytes / elapsedSec
                  const remainingSec = Math.round(remainingBytes / bytesPerSec)
                  if (!Number.isFinite(remainingSec) || remainingSec <= 0) return null
                  return remainingSec < 60
                    ? `~${remainingSec}s remaining at current speed`
                    : `~${Math.ceil(remainingSec / 60)} min remaining at current speed`
                })()

                return (
                  <article className="backup-step-card" aria-labelledby="backup-step-3-title">
                    <div className="backup-step-header">
                      <div className="backup-step-title-group">
                        <span className="backup-step-badge">{reviewStepNum}</span>
                        <h3
                          id="backup-step-3-title"
                          ref={step3HeadingRef}
                          className="backup-step-heading-focus"
                          tabIndex={-1}
                        >
                          {isCheckingBackup ? 'Checking your backup' : 'Review and back up'}{' '}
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
                          {!isBackupWorkActive && (
                            <div
                              className="backup-inline-confirm"
                              data-testid="backup-prestart-files"
                            >
                              <CheckCircle2 size={16} aria-hidden="true" />
                              <span>
                                {totalMediaCount === 0 && readyCopyCount === 0
                                  ? `No photos have been added yet. Only your empty library information will be backed up to ${reviewDestLabel}.`
                                  : unavailableCount === 0
                                    ? `${typedIncludedAllLabel} will be backed up to ${reviewDestLabel}. Your originals stay where they are.`
                                    : `${saveableMediaCount} ${getMediaNoun(backupSummary, saveableMediaCount)} will be backed up to ${reviewDestLabel}, ${unavailableCount} currently unreachable. Your originals stay where they are.`}
                              </span>
                            </div>
                          )}

                          {/* Flagged recovery-key document actionable warning */}
                          {flaggedFiles.length > 0 && (
                            <div className="backup-callout backup-callout-warning" role="alert">
                              <AlertTriangle size={16} aria-hidden="true" />
                              <div className="backup-callout-content">
                                <span>
                                  <strong>Recovery keys stay separate from backups.</strong>{' '}
                                  Personal Vault automatically leaves these key files out of backups
                                  without touching your original files.
                                </span>
                                <ul className="backup-flagged-key-list">
                                  {flaggedFiles.map((file) => (
                                    <li
                                      key={file.fileLocationId ?? file.filePath}
                                      className="backup-flagged-key-item"
                                    >
                                      <div>
                                        <strong>{file.fileName}</strong>
                                        <span
                                          className="backup-muted-note"
                                          style={{ display: 'block' }}
                                        >
                                          {file.isInVault
                                            ? 'Previously copied into your photo-copy folder — excluded from backups.'
                                            : 'Found in a scanned folder — excluded from copy preparation and backups.'}
                                        </span>
                                      </div>
                                      <div className="backup-action-cluster">
                                        <button
                                          type="button"
                                          className="btn btn-secondary"
                                          onClick={() => void handleShowItemInFolder(file.filePath)}
                                        >
                                          <FolderOpen size={14} aria-hidden="true" /> Show me the
                                          file
                                        </button>
                                      </div>
                                    </li>
                                  ))}
                                </ul>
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
                                    onChange={(e) => {
                                      const checked = e.target.checked
                                      setConfirmPartialBackup(checked)
                                      if (checked) {
                                        setImportError(null)
                                        setImportErrorDetail(null)
                                        setImportOutcomeNote(null)
                                        setBackupRunError(null)
                                        setBackupRunErrorDetail(null)
                                      }
                                    }}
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

                          <div
                            className="backup-summary-grid"
                            data-testid="backup-prestart-summary"
                          >
                            <div
                              className="backup-metric"
                              data-testid="backup-prestart-destination"
                            >
                              <span className="backup-metric-label">
                                {isBatchRunning
                                  ? 'Backup locations'
                                  : hasSavedBackup || isCheckingBackup
                                    ? 'Saved to'
                                    : 'Saving to'}
                              </span>
                              <span className="backup-metric-value">{reviewDestLabel}</span>
                            </div>
                            {!hasSavedBackup && !isCheckingBackup && (
                              <div className="backup-metric" data-testid="backup-prestart-size">
                                <span className="backup-metric-label">Estimated backup size</span>
                                <span className="backup-metric-value">
                                  {formatSizeMbGb(combinedEstimatedBytes)}
                                  {isEstimatePendingPreparation
                                    ? ' (full estimate pending copy preparation)'
                                    : ''}
                                </span>
                              </div>
                            )}
                          </div>

                          {!isBackupWorkActive && isSelectedDestUpToDate && (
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

                          {!isBackupWorkActive &&
                            !isSelectedDestUpToDate &&
                            !hasCurrentAttemptIssue &&
                            selectedDestStatus?.freshnessStatus === 'unknown' &&
                            hasPreviousVerifiedBackup && (
                              <div className="backup-quiet-note" role="note">
                                <AlertTriangle size={15} aria-hidden="true" />
                                <span>
                                  Personal Vault cannot tell whether anything changed since the last
                                  backup in {getDestDisplayLabel(selectedDestination)}. You can
                                  verify the existing backup or save a new one.
                                </span>
                              </div>
                            )}

                          {isSelectedDestDisconnected && !isLatestResumable && (
                            <div className="backup-callout backup-callout-warning" role="alert">
                              <AlertTriangle size={16} aria-hidden="true" />
                              <div className="backup-callout-content">
                                <span>
                                  {selectedDestStatus?.deviceMismatchReason ? (
                                    <>
                                      <strong>Different USB drive detected:</strong>{' '}
                                      {selectedDestStatus.deviceMismatchReason}
                                    </>
                                  ) : (
                                    <>
                                      <strong>Connect this drive to check:</strong>{' '}
                                      {getDestDisplayLabel(selectedDestination)} is not reachable
                                      right now. Plug it in and check again, or choose another
                                      location.
                                    </>
                                  )}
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
                                    Choose a different folder
                                  </button>
                                </div>
                              </div>
                            </div>
                          )}
                        </>
                      )}

                      {/* Working copy folder storage problem (shown only when blocked/errored) */}
                      {step3NeedsFirstTimeFolder &&
                        (Boolean(copyFolderInspection?.blockingReason) ||
                          Boolean(copyFolderError)) && (
                          <div className="backup-copy-folder-box" ref={copyFolderBoxRef}>
                            <strong>Storage folder needs attention</strong>
                            <p className="backup-step-guidance">
                              {copyFolderInspection?.blockingReason ||
                                'Personal Vault needs another folder on your computer to prepare local copies before backing up. Your original files stay untouched where they are.'}
                            </p>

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
                                    Available: {formatSizeMbGb(copyFolderInspection.availableBytes)}{' '}
                                    • Needed: {formatSizeMbGb(copyFolderInspection.estimatedBytes)}
                                  </span>
                                </div>
                              </div>
                            )}

                            <div className="backup-action-cluster">
                              <button
                                type="button"
                                className="btn btn-secondary"
                                disabled={isBusy || isImportingCopies}
                                onClick={() => void handleChooseCustomCopyFolder()}
                              >
                                <FolderOpen size={14} aria-hidden="true" /> Choose a different
                                folder
                              </button>
                            </div>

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

                      {/* Details drawer (metrics, copy folder path, diagnostics) */}
                      {showLatestDetails && (
                        <div className="backup-details-drawer">
                          {verificationInProgress && (
                            <p>
                              {getConcreteVerifyExplanation(verificationInProgress.locationLabel)}
                            </p>
                          )}
                          <p className="backup-step-guidance">
                            Personal Vault keeps verified local copies on your computer so future
                            backups and browsing stay fast, and saves your backup to{' '}
                            <strong>{reviewDestLabel}</strong>. Your original files stay untouched
                            where they are.
                          </p>
                          {selectedDestination?.kind !== 'google_drive' &&
                            selectedDestination?.targetPath && (
                              <div>
                                <span>Backup folder path: </span>
                                <code>{selectedDestination.targetPath}</code>
                              </div>
                            )}
                          {(activeVault?.vaultPath ||
                            copyFolderInspection?.recommendedFolderPath) && (
                            <div>
                              <span>Photo-copy folder: </span>
                              <code>
                                {activeVault?.vaultPath ??
                                  copyFolderInspection?.recommendedFolderPath}
                              </code>
                            </div>
                          )}
                          {step3NeedsFirstTimeFolder && copyFolderInspection && (
                            <div>
                              <span>Free space: </span>
                              <code>
                                Available: {formatSizeMbGb(copyFolderInspection.availableBytes)} •
                                Needed: {formatSizeMbGb(copyFolderInspection.estimatedBytes)}
                              </code>
                            </div>
                          )}
                          {step3NeedsFirstTimeFolder &&
                            copyFolderInspection?.physicalDriveDetail && (
                              <div className="backup-quiet-note" role="note">
                                <span>{copyFolderInspection.physicalDriveDetail}</span>
                              </div>
                            )}
                          {step3NeedsFirstTimeFolder && !isBackupWorkActive && (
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
                                <FolderOpen size={14} aria-hidden="true" /> Choose a different
                                folder
                              </button>
                            </div>
                          )}
                          {step3NeedsFirstTimeFolder && copyFolderCancelNote && (
                            <div className="backup-inline-hint" role="status">
                              {copyFolderCancelNote}
                            </div>
                          )}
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
                                  <code>
                                    {formatSizeMbGb(backupSummary.unimportedLogicalBytes)}
                                  </code>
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
                          {latestJob && latestJob.totalObjectCount > 0 && (
                            <div>
                              <span>Total backup files (including supporting files): </span>
                              <code>
                                {latestJob.completedObjectCount} / {latestJob.totalObjectCount}
                              </code>
                            </div>
                          )}
                          {latestJob &&
                            (latestJob.writtenChunkCount > 0 || latestJob.reusedChunkCount > 0) && (
                              <div>
                                <span>Chunks: </span>
                                <code>
                                  new: {latestJob.writtenChunkCount}, reused:{' '}
                                  {latestJob.reusedChunkCount}
                                </code>
                              </div>
                            )}
                          {importErrorDetail && (
                            <div>
                              <span>Copy diagnostic: </span>
                              <code>{importErrorDetail}</code>
                            </div>
                          )}
                          {backupRunErrorDetail && (
                            <div>
                              <span>Backup diagnostic: </span>
                              <code>{backupRunErrorDetail}</code>
                            </div>
                          )}
                          {pauseOrFailInfo.detail && (
                            <div>
                              <span>Attempt diagnostic: </span>
                              <code>{pauseOrFailInfo.detail}</code>
                            </div>
                          )}
                          {verificationFailure?.detail && (
                            <div>
                              <span>Verification diagnostic: </span>
                              <code>{verificationFailure.detail}</code>
                            </div>
                          )}
                        </div>
                      )}

                      {importReadyNote && !isBackupWorkActive && (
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

                      {/* Single unified live progress & stage tracker */}
                      {isBackupWorkActive && (
                        <div
                          className="backup-stage-strip"
                          data-testid={
                            isCheckingBackup
                              ? 'backup-verification-progress'
                              : 'backup-live-progress'
                          }
                          role="status"
                          aria-live="polite"
                        >
                          <div className="backup-stage-pills">
                            <span
                              className={`backup-stage-pill${
                                isImportingCopies || isLatestPreparing
                                  ? ' backup-stage-pill-active'
                                  : ' backup-stage-pill-done'
                              }`}
                            >
                              {!isImportingCopies && !isLatestPreparing && (
                                <CheckCircle2 size={12} aria-hidden="true" />
                              )}{' '}
                              1. Preparing copies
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
                              {isCheckingBackup && <CheckCircle2 size={12} aria-hidden="true" />} 2.
                              Saving backup
                            </span>
                            <span
                              className={`backup-stage-pill${
                                isCheckingBackup ? ' backup-stage-pill-active' : ''
                              }`}
                            >
                              3. Checking backup
                            </span>
                          </div>

                          {isImportingCopies && importProgress && (
                            <div className="backup-metric-sub">
                              Preparing copies ({importProgress.copiedFiles} of{' '}
                              {importProgress.totalFiles})… Your originals stay untouched.
                            </div>
                          )}

                          {isLatestPreparing && (
                            <div className="backup-metric-sub">
                              Preparing {typedIncludedAllLabel || 'your library'} for backup…
                            </div>
                          )}

                          {isLatestUploading && latestJob && !isCheckingBackup && (
                            <>
                              <div className="backup-progress-bar-track" aria-hidden="true">
                                <div
                                  className="backup-progress-bar-fill"
                                  style={{ width: `${progressPercent}%` }}
                                />
                              </div>
                              <div className="backup-metric-sub">
                                {totalMediaCount > 0 ? `Backing up ${typedIncludedAllLabel}: ` : ''}
                                {latestJob.totalObjectCount > 0
                                  ? `${latestJob.completedObjectCount} of ${latestJob.totalObjectCount} backup files saved (includes your library database and supporting files) · ${formatSizeMbGb(latestJob.transferredBytes)} of ${formatSizeMbGb(latestJob.totalLogicalBytes)}`
                                  : 'Saving your backup…'}
                              </div>
                              {latestJob.totalLogicalBytes > combinedEstimatedBytes && (
                                <div className="backup-muted-note">
                                  Actual transfer size includes your library database and supporting
                                  files.
                                </div>
                              )}
                              {measuredEtaLabel && (
                                <div className="backup-muted-note">{measuredEtaLabel}</div>
                              )}
                              <div className="backup-muted-note">
                                You can leave this page while saving runs. Keep Personal Vault open
                                {selectedDestination?.kind === 'google_drive'
                                  ? ' and stay connected to the internet'
                                  : ''}
                                .
                              </div>
                            </>
                          )}

                          {verificationInProgress &&
                            (() => {
                              const measuredCountPct =
                                verifyProgress?.totalCount &&
                                verifyProgress.totalCount > 0 &&
                                (verifyProgress.unit === 'photos' ||
                                  verifyProgress.unit === 'items')
                                  ? Math.min(
                                      100,
                                      Math.round(
                                        (verifyProgress.completedCount /
                                          verifyProgress.totalCount) *
                                          100
                                      )
                                    )
                                  : null
                              const measuredBytesPct =
                                measuredCountPct === null &&
                                verifyProgress?.totalBytes &&
                                verifyProgress.totalBytes > 0
                                  ? Math.min(
                                      100,
                                      Math.round(
                                        (verifyProgress.verifiedBytes / verifyProgress.totalBytes) *
                                          100
                                      )
                                    )
                                  : null
                              const determinatePct = measuredCountPct ?? measuredBytesPct
                              const statusText =
                                verifyProgress?.statusText ||
                                `Reading backup index at ${verificationInProgress.locationLabel}…`
                              return (
                                <>
                                  {verificationInProgress.newlySaved && (
                                    <div className="backup-inline-confirm">
                                      <CheckCircle2 size={15} aria-hidden="true" />
                                      <span>
                                        <strong>Upload complete.</strong> Saved to{' '}
                                        {verificationInProgress.locationLabel}.
                                      </span>
                                    </div>
                                  )}
                                  <div className="backup-quiet-note">
                                    <Loader2 size={16} className="spin-icon" aria-hidden="true" />
                                    <strong>Checking your backup: {statusText}</strong>
                                  </div>
                                  {determinatePct !== null ? (
                                    <div
                                      className="backup-progress-bar-track"
                                      role="progressbar"
                                      aria-label="Checking your backup"
                                      aria-valuemin={0}
                                      aria-valuemax={100}
                                      aria-valuenow={determinatePct}
                                    >
                                      <div
                                        className="backup-progress-bar-fill"
                                        style={{ width: `${determinatePct}%` }}
                                      />
                                    </div>
                                  ) : (
                                    <div
                                      className="backup-progress-bar-track"
                                      role="progressbar"
                                      aria-label="Checking your backup"
                                    >
                                      <div className="backup-progress-bar-indeterminate" />
                                    </div>
                                  )}
                                  {verifyProgress && verifyProgress.totalBytes ? (
                                    <div className="backup-metric-sub">
                                      Verified {formatSizeMbGb(verifyProgress.verifiedBytes)} of{' '}
                                      {formatSizeMbGb(verifyProgress.totalBytes)}
                                    </div>
                                  ) : null}
                                  <p className="backup-metric-sub">
                                    You can browse your photos while we check the backup. Keep
                                    Personal Vault open
                                    {selectedDestination?.kind === 'google_drive'
                                      ? ' and stay online'
                                      : ''}{' '}
                                    until the check finishes.
                                  </p>
                                </>
                              )
                            })()}
                        </div>
                      )}

                      {/* Saved-but-unverified attempt surfaced in current backup area (not history) */}
                      {isSavedButUnverified &&
                        !verificationFailure &&
                        !hasCurrentAttemptIssue &&
                        latestJob && (
                          <div className="backup-callout backup-callout-warning" role="status">
                            <AlertTriangle size={16} aria-hidden="true" />
                            <div className="backup-callout-content">
                              <span>
                                <strong>Backup saved, not checked yet.</strong> Check it now to
                                confirm it can be restored and add it to your backup history.
                              </span>
                              <button
                                type="button"
                                className="btn btn-primary"
                                disabled={isBusy || isCheckingBackup}
                                onClick={() => void handleVerifyRecoveryPoint(latestJob.snapshotId)}
                              >
                                <ShieldCheck size={14} aria-hidden="true" /> Verify backup
                              </button>
                            </div>
                          </div>
                        )}

                      {/* Reconnected notice / Paused or Failed notice (never green if current attempt has issues!) */}
                      {latestJob &&
                      driveReconnectedReady &&
                      isLatestResumable &&
                      selectedDestination?.kind === 'google_drive' ? (
                        <div className="backup-callout backup-callout-success" role="status">
                          <CheckCircle2 size={16} aria-hidden="true" />
                          <span>
                            Google Drive reconnected. Click Resume to continue your backup.
                          </span>
                        </div>
                      ) : (
                        latestJob &&
                        pauseOrFailInfo.summary && (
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
                                <span>{pauseOrFailInfo.summary}</span>
                              </div>
                              {pauseOrFailInfo.detail &&
                                pauseOrFailInfo.detail !== pauseOrFailInfo.summary && (
                                  <div>
                                    <button
                                      type="button"
                                      className="backup-link-btn"
                                      aria-expanded={isLatestJobErrorDetailsOpen}
                                      onClick={() =>
                                        setExpandedErrorJobId((prev) =>
                                          prev === latestJob.id ? null : latestJob.id
                                        )
                                      }
                                    >
                                      {isLatestJobErrorDetailsOpen
                                        ? 'Hide details'
                                        : 'Show details'}
                                    </button>
                                    {isLatestJobErrorDetailsOpen && (
                                      <div className="backup-details-drawer">
                                        <code>{pauseOrFailInfo.detail}</code>
                                      </div>
                                    )}
                                  </div>
                                )}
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

                      {renderDriveConnectionNotice()}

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
                                Choose a different folder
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

                      {/* Multi-destination breakdown: which passed verification vs which still need attention */}
                      {batchEntries.length > 1 && batchAttentionEntries.length > 0 && (
                        <ul className="backup-dest-outcome-list">
                          {batchEntries.map((o) => (
                            <li key={o.destinationId} className="backup-dest-outcome-item">
                              <span>
                                <strong>{o.destinationName}:</strong>{' '}
                                {o.status === 'verified'
                                  ? `Passed verification${o.verifiedAtMs ? ` on ${formatTimestamp(o.verifiedAtMs)}` : ''}`
                                  : o.status === 'checking'
                                    ? 'Checking backup…'
                                    : o.status === 'running'
                                      ? 'Saving backup…'
                                      : (o.message ?? 'Needs attention')}
                              </span>
                              {(o.status === 'failed' || o.status === 'paused') && (
                                <button
                                  type="button"
                                  className="btn btn-secondary"
                                  disabled={isBusy}
                                  onClick={() => handleRetryBatchDestination(o.destinationId)}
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
                        {isCheckingBackup ? null : isLatestRunning && latestJob ? (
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

                            {latestCompletedSnapshotId &&
                              !hasCurrentAttemptIssue &&
                              !isSavedButUnverified && (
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
                            {!isBackupWorkActive && (
                              <button
                                type="button"
                                className="btn btn-secondary"
                                onClick={handleStartFreshBackupFlow}
                              >
                                Change location
                              </button>
                            )}
                          </>
                        )}
                      </div>

                      {!needsRecoveryKey &&
                        !isBackupWorkActive &&
                        !isSelectedDestUpToDate &&
                        !isLatestResumable &&
                        selectedDestination && (
                          <p className="backup-muted-note">
                            {getDestinationEncryptionLabel(selectedDestination, selectedDestStatus)}
                            .
                          </p>
                        )}

                      {(isLatestRunning || isLatestResumable) && !isCheckingBackup && (
                        <p className="backup-muted-note">
                          {isLatestRunning
                            ? 'Pause saves your progress so you can resume later. Cancel stops this attempt; any earlier verified backups stay safe.'
                            : 'Resume continues this backup from where it stopped. Cancel stops this attempt; any earlier verified backups stay safe.'}
                        </p>
                      )}

                      {renderHistoryDrawer()}
                    </div>
                  </article>
                )
              })()}

            {/* STEP 4: Backup complete */}
            {hasLoadedInitialState &&
              backupWizardStep === 'verified' &&
              !isCheckingBackup &&
              !hasCurrentAttemptIssue &&
              !isLatestRunning && (
                <article className="backup-step-card" aria-labelledby="backup-step-4-title">
                  <div className="backup-step-header">
                    <div className="backup-step-title-group">
                      <span className="backup-step-badge backup-step-badge-done">
                        <CheckCircle2 size={14} aria-hidden="true" />
                      </span>
                      <div>
                        <h3
                          id="backup-step-4-title"
                          ref={step4HeadingRef}
                          className="backup-step-heading-focus"
                          tabIndex={-1}
                        >
                          Backup complete{' '}
                          <HelpPill term="Backup verified" explanation={BACKUP_VERIFY_HELP_TEXT} />
                        </h3>
                        <p className="backup-card-subtitle">You’re done for now.</p>
                      </div>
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
                            const batchVerifiedInfo: VerifiedSnapshotInfo | null =
                              entry.verifiedPhotoCount !== undefined ||
                              entry.verifiedVideoCount !== undefined ||
                              entry.verifiedDocumentCount !== undefined
                                ? {
                                    verifiedAtMs: entry.verifiedAtMs ?? 0,
                                    isCatalogOnly: entry.isCatalogOnly,
                                    result: {
                                      repositoryId: '',
                                      snapshotId: entry.snapshotId ?? '',
                                      schemaVersion: 0,
                                      verifiedObjectCount: 0,
                                      verifiedFileCount: entry.verifiedFileCount ?? 0,
                                      hasVault: !entry.isCatalogOnly,
                                      hasAnnotations: false,
                                      verifiedPhotoCount: entry.verifiedPhotoCount,
                                      verifiedVideoCount: entry.verifiedVideoCount,
                                      verifiedDocumentCount: entry.verifiedDocumentCount
                                    }
                                  }
                                : null
                            return (
                              <span key={entry.destinationId}>
                                <strong>
                                  {formatVerifiedReceiptHeadline(batchVerifiedInfo, backupSummary)}
                                </strong>{' '}
                                Saved to {entryLabel}.{' '}
                                {entry.verifiedAtMs
                                  ? `Checked on ${formatTimestamp(entry.verifiedAtMs)}.`
                                  : ''}
                              </span>
                            )
                          })}
                          {needsRecoveryKey && (
                            <span className="backup-muted-note">
                              Keep your recovery key somewhere safe so it’s available when you
                              restore.
                            </span>
                          )}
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
                          <strong>
                            {formatVerifiedReceiptHeadline(latestVerifiedInfo, backupSummary)}
                          </strong>
                          <span>Saved to {getDestDisplayLabel(selectedDestination)}.</span>
                          {needsRecoveryKey && (
                            <span className="backup-muted-note">
                              Keep your recovery key somewhere safe so it’s available when you
                              restore.
                            </span>
                          )}
                        </div>
                        {(latestVerifiedInfo?.verifiedAtMs ?? previousVerifiedAtMs) !== null && (
                          <span className="backup-verified-pill">
                            <ShieldCheck size={14} aria-hidden="true" />
                            Checked on{' '}
                            {formatTimestamp(
                              latestVerifiedInfo?.verifiedAtMs ?? previousVerifiedAtMs
                            )}
                          </span>
                        )}
                      </div>
                    )}

                    {showLatestDetails && (
                      <div className="backup-details-drawer">
                        <p>
                          {getConcreteVerifyExplanation(getDestDisplayLabel(selectedDestination))}
                        </p>
                        {latestVerifiedInfo && (
                          <div>
                            <span>Checked files: </span>
                            <code>{latestVerifiedInfo.result.verifiedFileCount}</code>
                          </div>
                        )}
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
                        onClick={() => onNavigateToPhotos?.()}
                      >
                        Continue to photos
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary"
                        aria-expanded={showReceiptMoreOptions}
                        onClick={() => setShowReceiptMoreOptions((prev) => !prev)}
                      >
                        {showReceiptMoreOptions ? (
                          <ChevronDown size={14} aria-hidden="true" />
                        ) : (
                          <ChevronRight size={14} aria-hidden="true" />
                        )}
                        More options
                      </button>
                    </div>

                    {showReceiptMoreOptions && (
                      <div className="backup-secondary-actions-box">
                        <div className="backup-action-cluster">
                          <button
                            type="button"
                            className="btn btn-secondary"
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

                        <div
                          className="backup-receipt-next-box"
                          data-testid="backup-receipt-chooser"
                        >
                          <strong className="backup-settings-heading">
                            Save another copy somewhere else (optional)
                          </strong>
                          {renderSavedAndFreshChooser('receipt')}
                        </div>
                      </div>
                    )}

                    {renderHistoryDrawer()}
                  </div>
                </article>
              )}

            {/* Compact upcoming steps below the active Backup step */}
            {hasLoadedInitialState &&
              backupWizardStep !== 'overview' &&
              backupWizardStep !== 'verified' && (
                <div className="backup-completed-summary" aria-label="Upcoming steps">
                  {backupWizardStep === 'choose_destination' && includeKeyStepInNumbers && (
                    <div className="backup-upcoming-step-row">
                      <div className="backup-summary-chip-main">
                        <span>
                          <strong>2. Recovery key (required for Google Drive)</strong>{' '}
                          <HelpPill term="Recovery key" explanation={RECOVERY_KEY_HELP_TEXT} />
                        </span>
                      </div>
                    </div>
                  )}

                  {(backupWizardStep === 'choose_destination' ||
                    backupWizardStep === 'recovery_key') && (
                    <div className="backup-upcoming-step-row">
                      <div className="backup-summary-chip-main">
                        <span>
                          <strong>{reviewStepNum}. Review and back up</strong>{' '}
                          <HelpPill
                            term="What’s included"
                            explanation="Backups save verified local copies of your media along with your tags, ratings, and notes. Your original files stay untouched where they are."
                          />
                        </span>
                      </div>
                    </div>
                  )}

                  <div className="backup-upcoming-step-row">
                    <div className="backup-summary-chip-main">
                      <span>
                        <strong>{completeStepNum}. Backup complete</strong>{' '}
                        <HelpPill term="Backup verified" explanation={BACKUP_VERIFY_HELP_TEXT} />
                      </span>
                    </div>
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
            {recoverWizardStep !== 'recovered' &&
              !canShowSingleBackupCard &&
              !(recoverWizardStep === 'confirm_restore' && !restoreRequiresKey) && (
                <div className="backup-callout" role="note">
                  <ShieldCheck size={18} aria-hidden="true" />
                  <span>
                    <strong>Safe recovery:</strong> Your current library
                    {totalMediaCount > 0 ? ` (${typedIncludedAllLabel})` : ''} stays open. Your
                    recovered library opens in a separate Personal Vault window and will not replace
                    your current library.
                  </span>
                </div>
              )}

            {/* Completed Restore summary bars above expanded step (hidden on single card or final result) */}
            {recoverWizardStep !== 'choose_backup' &&
              recoverWizardStep !== 'recovered' &&
              selectedRestoreChoice && (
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
                      isRecovering
                        ? undefined
                        : () => {
                            setRecoverWizardStep('choose_backup')
                            focusRecoverStepHeading('choose_backup')
                          }
                    }
                  />

                  {recoverWizardStep === 'confirm_restore' && restoreRequiresKey && (
                    <CompletedStepBar
                      label="2. Recovery key"
                      summary={
                        isRestoreKeyVerifiedForSelection
                          ? 'Key verified'
                          : 'Not checked yet — will check when restoring'
                      }
                      badge={isRestoreKeyVerifiedForSelection ? 'key_verified' : 'not_checked'}
                      onChange={
                        !isRecovering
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

            {/* RECOVER STEP 1: Fast single-backup confirmation card when 1 reachable destination & 1 verified backup */}
            {canShowSingleBackupCard && selectedRestoreDest && selectedRestoreChoice && (
              <article
                className="backup-step-card"
                aria-labelledby="recover-step-1-title"
                data-testid="recover-single-backup-card"
              >
                <div className="backup-step-header">
                  <div className="backup-step-title-group">
                    <h3
                      id="recover-step-1-title"
                      ref={recoverStep1HeadingRef}
                      className="backup-step-heading-focus"
                      tabIndex={-1}
                    >
                      We found your backup
                    </h3>
                  </div>
                </div>

                <div className="backup-step-body">
                  <div className="backup-location-card backup-location-card-selected">
                    <div className="backup-location-card-main">
                      <div className="backup-location-card-title-row">
                        {selectedRestoreDest.kind === 'google_drive' ? (
                          <Cloud size={16} aria-hidden="true" />
                        ) : (
                          <HardDrive size={16} aria-hidden="true" />
                        )}
                        <strong>
                          {formatTimestamp(
                            selectedRestoreChoice.completedAtMs ?? selectedRestoreChoice.createdAtMs
                          )}
                        </strong>
                        <span className="backup-verified-pill">
                          <ShieldCheck size={12} aria-hidden="true" />
                          Verified backup
                        </span>
                      </div>
                      <div className="backup-location-card-meta">
                        <span>{getDestDisplayLabel(selectedRestoreDest)}</span>
                        {selectedRestoreChoice.vaultCopyCount !== null ? (
                          <span>
                            {' · '}
                            {selectedRestoreChoice.vaultCopyCount} backed-up{' '}
                            {selectedRestoreChoice.vaultCopyCount === 1 ? 'file' : 'files'}
                            {selectedRestoreChoice.vaultName
                              ? ` (${selectedRestoreChoice.vaultName})`
                              : ''}
                          </span>
                        ) : isLockedEncryptedSnapshot(selectedRestoreChoice) ? (
                          <span>
                            {' · '}Encrypted backup — item count will appear after the key is
                            checked.
                          </span>
                        ) : null}
                      </div>
                    </div>
                  </div>

                  {!isRecovering && (
                    <div
                      className="backup-quiet-note"
                      role="region"
                      aria-label="Where recovered files will go"
                    >
                      <div className="backup-callout-content">
                        <strong>Where recovered files will go</strong>
                        <span>
                          Your recovered files will be saved in a new folder on this computer.
                        </span>
                        <div className="backup-location-card-meta">
                          <span>Planned location: </span>
                          <code>
                            {useCustomRestorePath && restoreLocationDir.trim()
                              ? restoreLocationDir.trim()
                              : defaultRestoreBaseDir || 'New folder on this computer'}
                          </code>
                        </div>
                        <div className="backup-action-cluster">
                          <button
                            type="button"
                            className="btn btn-secondary"
                            aria-expanded={useCustomRestorePath}
                            disabled={isBusy}
                            onClick={() => {
                              setUseCustomRestorePath(true)
                              if (typeof window.api?.selectBackupDirectory === 'function') {
                                void handleBrowseFolder('Choose an empty restore folder', (dir) => {
                                  setRestoreLocationDir(dir)
                                  setUseCustomRestorePath(true)
                                })
                              }
                            }}
                          >
                            <FolderOpen size={14} aria-hidden="true" /> Choose a different folder
                          </button>
                          {useCustomRestorePath && (
                            <button
                              type="button"
                              className="backup-link-btn"
                              onClick={() => {
                                setUseCustomRestorePath(false)
                                setRestoreLocationDir('')
                              }}
                            >
                              Use default folder
                            </button>
                          )}
                        </div>
                        {useCustomRestorePath && (
                          <div className="backup-step-body" style={{ marginTop: '8px' }}>
                            <div className="backup-field-row">
                              <label style={{ flex: 1, minWidth: '240px' }}>
                                Restore Location
                                <input
                                  type="text"
                                  value={restoreLocationDir}
                                  disabled={isRecovering}
                                  onChange={(e) => setRestoreLocationDir(e.target.value)}
                                  placeholder="D:\PersonalVaultRestored"
                                  style={{ width: '100%' }}
                                />
                              </label>
                            </div>
                            {restoreLocationDir.trim() && (
                              <div className="backup-restore-subfolders">
                                <div>
                                  <span>Profile: </span>
                                  <code>{joinChildPath(restoreLocationDir, 'profile')}</code>
                                </div>
                                {getSnapshotVaultState(selectedRestoreChoice) !==
                                  'metadata_only' && (
                                  <div>
                                    <span>Photo copies: </span>
                                    <code>{joinChildPath(restoreLocationDir, 'vault')}</code>
                                  </div>
                                )}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    </div>
                  )}

                  {isRecovering && (
                    <div
                      className="backup-stage-strip"
                      data-testid="restore-progress-strip"
                      role="status"
                      aria-live="polite"
                    >
                      <div className="backup-quiet-note">
                        <Loader2 size={15} className="spin-icon" aria-hidden="true" />
                        <strong>
                          {restorePhase === 'checking_key'
                            ? 'Checking your key…'
                            : activeRestoreKey.startsWith('gdrive:')
                              ? 'Downloading and restoring your files…'
                              : 'Restoring your files…'}
                        </strong>
                      </div>
                      <div
                        className="backup-progress-bar-track"
                        role="progressbar"
                        aria-label="Restoring your library"
                      >
                        <div className="backup-progress-bar-indeterminate" />
                      </div>
                    </div>
                  )}

                  {restoreError && (
                    <div className="backup-callout backup-callout-error" role="alert">
                      <XCircle size={16} aria-hidden="true" />
                      <div className="backup-callout-content">
                        <span>{restoreError}</span>
                        <div className="backup-action-cluster">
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
                    </div>
                  )}

                  <div className="backup-action-cluster">
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={isBusy || isRecovering}
                      onClick={() => {
                        if (restoreRequiresKey) {
                          setRecoverWizardStep('enter_key')
                          focusRecoverStepHeading('enter_key')
                        } else {
                          void handleRestoreFiles()
                        }
                      }}
                    >
                      {restoreRequiresKey ? (
                        'Continue'
                      ) : isRecovering ? (
                        <>
                          <Loader2 size={14} className="spin-icon" aria-hidden="true" /> Restoring…
                        </>
                      ) : (
                        <>
                          <RotateCcw size={14} aria-hidden="true" /> Recover my library
                        </>
                      )}
                    </button>
                    <span className="backup-inline-hint">
                      Your current library stays intact, and the recovered copy opens in a new
                      window.
                    </span>
                  </div>

                  <div className="backup-action-cluster">
                    <button
                      type="button"
                      className="backup-link-btn"
                      onClick={() => setShowAllRestoreOptions(true)}
                    >
                      Choose a different backup or location
                    </button>
                    <button
                      type="button"
                      className="backup-link-btn"
                      aria-expanded={showCantFindBackup}
                      onClick={() => setShowCantFindBackup((prev) => !prev)}
                    >
                      Can’t find your backup?
                    </button>
                    <button
                      type="button"
                      className="backup-link-btn"
                      aria-expanded={showRestoreLocationDetails}
                      onClick={() => setShowRestoreLocationDetails((prev) => !prev)}
                    >
                      {showRestoreLocationDetails ? 'Hide details' : 'Show details'}
                    </button>
                  </div>

                  {showRestoreLocationDetails && (
                    <div className="backup-details-drawer">
                      {selectedRestoreDest.kind !== 'google_drive' &&
                        selectedRestoreDest.targetPath && (
                          <div>
                            <span>Backup folder: </span>
                            <code>{selectedRestoreDest.targetPath}</code>
                          </div>
                        )}
                      <div>
                        <span>Backup ID: </span>
                        <code>{selectedRestoreChoice.snapshotId}</code>
                      </div>
                    </div>
                  )}

                  {showCantFindBackup && (
                    <div
                      className="backup-quiet-note"
                      role="region"
                      aria-label="Other recovery options"
                    >
                      <div className="backup-callout-content">
                        <span>
                          Need a folder not listed above, or only have a folder of photo copies?
                        </span>
                        <div className="backup-action-cluster">
                          <button
                            type="button"
                            className="btn btn-secondary"
                            onClick={() => {
                              setUseCustomRestoreSource(true)
                              restoreLoadSeqRef.current += 1
                              invalidateRestoreKeyCheck({ clearSecret: true })
                              setRestoreRecoveryPoints([])
                              setRestoreLoadedRepoDir('')
                              setSelectedRestoreSnapshotId('')
                              setRestoreSearchState('idle')
                            }}
                          >
                            <FolderOpen size={14} aria-hidden="true" /> Browse for another backup
                            folder
                          </button>
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              </article>
            )}

            {/* RECOVER STEP 1: Expanded Choose a backup */}
            {recoverWizardStep === 'choose_backup' && !canShowSingleBackupCard && (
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
                    {restoreSearchState === 'loading' ? (
                      <span className="backup-step-status backup-step-status-neutral">
                        <Loader2 size={14} className="spin-icon" aria-hidden="true" />
                        Checking this folder…
                      </span>
                    ) : (
                      <StepBadge
                        state={
                          isRestoreSourceSynced && selectedRestoreChoice ? 'ready' : 'action_needed'
                        }
                      />
                    )}
                  </div>

                  {useCustomRestoreSource && destinations.length > 0 && (
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={() => {
                        setUseCustomRestoreSource(false)
                        setShowAllRestoreOptions(false)
                        invalidateRestoreKeyCheck({ clearSecret: true })
                        if (selectedRestoreDest) {
                          handleSelectRestoreDestination(selectedRestoreDest)
                        }
                      }}
                    >
                      Use saved backup location
                    </button>
                  )}
                </div>

                <div className="backup-step-body">
                  {/* 1A: Where to look */}
                  <div className="backup-restore-section" aria-label="Where to look">
                    <strong className="backup-settings-heading">1a. Where to look</strong>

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
                              invalidateRestoreKeyCheck({ clearSecret: true })
                              setRestoreRecoveryPoints([])
                              setRestoreLoadedRepoDir('')
                              setSelectedRestoreSnapshotId('')
                              setRestoreSearchState('idle')
                              setRestoreSearchError(null)
                              setRestoreSearchDetail(null)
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
                              invalidateRestoreKeyCheck({ clearSecret: true })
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
                            invalidateRestoreKeyCheck({ clearSecret: true })
                            void loadRecoveryPointsForDir(restoreRepoDir, true)
                          }}
                        >
                          <RefreshCw size={14} aria-hidden="true" /> Load backups
                        </button>
                      </div>
                    ) : destinations.length > 0 ? (
                      <div
                        className="backup-location-cards"
                        role="radiogroup"
                        aria-label="Where to look"
                      >
                        {destinations.map((dest) => {
                          const statusInfo = destinationStatusById.get(dest.id) ?? null
                          const friendlyLabel =
                            statusInfo?.displayLabel ?? getDestinationLocationLabel(dest)
                          const hasDuplicateLabel =
                            (restoreTargetCountMap.get(friendlyLabel.trim()) ?? 0) > 1
                          const isRestoreSelected = selectedRestoreDest?.id === dest.id
                          const isOffline =
                            dest.kind !== 'google_drive' && statusInfo?.isConnected === false
                          const completedJobForDest = jobs.find(
                            (j) => j.destinationId === dest.id && j.status === 'completed'
                          )
                          const providerText =
                            dest.kind === 'google_drive'
                              ? 'Google Drive'
                              : statusInfo?.locationType === 'usb_drive'
                                ? 'USB drive'
                                : statusInfo?.locationType === 'file_server'
                                  ? 'File server'
                                  : 'Folder on this PC'
                          return (
                            <label
                              key={dest.id}
                              className={`backup-location-card${
                                isRestoreSelected ? ' backup-location-card-selected' : ''
                              }`}
                              data-testid={`restore-location-card-${dest.id}`}
                              style={{ cursor: 'pointer' }}
                            >
                              <div className="backup-location-card-main">
                                <div className="backup-location-card-title-row">
                                  <input
                                    type="radio"
                                    name="restore-location"
                                    checked={isRestoreSelected}
                                    aria-label={friendlyLabel}
                                    onChange={() => handleSelectRestoreDestination(dest)}
                                  />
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
                                  <span>Provider: {providerText}</span>
                                  <span>
                                    {' · Folder: '}
                                    {statusInfo?.folderName ||
                                      getFolderNameFromPath(dest.targetPath) ||
                                      dest.name}
                                  </span>
                                  {hasDuplicateLabel && (
                                    <span> · Added {formatTimestamp(dest.createdAtMs)}</span>
                                  )}
                                  {hasDuplicateLabel && dest.targetPath && (
                                    <span> ({dest.targetPath.slice(-8)})</span>
                                  )}
                                </div>
                                {statusInfo?.deviceMismatchReason && (
                                  <div
                                    className="backup-location-card-meta"
                                    style={{ color: 'var(--error-text)' }}
                                  >
                                    {statusInfo.deviceMismatchReason}
                                  </div>
                                )}
                                <div className="backup-location-card-meta">
                                  {dest.lastVerifiedAtMs ? (
                                    <span>
                                      Latest known backup: {formatTimestamp(dest.lastVerifiedAtMs)}{' '}
                                      (verified)
                                    </span>
                                  ) : completedJobForDest?.completedAtMs ? (
                                    <span>
                                      Latest known backup:{' '}
                                      {formatTimestamp(completedJobForDest.completedAtMs)} · No
                                      verification recorded
                                    </span>
                                  ) : (
                                    <span>
                                      No verification recorded — this app has no verification record
                                      for this location yet (it may still contain backups).
                                    </span>
                                  )}
                                </div>
                                {showRestoreLocationDetails &&
                                  dest.kind !== 'google_drive' &&
                                  dest.targetPath && (
                                    <div className="backup-location-card-meta">
                                      <span>Path: </span>
                                      <code>{dest.targetPath}</code>
                                    </div>
                                  )}
                              </div>
                            </label>
                          )
                        })}
                        <div style={{ marginTop: '4px' }}>
                          <button
                            type="button"
                            className="backup-link-btn"
                            aria-expanded={showRestoreLocationDetails}
                            onClick={() => setShowRestoreLocationDetails((prev) => !prev)}
                          >
                            {showRestoreLocationDetails ? 'Hide details' : 'Show details'}
                          </button>
                        </div>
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
                          <FolderOpen size={14} aria-hidden="true" /> Browse for another backup
                          folder
                        </button>
                      </div>
                    )}
                  </div>

                  {renderDriveConnectionNotice(true)}

                  {/* Search status banner (distinct loading, found, empty, unavailable, failed) */}
                  {(useCustomRestoreSource
                    ? restoreRepoDir.trim().length > 0
                    : Boolean(selectedRestoreDest)) && (
                    <div className="backup-restore-section" aria-label="Which backup to restore">
                      <div className="backup-search-status-row">
                        <strong className="backup-settings-heading">
                          1b. Which backup to restore
                        </strong>
                        <span
                          className={
                            restoreSearchState === 'unavailable' || restoreSearchState === 'error'
                              ? 'backup-step-status backup-step-status-error'
                              : 'backup-step-status backup-step-status-neutral'
                          }
                          data-testid="restore-search-status"
                          role="status"
                        >
                          {restoreSearchState === 'loading' ? (
                            <>
                              <Loader2 size={14} className="spin-icon" aria-hidden="true" />
                              Checking this folder…
                            </>
                          ) : restoreSearchState === 'unavailable' ? (
                            <>
                              <AlertTriangle size={14} aria-hidden="true" />
                              Could not reach this backup location
                            </>
                          ) : restoreSearchState === 'error' ? (
                            <>
                              <XCircle size={14} aria-hidden="true" />
                              Could not check this folder
                            </>
                          ) : restoreSearchState === 'loaded' ? (
                            completedBackupCount > 0 ? (
                              `Found ${completedBackupCount} ${completedBackupCount === 1 ? 'backup' : 'backups'}`
                            ) : (
                              'No backups found'
                            )
                          ) : restoreSourceNeedsReload ? (
                            'Click Load backups to search this folder'
                          ) : (
                            'Select a location above'
                          )}
                        </span>
                      </div>

                      {restoreSearchState === 'unavailable' && (
                        <div className="backup-callout backup-callout-warning" role="alert">
                          <AlertTriangle size={16} aria-hidden="true" />
                          <div className="backup-callout-content">
                            <span>
                              {restoreSearchError ??
                                'This drive isn’t connected right now. Plug it in and try again.'}
                            </span>
                            <div className="backup-action-cluster">
                              <button
                                type="button"
                                className="btn btn-secondary"
                                onClick={() => {
                                  void refreshState()
                                  if (
                                    !useCustomRestoreSource &&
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
                                  } else if (
                                    !useCustomRestoreSource &&
                                    selectedRestoreDest?.targetPath
                                  ) {
                                    void loadRecoveryPointsForTarget(
                                      { backupRepoDir: selectedRestoreDest.targetPath },
                                      selectedRestoreDest.id !== selectedDestId
                                    )
                                  } else if (useCustomRestoreSource && restoreRepoDir.trim()) {
                                    void loadRecoveryPointsForDir(restoreRepoDir, true)
                                  }
                                }}
                              >
                                <RefreshCw size={14} aria-hidden="true" /> Retry
                              </button>
                              {restoreSearchDetail && (
                                <button
                                  type="button"
                                  className="backup-link-btn"
                                  aria-expanded={showRestoreSearchDetails}
                                  onClick={() => setShowRestoreSearchDetails((prev) => !prev)}
                                >
                                  {showRestoreSearchDetails ? 'Hide details' : 'Show details'}
                                </button>
                              )}
                            </div>
                            {showRestoreSearchDetails && restoreSearchDetail && (
                              <div className="backup-details-drawer">
                                <code>{restoreSearchDetail}</code>
                              </div>
                            )}
                          </div>
                        </div>
                      )}

                      {restoreSearchState === 'error' && (
                        <div className="backup-callout backup-callout-error" role="alert">
                          <XCircle size={16} aria-hidden="true" />
                          <div className="backup-callout-content">
                            <span>
                              {restoreSearchError ??
                                'Personal Vault could not check this backup location right now.'}
                            </span>
                            <div className="backup-action-cluster">
                              <button
                                type="button"
                                className="btn btn-secondary"
                                onClick={() => {
                                  if (
                                    !useCustomRestoreSource &&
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
                                  } else if (
                                    !useCustomRestoreSource &&
                                    selectedRestoreDest?.targetPath
                                  ) {
                                    void loadRecoveryPointsForTarget(
                                      { backupRepoDir: selectedRestoreDest.targetPath },
                                      selectedRestoreDest.id !== selectedDestId
                                    )
                                  } else if (useCustomRestoreSource && restoreRepoDir.trim()) {
                                    void loadRecoveryPointsForDir(restoreRepoDir, true)
                                  }
                                }}
                              >
                                <RefreshCw size={14} aria-hidden="true" /> Retry
                              </button>
                              {restoreSearchDetail && (
                                <button
                                  type="button"
                                  className="backup-link-btn"
                                  aria-expanded={showRestoreSearchDetails}
                                  onClick={() => setShowRestoreSearchDetails((prev) => !prev)}
                                >
                                  {showRestoreSearchDetails ? 'Hide details' : 'Show details'}
                                </button>
                              )}
                            </div>
                            {showRestoreSearchDetails && restoreSearchDetail && (
                              <div className="backup-details-drawer">
                                <code>{restoreSearchDetail}</code>
                              </div>
                            )}
                          </div>
                        </div>
                      )}

                      {restoreSourceNeedsReload &&
                        restoreSearchState !== 'loading' &&
                        restoreSearchState !== 'unavailable' &&
                        restoreSearchState !== 'error' && (
                          <div className="backup-callout backup-callout-warning" role="status">
                            <AlertTriangle size={16} aria-hidden="true" />
                            <span>Click Load backups to view backups in this folder.</span>
                          </div>
                        )}

                      {isRestoreSourceSynced &&
                        restoreSearchState === 'loaded' &&
                        !hasListedUsableBackups && (
                          <div className="backup-quiet-note" role="status">
                            <AlertTriangle size={15} aria-hidden="true" />
                            <span>
                              No backups found in this location yet. Choose another location above,
                              browse for another backup folder, or rebuild from a photo-copy folder
                              below.
                            </span>
                          </div>
                        )}

                      {isRestoreSourceSynced && restoreRecoveryPoints.length > 0 && (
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
                            const isRecordedVerified = Boolean(
                              verifiedInfo ||
                              (!useCustomRestoreSource &&
                                selectedRestoreDest?.lastVerifiedSnapshotId === rp.snapshotId)
                            )
                            const isRecommended =
                              rp.isComplete &&
                              (isRecordedVerified ||
                                (index === 0 &&
                                  !restoreRecoveryPoints.some(
                                    (other) =>
                                      other.isComplete &&
                                      ((desiredRestoreKey &&
                                        Boolean(
                                          verifiedByKey[`${desiredRestoreKey}::${other.snapshotId}`]
                                        )) ||
                                        (!useCustomRestoreSource &&
                                          selectedRestoreDest?.lastVerifiedSnapshotId ===
                                            other.snapshotId))
                                  )))
                            const lockedEncrypted = isLockedEncryptedSnapshot(rp)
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
                                      if (rp.snapshotId !== selectedRestoreSnapshotId) {
                                        invalidateRestoreKeyCheck({ clearSecret: true })
                                      }
                                      setSelectedRestoreSnapshotId(rp.snapshotId)
                                      setRestoreError(null)
                                      setRestoreErrorDetail(null)
                                    }}
                                  />
                                  <div>
                                    <div className="backup-restore-choice-title">
                                      <strong>
                                        {formatTimestamp(rp.completedAtMs ?? rp.createdAtMs)}
                                      </strong>
                                      {isRecommended && (
                                        <span className="backup-recommended-pill">
                                          {isRecordedVerified
                                            ? 'Recommended · Latest verified'
                                            : 'Recommended · Latest backup'}
                                        </span>
                                      )}
                                      {!rp.isComplete && (
                                        <span className="backup-step-status backup-step-status-neutral">
                                          Incomplete
                                        </span>
                                      )}
                                    </div>
                                    <div className="backup-restore-choice-sub">
                                      {formatSavedCopyCount(rp.vaultCopyCount, {
                                        isLockedEncrypted: lockedEncrypted,
                                        hasVaultName: rp.vaultName !== null
                                      })}
                                      {rp.vaultName ? ` (${rp.vaultName})` : ''}
                                      {rp.totalLogicalBytes !== null
                                        ? ` · Size: ${formatSizeMbGb(rp.totalLogicalBytes)}`
                                        : ''}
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
                      Choosing a backup leaves your current library untouched. Restoring creates a
                      separate library.
                    </span>
                  </div>

                  {/* Quiet fallback link on Step 1 when backups are listed; visible directly when none are found */}
                  {!showFallbackDirectly && (
                    <div className="backup-quiet-fallback-box">
                      <div>
                        <button
                          type="button"
                          className="backup-link-btn"
                          aria-expanded={showCantFindBackup}
                          onClick={() => setShowCantFindBackup((prev) => !prev)}
                        >
                          Can’t find your backup?
                        </button>
                      </div>
                      {showCantFindBackup && (
                        <div
                          className="backup-quiet-note"
                          role="region"
                          aria-label="Other recovery options"
                        >
                          <div className="backup-callout-content">
                            <span>
                              Need a folder not listed above, or only have a folder of photo copies?
                            </span>
                            <div className="backup-action-cluster">
                              <button
                                type="button"
                                className="btn btn-secondary"
                                onClick={() => {
                                  setUseCustomRestoreSource(true)
                                  restoreLoadSeqRef.current += 1
                                  invalidateRestoreKeyCheck({ clearSecret: true })
                                  setRestoreRecoveryPoints([])
                                  setRestoreLoadedRepoDir('')
                                  setSelectedRestoreSnapshotId('')
                                  setRestoreSearchState('idle')
                                }}
                              >
                                <FolderOpen size={14} aria-hidden="true" /> Browse for another
                                backup folder
                              </button>
                            </div>
                          </div>
                        </div>
                      )}
                    </div>
                  )}

                  {showFallbackDirectly && !useCustomRestoreSource && destinations.length > 0 && (
                    <div className="backup-action-cluster">
                      <button
                        type="button"
                        className="btn btn-secondary"
                        onClick={() => {
                          setUseCustomRestoreSource(true)
                          restoreLoadSeqRef.current += 1
                          invalidateRestoreKeyCheck({ clearSecret: true })
                          setRestoreRecoveryPoints([])
                          setRestoreLoadedRepoDir('')
                          setSelectedRestoreSnapshotId('')
                          setRestoreSearchState('idle')
                        }}
                      >
                        <FolderOpen size={14} aria-hidden="true" /> Browse for another backup folder
                      </button>
                    </div>
                  )}
                </div>
              </article>
            )}

            {/* RECOVER STEP 2: Enter & check recovery key (only when encrypted) */}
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
                        explanation="Encrypted backups require the recovery key or phrase created when backing up. Personal Vault checks it against this backup and keeps it out of logs and settings."
                      />
                    </h3>
                    <StepBadge state={step2RestoreBadge} />
                  </div>
                </div>

                <div className="backup-step-body">
                  <p className="backup-step-guidance">
                    A generated key starts with <code>PVK-</code> (for example,{' '}
                    <code>PVK-ABCD-EFGH-JKLM-NPQR-STUV</code>) and may be in a saved{' '}
                    <code>personal-vault-recovery-key.txt</code> file, password manager, or printed
                    sheet. If you set your own custom phrase when backing up (for example,{' '}
                    <code>blue-cedar-morning-train</code>), enter that exact phrase instead. Your
                    current library will not be changed.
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
                          disabled={restoreKeyCheckStatus === 'checking'}
                          onChange={(e) => {
                            setRestoreRecoverySecret(e.target.value)
                            restoreKeyCheckSeqRef.current += 1
                            if (restoreKeyCheckStatus !== 'not_checked') {
                              setRestoreKeyCheckStatus('not_checked')
                              setRestoreKeyCheckTargetKey('')
                            }
                            if (restoreKeyError) setRestoreKeyError(null)
                            if (restoreKeyErrorDetail) setRestoreKeyErrorDetail(null)
                          }}
                          placeholder="PVK-XXXX-… or your custom phrase"
                          style={{ width: '100%' }}
                        />
                        <button
                          type="button"
                          className="btn btn-secondary backup-show-key-btn"
                          aria-label={showRestoreKey ? 'Hide recovery key' : 'Show recovery key'}
                          aria-pressed={showRestoreKey}
                          disabled={restoreKeyCheckStatus === 'checking'}
                          onClick={() => setShowRestoreKey((prev) => !prev)}
                        >
                          {showRestoreKey ? (
                            <EyeOff size={14} aria-hidden="true" />
                          ) : (
                            <Eye size={14} aria-hidden="true" />
                          )}
                          <span>{showRestoreKey ? 'Hide' : 'Show'}</span>
                        </button>
                      </div>
                    </label>
                  </div>

                  {generatedTypoHint && (
                    <div className="backup-quiet-note" role="note">
                      <AlertTriangle size={14} aria-hidden="true" />
                      <span>{generatedTypoHint}</span>
                    </div>
                  )}

                  {restoreKeyCheckStatus === 'checking' && (
                    <div className="backup-quiet-note" role="status">
                      <Loader2 size={14} className="spin-icon" aria-hidden="true" />
                      <span>Checking your key against this backup…</span>
                    </div>
                  )}

                  {isRestoreKeyVerifiedForSelection && (
                    <div className="backup-inline-confirm" role="status">
                      <CheckCircle2 size={15} aria-hidden="true" />
                      <span>Key verified for this backup.</span>
                    </div>
                  )}

                  {restoreKeyError && (
                    <div className="backup-callout backup-callout-error" role="alert">
                      <XCircle size={16} aria-hidden="true" />
                      <div className="backup-callout-content">
                        <span>{restoreKeyError}</span>
                        <div className="backup-action-cluster">
                          <button
                            type="button"
                            className="btn btn-secondary"
                            disabled={
                              !restoreRecoverySecret.trim() || restoreKeyCheckStatus === 'checking'
                            }
                            onClick={() => void handleCheckRestoreKeyAndContinue()}
                          >
                            Try again
                          </button>
                          {restoreKeyErrorDetail && (
                            <button
                              type="button"
                              className="backup-link-btn"
                              aria-expanded={showRestoreKeyDetails}
                              onClick={() => setShowRestoreKeyDetails((prev) => !prev)}
                            >
                              {showRestoreKeyDetails ? 'Hide details' : 'Show details'}
                            </button>
                          )}
                        </div>
                        {showRestoreKeyDetails && restoreKeyErrorDetail && (
                          <div className="backup-details-drawer">
                            <code>{restoreKeyErrorDetail}</code>
                          </div>
                        )}
                      </div>
                    </div>
                  )}

                  <div className="backup-action-cluster">
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={
                        !restoreRecoverySecret.trim() || restoreKeyCheckStatus === 'checking'
                      }
                      onClick={() => void handleCheckRestoreKeyAndContinue()}
                    >
                      {restoreKeyCheckStatus === 'checking' ? (
                        <>
                          <Loader2 size={14} className="spin-icon" aria-hidden="true" /> Checking
                          your key…
                        </>
                      ) : (
                        'Check key and continue'
                      )}
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={() => {
                        restoreKeyCheckSeqRef.current += 1
                        setRestoreKeyCheckStatus('not_checked')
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
                    {restoreRequiresKey && <span className="backup-step-badge">3</span>}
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
                    {(restoreRequiresKey || isRecovering) && (
                      <StepBadge
                        state={
                          isRecovering
                            ? restorePhase === 'checking_key'
                              ? 'checking_key'
                              : 'restoring'
                            : 'ready_to_restore'
                        }
                      />
                    )}
                  </div>
                </div>

                <div className="backup-step-body">
                  {verifiedManifestForSelection &&
                    verifiedManifestForSelection.vaultCopyCount !== null && (
                      <div className="backup-inline-confirm" role="status">
                        <ShieldCheck size={15} aria-hidden="true" />
                        <span>
                          This backup contains {verifiedManifestForSelection.vaultCopyCount}{' '}
                          backed-up{' '}
                          {verifiedManifestForSelection.vaultCopyCount === 1 ? 'file' : 'files'}
                          {verifiedManifestForSelection.vaultName
                            ? ` (${verifiedManifestForSelection.vaultName})`
                            : ''}
                          .
                        </span>
                      </div>
                    )}

                  {!isRecovering && (
                    <div
                      className="backup-quiet-note"
                      role="region"
                      aria-label="Where recovered files will go"
                    >
                      <div className="backup-callout-content">
                        <strong>Where recovered files will go</strong>
                        <span>
                          Your recovered files will be saved in a new folder on this computer.
                        </span>
                        <div className="backup-location-card-meta">
                          <span>Planned location: </span>
                          <code>
                            {useCustomRestorePath && restoreLocationDir.trim()
                              ? restoreLocationDir.trim()
                              : defaultRestoreBaseDir || 'New folder on this computer'}
                          </code>
                        </div>

                        <div className="backup-action-cluster">
                          <button
                            type="button"
                            className="btn btn-secondary"
                            aria-expanded={useCustomRestorePath}
                            disabled={isRecovering}
                            onClick={() => {
                              setUseCustomRestorePath(true)
                              if (typeof window.api?.selectBackupDirectory === 'function') {
                                void handleBrowseFolder('Choose an empty restore folder', (dir) => {
                                  setRestoreLocationDir(dir)
                                  setUseCustomRestorePath(true)
                                })
                              }
                            }}
                          >
                            <FolderOpen size={14} aria-hidden="true" /> Choose a different folder
                          </button>
                          {useCustomRestorePath && (
                            <button
                              type="button"
                              className="backup-link-btn"
                              disabled={isRecovering}
                              onClick={() => {
                                setUseCustomRestorePath(false)
                                setRestoreLocationDir('')
                              }}
                            >
                              Use default folder
                            </button>
                          )}
                        </div>

                        {useCustomRestorePath && (
                          <div className="backup-step-body" style={{ marginTop: '8px' }}>
                            <div className="backup-field-row">
                              <label style={{ flex: 1, minWidth: '240px' }}>
                                Restore Location
                                <input
                                  type="text"
                                  value={restoreLocationDir}
                                  disabled={isRecovering}
                                  onChange={(e) => setRestoreLocationDir(e.target.value)}
                                  placeholder="D:\PersonalVaultRestored"
                                  style={{ width: '100%' }}
                                />
                              </label>
                            </div>
                            {restoreLocationDir.trim() && (
                              <div className="backup-restore-subfolders">
                                <div>
                                  <span>Profile: </span>
                                  <code>{joinChildPath(restoreLocationDir, 'profile')}</code>
                                </div>
                                {getSnapshotVaultState(selectedRestoreChoice) !==
                                  'metadata_only' && (
                                  <div>
                                    <span>Photo copies: </span>
                                    <code>{joinChildPath(restoreLocationDir, 'vault')}</code>
                                  </div>
                                )}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    </div>
                  )}

                  {!isRecovering && (
                    <p className="backup-inline-hint">
                      Your current library stays intact, and the recovered copy opens in a new
                      window.
                    </p>
                  )}

                  {isRecovering && (
                    <div
                      className="backup-stage-strip"
                      data-testid="restore-progress-strip"
                      role="status"
                      aria-live="polite"
                    >
                      <div className="backup-quiet-note">
                        <Loader2 size={15} className="spin-icon" aria-hidden="true" />
                        <strong>
                          {restorePhase === 'checking_key'
                            ? 'Checking your key…'
                            : activeRestoreKey.startsWith('gdrive:')
                              ? 'Downloading and restoring your files…'
                              : 'Restoring your files…'}
                        </strong>
                      </div>
                      <div
                        className="backup-progress-bar-track"
                        role="progressbar"
                        aria-label="Restoring your library"
                      >
                        <div className="backup-progress-bar-indeterminate" />
                      </div>
                      <p className="backup-metric-sub">
                        No action needed. Keep Personal Vault open until recovery finishes. When it
                        finishes, click Open recovered library to open it in a separate window.
                      </p>
                    </div>
                  )}

                  {restoreError && (
                    <div className="backup-callout backup-callout-error" role="alert">
                      <XCircle size={16} aria-hidden="true" />
                      <div className="backup-callout-content">
                        <span>{restoreError}</span>
                        <div className="backup-action-cluster">
                          <button
                            type="button"
                            className="btn btn-secondary"
                            disabled={isBusy || isRecovering}
                            onClick={() => void handleRestoreFiles()}
                          >
                            Retry
                          </button>
                          {restoreErrorDetail && (
                            <button
                              type="button"
                              className="backup-link-btn"
                              aria-expanded={showRestoreAttemptDetails}
                              onClick={() => setShowRestoreAttemptDetails((prev) => !prev)}
                            >
                              {showRestoreAttemptDetails ? 'Hide details' : 'Show details'}
                            </button>
                          )}
                        </div>
                        {showRestoreAttemptDetails && restoreErrorDetail && (
                          <div className="backup-details-drawer">
                            <code>{restoreErrorDetail}</code>
                          </div>
                        )}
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
                        (restoreRequiresKey &&
                          (!restoreRecoverySecret.trim() ||
                            (typeof window.api?.checkBackupRecoveryKey === 'function' &&
                              !isRestoreKeyVerifiedForSelection))) ||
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

            {/* RECOVER STEP 4: Clean result card */}
            {recoverWizardStep === 'recovered' && restoreResult && (
              <article
                className="backup-step-card"
                aria-labelledby="recover-step-4-title"
                data-testid="recover-result-card"
              >
                <div className="backup-step-header">
                  <div className="backup-step-title-group">
                    <CheckCircle2
                      size={20}
                      style={{ color: 'var(--success-text)' }}
                      aria-hidden="true"
                    />
                    <h3
                      id="recover-step-4-title"
                      ref={recoverStep4HeadingRef}
                      className="backup-step-heading-focus"
                      tabIndex={-1}
                    >
                      {formatRecoveredSummaryHeadline(restoreResult)}
                    </h3>
                  </div>
                </div>

                <div className="backup-restore-result-box" role="status">
                  <p className="backup-muted-note">
                    Your current library stays untouched. You can open the recovered copy in its own
                    window or view the recovered files in File Explorer.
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
                      className="btn btn-secondary"
                      disabled={isBusy}
                      onClick={() =>
                        void handleShowRecoveredInExplorer(
                          restoreResult.restoredVaultPath || restoreResult.restoredProfilePath
                        )
                      }
                    >
                      <FolderOpen size={14} aria-hidden="true" /> Show recovered files in File
                      Explorer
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

                  {exploreError && (
                    <div className="backup-callout backup-callout-error" role="alert">
                      <XCircle size={16} aria-hidden="true" />
                      <div className="backup-callout-content">
                        <span>{exploreError}</span>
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
                        {restoreResult.sourceLabel && (
                          <div>
                            <span>Source backup: </span>
                            <code>{restoreResult.sourceLabel}</code>
                          </div>
                        )}
                        {restoreResult.backupDateMs != null && (
                          <div>
                            <span>Backup date: </span>
                            <code>{formatTimestamp(restoreResult.backupDateMs)}</code>
                          </div>
                        )}
                        <div>
                          <span>Files restored: </span>
                          <code>{restoreResult.verifiedFileCount} files restored</code>
                        </div>
                        {restoreResult.restoredVaultPath && (
                          <div>
                            <span>Recovery folder: </span>
                            <code>{restoreResult.restoredVaultPath}</code>
                          </div>
                        )}
                        <div>
                          <span>Restored profile: </span>
                          <code>{restoreResult.restoredProfilePath}</code>
                        </div>
                        <div style={{ marginTop: '8px' }}>
                          <button
                            type="button"
                            className="backup-link-btn"
                            onClick={() => {
                              setRestoreResult(null)
                              setOpenLibraryConfirm(null)
                              setOpenLibraryError(null)
                              setExploreError(null)
                              invalidateRestoreKeyCheck({ clearSecret: true })
                              setShowRestoreDetails(false)
                              setRecoverWizardStep('choose_backup')
                              focusRecoverStepHeading('choose_backup')
                            }}
                          >
                            Recover another backup
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              </article>
            )}

            {/* Compact upcoming steps below the active Recover step (hidden on single fast card and result screen) */}
            {recoverWizardStep !== 'recovered' &&
              !canShowSingleBackupCard &&
              recoverWizardStep !== 'confirm_restore' && (
                <div className="backup-completed-summary" aria-label="Upcoming recovery steps">
                  {recoverWizardStep === 'choose_backup' && restoreRequiresKey && (
                    <div className="backup-upcoming-step-row">
                      <div className="backup-summary-chip-main">
                        <span>
                          <strong>2. Enter your recovery key</strong>{' '}
                          <HelpPill
                            term="Recovery key"
                            explanation="Locked backups require the recovery key or phrase created when backing up. Personal Vault checks it once and keeps it out of logs and settings."
                          />
                        </span>
                      </div>
                    </div>
                  )}

                  {(recoverWizardStep === 'choose_backup' || recoverWizardStep === 'enter_key') && (
                    <div className="backup-upcoming-step-row">
                      <div className="backup-summary-chip-main">
                        <span>
                          <strong>Restore &amp; open recovered library</strong>{' '}
                          <HelpPill
                            term="Open recovered library"
                            explanation="Launches a separate Personal Vault window showing your recovered photos and library without changing or replacing your active library."
                          />
                        </span>
                      </div>
                    </div>
                  )}
                </div>
              )}

            {/* Previously recovered libraries visible on Recover landing screen */}
            {recoverWizardStep === 'choose_backup' &&
              !isRecovering &&
              recoveredLibraries.length > 0 && (
                <article
                  className="backup-card"
                  aria-label="Previously recovered libraries"
                  data-testid="previously-recovered-libraries"
                >
                  <div className="backup-card-header">
                    <div>
                      <h3>Previously recovered libraries</h3>
                      <p className="backup-card-subtitle">
                        Open a library you recovered earlier or inspect its files in File Explorer.
                      </p>
                    </div>
                  </div>
                  <div className="backup-location-cards">
                    {recoveredLibraries.map((entry) => (
                      <div key={entry.restoredProfilePath} className="backup-location-card">
                        <div className="backup-location-card-main">
                          <div className="backup-location-card-title-row">
                            <CheckCircle2
                              size={15}
                              style={{ color: 'var(--success-text)' }}
                              aria-hidden="true"
                            />
                            <strong>{entry.recoveredLibraryLabel}</strong>
                          </div>
                          <div className="backup-location-card-meta">
                            <span>
                              {entry.verifiedFileCount}{' '}
                              {entry.verifiedFileCount === 1 ? 'file' : 'files'}
                            </span>
                            {entry.sourceLabel && <span> · From {entry.sourceLabel}</span>}
                            <span> · Recovered {formatTimestamp(entry.restoredAtMs)}</span>
                          </div>
                          <div className="backup-action-cluster" style={{ marginTop: '6px' }}>
                            <button
                              type="button"
                              className="btn btn-secondary"
                              disabled={isBusy}
                              onClick={() =>
                                void handleOpenRecoveredLibraryAt(entry.restoredProfilePath)
                              }
                            >
                              <ExternalLink size={14} aria-hidden="true" /> Open recovered library
                            </button>
                            <button
                              type="button"
                              className="btn btn-secondary"
                              disabled={isBusy}
                              onClick={() =>
                                void handleShowRecoveredInExplorer(
                                  entry.restoredVaultPath || entry.restoredProfilePath
                                )
                              }
                            >
                              <FolderOpen size={14} aria-hidden="true" /> Show in File Explorer
                            </button>
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                </article>
              )}

            {/* Rebuild from a photo-copy folder (Step 1 only: directly visible on empty search, behind Can't find your backup? when backups exist; hidden on Steps 2-4) */}
            {shouldShowRebuildSection && (
              <article className="backup-card" data-testid="recover-from-vault-section">
                <div className="backup-card-header">
                  <div>
                    <h3>Rebuild from a photo-copy folder</h3>
                    <p className="backup-card-subtitle">
                      Use this only if you do not have a saved backup, and instead have a standard
                      Personal Vault photo-copy folder.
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
                        <strong>Scope note:</strong> Rebuilding from an existing folder restores
                        saved copies and file facts only. Ratings, tags, and collections require a
                        full backup above.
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
            )}
          </div>
        )}
      </section>
    </div>
  )
}
