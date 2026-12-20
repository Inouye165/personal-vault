/**
 * Personal Vault — Video Format Identification & Integrity Evaluation (Phase B1/B2)
 *
 * Keeps preservation facts strictly distinct from playback/integrity findings:
 * - File copied successfully & SHA-256 verified != video is playable.
 * - Damaged or unsupported originals are ALWAYS preserved read-only.
 * - Structural header checks report `integrityLevel: 'structure_only'`, never `'full_decode'`.
 */

import { openSync, readSync, closeSync, statSync } from 'node:fs'
import { inspectMediaFileByContent } from './inspector'

export type VideoReviewCategory =
  | 'ready_to_play'
  | 'needs_attention'
  | 'unsupported_format'
  | 'possibly_damaged'
  | 'recovery_available'
  | 'recovered_copy'

export type VideoIntegrityLevel = 'not_checked' | 'structure_only' | 'full_decode'

export interface ExtendedMediaFormatGuess {
  readonly detectedFormat:
    | 'mp4'
    | 'mov'
    | 'm4v'
    | 'webm'
    | 'avi'
    | 'mkv'
    | 'mpeg'
    | 'jpeg'
    | 'png'
    | 'webp'
    | 'heic'
    | 'unknown'
  readonly kind: 'video' | 'photo' | 'unknown'
  readonly isZeroByte: boolean
}

export interface VideoIntegrityReport {
  readonly filePath: string
  readonly byteSize: number
  readonly detectedFormat: ExtendedMediaFormatGuess['detectedFormat']
  readonly extensionMismatch: boolean
  readonly copyVerified: boolean
  readonly containerReadable: boolean
  readonly videoStreamDetected: boolean
  readonly audioStreamDetected: boolean
  readonly playbackSupported: boolean
  readonly integrityLevel: VideoIntegrityLevel
  readonly reviewCategory: VideoReviewCategory
  readonly plainSummary: string
  readonly technicalDetail: string | null
  readonly durationMs: number | null
  readonly widthPx: number | null
  readonly heightPx: number | null
  readonly rotationDeg: number | null
  readonly codecLabel: string | null
}

const CHROMIUM_VIDEO_CODECS = new Set(['avc1', 'avc3', 'h264', 'vp8', 'vp9', 'vp09', 'av01', 'av1'])

export function sniffMediaFormatFromFile(filePath: string): ExtendedMediaFormatGuess {
  const st = statSync(filePath)
  if (!st.isFile() || st.size === 0) {
    return { detectedFormat: 'unknown', kind: 'unknown', isZeroByte: st.size === 0 }
  }
  const len = Math.min(64, st.size)
  const buf = Buffer.allocUnsafe(len)
  const fd = openSync(filePath, 'r')
  try {
    readSync(fd, buf, 0, len, 0)
  } finally {
    closeSync(fd)
  }

  // Image magic bytes
  if (len >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { detectedFormat: 'jpeg', kind: 'photo', isZeroByte: false }
  }
  if (
    len >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return { detectedFormat: 'png', kind: 'photo', isZeroByte: false }
  }
  if (
    len >= 12 &&
    buf.toString('ascii', 0, 4) === 'RIFF' &&
    buf.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return { detectedFormat: 'webp', kind: 'photo', isZeroByte: false }
  }

  // AVI: RIFF....AVI
  if (
    len >= 12 &&
    buf.toString('ascii', 0, 4) === 'RIFF' &&
    buf.toString('ascii', 8, 12) === 'AVI '
  ) {
    return { detectedFormat: 'avi', kind: 'video', isZeroByte: false }
  }

  // EBML: WebM vs MKV
  if (len >= 4 && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) {
    const ascii = buf.toString('latin1').toLowerCase()
    if (ascii.includes('webm')) return { detectedFormat: 'webm', kind: 'video', isZeroByte: false }
    if (ascii.includes('matroska'))
      return { detectedFormat: 'mkv', kind: 'video', isZeroByte: false }
    return { detectedFormat: 'mkv', kind: 'video', isZeroByte: false }
  }

  // MPEG-PS / MPEG-TS
  if (
    (len >= 4 && buf[0] === 0x00 && buf[1] === 0x00 && buf[2] === 0x01 && buf[3] === 0xba) ||
    (len >= 1 && buf[0] === 0x47 && st.size >= 188 * 2)
  ) {
    return { detectedFormat: 'mpeg', kind: 'video', isZeroByte: false }
  }

  // ISO BMFF (ftyp box)
  if (len >= 12 && buf.toString('ascii', 4, 8) === 'ftyp') {
    const brand = buf.toString('ascii', 8, 12).toLowerCase()
    if (['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1'].includes(brand)) {
      return { detectedFormat: 'heic', kind: 'photo', isZeroByte: false }
    }
    if (brand === 'qt  ') return { detectedFormat: 'mov', kind: 'video', isZeroByte: false }
    if (brand === 'm4v ') return { detectedFormat: 'm4v', kind: 'video', isZeroByte: false }
    return { detectedFormat: 'mp4', kind: 'video', isZeroByte: false }
  }

  return { detectedFormat: 'unknown', kind: 'unknown', isZeroByte: false }
}

