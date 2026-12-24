import type {
  BackupDestinationRecordDto,
  BackupDestinationStatusDto,
  BackupFreshnessStatusDto,
  BackupGoogleDriveAuthStatusDto,
  BackupJobRecordDto,
  BackupJobStatusDto,
  BackupRecoveryPointSummary,
  BackupSummaryDto
} from '../../../../shared/validation/backup-ipc-schemas'
import { formatCount, joinReadableList } from '../../utils/feature-status'

export { formatCount, joinReadableList }

const KEY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'

export function generateReadableRecoveryKey(): string {
  const randomBytes = new Uint8Array(20)
  if (typeof globalThis.crypto !== 'undefined' && globalThis.crypto.getRandomValues) {
    globalThis.crypto.getRandomValues(randomBytes)
  } else {
    for (let i = 0; i < randomBytes.length; i++) {
      randomBytes[i] = Math.floor(Math.random() * 256)
    }
  }
  const chars: string[] = []
  for (let i = 0; i < randomBytes.length; i++) {
    chars.push(KEY_ALPHABET[randomBytes[i]! % KEY_ALPHABET.length]!)
  }
  return `PVK-${chars.slice(0, 4).join('')}-${chars.slice(4, 8).join('')}-${chars.slice(8, 12).join('')}-${chars.slice(12, 16).join('')}-${chars.slice(16, 20).join('')}`
}

export function getGeneratedKeyTypoHint(rawKey: string): string | null {
  const trimmed = rawKey.trim()
  if (!trimmed.toUpperCase().startsWith('PVK-')) return null
  const body = trimmed.slice(4).replace(/-/g, '')
  if (/[01IO]/i.test(body)) {
    return 'Tip: Generated recovery keys never use the letters I or O, or the numbers 0 or 1.'
  }
  return null
}

export function formatStorageSize(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) {
    return 'Unknown'
  }
  if (bytes === 0) return '0 MB'
  const kb = bytes / 1024
  if (kb < 1024) return `${Math.max(0.1, kb).toFixed(kb < 10 ? 1 : 0)} KB`
  const mb = kb / 1024
  if (mb < 1024) return `${mb < 10 ? mb.toFixed(1) : Math.round(mb).toLocaleString()} MB`
  const gb = mb / 1024
  if (gb < 1024) return `${gb < 10 ? gb.toFixed(2) : gb.toFixed(1)} GB`
  const tb = gb / 1024
  return `${tb.toFixed(2)} TB`
}

export function formatTimestamp(ms: number | null | undefined): string {
  if (!ms || !Number.isFinite(ms) || ms <= 0) return 'Not yet'
  return new Date(ms).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit'
  })
}

export function formatShortDate(ms: number | null | undefined): string {
  if (!ms || !Number.isFinite(ms) || ms <= 0) return 'Not yet'
  return new Date(ms).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric'
  })
}

export function formatMediaBreakdown(photos: number, videos: number, documents: number): string {
  const parts: string[] = []
  if (photos > 0) parts.push(formatCount(photos, 'photo'))
  if (videos > 0) parts.push(formatCount(videos, 'video'))
  if (documents > 0) parts.push(formatCount(documents, 'document'))
  return parts.length > 0 ? joinReadableList(parts) : '0 files'
}

export function formatEta(remainingSeconds: number | null | undefined): string | null {
  if (
    remainingSeconds === null ||
    remainingSeconds === undefined ||
    !Number.isFinite(remainingSeconds) ||
    remainingSeconds <= 0
  ) {
    return null
  }
  if (remainingSeconds < 45) return 'Less than a minute left'
  const minutes = Math.round(remainingSeconds / 60)
  if (minutes === 1) return 'About 1 minute left'
  if (minutes < 60) return `About ${minutes} minutes left`
  const hours = Math.floor(minutes / 60)
  const remMins = minutes % 60
  if (remMins < 5) return `About ${hours} ${hours === 1 ? 'hour' : 'hours'} left`
  return `About ${hours} ${hours === 1 ? 'hour' : 'hours'} ${remMins} min left`
}

