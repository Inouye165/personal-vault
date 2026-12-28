/**
 * Shared consumer-friendly status categories and plain-language error formatting
 * for background preparation workflows (Photo search, Dates & locations,
 * People & Pets, Documents).
 *
 * Technical terms (model IDs, embedding dimensions, parser recipes, libpng/Vips errors)
 * belong strictly inside expandable "Advanced technical details" sections.
 */

export type ConsumerJobPhase =
  'complete' | 'processing' | 'paused' | 'completed_with_exceptions' | 'failed' | 'needs_setup'

export function describeProcessingFileError(
  errorCode: string | null | undefined,
  errorMessage: string | null | undefined
): string {
  const code = (errorCode ?? '').toUpperCase()
  const msg = (errorMessage ?? '').toLowerCase()

  if (msg.includes('photoshop') || msg.includes('8bps')) {
    return 'Photoshop document (not a standard photo format).'
  }
  if (msg.includes('xml')) {
    return 'Text/XML file saved with a photo file extension.'
  }
  if (msg.includes('too small')) {
    return errorMessage ?? 'This image is too small to analyze.'
  }
  if (code === 'UNSUPPORTED_DIMENSIONS') {
    return 'This image is too small to recognize faces or pets.'
  }
  if (code === 'UNSUPPORTED_FORMAT' || code === 'UNSUPPORTED_FILE_CONTENT') {
    if (msg.includes('raw')) {
      return 'Camera RAW file format is not supported for this step.'
    }
    if (msg.includes('svg')) {
      return 'Vector graphic (SVG) is not supported for this step.'
    }
    if (msg.includes('bmp')) {
      return 'Bitmap (BMP) format is not supported for this step.'
    }
    return 'This file format is not supported.'
  }
  if (code === 'UNSUPPORTED_RAW_CONTAINER') {
    return 'Camera RAW file format is not supported for this step.'
  }
  if (code === 'UNSUPPORTED_BMP_CONTAINER') {
    return 'Bitmap (BMP) format is not supported for this step.'
  }
  if (code === 'OVERSIZED_SOURCE') {
    return 'This file is larger than the maximum supported photo size.'
  }
  if (code === 'OVERSIZED_DIMENSIONS' || code === 'IMAGE_TOO_LARGE') {
    return 'This image’s pixel dimensions exceed the processing limit.'
  }
  if (
    code === 'CORRUPT_IMAGE' ||
    code === 'CORRUPT_IMAGE_HEADER' ||
    code === 'CORRUPT_OR_UNRECOGNIZED_HEADER' ||
    msg.includes('heic') ||
    msg.includes('bad seek')
  ) {
    return 'This file appears damaged or incomplete and could not be opened.'
  }
  if (msg.includes('premature end') || msg.includes('bad huffman') || msg.includes('marker 0xd9')) {
    return 'This JPEG image appears damaged or cut off.'
  }
  if (msg.includes('libpng') || msg.includes('truncated png') || msg.includes('idat')) {
    return 'This PNG image appears incomplete or damaged.'
  }
  if (code === 'DECODE_FAILED' || code === 'DECODE_ERROR') {
    return 'This image could not be opened. It may be damaged or use an unusual encoding.'
  }
  if (code === 'ACCESS_DENIED' || code === 'READ_FAILED' || code === 'SOURCE_MODIFIED') {
    return 'The original file could not be read right now (it may be moved or offline).'
  }
  if (code === 'MALFORMED_METADATA' || (msg.includes('exif') && msg.includes('corrupt'))) {
    return 'The file’s embedded camera information appears damaged.'
  }
  if (code === 'OVERSIZED_METADATA') {
    return 'The file’s embedded information is too large to read safely.'
  }
  if (code === 'PASSWORD_PROTECTED') {
    return 'This document is password-protected.'
  }
  return 'This file could not be processed.'
}

export function consumerPhaseLabel(phase: ConsumerJobPhase): string {
  switch (phase) {
    case 'complete':
      return 'Ready'
    case 'processing':
      return 'Preparing…'
    case 'paused':
      return 'Paused'
    case 'completed_with_exceptions':
      return 'Finished with exceptions'
    case 'failed':
      return 'Needs attention'
    case 'needs_setup':
      return 'Not set up yet'
  }
}

export function consumerPhaseClass(phase: ConsumerJobPhase): string {
  switch (phase) {
    case 'complete':
      return 'pv-phase-pill pv-phase-complete'
    case 'processing':
      return 'pv-phase-pill pv-phase-processing'
    case 'paused':
      return 'pv-phase-pill pv-phase-paused'
    case 'completed_with_exceptions':
      return 'pv-phase-pill pv-phase-exceptions'
    case 'failed':
      return 'pv-phase-pill pv-phase-failed'
    case 'needs_setup':
      return 'pv-phase-pill pv-phase-idle'
  }
}

export interface SearchErrorMessageResult {
  readonly userMessage: string
  readonly diagnosticDetail: string
}