export async function evaluateVideoIntegrity(options: {
  readonly filePath: string
  readonly originalExtension: string
  readonly copyVerified: boolean
}): Promise<VideoIntegrityReport> {
  const st = statSync(options.filePath)
  const ext = options.originalExtension.toLowerCase()
  const sniff = sniffMediaFormatFromFile(options.filePath)

  if (sniff.isZeroByte) {
    return {
      filePath: options.filePath,
      byteSize: 0,
      detectedFormat: 'unknown',
      extensionMismatch: false,
      copyVerified: options.copyVerified,
      containerReadable: false,
      videoStreamDetected: false,
      audioStreamDetected: false,
      playbackSupported: false,
      integrityLevel: 'structure_only',
      reviewCategory: 'possibly_damaged',
      plainSummary: 'This file is empty (0 bytes) and cannot be played.',
      technicalDetail: 'zero_byte_file',
      durationMs: null,
      widthPx: null,
      heightPx: null,
      rotationDeg: null,
      codecLabel: null
    }
  }

  const isVideoExt = ['.mp4', '.mov', '.m4v', '.webm', '.avi', '.mkv', '.mpg', '.mpeg'].includes(
    ext
  )
  const isPhotoExt = ['.jpg', '.jpeg', '.png', '.webp', '.heic', '.heif'].includes(ext)
  const extensionMismatch =
    (sniff.kind === 'video' && isPhotoExt) || (sniff.kind === 'photo' && isVideoExt)

  if (
    sniff.detectedFormat === 'avi' ||
    sniff.detectedFormat === 'mkv' ||
    sniff.detectedFormat === 'mpeg'
  ) {
    return {
      filePath: options.filePath,
      byteSize: st.size,
      detectedFormat: sniff.detectedFormat,
      extensionMismatch,
      copyVerified: options.copyVerified,
      containerReadable: false,
      videoStreamDetected: false,
      audioStreamDetected: false,
      playbackSupported: false,
      integrityLevel: 'not_checked',
      reviewCategory: 'unsupported_format',
      plainSummary: `This ${sniff.detectedFormat.toUpperCase()} video is preserved safely, but in-app playback isn’t supported yet. Open it in your default player or create a playable copy when recovery tools are available.`,
      technicalDetail: `container_${sniff.detectedFormat}_requires_transcode`,
      durationMs: null,
      widthPx: null,
      heightPx: null,
      rotationDeg: null,
      codecLabel: null
    }
  }

  const inspection = await inspectMediaFileByContent(options.filePath)
  const inspected = inspection.mediaKind === 'video' ? inspection.video : null
  if (!inspected || !inspected.isPlayableStructure) {
    return {
      filePath: options.filePath,
      byteSize: st.size,
      detectedFormat: sniff.detectedFormat,
      extensionMismatch,
      copyVerified: options.copyVerified,
      containerReadable: false,
      videoStreamDetected: Boolean(inspected?.hasVideoTrack),
      audioStreamDetected: Boolean(inspected?.hasAudioTrack),
      playbackSupported: false,
      integrityLevel: 'structure_only',
      reviewCategory: 'possibly_damaged',
      plainSummary:
        'Your original file is preserved safely, but its video structure looks incomplete or damaged.',
      technicalDetail: inspected?.structureError ?? 'unreadable_container',
      durationMs: inspected?.durationMs ?? null,
      widthPx: inspected?.widthPx ?? null,
      heightPx: inspected?.heightPx ?? null,
      rotationDeg: null,
      codecLabel: inspected?.videoCodec ?? null
    }
  }

  const codecNorm = (inspected.videoCodec ?? '').toLowerCase()
  const playbackSupported =
    inspected.hasVideoTrack && (codecNorm.length === 0 || CHROMIUM_VIDEO_CODECS.has(codecNorm))

  let reviewCategory: VideoReviewCategory = playbackSupported
    ? 'ready_to_play'
    : 'unsupported_format'
  let plainSummary = playbackSupported
    ? extensionMismatch
      ? 'This video can play in Personal Vault even though its filename ends with an image extension. The original filename was preserved.'
      : 'Video structure looks good and ready to play (deep frame decode not yet run).'
    : `Your video is preserved safely, but its codec (${inspected.videoCodec ?? 'unknown'}) may not play inside Personal Vault on this device.`

  if (inspected.hasAudioTrack && !inspected.hasVideoTrack) {
    reviewCategory = 'needs_attention'
    plainSummary = 'This file contains audio only — no video track was detected.'
  }

  return {
    filePath: options.filePath,
    byteSize: st.size,
    detectedFormat: sniff.detectedFormat,
    extensionMismatch,
    copyVerified: options.copyVerified,
    containerReadable: true,
    videoStreamDetected: inspected.hasVideoTrack,
    audioStreamDetected: inspected.hasAudioTrack,
    playbackSupported,
    integrityLevel: 'structure_only',
    reviewCategory,
    plainSummary,
    technicalDetail: inspected.structureError ?? null,
    durationMs: inspected.durationMs ?? null,
    widthPx: inspected.widthPx ?? null,
    heightPx: inspected.heightPx ?? null,
    rotationDeg: null,
    codecLabel: inspected.videoCodec ?? null
  }
}