export interface FormattedBackupError {
  readonly message: string
  readonly technicalDetail: string | null
  readonly retryable: boolean
}

/**
 * Removes any accidental occurrence of a recovery secret from user-facing messages
 * or diagnostics so sensitive keys are never echoed into UI errors or logs.
 */
export function redactSecretFromText(text: string, secret?: string | null): string {
  if (!text) return text
  const trimmed = secret?.trim()
  if (!trimmed || trimmed.length < 4) return text
  const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return text.replace(new RegExp(escaped, 'gi'), '[redacted recovery key]')
}

export function stripRawIpcPrefix(raw: string): string {
  let msg = raw.trim()
  for (let i = 0; i < 3; i++) {
    const next = msg
      .replace(/^Error invoking remote method '[^']+':\s*/i, '')
      .replace(/^(?:BackupSnapshotError|BackupRestoreError|BackupContainmentError|Error):\s*/i, '')
      .trim()
    if (next === msg) break
    msg = next
  }
  return msg
}

export function formatBackupError(rawErr: unknown): FormattedBackupError {
  const raw = rawErr instanceof Error ? rawErr.message : String(rawErr ?? '')
  const cleaned = stripRawIpcPrefix(raw)
  const lower = cleaned.toLowerCase()

  if (lower.includes('test mode blocks real google drive')) {
    return {
      message:
        'Real Google Drive accounts are disabled in TEST MODE so your personal cloud storage is never touched. Use Simulated Google Drive or a local backup folder inside the test sandbox.',
      technicalDetail: raw !== cleaned ? raw : null,
      retryable: false
    }
  }
  if (lower.includes('outside') && lower.includes('test mode')) {
    return {
      message:
        'That location is outside your isolated TEST MODE folder. Choose a folder inside the test sandbox.',
      technicalDetail: raw !== cleaned ? raw : null,
      retryable: false
    }
  }
  if (
    lower.includes('wrong_recovery_secret') ||
    lower.includes('incorrect recovery') ||
    lower.includes('does not decrypt') ||
    lower.includes('doesn’t match') ||
    lower.includes("doesn't match")
  ) {
    return {
      message:
        "That recovery key doesn't match this backup. Check for typos and try again. Your current library is unchanged.",
      technicalDetail: raw,
      retryable: false
    }
  }
  if (lower.includes('recovery_secret_required') || lower.includes('recovery key is required')) {
    return {
      message: 'Enter your recovery key to unlock this backup.',
      technicalDetail: raw !== cleaned ? raw : null,
      retryable: false
    }
  }
  if (lower.includes('encryption mismatch') || lower.includes('encryptionmode')) {
    return {
      message:
        'This folder already holds a backup with a different protection setting. Choose the matching setting or pick a new empty folder.',
      technicalDetail: raw,
      retryable: false
    }
  }
  if (lower.includes('repository_mismatch') || lower.includes('different personal vault library')) {
    return {
      message:
        'This folder holds backups from a different Personal Vault library. Reconnect your original drive or choose another folder.',
      technicalDetail: raw,
      retryable: false
    }
  }
  if (lower.includes('different usb drive')) {
    return {
      message: cleaned,
      technicalDetail: raw !== cleaned ? raw : null,
      retryable: false
    }
  }
  if (
    lower.includes('enospc') ||
    lower.includes('disk full') ||
    lower.includes('not enough free space')
  ) {
    return {
      message:
        'There is not enough free space at this destination. Free up space or choose a larger drive.',
      technicalDetail: raw,
      retryable: false
    }
  }
  if (lower.includes('rate_limit') || lower.includes('rate limit') || lower.includes('429')) {
    return {
      message:
        'Google Drive is temporarily limiting requests. Your progress is saved — wait a moment before continuing.',
      technicalDetail: raw,
      retryable: true
    }
  }
  if (
    lower.includes('expired') ||
    lower.includes('401') ||
    lower.includes('reconnect') ||
    lower.includes('not connected')
  ) {
    return {
      message:
        'Your Google Drive connection needs to be renewed. Reconnect to continue your backup.',
      technicalDetail: raw !== cleaned ? raw : null,
      retryable: false
    }
  }
  if (
    lower.includes('overlaps') ||
    lower.includes('containment') ||
    lower.includes('symlink') ||
    lower.includes('junction')
  ) {
    return {
      message:
        'Choose a separate folder outside your scanned photos, vault, and app profile folders.',
      technicalDetail: raw,
      retryable: false
    }
  }
  if (
    lower.includes('enoent') ||
    lower.includes('not found') ||
    lower.includes('unavailable') ||
    lower.includes('device is not ready')
  ) {
    return {
      message:
        'That backup location cannot be reached right now. Check that the drive is plugged in or the folder still exists.',
      technicalDetail: raw,
      retryable: true
    }
  }
  if (lower.includes('incomplete') || lower.includes('damaged') || lower.includes('corrupt')) {
    return {
      message:
        'This backup appears incomplete or damaged. Try selecting an earlier recovery point if one is available.',
      technicalDetail: raw,
      retryable: false
    }
  }
  if (
    lower.includes('eacces') ||
    lower.includes('eperm') ||
    lower.includes('permission denied') ||
    lower.includes('read-only')
  ) {
    return {
      message:
        'Personal Vault does not have permission to write to this folder. Choose a folder you can save files into.',
      technicalDetail: raw,
      retryable: false
    }
  }

  return {
    message: cleaned || 'Something went wrong while working with your backup.',
    technicalDetail: raw && raw !== cleaned ? raw : null,
    retryable: !/disabled|blocked|invalid|mismatch|corrupt/i.test(raw)
  }
}

