// @vitest-environment node
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  cleanupKeyframeJobDir,
  extractVideoKeyframes,
  probeVideoWithFfprobe,
  resolveLocalFfmpeg,
  runSafeVideoRecovery
} from '../../src/main/services/video'

const FFMPEG_BIN = join(process.cwd(), 'build', 'ffmpeg-win-x64', 'ffmpeg.exe')
const FFPROBE_BIN = join(process.cwd(), 'build', 'ffmpeg-win-x64', 'ffprobe.exe')
const HAS_REAL_FFMPEG = existsSync(FFMPEG_BIN) && existsSync(FFPROBE_BIN)

function sha256(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

function genSyntheticVideo(args: string[]): void {
  const res = spawnSync(FFMPEG_BIN, ['-y', '-loglevel', 'error', ...args], {
    shell: false,
    encoding: 'utf8'
  })
  if (res.status !== 0) {
    throw new Error(`ffmpeg fixture generation failed: ${res.stderr || res.status}`)
  }
}

describe.skipIf(!HAS_REAL_FFMPEG)('Phase A/D: Real FFmpeg & FFprobe 9.1 verification', () => {
  let workDir: string
  let mp4Path: string
  let movPath: string
  let aviPath: string
  let mkvPath: string
  let webmPath: string
  let jpgNamedVideoPath: string
  let truncatedPath: string
  let garbagePath: string
  let outDir: string
  const origHashes = new Map<string, string>()

  beforeAll(() => {
    workDir = mkdtempSync(join(tmpdir(), 'pv-real-ffmpeg-'))
    outDir = join(workDir, 'derived')
    mp4Path = join(workDir, 'valid.mp4')
    movPath = join(workDir, 'portrait.mov')
    aviPath = join(workDir, 'legacy.avi')
    mkvPath = join(workDir, 'clip.mkv')
    webmPath = join(workDir, 'sample.webm')
    jpgNamedVideoPath = join(workDir, 'actually_video.jpg')
    truncatedPath = join(workDir, 'damaged_tail.ts')
    garbagePath = join(workDir, 'irrecoverable.mp4')

    genSyntheticVideo([
      '-f',
      'lavfi',
      '-i',
      'testsrc=duration=2:size=320x240:rate=15',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:duration=2',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-movflags',
      '+faststart',
      mp4Path
    ])
    genSyntheticVideo([
      '-f',
      'lavfi',
      '-i',
      'testsrc=duration=2:size=240x320:rate=15',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=523:duration=2',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      movPath
    ])
    genSyntheticVideo([
      '-f',
      'lavfi',
      '-i',
      'testsrc=duration=2:size=320x240:rate=15',
      '-c:v',
      'mpeg4',
      '-q:v',
      '5',
      aviPath
    ])
    genSyntheticVideo([
      '-f',
      'lavfi',
      '-i',
      'testsrc=duration=2:size=320x240:rate=15',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=330:duration=2',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      mkvPath
    ])
    genSyntheticVideo([
      '-f',
      'lavfi',
      '-i',
      'testsrc=duration=2:size=320x240:rate=15',
      '-c:v',
      'libvpx',
      '-b:v',
      '200k',
      webmPath
    ])

    writeFileSync(jpgNamedVideoPath, readFileSync(mp4Path))

    // MPEG-TS with truncated tail is genuinely partially recoverable
    const tsPath = join(workDir, 'full_temp.ts')
    genSyntheticVideo([
      '-f',
      'lavfi',
      '-i',
      'testsrc=duration=4:size=320x240:rate=15',
      '-c:v',
      'mpeg2video',
      '-q:v',
      '5',
      '-f',
      'mpegts',
      tsPath
    ])
    const tsBytes = readFileSync(tsPath)
    writeFileSync(truncatedPath, tsBytes.subarray(0, Math.floor(tsBytes.length * 0.55)))

    writeFileSync(garbagePath, Buffer.alloc(4096, 0xab))

    for (const p of [
      mp4Path,
      movPath,
      aviPath,
      mkvPath,
      webmPath,
      jpgNamedVideoPath,
      truncatedPath,
      garbagePath
    ]) {
      origHashes.set(p, sha256(p))
    }
  }, 60_000)

  afterAll(() => {
    // Confirm EVERY original file is bitwise unchanged
    for (const [p, expected] of origHashes.entries()) {
      expect(sha256(p)).toBe(expected)
    }
    rmSync(workDir, { recursive: true, force: true })
  })

  it('verifies pinned FFmpeg + FFprobe 9.1 independently and rejects incomplete availability', async () => {
    const resolved = await resolveLocalFfmpeg({ isPackaged: false, allowPathFallback: false })
    expect(resolved.available).toBe(true)
    expect(resolved.integrityVerified).toBe(true)
    expect(resolved.source).toBe('dev_cache')
    expect(resolved.capabilities).toEqual({
      mediaInspection: true,
      videoDecoding: true,
      videoConversion: true,
      videoRepair: true,
      keyframeExtraction: true
    })

    // ffprobe missing => available MUST be false even if ffmpeg exists
    const prevFfmpeg = process.env.PV_FFMPEG_PATH
    const prevFfprobe = process.env.PV_FFPROBE_PATH
    try {
      process.env.PV_FFMPEG_PATH = FFMPEG_BIN
      process.env.PV_FFPROBE_PATH = join(workDir, 'missing-ffprobe.exe')
      const packagedBlocked = await resolveLocalFfmpeg({
        isPackaged: true,
        allowPathFallback: false
      })
      expect(packagedBlocked.available).toBe(false)
      expect(packagedBlocked.source).toBe('none')

      const partial = await resolveLocalFfmpeg({ isPackaged: false, allowPathFallback: false })
      expect(partial.available).toBe(false)
      expect(partial.capabilities.videoConversion).toBe(true)
      expect(partial.capabilities.mediaInspection).toBe(false)
      expect(partial.capabilities.videoRepair).toBe(false)
    } finally {
      if (prevFfmpeg === undefined) delete process.env.PV_FFMPEG_PATH
      else process.env.PV_FFMPEG_PATH = prevFfmpeg
      if (prevFfprobe === undefined) delete process.env.PV_FFPROBE_PATH
      else process.env.PV_FFPROBE_PATH = prevFfprobe
    }
  })

  it('probes valid MP4, portrait MOV, AVI, MKV, WebM, and a video renamed .JPG', async () => {
    const jpgProbe = await probeVideoWithFfprobe(jpgNamedVideoPath, FFPROBE_BIN)
    expect(jpgProbe.containerReadable).toBe(true)
    expect(jpgProbe.hasVideoStream).toBe(true)
    expect(jpgProbe.hasAudioStream).toBe(true)
    expect(jpgProbe.widthPx).toBe(320)
    expect(jpgProbe.heightPx).toBe(240)
    expect(jpgProbe.durationMs).toBeGreaterThan(1500)

    const movProbe = await probeVideoWithFfprobe(movPath, FFPROBE_BIN)
    expect(movProbe.containerReadable).toBe(true)
    expect(movProbe.widthPx).toBe(240)
    expect(movProbe.heightPx).toBe(320)

    for (const p of [aviPath, mkvPath, webmPath]) {
      const probe = await probeVideoWithFfprobe(p, FFPROBE_BIN)
      expect(probe.containerReadable).toBe(true)
      expect(probe.hasVideoStream).toBe(true)
    }
  })

  it('performs real remux, playable copy transcode, partial recovery, and honest irrecoverable failure', async () => {
    // 1. Real remux MKV -> MP4
    const remuxRes = await runSafeVideoRecovery({
      sourcePath: mkvPath,
      outputDir: outDir,
      mode: 'remux',
      ffmpegPath: FFMPEG_BIN,
      ffprobePath: FFPROBE_BIN
    })
    expect(remuxRes.status).toBe('recovered')
    expect(remuxRes.outputPath && existsSync(remuxRes.outputPath)).toBe(true)
    expect(remuxRes.comparison?.decodeVerified).toBe(true)
    expect(remuxRes.comparison?.videoStreamPreserved).toBe(true)
    expect(remuxRes.comparison?.audioStreamPreserved).toBe(true)

    // 2. Real playable copy transcode AVI -> H.264 MP4
    const convRes = await runSafeVideoRecovery({
      sourcePath: aviPath,
      outputDir: outDir,
      mode: 'playable_copy',
      ffmpegPath: FFMPEG_BIN,
      ffprobePath: FFPROBE_BIN
    })
    expect(convRes.status).toBe('playable_copy_created')
    expect(convRes.comparison?.recovered?.videoCodec).toBe('h264')
    expect(convRes.comparison?.decodeVerified).toBe(true)

    // 3. Partial recovery from truncated MPEG-TS
    const partialRes = await runSafeVideoRecovery({
      sourcePath: truncatedPath,
      outputDir: outDir,
      mode: 'partial_recovery',
      ffmpegPath: FFMPEG_BIN,
      ffprobePath: FFPROBE_BIN
    })
    expect(partialRes.status).toBe('partial_recovery')
    expect(partialRes.outputPath && existsSync(partialRes.outputPath)).toBe(true)
    expect(partialRes.comparison?.decodeVerified).toBe(true)
    expect(partialRes.comparison?.recovered?.durationMs ?? 0).toBeGreaterThan(500)

    // 4. Honest failure on irrecoverable garbage
    const failRes = await runSafeVideoRecovery({
      sourcePath: garbagePath,
      outputDir: outDir,
      mode: 'remux',
      ffmpegPath: FFMPEG_BIN,
      ffprobePath: FFPROBE_BIN
    })
    expect(failRes.status).toBe('unable_to_recover')
    expect(failRes.outputPath).toBeNull()
  }, 60_000)

  it('extracts representative keyframes into an exclusive temp dir without touching unrelated files', async () => {
    const sentinelFile = join(outDir, 'frame-001.jpg')
    writeFileSync(sentinelFile, Buffer.from('user-sentinel'))

    const kf = await extractVideoKeyframes({
      sourcePath: mp4Path,
      outputDir: outDir,
      ffmpegPath: FFMPEG_BIN,
      maxFrames: 4,
      durationMs: 2000
    })
    expect(kf.status).toBe('ok')
    expect(kf.jobTempDir).not.toBeNull()
    expect(kf.frames.length).toBeGreaterThanOrEqual(2)
    expect(kf.frames[0]?.timestampMs).toBe(0)
    expect(existsSync(kf.frames[0]!.filePath)).toBe(true)

    cleanupKeyframeJobDir(kf.jobTempDir)
    expect(existsSync(kf.jobTempDir!)).toBe(false)
    // Caller sentinel file must still exist untouched!
    expect(readFileSync(sentinelFile, 'utf8')).toBe('user-sentinel')
  })
})
