/**
 * Personal Vault — Safe On-Device Video Recovery & Playable Copy Wrapper
 *
 * Non-negotiable guarantees:
 * - Never modifies, overwrites, moves, or deletes the original file or verified vault copy.
 * - Uses an exclusive job-owned temp dir (`mkdtempSync`) cleaned up safely on exit/cancel/fail.
 * - Always writes to a unique derived output path inside an explicitly approved output directory.
 * - Uses `spawn` with validated argument arrays (`shell: false`) and `-protocol_whitelist file`.
 * - Verifies recovered output with SHA-256 AND real FFprobe + sample decode (when available)
 *   before reporting success — never claims repair solely because a file exists.
 * - Supports `remux`, `playable_copy`, and `partial_recovery`.
 */

import { spawn } from 'node:child_process'
import { globalFfmpegLimiter } from '../subprocess-budget'
import { createHash, randomUUID } from 'node:crypto'
import {
  createReadStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  statSync
} from 'node:fs'
import { basename, extname, join, resolve } from 'node:path'
import {
  probeVideoWithFfprobe,
  verifyVideoDecodeWithFfmpeg,
  type FfprobeMediaSummary
} from './ffmpeg-manager'

export type VideoRecoveryStatus =
  | 'recovered'
  | 'playable_copy_created'
  | 'partial_recovery'
  | 'unsupported_format'
  | 'unable_to_recover'
  | 'ffmpeg_unavailable'
  | 'cancelled'

export type VideoRecoveryMode = 'remux' | 'playable_copy' | 'partial_recovery'

export interface VideoRecoveryRequest {
  readonly sourcePath: string
  readonly outputDir: string
  readonly mode: VideoRecoveryMode
  readonly ffmpegPath?: string | null
  readonly ffprobePath?: string | null
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
}

export interface VideoRecoveryComparison {
  readonly source: FfprobeMediaSummary | null
  readonly recovered: FfprobeMediaSummary | null
  readonly decodeVerified: boolean
  readonly decodeLevel: 'full_decode' | 'sample_decode' | 'not_checked' | 'failed'
  readonly durationDeltaMs: number | null
  readonly videoStreamPreserved: boolean | null
  readonly audioStreamPreserved: boolean | null
  readonly notes: string
}

