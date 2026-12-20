/**
 * Personal Vault — Safe Video Keyframe Extractor for Recognition & Search
 *
 * Samples bounded keyframes strictly read-only into a caller-supplied
 * disposable temp directory using validated array args (never a shell).
 */

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'

export interface ExtractedVideoKeyframe {
  readonly frameIndex: number
  readonly filePath: string
  readonly byteSize: number
}

export interface VideoKeyframeExtractionResult {
  readonly status: 'ok' | 'ffmpeg_unavailable' | 'cancelled' | 'failed'
  readonly frames: readonly ExtractedVideoKeyframe[]
  readonly plainSummary: string
  readonly technicalDetail: string | null
}

export async function extractVideoKeyframes(options: {
  readonly sourcePath: string
  readonly outputDir: string
  readonly ffmpegPath?: string | null
  readonly maxFrames?: number
  readonly maxLongEdgePx?: number
  readonly durationMs?: number | null
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
}): Promise<VideoKeyframeExtractionResult> {
  if (options.signal?.aborted) {
    return {
      status: 'cancelled',
      frames: [],
      plainSummary: 'Video frame analysis was cancelled. Your original video was not changed.',
      technicalDetail: 'aborted_before_start'
    }
  }

  const ffmpegBin = options.ffmpegPath?.trim() || null
  try {
    if (!ffmpegBin || !existsSync(ffmpegBin) || !statSync(ffmpegBin).isFile()) {
      return {
        status: 'ffmpeg_unavailable',
        frames: [],
        plainSummary:
          'Video frame analysis tools aren’t installed in this build yet. Your original video remains safely preserved.',
        technicalDetail: 'ffmpeg_binary_not_present'
      }
    }
  } catch {
    return {
      status: 'ffmpeg_unavailable',
      frames: [],
      plainSummary:
        'Video frame analysis tools aren’t installed in this build yet. Your original video remains safely preserved.',
      technicalDetail: 'ffmpeg_binary_inaccessible'
    }
  }

  const resolvedSource = resolve(options.sourcePath)
  try {
    const st = statSync(resolvedSource)
    if (!st.isFile() || st.size === 0) {
      return {
        status: 'failed',
        frames: [],
        plainSummary: 'This video file is empty or unreadable.',
        technicalDetail: 'empty_or_non_file_source'
      }
    }
  } catch (err) {
    return {
      status: 'failed',
      frames: [],
      plainSummary: 'This video file could not be found or opened.',
      technicalDetail: err instanceof Error ? err.message.slice(0, 256) : 'source_inaccessible'
    }
  }

  const outDir = resolve(options.outputDir)
  try {
    mkdirSync(outDir, { recursive: true })
  } catch (err) {
    return {
      status: 'failed',
      frames: [],
      plainSummary: 'Could not prepare a temporary folder for video frame analysis.',
      technicalDetail: err instanceof Error ? err.message.slice(0, 256) : 'output_dir_unavailable'
    }
  }

  const cleanupFrameFiles = (dir: string): void => {
    try {
      for (const name of readdirSync(dir)) {
        if (/^frame-\d{3}\.jpg$/i.test(name)) {
          try {
            rmSync(join(dir, name), { force: true })
          } catch {
            // ignore individual cleanup failure
          }
        }
      }
    } catch {
      // ignore cleanup error
    }
  }

  const maxFrames = Math.max(1, Math.min(20, Math.floor(options.maxFrames ?? 6)))
  const maxLongEdge = Math.max(160, Math.min(1024, Math.floor(options.maxLongEdgePx ?? 512)))
  const durationMs =
    typeof options.durationMs === 'number' && Number.isFinite(options.durationMs)
      ? options.durationMs
      : null
  const fps =
    durationMs !== null && durationMs > 1_000
      ? Math.max(0.05, maxFrames / (durationMs / 1000))
      : 0.5
  const pattern = join(outDir, 'frame-%03d.jpg')

  const args = [
    '-nostdin',
    '-hide_banner',
    '-loglevel',
    'error',
    '-protocol_whitelist',
    'file',
    '-i',
    resolvedSource,
    '-vf',
    `fps=${fps.toFixed(4)},scale='min(${maxLongEdge},iw)':'min(${maxLongEdge},ih)':force_original_aspect_ratio=decrease`,
    '-frames:v',
    String(maxFrames),
    '-q:v',
    '4',
    '-n',
    pattern
  ]

  const timeoutMs = Math.max(5_000, Math.min(5 * 60_000, options.timeoutMs ?? 60_000))
  const outcome = await new Promise<{
    exitCode: number | null
    stderr: string
    cancelled: boolean
    timedOut: boolean
  }>((resolvePromise) => {
    let stderr = ''
    let cancelled = false
    let timedOut = false
    const child = spawn(ffmpegBin, args, { shell: false, stdio: ['ignore', 'ignore', 'pipe'] })
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 1024) stderr += String(chunk)
    })
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGKILL')
    }, timeoutMs)
    const onAbort = () => {
      cancelled = true
      child.kill('SIGKILL')
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })
    child.on('error', (err) => {
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      resolvePromise({ exitCode: -1, stderr: err.message.slice(0, 512), cancelled, timedOut })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      resolvePromise({ exitCode: code, stderr: stderr.slice(0, 512), cancelled, timedOut })
    })
  })

  if (outcome.cancelled) {
    cleanupFrameFiles(outDir)
    return {
      status: 'cancelled',
      frames: [],
      plainSummary: 'Video frame analysis was cancelled. Your original video was not changed.',
      technicalDetail: 'cancelled_during_run'
    }
  }

  let files: string[]
  try {
    files = readdirSync(outDir)
      .filter((name) => /^frame-\d{3}\.jpg$/i.test(name))
      .sort()
  } catch {
    files = []
  }

  if (outcome.exitCode !== 0 || files.length === 0) {
    cleanupFrameFiles(outDir)
    return {
      status: 'failed',
      frames: [],
      plainSummary: outcome.timedOut
        ? 'Video frame analysis took too long and was stopped safely.'
        : 'Could not extract preview frames from this video.',
      technicalDetail: outcome.timedOut ? 'timeout' : outcome.stderr || `exit_${outcome.exitCode}`
    }
  }

  const frames: ExtractedVideoKeyframe[] = []
  for (let idx = 0; idx < files.length; idx++) {
    const name = files[idx]
    if (!name) continue
    const filePath = join(outDir, name)
    try {
      frames.push({
        frameIndex: idx,
        filePath,
        byteSize: statSync(filePath).size
      })
    } catch {
      // skip vanished frame file
    }
  }

  return {
    status: 'ok',
    frames,
    plainSummary: `Extracted ${frames.length} preview frame${frames.length === 1 ? '' : 's'} for on-device recognition.`,
    technicalDetail: null
  }
}
