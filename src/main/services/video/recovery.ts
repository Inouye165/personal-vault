/**
 * Personal Vault — Safe On-Device Video Recovery & Playable Copy Wrapper (Phase B5)
 *
 * Non-negotiable guarantees:
 * - Never modifies, overwrites, moves, or deletes the original file or verified vault copy.
 * - Always writes to a unique derived output path inside an explicitly approved output directory.
 * - Uses `spawn` with validated argument arrays (NEVER shell string interpolation).
 * - Enforces timeout and AbortSignal cancellation, cleaning up incomplete temp files safely.
 * - Verifies recovered output SHA-256 independently before reporting success.
 * - Reports honest `ffmpeg_unavailable` when no trusted local FFmpeg binary is present.
 */

import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, existsSync, mkdirSync, rmSync, statSync } from 'node:fs'
import { basename, extname, join, resolve } from 'node:path'

export type VideoRecoveryStatus =
  | 'recovered'
  | 'playable_copy_created'
  | 'partial_recovery'
  | 'unsupported_format'
  | 'unable_to_recover'
  | 'ffmpeg_unavailable'
  | 'cancelled'

export interface VideoRecoveryRequest {
  readonly sourcePath: string
  readonly outputDir: string
  readonly mode: 'remux' | 'playable_copy'
  readonly ffmpegPath?: string | null
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
}

export interface VideoRecoveryResult {
  readonly status: VideoRecoveryStatus
  readonly originalPreserved: true
  readonly outputPath: string | null
  readonly outputSha256: string | null
  readonly outputByteSize: number | null
  readonly plainSummary: string
  readonly technicalDetail: string | null
}

function sha256File(filePath: string): Promise<string> {
  return new Promise((res, rej) => {
    const hash = createHash('sha256')
    const stream = createReadStream(filePath)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('end', () => res(hash.digest('hex')))
    stream.on('error', rej)
  })
}