export interface VideoRecoveryResult {
  readonly status: VideoRecoveryStatus
  readonly originalPreserved: true
  readonly outputPath: string | null
  readonly outputSha256: string | null
  readonly outputByteSize: number | null
  readonly comparison: VideoRecoveryComparison | null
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
  mode: VideoRecoveryMode
): string {
  const ext = extname(sourcePath)
  const stem =
    basename(sourcePath, ext)
      .replace(/[<>:"/\\|?*]+/g, '_')
      .slice(0, 80) || 'video'
  const suffix =
    mode === 'remux' ? 'recovered' : mode === 'partial_recovery' ? 'partial' : 'playable'
  const unique = randomUUID().slice(0, 8)
  return join(resolve(outputDir), `${stem}.${suffix}.${unique}.mp4`)
}

function buildFfmpegArgs(
  mode: VideoRecoveryMode,
  resolvedSource: string,
  tmpOutPath: string
): string[] {
  const commonPrefix = [
    '-nostdin',
    '-hide_banner',
    '-loglevel',
    'error',
    '-protocol_whitelist',
    'file'
  ]
  if (mode === 'remux') {
    return [
      ...commonPrefix,
      '-i',
      resolvedSource,
      '-c',
      'copy',
      '-movflags',
      '+faststart',
      '-f',
      'mp4',
      '-n',
      tmpOutPath
    ]
  }
  if (mode === 'partial_recovery') {
    return [
      ...commonPrefix,
      '-fflags',
      '+genpts+discardcorrupt',
      '-err_detect',
      'ignore_err',
      '-i',
      resolvedSource,
      '-c:v',
      'libx264',
      '-preset',
      'fast',
      '-crf',
      '22',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-movflags',
      '+faststart',
      '-f',
      'mp4',
      '-n',
      tmpOutPath
    ]
  }
  return [
    ...commonPrefix,
    '-i',
    resolvedSource,
    '-c:v',
    'libx264',
    '-preset',
    'fast',
    '-crf',
    '20',
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'aac',
    '-movflags',
    '+faststart',
    '-f',
    'mp4',
    '-n',
    tmpOutPath
  ]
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
      comparison: null,
      plainSummary: 'Video recovery was cancelled. Your original file was not changed.',
      technicalDetail: 'aborted_before_start'
    }
  }

  const ffmpegBin = request.ffmpegPath?.trim() || null
  let ffmpegOk: boolean
  try {
    ffmpegOk = Boolean(ffmpegBin && existsSync(ffmpegBin) && statSync(ffmpegBin).isFile())
  } catch {
    ffmpegOk = false
  }
  if (!ffmpegOk || !ffmpegBin) {
    return {
      status: 'ffmpeg_unavailable',
      originalPreserved: true,
      outputPath: null,
      outputSha256: null,
      outputByteSize: null,
      comparison: null,
      plainSummary:
        'Video repair and conversion tools aren’t installed in this build yet. Your original video remains safely preserved.',
      technicalDetail: 'ffmpeg_binary_not_present'
    }
  }

  const resolvedSource = resolve(request.sourcePath)
  try {
    const st = statSync(resolvedSource)
    if (!st.isFile() || st.size === 0) {
      return {
        status: 'unable_to_recover',
        originalPreserved: true,
        outputPath: null,
        outputSha256: null,
        outputByteSize: null,
        comparison: null,
        plainSummary:
          'This file is empty or unreadable, so no playable copy could be created. Your original file was not changed.',
        technicalDetail: 'empty_or_non_file_source'
      }
    }
  } catch (err) {
    return {
      status: 'unable_to_recover',
      originalPreserved: true,
      outputPath: null,
      outputSha256: null,
      outputByteSize: null,
      comparison: null,
      plainSummary: 'This file could not be found or opened. Your original record was kept intact.',
      technicalDetail: err instanceof Error ? err.message.slice(0, 256) : 'source_inaccessible'
    }
  }

  const outputDir = resolve(request.outputDir)
  let jobTempDir: string
  try {
    mkdirSync(outputDir, { recursive: true })
    jobTempDir = mkdtempSync(join(outputDir, '.pv-vidjob-'))
  } catch (err) {
    return {
      status: 'unable_to_recover',
      originalPreserved: true,
      outputPath: null,
      outputSha256: null,
      outputByteSize: null,
      comparison: null,
      plainSummary: 'Could not prepare a temporary folder for video recovery.',
      technicalDetail: err instanceof Error ? err.message.slice(0, 256) : 'output_dir_unavailable'
    }
  }

  const outputPath = buildUniqueOutputPath(resolvedSource, outputDir, request.mode)
  const tmpPath = join(jobTempDir, 'output.mp4')

  try {
    const sourceProbe = request.ffprobePath
      ? await probeVideoWithFfprobe(resolvedSource, request.ffprobePath)
      : null

    const args = buildFfmpegArgs(request.mode, resolvedSource, tmpPath)
    const timeoutMs = Math.max(5_000, Math.min(30 * 60_000, request.timeoutMs ?? 120_000))
    let releaseLimiter: (() => void) | null = null
    try {
      releaseLimiter = await globalFfmpegLimiter.acquire('interactive', request.signal)
    } catch {
      return {
        status: request.signal?.aborted ? 'cancelled' : 'unable_to_recover',
        originalPreserved: true,
        outputPath: null,
        outputSha256: null,
        outputByteSize: null,
        comparison: null,
        plainSummary: request.signal?.aborted
          ? 'Video recovery was cancelled. Your original file was not changed.'
          : 'Video recovery is busy. Please try again in a moment.',
        technicalDetail: request.signal?.aborted
          ? 'cancelled_before_spawn'
          : 'ffmpeg_limiter_rejected'
      }
    }

    if (request.signal?.aborted) {
      releaseLimiter?.()
      releaseLimiter = null
      return {
        status: 'cancelled',
        originalPreserved: true,
        outputPath: null,
        outputSha256: null,
        outputByteSize: null,
        comparison: null,
        plainSummary: 'Video recovery was cancelled. Your original file was not changed.',
        technicalDetail: 'cancelled_after_acquire'
      }
    }

    let runOutcome: {
      exitCode: number | null
      stderr: string
      timedOut: boolean
      cancelled: boolean
    }
    try {
      runOutcome = await new Promise<{
        exitCode: number | null
        stderr: string
        timedOut: boolean
        cancelled: boolean
      }>((resolvePromise) => {
        let stderr = ''
        let timedOut = false
        let cancelled = false
        let child: ReturnType<typeof spawn>
        try {
          child = spawn(ffmpegBin, args, { shell: false, stdio: ['ignore', 'ignore', 'pipe'] })
          globalFfmpegLimiter.trackChild(child)
        } catch (err) {
          resolvePromise({
            exitCode: -1,
            stderr: err instanceof Error ? err.message.slice(0, 512) : 'spawn_error',
            timedOut: false,
            cancelled: false
          })
          return
        }
        child.stderr?.on('data', (chunk) => {
          if (stderr.length < 2048) stderr += String(chunk)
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
    } finally {
      releaseLimiter?.()
      releaseLimiter = null
    }

    if (runOutcome.cancelled) {
      return {
        status: 'cancelled',
        originalPreserved: true,
        outputPath: null,
        outputSha256: null,
        outputByteSize: null,
        comparison: null,
        plainSummary: 'Video recovery was cancelled. Your original file was not changed.',
        technicalDetail: 'cancelled_during_run'
      }
    }

    if (
      runOutcome.timedOut ||
      (runOutcome.exitCode !== 0 && request.mode !== 'partial_recovery') ||
      !existsSync(tmpPath)
    ) {
      return {
        status: 'unable_to_recover',
        originalPreserved: true,
        outputPath: null,
        outputSha256: null,
        outputByteSize: null,
        comparison: null,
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
      return {
        status: 'unable_to_recover',
        originalPreserved: true,
        outputPath: null,
        outputSha256: null,
        outputByteSize: null,
        comparison: null,
        plainSummary:
          'No playable video data could be recovered. Your original file was not changed.',
        technicalDetail: 'empty_output'
      }
    }

    // Independently verify output container & streams with FFprobe and decode check
    const recoveredProbe = request.ffprobePath
      ? await probeVideoWithFfprobe(tmpPath, request.ffprobePath)
      : null
    if (recoveredProbe && (!recoveredProbe.containerReadable || !recoveredProbe.hasVideoStream)) {
      return {
        status: 'unable_to_recover',
        originalPreserved: true,
        outputPath: null,
        outputSha256: null,
        outputByteSize: null,
        comparison: {
          source: sourceProbe,
          recovered: recoveredProbe,
          decodeVerified: false,
          decodeLevel: 'failed',
          durationDeltaMs: null,
          videoStreamPreserved: false,
          audioStreamPreserved: null,
          notes: 'Output file did not contain a readable video stream.'
        },
        plainSummary:
          'Recovery produced an unreadable output, so it was discarded. Your original file remains untouched.',
        technicalDetail: recoveredProbe.rawError ?? 'output_missing_video_stream'
      }
    }

    const decodeCheck = await verifyVideoDecodeWithFfmpeg(tmpPath, ffmpegBin, {
      fullDecode: false,
      signal: request.signal
    })
    if (!decodeCheck.ok) {
      if (request.signal?.aborted || decodeCheck.errorDetail === 'cancelled') {
        return {
          status: 'cancelled',
          originalPreserved: true,
          outputPath: null,
          outputSha256: null,
          outputByteSize: null,
          comparison: null,
          plainSummary: 'Video recovery was cancelled. Your original file was not changed.',
          technicalDetail: 'cancelled_during_verify'
        }
      }
      return {
        status: 'unable_to_recover',
        originalPreserved: true,
        outputPath: null,
        outputSha256: null,
        outputByteSize: null,
        comparison: {
          source: sourceProbe,
          recovered: recoveredProbe,
          decodeVerified: false,
          decodeLevel: 'failed',
          durationDeltaMs: null,
          videoStreamPreserved: recoveredProbe?.hasVideoStream ?? null,
          audioStreamPreserved: recoveredProbe?.hasAudioStream ?? null,
          notes: 'Output failed sample frame decoding verification.'
        },
        plainSummary:
          'The recovered copy could not be decoded cleanly, so it was discarded. Your original file remains untouched.',
        technicalDetail: decodeCheck.errorDetail
      }
    }

    const outputSha256 = await sha256File(tmpPath)
    renameSync(tmpPath, outputPath)

    const durationDeltaMs =
      sourceProbe?.durationMs != null && recoveredProbe?.durationMs != null
        ? recoveredProbe.durationMs - sourceProbe.durationMs
        : null
    const videoStreamPreserved =
      sourceProbe && recoveredProbe
        ? sourceProbe.hasVideoStream
          ? recoveredProbe.hasVideoStream
          : true
        : null
    const audioStreamPreserved =
      sourceProbe && recoveredProbe
        ? sourceProbe.hasAudioStream
          ? recoveredProbe.hasAudioStream
          : true
        : null

    const isPartial =
      request.mode === 'partial_recovery' ||
      runOutcome.exitCode !== 0 ||
      (durationDeltaMs !== null && durationDeltaMs < -1500)

    const notesParts: string[] = []
    if (recoveredProbe?.durationMs != null) {
      notesParts.push(`Duration ${(recoveredProbe.durationMs / 1000).toFixed(1)}s`)
    }
    if (recoveredProbe?.widthPx && recoveredProbe?.heightPx) {
      notesParts.push(`${recoveredProbe.widthPx}×${recoveredProbe.heightPx}`)
    }
    if (audioStreamPreserved === false) {
      notesParts.push('audio track could not be preserved')
    }
    if (durationDeltaMs !== null && Math.abs(durationDeltaMs) > 500) {
      notesParts.push(`duration difference ${(durationDeltaMs / 1000).toFixed(1)}s vs original`)
    }

    const comparison: VideoRecoveryComparison = {
      source: sourceProbe,
      recovered: recoveredProbe,
      decodeVerified: true,
      decodeLevel: decodeCheck.level,
      durationDeltaMs,
      videoStreamPreserved,
      audioStreamPreserved,
      notes: notesParts.length > 0 ? notesParts.join(' · ') : 'Playable video verified'
    }

    const status: VideoRecoveryStatus = isPartial
      ? 'partial_recovery'
      : request.mode === 'remux'
        ? 'recovered'
        : 'playable_copy_created'

    const verifiedWith = recoveredProbe ? 'FFprobe and decoding' : 'sample decoding'
    return {
      status,
      originalPreserved: true,
      outputPath,
      outputSha256,
      outputByteSize: outStat.size,
      comparison,
      plainSummary: isPartial
        ? 'A partially recovered playable copy was created and verified. Your original file remains untouched.'
        : request.mode === 'remux'
          ? `A recovered copy was created and verified with ${verifiedWith}. Your original file remains untouched.`
          : `A playable copy was created and verified with ${verifiedWith}. Your original file remains untouched.`,
      technicalDetail:
        runOutcome.exitCode !== 0 ? runOutcome.stderr || `exit_${runOutcome.exitCode}` : null
    }
  } finally {
    try {
      rmSync(jobTempDir, { recursive: true, force: true })
    } catch {
      // best effort cleanup of exclusive job temp dir
    }
  }
}
