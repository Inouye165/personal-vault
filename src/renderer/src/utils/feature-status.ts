/**
 * Unified 8-state feature readiness model, plain-language error classifier,
 * and shared singular/plural count formatter for Personal Vault.
 */

export type FeatureId = 'photoSearch' | 'peoplePets' | 'documentSearch' | 'scannedOcr'

export type FeatureStatusKind =
  | 'not_enabled'
  | 'ready_to_enable'
  | 'downloading'
  | 'preparing'
  | 'available'
  | 'temporarily_unavailable'
  | 'failed_action_required'
  | 'completed_with_skipped'

export type FeatureErrorCategory =
  | 'network'
  | 'containment'
  | 'integrity'
  | 'missing_model'
  | 'permission'
  | 'generic'

export interface ClassifiedFeatureError {
  readonly kind: FeatureErrorCategory
  readonly userMessage: string
  readonly technicalDetail: string
  readonly isTransient: boolean
}

export interface FeatureReadinessItem {
  readonly id: FeatureId
  readonly label: string
  readonly shortLabel: string
  readonly status: FeatureStatusKind
  readonly enabled: boolean
  readonly modelInstalled: boolean
  readonly requiredBytes: number
  readonly downloadedBytes: number
  readonly progressLabel: string | null
  readonly progressValue: number | null
  readonly progressMax: number | null
  readonly skippedCount: number
  readonly error: ClassifiedFeatureError | null
}

export function formatCount(count: number, singular: string, plural?: string): string {
  const safe = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0
  const unit = safe === 1 ? singular : (plural ?? `${singular}s`)
  return `${safe.toLocaleString()} ${unit}`
}

export function joinReadableList(parts: readonly string[]): string {
  const clean = parts.filter((p) => p.trim().length > 0)
  if (clean.length === 0) return ''
  if (clean.length === 1) return clean[0]!
  if (clean.length === 2) return `${clean[0]} and ${clean[1]}`
  return `${clean.slice(0, -1).join(', ')} and ${clean[clean.length - 1]}`
}

export function formatApproxSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return 'Ready on this computer'
  const mb = bytes / (1024 * 1024)
  if (mb < 1) return 'less than 1 MB'
  if (mb >= 1024) return `about ${(mb / 1024).toFixed(1)} GB`
  return `about ${Math.round(mb)} MB`
}

export function formatBytesTransfer(downloaded: number, total: number): string {
  const dlMb = Math.max(0, downloaded) / (1024 * 1024)
  const totalMb = Math.max(0, total) / (1024 * 1024)
  if (totalMb >= 1024) {
    return `${(dlMb / 1024).toFixed(2)} GB of ${(totalMb / 1024).toFixed(1)} GB`
  }
  return `${dlMb.toFixed(0)} MB of ${Math.max(1, Math.round(totalMb))} MB`
}

const NETWORK_ERROR_PATTERN =
  /enotfound|econnrefused|econnreset|etimedout|ehostunreach|enetunreach|network|offline|socket hang up|getaddrinfo|fetch failed|http\s*5\d\d|http\s*429/i

const CONTAINMENT_ERROR_PATTERN =
  /containment|overlaps with|test mode blocked|symlink|junction|reparse point|outside test root/i

const INTEGRITY_ERROR_PATTERN =
  /sha-?256|digest mismatch|checksum|integrity|byte size mismatch|incomplete model|corrupt/i

const MISSING_MODEL_PATTERN =
  /model directory does not exist|missing required|not installed|model_missing|doc_model_missing|not provisioned/i

const PERMISSION_ERROR_PATTERN = /eacces|eperm|permission denied|read-only|access denied/i

export function classifyFeatureError(rawError: string | null | undefined): ClassifiedFeatureError {
  const technicalDetail = (rawError ?? '').trim() || 'No additional diagnostic details available.'

  if (CONTAINMENT_ERROR_PATTERN.test(technicalDetail)) {
    return {
      kind: 'containment',
      userMessage:
        "This feature can't store its search files inside one of your selected folders. Your photos and documents are safe — choose your photo folder directly instead of the main Personal Vault folder.",
      technicalDetail,
      isTransient: false
    }
  }

  if (INTEGRITY_ERROR_PATTERN.test(technicalDetail)) {
    return {
      kind: 'integrity',
      userMessage:
        "The downloaded search files didn't pass verification and were safely ignored. Your photos and documents are unaffected. Try again to replace them.",
      technicalDetail,
      isTransient: false
    }
  }

  if (MISSING_MODEL_PATTERN.test(technicalDetail)) {
    return {
      kind: 'missing_model',
      userMessage:
        "This optional feature isn't set up on this computer yet. Your photos and documents remain ready to browse.",
      technicalDetail,
      isTransient: false
    }
  }

  if (NETWORK_ERROR_PATTERN.test(technicalDetail)) {
    return {
      kind: 'network',
      userMessage:
        "We couldn't reach the download server. Check your internet connection and try again when you're online. Your photos and documents stay safe and browsable.",
      technicalDetail,
      isTransient: true
    }
  }

  if (PERMISSION_ERROR_PATTERN.test(technicalDetail)) {
    return {
      kind: 'permission',
      userMessage:
        "Personal Vault couldn't access a file needed for this feature. Your photos and documents are unaffected.",
      technicalDetail,
      isTransient: false
    }
  }

  return {
    kind: 'generic',
    userMessage:
      "This optional feature isn't available right now. Your photos and documents remain safe and ready to browse.",
    technicalDetail,
    isTransient: false
  }
}

export function statusKindLabel(status: FeatureStatusKind): string {
  switch (status) {
    case 'not_enabled':
      return 'Off'
    case 'ready_to_enable':
      return 'Ready to turn on'
    case 'downloading':
      return 'Downloading'
    case 'preparing':
      return 'Setting up'
    case 'available':
      return 'Ready'
    case 'temporarily_unavailable':
      return 'Temporarily unavailable'
    case 'failed_action_required':
      return 'Needs attention'
    case 'completed_with_skipped':
      return 'Ready (some skipped)'
  }
}
