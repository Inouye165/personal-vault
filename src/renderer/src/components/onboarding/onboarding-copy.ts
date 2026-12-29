/**
 * Plain-language helpers for onboarding recovery, skipped files, and error messages.
 */

export const ONBOARDING_SKIP_REASON_LABELS: Readonly<Record<string, string>> = {
  unsupported_extension: 'Unsupported file types',
  hidden_or_system_entry: 'Hidden or system files',
  software_clutter_file: 'Software or build files',
  software_clutter_directory: 'Software or build folders',
  excluded_directory: 'Excluded folders',
  symbolic_link_or_junction: 'Shortcuts or links',
  non_regular_entry: 'Non-regular entries',
  outside_approved_root: 'Outside selected folders',
  test_environment_excluded: 'Isolated TEST MODE folder'
}

export function formatOnboardingSkipReason(reason: string): string {
  return ONBOARDING_SKIP_REASON_LABELS[reason] ?? reason.replace(/_/g, ' ')
}

export function formatPlainScanError(raw: string | null | undefined, fallback: string): string {
  const trimmed = (raw ?? '').trim()
  if (!trimmed) return fallback

  if (/\b(EACCES|EPERM)\b|permission denied|access denied/i.test(trimmed)) {
    return "Personal Vault didn't have permission to read that folder. Choose another folder or check your folder permissions."
  }
  if (/\b(ENOENT|ENOTDIR)\b|no such file|does not exist|not found/i.test(trimmed)) {
    return "That folder couldn't be found. Reconnect the drive or choose another folder."
  }
  if (/\bENOSPC\b|no space left/i.test(trimmed)) {
    return 'Your drive is full. Free up space and try again.'
  }
  if (/\bEROFS\b|read-only file system/i.test(trimmed)) {
    return 'That folder is on a read-only drive that could not be accessed right now.'
  }
  if (/\b(EIO|EBUSY)\b/i.test(trimmed)) {
    return "Personal Vault couldn't read from that drive right now. Check the connection and try again."
  }

  const cleaned = trimmed
    .replace(/\s*\([A-Z][A-Z0-9_]{2,}\)/g, '')
    .replace(/\s*\[[A-Z][A-Z0-9_]{2,}\]/g, '')
    .trim()

  return cleaned || fallback
}

export function hasTechnicalCode(raw: string | null | undefined): boolean {
  if (!raw) return false
  return /\([A-Z][A-Z0-9_]{2,}\)|\[[A-Z][A-Z0-9_]{2,}\]|\b(?:EACCES|EPERM|ENOENT|ENOSPC|EROFS|EIO|ENOTDIR|EBUSY|ETIMEDOUT|ECONNREFUSED|ECONNRESET)\b/.test(
    raw
  )
}
