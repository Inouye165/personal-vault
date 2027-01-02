// @vitest-environment node
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { afterEach, describe, expect, it } from 'vitest'
import { decodeOriginalPhoto, decodeThumbnail } from '../../src/main/services/thumbnails/decoder'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('Thumbnail failure recovery and format classification', () => {
  it('recovers a PNG with a bad trailing chunk checksum via lenient decode without touching the original', async () => {
    const dir = makeTempDir('pv-thumb-rec-')
    const pngPath = join(dir, 'mislabeled_png.jpg')
    const validPng = await sharp({
      create: { width: 80, height: 60, channels: 3, background: { r: 20, g: 120, b: 220 } }
    })
      .png()
      .toBuffer()

    // Corrupt a CRC byte inside the IDAT chunk so strict libpng throws "libpng read error"
    const corruptedPng = Buffer.from(validPng)
    const idatPos = corruptedPng.indexOf('IDAT')
    if (idatPos !== -1 && idatPos + 8 < corruptedPng.length) {
      const len = corruptedPng.readUInt32BE(idatPos - 4)
      const crcPos = idatPos + 4 + len
      if (crcPos < corruptedPng.length) {
        corruptedPng[crcPos] = (corruptedPng[crcPos]! ^ 0xff) & 0xff
      }
    }
    writeFileSync(pngPath, corruptedPng)

    const beforeHash = sha256(readFileSync(pngPath))
    const beforeMtime = statSync(pngPath).mtimeMs

    const res = await decodeThumbnail({
      sourcePath: pngPath,
      approvedRoots: [dir]
    })

    expect(res.status).toBe('ready')
    if (res.status === 'ready') {
      expect(res.width).toBe(80)
      expect(res.height).toBe(60)
      expect(res.buffer.length).toBeGreaterThan(0)
    }
    expect(sha256(readFileSync(pngPath))).toBe(beforeHash)
    expect(statSync(pngPath).mtimeMs).toBe(beforeMtime)
  })

  it('recovers a slightly truncated JPEG via lenient decode without touching the original', async () => {
    const dir = makeTempDir('pv-thumb-rec-jpg-')
    const jpgPath = join(dir, 'truncated_photo.jpg')
    const validJpg = await sharp({
      create: { width: 120, height: 90, channels: 3, background: { r: 210, g: 90, b: 40 } }
    })
      .jpeg({ quality: 90 })
      .toBuffer()

    // Chop last 12 bytes (including EOI marker) so strict libjpeg reports premature end of JPEG image
    const truncatedJpg = validJpg.subarray(0, validJpg.length - 12)
    writeFileSync(jpgPath, truncatedJpg)

    const beforeHash = sha256(readFileSync(jpgPath))
    const res = await decodeThumbnail({
      sourcePath: jpgPath,
      approvedRoots: [dir]
    })

    expect(res.status).toBe('ready')
    if (res.status === 'ready') {
      expect(res.width).toBe(120)
      expect(res.height).toBe(90)
    }
    expect(sha256(readFileSync(jpgPath))).toBe(beforeHash)
  })

  it('classifies XML and SVG files saved with a photo extension as unsupported instead of DECODE_FAILED', async () => {
    const dir = makeTempDir('pv-thumb-xml-')
    const xmlPhoto = join(dir, 'not_a_photo_xml.jpg')
    const svgPhoto = join(dir, 'vector_badge.jpg')
    writeFileSync(xmlPhoto, '<?xml version="1.0" encoding="UTF-8"?><note>hello</note>', 'utf8')
    writeFileSync(
      svgPhoto,
      '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>',
      'utf8'
    )

    const resXml = await decodeThumbnail({ sourcePath: xmlPhoto, approvedRoots: [dir] })
    const resSvg = await decodeThumbnail({ sourcePath: svgPhoto, approvedRoots: [dir] })

    expect(resXml.status).toBe('unsupported')
    expect(resSvg.status).toBe('unsupported')
  })

  it('still fails cleanly on genuinely corrupt unrecoverable bytes', async () => {
    const dir = makeTempDir('pv-thumb-corrupt-')
    const badPath = join(dir, 'corrupt.jpg')
    writeFileSync(badPath, Buffer.from([0x00, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77]))

    const res = await decodeThumbnail({ sourcePath: badPath, approvedRoots: [dir] })
    expect(res.status).toBe('error')
  })

  it('decodes embedded JPEG preview for Photoshop documents in both thumbnail and original viewers, including oversized PSDs', async () => {
    const dir = makeTempDir('pv-thumb-psd-')
    const psdPath = join(dir, 'layered_photo.jpg')
    const previewJpeg = await sharp({
      create: { width: 16, height: 12, channels: 3, background: { r: 10, g: 90, b: 200 } }
    })
      .jpeg({ quality: 85 })
      .toBuffer()

    const psdHeader = Buffer.alloc(26)
    psdHeader.write('8BPS')
    psdHeader.writeUInt16BE(1, 4)
    const resource = Buffer.alloc(12 + 28 + previewJpeg.length + (previewJpeg.length % 2))
    resource.write('8BIM')
    resource.writeUInt16BE(1036, 4)
    resource.writeUInt32BE(28 + previewJpeg.length, 8)
    resource.writeUInt32BE(1, 12)
    resource.writeUInt32BE(previewJpeg.length, 32)
    previewJpeg.copy(resource, 40)
    const sectionHeader = Buffer.alloc(8)
    sectionHeader.writeUInt32BE(resource.length, 4)
    const psdBytes = Buffer.concat([psdHeader, sectionHeader, resource])
    writeFileSync(psdPath, psdBytes)

    // Standard size PSD: decodeOriginalPhoto must return ready preview (matching decodeThumbnail)
    const origRes = await decodeOriginalPhoto({ sourcePath: psdPath, approvedRoots: [dir] })
    expect(origRes.status).toBe('ready')
    if (origRes.status === 'ready') {
      expect(origRes.width).toBe(16)
      expect(origRes.height).toBe(12)
    }

    // Oversized PSD (simulated via tight maxSourceSizeBytes): bounded preview read succeeds without lifting limit
    const paddedPath = join(dir, 'oversized_layered.jpg')
    writeFileSync(paddedPath, Buffer.concat([psdBytes, Buffer.alloc(4096)]))
    const thumbOver = await decodeThumbnail({
      sourcePath: paddedPath,
      approvedRoots: [dir],
      maxSourceSizeBytes: 1024
    })
    expect(thumbOver.status).toBe('ready')
    if (thumbOver.status === 'ready') {
      expect(thumbOver.width).toBe(16)
      expect(thumbOver.height).toBe(12)
    }
    const origOver = await decodeOriginalPhoto({
      sourcePath: paddedPath,
      approvedRoots: [dir],
      maxSourceSizeBytes: 1024
    })
    expect(origOver.status).toBe('ready')
    if (origOver.status === 'ready') {
      expect(origOver.width).toBe(16)
      expect(origOver.height).toBe(12)
    }
  })
})
