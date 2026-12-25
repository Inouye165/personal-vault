import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { extractVideoKeyframes, resolveLocalFfmpeg } from '../../src/main/services/video'

describe('Video FFmpeg resolver and keyframe extraction', () => {
  const tempDirs: string[] = []
  const origEnv = process.env.PV_FFMPEG_PATH

  afterEach(() => {
    if (origEnv === undefined) delete process.env.PV_FFMPEG_PATH
    else process.env.PV_FFMPEG_PATH = origEnv
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('reports ffmpeg unavailable honestly when no valid binary is configured', async () => {
    process.env.PV_FFMPEG_PATH = join(tmpdir(), 'definitely-missing-ffmpeg-binary.exe')
    const res = await resolveLocalFfmpeg({
      resourcesPath: null,
      isPackaged: true,
      allowPathFallback: false
    })
    expect(res.available).toBe(false)
    expect(res.ffmpegPath).toBeNull()
    expect(res.source).toBe('none')
    expect(res.plainSummary).toContain('original videos remain safely preserved')
  })

  it('returns ffmpeg_unavailable and cancelled cleanly without touching source videos', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pv-vid-kf-'))
    tempDirs.push(dir)
    const fakeVideo = join(dir, 'clip.mp4')
    const outDir = join(dir, 'frames')
    writeFileSync(fakeVideo, Buffer.from([0, 0, 0, 16, 0x66, 0x74, 0x79, 0x70]))

    const missing = await extractVideoKeyframes({
      sourcePath: fakeVideo,
      outputDir: outDir,
      ffmpegPath: null
    })
    expect(missing.status).toBe('ffmpeg_unavailable')
    expect(missing.frames).toEqual([])

    const ac = new AbortController()
    ac.abort()
    const cancelled = await extractVideoKeyframes({
      sourcePath: fakeVideo,
      outputDir: outDir,
      ffmpegPath: null,
      signal: ac.signal
    })
    expect(cancelled.status).toBe('cancelled')
    expect(cancelled.frames).toEqual([])

    const missingSource = await extractVideoKeyframes({
      sourcePath: join(dir, 'does-not-exist.mp4'),
      outputDir: outDir,
      ffmpegPath: process.execPath
    })
    expect(missingSource.status).toBe('failed')
    expect(missingSource.frames).toEqual([])
  })
})