export function isSimulatedDriveDestination(
  dest: Pick<BackupDestinationRecordDto, 'kind' | 'targetPath'> | null | undefined,
  googleDriveAuth: BackupGoogleDriveAuthStatusDto | null
): boolean {
  if (!dest || dest.kind !== 'google_drive') return false
  return Boolean(googleDriveAuth?.isSimulated || dest.targetPath?.startsWith('pv-sim-drive-'))
}

export function getDestinationFriendlyLabel(
  dest: BackupDestinationRecordDto,
  status: BackupDestinationStatusDto | undefined,
  isSimulatedDrive: boolean
): string {
  if (dest.kind === 'google_drive') {
    const folder = status?.folderName || dest.name || 'Personal Vault Backup'
    return isSimulatedDrive ? `Google Drive (Simulated) · ${folder}` : `Google Drive · ${folder}`
  }
  if (status?.displayLabel) return status.displayLabel
  return dest.name || dest.targetPath || 'Backup folder'
}

export function getFreshnessMeta(freshness: BackupFreshnessStatusDto): {
  readonly label: string
  readonly tone: 'success' | 'warning' | 'neutral' | 'danger'
} {
  switch (freshness) {
    case 'up_to_date':
      return { label: 'Up to date', tone: 'success' }
    case 'changes_to_back_up':
      return { label: 'New changes waiting', tone: 'warning' }
    case 'never_backed_up':
      return { label: 'Not backed up yet', tone: 'neutral' }
    case 'disconnected':
      return { label: 'Not connected', tone: 'warning' }
    default:
      return { label: 'Verification needed', tone: 'neutral' }
  }
}