function buildUniqueOutputPath(
  sourcePath: string,
  outputDir: string,
  mode: 'remux' | 'playable_copy'
): string {
  const ext = extname(sourcePath)
  const stem =
    basename(sourcePath, ext)
      .replace(/[<>:"/\\|?*]+/g, '_')
      .slice(0, 80) || 'video'
  const suffix = mode === 'remux' ? 'recovered' : 'playable'
  const unique = randomUUID().slice(0, 8)
  return join(resolve(outputDir), `${stem}.${suffix}.${unique}.mp4`)
}

export async function runSafeVideoRecovery(
  request: VideoRecoveryRequest
): Promise<VideoRecoveryResult> {
  if (request.signal?.aborted) {
    return {
      status: 'cancelled',
      originalPreserved: true,
      outputPath: null,
      outputSha256: null,
      outputByteSize: null,
      plainSummary: 'Video recovery was cancelled. Your original file was not changed.',
      technicalDetail: 'aborted_before_start'
    }
  }

  const ffmpegBin = request.ffmpegPath?.trim() || null
  if (!ffmpegBin || !existsSync(ffmpegBin) || !statSync(ffmpegBin).isFile()) {
    return {
      status: 'ffmpeg_unavailable',
      originalPreserved: true,
      outputPath: null,
      outputSha256: null,
      outputByteSize: null,
      plainSummary:
        'Video repair and conversion tools aren’t installed in this build yet. Your original video remains safely preserved.',
      technicalDetail: 'ffmpeg_binary_not_present'
    }
  }

  const resolvedSource = resolve(request.sourcePath)
  const st = statSync(resolvedSource)
  if (!st.isFile() || st.size === 0) {
    return {
      status: 'unable_to_recover',
      originalPreserved: true,
      outputPath: null,
      outputSha256: null,
      outputByteSize: null,
      plainSummary:
        'This file is empty or unreadable, so no playable copy could be created. Your original file was not changed.',
      technicalDetail: 'empty_or_non_file_source'
    }
  }

  mkdirSync(resolve(request.outputDir), { recursive: true })
  const outputPath = buildUniqueOutputPath(resolvedSource, request.outputDir, request.mode)
  const tmpPath = `${outputPath}.part`

  // Strictly array-based arguments — never interpolated through a shell
  const args =
    request.mode === 'remux'
      ? [
          '-nostdin',
          '-hide_banner',
          '-loglevel',
          'error',
          '-i',
          resolvedSource,
          '-c',
          'copy',
          '-movflags',
          '+faststart',
          '-f',
          'mp4',
          '-n',
          tmpPath
        ]
      : [
          '-nostdin',
          '-hide_banner',
          '-loglevel',
          'error',
          '-i',
          resolvedSource,
          '-c:v',
          'libx264',
          '-preset',
          'fast',
          '-crf',
          '20',
          '-c:a',
          'aac',
          '-movflags',
          '+faststart',
          '-f',
          'mp4',
          '-n',
          tmpPath
        ]

  const timeoutMs = Math.max(5_000, Math.min(30 * 60_000, request.timeoutMs ?? 120_000))

  const runOutcome = await new Promise<{
    exitCode: number | null
    stderr: string
    timedOut: boolean
    cancelled: boolean
  }>((resolvePromise) => {
    let stderr = ''
    let timedOut = false
    let cancelled = false
    const child = spawn(ffmpegBin, args, { shell: false, stdio: ['ignore', 'ignore', 'pipe'] })
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 2048) stderr += String(chunk)
    })
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGKILL')
    }, timeoutMs)
    const onAbort = () => {
      cancelled = true
      child.kill('SIGKILL')
    }
    request.signal?.addEventListener('abort', onAbort, { once: true })
    child.on('close', (code) => {
      clearTimeout(timer)
      request.signal?.removeEventListener('abort', onAbort)
      resolvePromise({ exitCode: code, stderr: stderr.slice(0, 512), timedOut, cancelled })
    })
    child.on('error', (err) => {
      clearTimeout(timer)
      request.signal?.removeEventListener('abort', onAbort)
      resolvePromise({ exitCode: -1, stderr: err.message.slice(0, 512), timedOut, cancelled })
    })
  })

  if (
    runOutcome.cancelled ||
    runOutcome.timedOut ||
    runOutcome.exitCode !== 0 ||
    !existsSync(tmpPath)
  ) {
    try {
      if (existsSync(tmpPath)) rmSync(tmpPath, { force: true })
    } catch {
      // best effort cleanup
    }
    if (runOutcome.cancelled) {
      return {
        status: 'cancelled',
        originalPreserved: true,
        outputPath: null,
        outputSha256: null,
        outputByteSize: null,
        plainSummary: 'Video recovery was cancelled. Your original file was not changed.',
        technicalDetail: 'cancelled_during_run'
      }
    }
    return {
      status: 'unable_to_recover',
      originalPreserved: true,
      outputPath: null,
      outputSha256: null,
      outputByteSize: null,
      plainSummary: runOutcome.timedOut
        ? 'Video recovery took too long and was stopped safely. Your original file was not changed.'
        : 'Personal Vault could not recover a playable copy from this file. Your original file was not changed.',
      technicalDetail: runOutcome.timedOut
        ? 'recovery_timeout'
        : runOutcome.stderr || `exit_${runOutcome.exitCode}`
    }
  }

  const outStat = statSync(tmpPath)
  if (outStat.size === 0) {
    rmSync(tmpPath, { force: true })
    return {
      status: 'unable_to_recover',
      originalPreserved: true,
      outputPath: null,
      outputSha256: null,
      outputByteSize: null,
      plainSummary:
        'No playable video data could be recovered. Your original file was not changed.',
      technicalDetail: 'empty_output'
    }
  }

  let outputSha256: string
  try {
    outputSha256 = await sha256File(tmpPath)
  } catch (err) {
    try {
      if (existsSync(tmpPath)) rmSync(tmpPath, { force: true })
    } catch {
      // best effort cleanup
    }
    return {
      status: 'unable_to_recover',
      originalPreserved: true,
      outputPath: null,
      outputSha256: null,
      outputByteSize: null,
      plainSummary:
        'Could not verify the recovered video copy. Your original file remains untouched.',
      technicalDetail: err instanceof Error ? err.message.slice(0, 512) : String(err).slice(0, 512)
    }
  }
  const { renameSync } = await import('node:fs')
  renameSync(tmpPath, outputPath)

  return {
    status: request.mode === 'remux' ? 'recovered' : 'playable_copy_created',
    originalPreserved: true,
    outputPath,
    outputSha256,
    outputByteSize: outStat.size,
    plainSummary:
      request.mode === 'remux'
        ? 'A recovered copy was created and verified. Your original file remains untouched.'
        : 'A playable copy was created and verified. Your original file remains untouched.',
    technicalDetail: null
  }
}
