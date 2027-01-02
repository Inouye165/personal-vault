/**
 * Personal Vault — Safe Video Keyframe Extractor for Recognition & Search
 *
 * - Samples bounded representative frames strictly read-only.
 * - Creates an EXCLUSIVE job-owned temp subdirectory (`mkdtempSync`) inside `outputDir`.
 * - Never deletes caller-owned files or unrelated `frame-*.jpg` entries.
 * - Uses validated array args (`shell: false`), `-protocol_whitelist file`, and `-n`.
 */

import { spawn } from 'node:child_process'
import { globalFfmpegLimiter } from '../subprocess-budget'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'

export interface ExtractedVideoKeyframe {
  readonly frameIndex: number
  readonly timestampMs: number
  readonly filePath: string
  readonly byteSize: number
}

export interface VideoKeyframeExtractionResult {
  readonly status: 'ok' | 'ffmpeg_unavailable' | 'cancelled' | 'failed'
  readonly jobTempDir: string | null
  readonly frames: readonly ExtractedVideoKeyframe[]
  readonly plainSummary: string
  readonly technicalDetail: string | null
}

export function cleanupKeyframeJobDir(jobTempDir: string | null): void {
  if (!jobTempDir) return
  try {
    rmSync(jobTempDir, { recursive: true, force: true })
  } catch {
    // best-effort cleanup of job-owned temp dir only
  }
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
      jobTempDir: null,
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
        jobTempDir: null,
        frames: [],
        plainSummary:
          'Video frame analysis tools aren’t installed in this build yet. Your original video remains safely preserved.',
        technicalDetail: 'ffmpeg_binary_not_present'
      }
    }
  } catch {
    return {
      status: 'ffmpeg_unavailable',
      jobTempDir: null,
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
        jobTempDir: null,
        frames: [],
        plainSummary: 'This video file is empty or unreadable.',
        technicalDetail: 'empty_or_non_file_source'
      }
    }
  } catch (err) {
    return {
      status: 'failed',
      jobTempDir: null,
      frames: [],
      plainSummary: 'This video file could not be found or opened.',
      technicalDetail: err instanceof Error ? err.message.slice(0, 256) : 'source_inaccessible'
    }
  }

  const parentDir = resolve(options.outputDir)
  let jobTempDir: string
  try {
    mkdirSync(parentDir, { recursive: true })
    jobTempDir = mkdtempSync(join(parentDir, 'pv-kf-'))
  } catch (err) {
    return {
      status: 'failed',
      jobTempDir: null,
      frames: [],
      plainSummary: 'Could not prepare a temporary folder for video frame analysis.',
      technicalDetail: err instanceof Error ? err.message.slice(0, 256) : 'output_dir_unavailable'
    }
  }

  const maxFrames = Math.max(1, Math.min(20, Math.floor(options.maxFrames ?? 6)))
  const maxLongEdge = Math.max(160, Math.min(1024, Math.floor(options.maxLongEdgePx ?? 768)))
  const durationMs =
    typeof options.durationMs === 'number' && Number.isFinite(options.durationMs)
      ? options.durationMs
      : null
  const fps =
    durationMs !== null && durationMs > 1_000
      ? Math.max(0.05, maxFrames / (durationMs / 1000))
      : 0.5
  const pattern = join(jobTempDir, 'frame-%03d.jpg')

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
  let releaseLimiter: (() => void) | null = null
  try {
    releaseLimiter = await globalFfmpegLimiter.acquire('background', options.signal)
  } catch {
    cleanupKeyframeJobDir(jobTempDir)
    const isCancelled = Boolean(options.signal?.aborted)
    return {
      status: isCancelled ? 'cancelled' : 'failed',
      jobTempDir: null,
      frames: [],
      plainSummary: isCancelled
        ? 'Video frame analysis was cancelled. Your original video was not changed.'
        : 'Video frame analysis is busy. Please try again in a moment.',
      technicalDetail: isCancelled ? 'cancelled_before_spawn' : 'ffmpeg_limiter_rejected'
    }
  }
  if (options.signal?.aborted) {
    releaseLimiter?.()
    releaseLimiter = null
    cleanupKeyframeJobDir(jobTempDir)
    return {
      status: 'cancelled',
      jobTempDir: null,
      frames: [],
      plainSummary: 'Video frame analysis was cancelled. Your original video was not changed.',
      technicalDetail: 'cancelled_after_acquire'
    }
  }
  const outcome = await new Promise<{
    exitCode: number | null
    stderr: string
    cancelled: boolean
    timedOut: boolean
  }>((resolvePromise) => {
    let stderr = ''
    let cancelled = false
    let timedOut = false
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(ffmpegBin, args, { shell: false, stdio: ['ignore', 'ignore', 'pipe'] })
      globalFfmpegLimiter.trackChild(child)
    } catch (err) {
      releaseLimiter?.()
      releaseLimiter = null
      resolvePromise({
        exitCode: -1,
        stderr: err instanceof Error ? err.message.slice(0, 512) : 'spawn_error',
        cancelled: false,
        timedOut: false
      })
      return
    }
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < 1024) stderr += String(chunk)
    })
    const timer = setTimeout(() => {
      timedOut = true
      try {
        child.kill('SIGKILL')
      } catch {
        // ignore
      }
    }, timeoutMs)
    const onAbort = () => {
      cancelled = true
      try {
        child.kill('SIGKILL')
      } catch {
        // ignore
      }
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })
    child.on('error', (err) => {
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      releaseLimiter?.()
      releaseLimiter = null
      resolvePromise({ exitCode: -1, stderr: err.message.slice(0, 512), cancelled, timedOut })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      releaseLimiter?.()
      releaseLimiter = null
      resolvePromise({ exitCode: code, stderr: stderr.slice(0, 512), cancelled, timedOut })
    })
  })

  if (outcome.cancelled) {
    cleanupKeyframeJobDir(jobTempDir)
    return {
      status: 'cancelled',
      jobTempDir: null,
      frames: [],
      plainSummary: 'Video frame analysis was cancelled. Your original video was not changed.',
      technicalDetail: 'cancelled_during_run'
    }
  }

  let files: string[]
  try {
    files = readdirSync(jobTempDir)
      .filter((name) => /^frame-\d{3}\.jpg$/i.test(name))
      .sort()
  } catch {
    files = []
  }

  if (outcome.timedOut || outcome.exitCode !== 0 || files.length === 0) {
    cleanupKeyframeJobDir(jobTempDir)
    return {
      status: 'failed',
      jobTempDir: null,
      frames: [],
      plainSummary: outcome.timedOut
        ? 'Video frame analysis took too long and was stopped safely.'
        : 'Could not extract preview frames from this video.',
      technicalDetail: outcome.timedOut ? 'timeout' : outcome.stderr || `exit_${outcome.exitCode}`
    }
  }

  const frames: ExtractedVideoKeyframe[] = []
  const stepMs = durationMs !== null && durationMs > 0 ? durationMs / files.length : 2_000
  for (let idx = 0; idx < files.length; idx++) {
    const name = files[idx]
    if (!name) continue
    const filePath = join(jobTempDir, name)
    try {
      frames.push({
        frameIndex: idx,
        timestampMs: Math.round(idx * stepMs),
        filePath,
        byteSize: statSync(filePath).size
      })
    } catch {
      // skip vanished frame file
    }
  }

  return {
    status: 'ok',
    jobTempDir,
    frames,
    plainSummary: `Extracted ${frames.length} preview frame${frames.length === 1 ? '' : 's'} for on-device recognition.`,
    technicalDetail: null
  }
}