export function getOverviewStatusSummary(params: {
  readonly activeJob: BackupJobRecordDto | null
  readonly latestJob: BackupJobRecordDto | null
  readonly selectedDest: BackupDestinationRecordDto | null
  readonly selectedStatus: BackupDestinationStatusDto | undefined
  readonly googleDriveAuth: BackupGoogleDriveAuthStatusDto | null
  readonly summary: BackupSummaryDto | null
  readonly isSimulatedDrive: boolean
}): {
  readonly tone: 'success' | 'warning' | 'danger' | 'neutral'
  readonly headline: string
  readonly detail: string
} {
  const {
    activeJob,
    latestJob,
    selectedDest,
    selectedStatus,
    googleDriveAuth,
    summary,
    isSimulatedDrive
  } = params

  if (activeJob && (activeJob.status === 'running' || activeJob.status === 'capturing')) {
    return {
      tone: 'neutral',
      headline: activeJob.status === 'capturing' ? 'Preparing your backup…' : 'Backup in progress…',
      detail: 'You can keep browsing your photos and documents while this runs.'
    }
  }

  if (!selectedDest) {
    return {
      tone: 'neutral',
      headline: 'Set up a backup',
      detail: 'Keep an extra verified copy of your photos, videos, documents, and organization.'
    }
  }

  if (
    selectedDest.kind === 'google_drive' &&
    googleDriveAuth &&
    googleDriveAuth.status !== 'connected'
  ) {
    return {
      tone: 'warning',
      headline:
        googleDriveAuth.status === 'expired'
          ? 'Reconnect Google Drive to resume your backup.'
          : isSimulatedDrive
            ? 'Connect Simulated Google Drive to continue.'
            : 'Connect Google Drive to continue.',
      detail:
        googleDriveAuth.status === 'expired'
          ? 'Your sign-in expired. Reconnect your account — your previous backups are safe.'
          : 'Sign in to access your encrypted backup folder.'
    }
  }

  if (selectedStatus && selectedStatus.deviceMismatchReason) {
    return {
      tone: 'danger',
      headline: 'Your last backup needs attention.',
      detail: selectedStatus.deviceMismatchReason
    }
  }

  if (selectedStatus && selectedDest.kind !== 'google_drive' && !selectedStatus.isConnected) {
    const isUsb = selectedStatus.locationType === 'usb_drive'
    return {
      tone: 'warning',
      headline: isUsb
        ? 'Connect your USB drive to continue.'
        : 'Connect your backup folder to continue.',
      detail: `Personal Vault cannot reach ${selectedStatus.displayLabel} right now.`
    }
  }

  if (
    latestJob &&
    (latestJob.status === 'failed' ||
      latestJob.status === 'interrupted' ||
      latestJob.status === 'paused' ||
      latestJob.status === 'queued_destination_unavailable')
  ) {
    if (latestJob.status === 'paused') {
      return {
        tone: 'warning',
        headline: 'Your backup is paused.',
        detail:
          latestJob.pauseReason === 'destination_unavailable'
            ? 'Reconnect your backup location to finish where you left off.'
            : 'Resume when you are ready to finish protecting your library.'
      }
    }
    return {
      tone: 'danger',
      headline: 'Your last backup needs attention.',
      detail: latestJob.errorMessage
        ? formatBackupError(latestJob.errorMessage).message
        : 'Open backup details or try running the backup again.'
    }
  }

  if (summary && summary.catalogedFileCount > 0 && summary.vaultFileCount === 0) {
    return {
      tone: 'warning',
      headline: 'No photos or documents are copied into this backup yet.',
      detail:
        'Only your library details and tags are currently included. Add your files to Personal Vault storage to protect the actual files.'
    }
  }

  const waitingCount = summary
    ? (summary.unimportedPhotoCount ?? 0) +
      (summary.unimportedVideoCount ?? 0) +
      (summary.unimportedDocumentCount ?? 0)
    : 0

  const effectiveVerifiedAtMs = selectedDest.lastVerifiedAtMs ?? null

  if (selectedStatus?.freshnessStatus === 'up_to_date' && waitingCount === 0) {
    if (effectiveVerifiedAtMs) {
      return {
        tone: 'success',
        headline: "You're all set — your backup is up to date and verified.",
        detail: `Last verified ${formatTimestamp(effectiveVerifiedAtMs)}.`
      }
    }
    return {
      tone: 'neutral',
      headline: 'Your backup is saved, not yet verified.',
      detail: 'Select Verify backup to check every saved file against its recorded fingerprint.'
    }
  }

  if (waitingCount > 0) {
    const photosOnly =
      (summary?.unimportedPhotoCount ?? 0) > 0 &&
      (summary?.unimportedVideoCount ?? 0) === 0 &&
      (summary?.unimportedDocumentCount ?? 0) === 0
    return {
      tone: 'warning',
      headline: photosOnly
        ? `${formatCount(summary!.unimportedPhotoCount!, 'new photo')} ${summary!.unimportedPhotoCount === 1 ? 'is' : 'are'} waiting to be backed up.`
        : `${formatCount(waitingCount, 'new file')} ${waitingCount === 1 ? 'is' : 'are'} waiting to be backed up.`,
      detail: 'Copy these files into Personal Vault and run a backup to include them.'
    }
  }

  if (selectedStatus?.freshnessStatus === 'changes_to_back_up') {
    return {
      tone: 'warning',
      headline: 'New changes are waiting to be backed up.',
      detail: 'Run a backup to save your latest library updates and verify them.'
    }
  }

  if (latestJob?.status === 'completed') {
    return {
      tone: 'neutral',
      headline: 'Your backup is saved, not yet verified.',
      detail: 'Select Verify backup to check every saved file against its recorded fingerprint.'
    }
  }

  if (!selectedDest.lastVerifiedAtMs) {
    return {
      tone: 'neutral',
      headline: 'Your backup destination is ready for its first backup.',
      detail: 'Start your first backup to save and verify a protected copy of your library.'
    }
  }

  return {
    tone: 'neutral',
    headline: 'Ready to verify your backup.',
    detail: `Last verified ${formatTimestamp(selectedDest.lastVerifiedAtMs)}.`
  }
}

