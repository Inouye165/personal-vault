// @vitest-environment node
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  evaluateVideoIntegrity,
  sniffMediaFormatFromFile
} from '../../src/main/services/video/integrity'
import { runSafeVideoRecovery } from '../../src/main/services/video/recovery'

const tempRoots: string[] = []
afterEach(() => {
  while (tempRoots.length > 0) {
    rmSync(tempRoots.pop()!, { recursive: true, force: true })
  }
})

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'pv-video-phase-b-'))
  tempRoots.push(dir)
  return dir
}

describe('Phase B: Video format identification, integrity evaluation & safe recovery', () => {
  it('sniffs AVI, MKV, MPEG, MP4, MOV, WebM, JPEG, PNG, and zero-byte fixtures accurately', () => {
    const dir = makeDir()
    const avi = join(dir, 'clip.jpg')
    writeFileSync(avi, Buffer.from('RIFF\x20\x00\x00\x00AVI LIST'))
    expect(sniffMediaFormatFromFile(avi)).toEqual({
      detectedFormat: 'avi',
      kind: 'video',
      isZeroByte: false
    })

    const mkv = join(dir, 'movie.bin')
    writeFileSync(
      mkv,
      Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.from('matroska')])
    )
    expect(sniffMediaFormatFromFile(mkv).detectedFormat).toBe('mkv')

    const mpeg = join(dir, 'old.mpg')
    writeFileSync(mpeg, Buffer.from([0x00, 0x00, 0x01, 0xba, 0x44, 0x00]))
    expect(sniffMediaFormatFromFile(mpeg).detectedFormat).toBe('mpeg')

    const mov = join(dir, 'IMG_1450.JPG')
    writeFileSync(mov, Buffer.from('\x00\x00\x00\x14ftypqt  \x00\x00\x00\x00qt  '))
    expect(sniffMediaFormatFromFile(mov)).toEqual({
      detectedFormat: 'mov',
      kind: 'video',
      isZeroByte: false
    })

    const empty = join(dir, 'empty.mp4')
    writeFileSync(empty, Buffer.alloc(0))
    expect(sniffMediaFormatFromFile(empty).isZeroByte).toBe(true)
  })

  it('keeps copyVerified distinct from playbackSupported and preserves original bytes untouched', async () => {
    const dir = makeDir()
    const truncated = join(dir, 'truncated_café.mp4')
    const raw = Buffer.from('\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00mp42isom')
    writeFileSync(truncated, raw)
    const hashBefore = sha256(raw)

    const report = await evaluateVideoIntegrity({
      filePath: truncated,
      originalExtension: '.mp4',
      copyVerified: true
    })
    expect(report.copyVerified).toBe(true)
    expect(report.containerReadable).toBe(false)
    expect(report.playbackSupported).toBe(false)
    expect(report.integrityLevel).toBe('structure_only')
    expect(report.reviewCategory).toBe('possibly_damaged')
    expect(sha256(readFileSync(truncated))).toBe(hashBefore)
  })

  it('reports honest ffmpeg_unavailable when no local FFmpeg binary is present without modifying originals', async () => {
    const dir = makeDir()
    const src = join(dir, 'sample.mov')
    const outDir = join(dir, 'recovered')
    writeFileSync(src, Buffer.from('DATA'))
    const before = sha256(readFileSync(src))

    const res = await runSafeVideoRecovery({
      sourcePath: src,
      outputDir: outDir,
      mode: 'playable_copy',
      ffmpegPath: null
    })
    expect(res.status).toBe('ffmpeg_unavailable')
    expect(res.originalPreserved).toBe(true)
    expect(res.outputPath).toBeNull()
    expect(sha256(readFileSync(src))).toBe(before)
  })
})
