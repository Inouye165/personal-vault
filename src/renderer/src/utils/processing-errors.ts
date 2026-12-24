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