export function getJobStatusLabel(status: BackupJobStatusDto): string {
  switch (status) {
    case 'completed':
      return 'Complete'
    case 'running':
      return 'Backing up'
    case 'capturing':
      return 'Preparing'
    case 'paused':
      return 'Paused'
    case 'queued_destination_unavailable':
      return 'Waiting for location'
    case 'interrupted':
      return 'Interrupted'
    case 'cancelled':
      return 'Stopped'
    case 'failed':
      return 'Needs attention'
    case 'abandoned':
      return 'Replaced'
  }
}

export function getJobStatusPillClass(status: BackupJobStatusDto): string {
  if (status === 'completed') return 'backup-status-pill-success'
  if (status === 'failed' || status === 'interrupted') return 'backup-status-pill-error'
  if (status === 'paused' || status === 'queued_destination_unavailable') {
    return 'backup-status-pill-warn'
  }
  return ''
}

export function getRecoveryPointHeadline(rp: BackupRecoveryPointSummary): string {
  const dateLabel = formatTimestamp(rp.completedAtMs ?? rp.createdAtMs)
  if (!rp.isComplete) return `${dateLabel} (Incomplete)`
  return dateLabel
}

export function getSnapshotCountLabel(rp: BackupRecoveryPointSummary): string {
  if (rp.vaultCopyCount === null || rp.vaultCopyCount === undefined) {
    return 'Encrypted backup (unlock to see file count)'
  }
  if (rp.vaultCopyCount === 0) return 'Catalog info only'
  return formatCount(rp.vaultCopyCount, 'file')
}

export function joinChildPath(parentDir: string, childName: string): string {
  const sep = parentDir.includes('\\') || /^[A-Za-z]:/.test(parentDir) ? '\\' : '/'
  const trimmed = parentDir.replace(/[\\/]+$/, '')
  return `${trimmed}${sep}${childName}`
}