/**
 * Strips stack frames, local filesystem paths, and secret/token assignments
 * so diagnostic strings stay safe to show inside an expandable Details panel.
 */
export function sanitizeDiagnosticDetail(raw: string): string {
  if (!raw) return ''
  // Drop stack trace lines
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !/^at\s+/.test(l))
  let cleaned = lines[0] ?? ''
  // Strip Electron IPC remote-method wrapper prefix
  cleaned = cleaned.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i, '')
  // Strip Bearer tokens and common key/token/password assignments
  cleaned = cleaned.replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, 'Bearer [redacted]')
  cleaned = cleaned.replace(
    /\b(token|api[_-]?key|secret|password|authorization)\s*[:=]\s*['"]?[^\s'",;]+/gi,
    '$1=[redacted]'
  )
  // Strip quoted Windows paths first (may contain spaces, e.g. "C:\Users\Ron Doe\file.jpg")
  cleaned = cleaned.replace(/(["'])[A-Za-z]:[\\/][^"']+\1/g, '$1[local path]$1')
  // Strip unquoted Windows absolute paths ending in a file extension (allows spaces in dirs/names)
  cleaned = cleaned.replace(
    /[A-Za-z]:[\\/](?:[^\r\n'":;,)|]*[\\/])?[^\r\n'":;,)|\\/]+\.[A-Za-z0-9]{1,10}(?=$|[\s'":;,)|])/g,
    '[local path]'
  )
  // Strip remaining unquoted Windows absolute paths (no extension)
  cleaned = cleaned.replace(/[A-Za-z]:[\\/][^\s'":;,)]+/g, '[local path]')
  // Strip UNC paths (e.g., \\server\share\...)
  cleaned = cleaned.replace(/\\\\[^\s'":;,)]+/g, '[local path]')
  // Strip POSIX absolute paths (at least two segments, or known roots)
  cleaned = cleaned.replace(
    /(?:^|[\s(['"])\/(?:Users|home|tmp|var|opt|etc|mnt|srv|root|Volumes)\/[^\s'":;,)]*/g,
    (m) => `${m.startsWith('/') ? '' : m[0]}[local path]`
  )
  cleaned = cleaned.replace(
    /(?:^|[\s(['"])\/(?:[A-Za-z0-9._-]+\/){2,}[^\s'":;,)]*/g,
    (m) => `${m.startsWith('/') ? '' : m[0]}[local path]`
  )
  cleaned = cleaned.replace(/\s+/g, ' ').trim()
  if (cleaned.length > 240) {
    cleaned = `${cleaned.slice(0, 237)}...`
  }
  return cleaned
}

/**
 * Converts an arbitrary thrown search error into a calm, plain-language message
 * with a clear next action, plus a sanitized diagnostic string safe for Details.
 */
export function mapSearchErrorToUserMessage(
  err: unknown,
  sourceLabel = 'search'
): SearchErrorMessageResult {
  const rawMessage = err instanceof Error ? err.message : String(err ?? '')
  const diagnosticDetail = sanitizeDiagnosticDetail(rawMessage)
  const lower = rawMessage.toLowerCase()
  const label = sourceLabel.trim() || 'search'
  const sentenceLabel = label.charAt(0).toUpperCase() + label.slice(1)

  if (/cancel|aborted|superseded/.test(lower)) {
    return {
      userMessage: `${sentenceLabel} stopped. You can run it again anytime.`,
      diagnosticDetail
    }
  }
  if (/timed?\s*out|timeout/.test(lower)) {
    return {
      userMessage: `${sentenceLabel} took too long right now. Wait a moment and try again.`,
      diagnosticDetail
    }
  }
  if (/overload|queue\s*full|busy|too many requests|429/.test(lower)) {
    return {
      userMessage: `${sentenceLabel} is busy right now. Wait a moment and try again.`,
      diagnosticDetail
    }
  }
  if (
    /model_missing|not provisioned|unprovisioned|missing required|model directory|onnx|not installed/.test(
      lower
    )
  ) {
    return {
      userMessage: `${sentenceLabel} is not turned on yet. Filename matches remain available.`,
      diagnosticDetail
    }
  }
  if (/corrupt|checksum|sha-?256|integrity|digest mismatch/.test(lower)) {
    return {
      userMessage: `${sentenceLabel} needs to be set up again before it can run. Try again from setup.`,
      diagnosticDetail
    }
  }
  if (/eacces|eperm|permission denied|access denied|enoent|offline|not found/.test(lower)) {
    return {
      userMessage: `Personal Vault could not read part of your library during ${label}. Check that your folders are connected and try again.`,
      diagnosticDetail
    }
  }
  if (/sqlite|database is locked|sqlcipher|schema|migration/.test(lower)) {
    return {
      userMessage: `${sentenceLabel} could not read your library index right now. Wait a moment and try again.`,
      diagnosticDetail
    }
  }
  return {
    userMessage: `Could not finish ${label} right now. Try again in a moment.`,
    diagnosticDetail
  }
}
