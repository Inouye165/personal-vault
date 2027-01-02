import sharp from 'sharp'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  extractPhotoMetadataFromBuffer,
  extractPhotoMetadataFromFile
} from '../../src/main/services/metadata/extractor'
import {
  decodeOriginalPhoto,
  preprocessImageForClip,
  readAndVerifySourceFile
} from '../../src/main/services/thumbnails/decoder'
import { analyzeImageInWorker } from '../../src/main/services/people/recognition-worker'
import { hasValidSharpRasterHeader } from '../../src/main/services/thumbnails/file-content'
import { openSharpFromImageBuffer } from '../../src/main/services/thumbnails/heic-decoder'

/**
 * Helper: builds a valid PNG buffer, then truncates trailing bytes inside the last IDAT chunk
 * so IHDR and any preceding metadata chunks stay intact while the pixel stream ends early.
 */
async function buildTruncatedIdatPng(): Promise<Buffer> {
  const validPng = await sharp({
    create: { width: 64, height: 64, channels: 3, background: { r: 20, g: 120, b: 220 } }
  })
    .png({ compressionLevel: 0 })
    .toBuffer()
  // Truncate off IEND (12 bytes) and the last 200 bytes of IDAT payload
  return validPng.subarray(0, validPng.length - 220)
}

describe('Real-world trial photo processing failure fixes', () => {
  let tempDir: string

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'pv-failure-fixes-'))
  })

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('extracts metadata (no_metadata or extracted) for PNG with truncated trailing IDAT chunk', async () => {
    const truncatedPng = await buildTruncatedIdatPng()
    const res = await extractPhotoMetadataFromBuffer({
      fileBuffer: truncatedPng,
      recordedExtension: '.png',
      computedSha256: 'a'.repeat(64),
      observedByteSize: truncatedPng.length,
      observedMtimeMs: Date.now()
    })
    expect(res.extractionStatus).not.toBe('failed')
    expect(res.errorCode).toBeNull()
    expect(res.detectedFormat).toBe('png')
    expect(res.encodedWidthPx).toBe(64)
    expect(res.encodedHeightPx).toBe(64)
    expect(res.captureCalendarDate).toBeNull() // Never fabricate dates
  })

  it('still rejects PNG with a truncated metadata (eXIf) chunk as MALFORMED_METADATA', async () => {
    const ihdr = await sharp({
      create: { width: 8, height: 8, channels: 3, background: { r: 10, g: 10, b: 10 } }
    })
      .png()
      .toBuffer()
    // Inject a truncated eXIf chunk right after PNG signature (8 bytes) + IHDR (25 bytes)
    const header = ihdr.subarray(0, 33)
    const badExif = Buffer.alloc(16)
    badExif.writeUInt32BE(100, 0) // claims 100 bytes but only 8 bytes remain
    badExif.write('eXIf', 4, 'ascii')
    const malformed = Buffer.concat([header, badExif])
    const res = await extractPhotoMetadataFromBuffer({
      fileBuffer: malformed,
      recordedExtension: '.png',
      computedSha256: 'b'.repeat(64),
      observedByteSize: malformed.length,
      observedMtimeMs: Date.now()
    })
    expect(res.extractionStatus).toBe('failed')
    expect(res.errorCode).toBe('MALFORMED_METADATA')
  })

  it('preprocessImageForClip and decodeOriginalPhoto recover PNG with truncated IDAT via lenient fallback', async () => {
    const truncatedPng = await buildTruncatedIdatPng()
    const clipRes = await preprocessImageForClip(truncatedPng)
    expect(clipRes.status).toBe('ready')
    if (clipRes.status === 'ready') {
      expect(clipRes.width).toBe(64)
      expect(clipRes.height).toBe(64)
      expect(clipRes.data.length).toBe(224 * 224 * 3)
    }

    const filePath = join(tempDir, 'trunc.png')
    writeFileSync(filePath, truncatedPng)
    const origRes = await decodeOriginalPhoto({ sourcePath: filePath })
    expect(origRes.status).toBe('ready')
  })

  it('preprocessImageForClip still fails on truly corrupt non-image bytes', async () => {
    const junk = Buffer.from('not-an-image-at-all-1234567890')
    const clipRes = await preprocessImageForClip(junk)
    expect(clipRes.status).toBe('error')
  })

  it('classifies oversized Photoshop (8BPS) disguised as .jpg as unsupported instead of OVERSIZED_SOURCE', async () => {
    const psdPath = join(tempDir, 'fake-huge.jpg')
    const psdHeader = Buffer.alloc(1024, 0)
    psdHeader.write('8BPS\x00\x01', 0, 'binary')
    writeFileSync(psdPath, psdHeader)

    const thumbRead = await readAndVerifySourceFile({
      sourcePath: psdPath,
      maxSourceSizeBytes: 512 // simulate file exceeding byte limit
    })
    expect(thumbRead.status).toBe('unsupported')
    if (thumbRead.status === 'unsupported') {
      expect(thumbRead.reason).toMatch(/Photoshop/i)
    }

    const metaRes = await extractPhotoMetadataFromFile({
      sourcePath: psdPath,
      recordedExtension: '.jpg',
      maxSourceSizeBytes: 512
    })
    expect(metaRes.extractionStatus).toBe('unsupported')
    expect(metaRes.errorMessage).toMatch(/Photoshop/i)
  })

  it('recognition worker classifies disguised PSD and XML as UNSUPPORTED_FORMAT and reports dimensions for tiny images', async () => {
    const psdPath = join(tempDir, 'disguised.jpg')
    const psd = Buffer.alloc(128, 0)
    psd.write('8BPS\x00\x01', 0, 'binary')
    writeFileSync(psdPath, psd)

    const psdRes = await analyzeImageInWorker({
      filePath: psdPath,
      expectedByteSize: psd.length,
      expectedMtimeMs: null,
      expectedSha256: null,
      approvedRoots: [tempDir],
      yunetPath: null,
      sfacePath: null,
      rtdetrPath: null,
      dinov2Path: null,
      executionProvider: 'cpu'
    })
    expect(psdRes.status).toBe('unsupported')
    expect(psdRes.errorCode).toBe('UNSUPPORTED_FORMAT')
    expect(psdRes.errorMessage).toMatch(/Photoshop/i)

    const xmlPath = join(tempDir, 'disguised-xml.jpg')
    const xml = Buffer.from('<?xml version="1.0"?><plist/>')
    writeFileSync(xmlPath, xml)
    const xmlRes = await analyzeImageInWorker({
      filePath: xmlPath,
      expectedByteSize: xml.length,
      expectedMtimeMs: null,
      expectedSha256: null,
      approvedRoots: [tempDir],
      yunetPath: null,
      sfacePath: null,
      rtdetrPath: null,
      dinov2Path: null,
      executionProvider: 'cpu'
    })
    expect(xmlRes.status).toBe('unsupported')
    expect(xmlRes.errorCode).toBe('UNSUPPORTED_FORMAT')
    expect(xmlRes.errorMessage).toMatch(/XML/i)

    const tinyPath = join(tempDir, 'tiny.png')
    const tiny = await sharp({
      create: { width: 2, height: 4, channels: 4, background: { r: 255, g: 255, b: 255, alpha: 1 } }
    })
      .png()
      .toBuffer()
    writeFileSync(tinyPath, tiny)
    const tinyRes = await analyzeImageInWorker({
      filePath: tinyPath,
      expectedByteSize: tiny.length,
      expectedMtimeMs: null,
      expectedSha256: null,
      approvedRoots: [tempDir],
      yunetPath: null,
      sfacePath: null,
      rtdetrPath: null,
      dinov2Path: null,
      executionProvider: 'cpu'
    })
    expect(tinyRes.status).toBe('unsupported')
    expect(tinyRes.errorCode).toBe('UNSUPPORTED_DIMENSIONS')
    expect(tinyRes.errorMessage).toContain('2×4')
  })

  it('rejects corrupt non-image, 10-byte PNG missing IHDR, and truncated HEIC headers in pure JS before invoking sharp', async () => {
    const corruptJpg = Buffer.from('NOT-A-VALID-JPEG-HEADER-BYTES')
    const corruptPng10 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00])
    const truncatedHeic = Buffer.from('\x00\x00\x00\x18ftypheic\x00\x00\x00\x00heicmif1', 'latin1')
    const garbage = Buffer.from('CORRUPT-10')

    for (const buf of [corruptJpg, corruptPng10, truncatedHeic, garbage]) {
      expect(hasValidSharpRasterHeader(buf)).toBe(false)
      const clipRes = await preprocessImageForClip(buf)
      expect(clipRes.status).toBe('error')
      const metaRes = await extractPhotoMetadataFromBuffer({
        fileBuffer: buf,
        recordedExtension: '.jpg',
        computedSha256: 'c'.repeat(64),
        observedByteSize: buf.length,
        observedMtimeMs: Date.now()
      })
      expect(metaRes.extractionStatus).toBe('failed')
    }

    await expect(openSharpFromImageBuffer(corruptJpg, 16_000_000)).rejects.toThrow(
      /unsupported or truncated/i
    )
    await expect(openSharpFromImageBuffer(corruptPng10, 16_000_000)).rejects.toThrow(
      /unsupported or truncated/i
    )
    await expect(openSharpFromImageBuffer(truncatedHeic, 16_000_000)).rejects.toThrow(
      /truncated HEIC/i
    )

    // Valid JPEG, PNG, WebP, GIF, and truncated-IDAT PNG must still pass pure-JS header validation
    const validJpg = await sharp({
      create: { width: 8, height: 8, channels: 3, background: 'red' }
    })
      .jpeg()
      .toBuffer()
    const validWebp = await sharp({
      create: { width: 8, height: 8, channels: 3, background: 'blue' }
    })
      .webp()
      .toBuffer()
    const validGif = await sharp({
      create: { width: 8, height: 8, channels: 3, background: 'green' }
    })
      .gif()
      .toBuffer()
    const truncatedPng = await buildTruncatedIdatPng()

    expect(hasValidSharpRasterHeader(validJpg)).toBe(true)
    expect(hasValidSharpRasterHeader(validWebp)).toBe(true)
    expect(hasValidSharpRasterHeader(validGif)).toBe(true)
    expect(hasValidSharpRasterHeader(truncatedPng)).toBe(true)
  })
})
