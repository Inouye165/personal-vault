/**
 * Personal Vault — Trusted Local FFmpeg / FFprobe Binary Resolver & Probe
 *
 * - Verifies `ffmpeg` and `ffprobe` independently via `-version` probe (shell: false).
 * - Never reports `available: true` unless BOTH binaries are verified.
 * - Does NOT silently trust arbitrary PATH executables in production.
 * - Requires and validates `ffmpeg-manifest.json` SHA-256 alongside bundled/managed/dev-cache binaries (fails closed if missing).
 * - Exposes granular capabilities: mediaInspection, videoDecoding, videoConversion,
 *   videoRepair, and keyframeExtraction.
 */

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs'
import { delimiter, join, resolve } from 'node:path'
import { globalFfmpegLimiter } from '../subprocess-budget'

export interface VideoToolCapabilities {
  readonly mediaInspection: boolean
  readonly videoDecoding: boolean
  readonly videoConversion: boolean
  readonly videoRepair: boolean
  readonly keyframeExtraction: boolean
}

export interface FfmpegResolution {
  readonly available: boolean
  readonly ffmpegPath: string | null
  readonly ffprobePath: string | null
  readonly ffmpegVersion: string | null
  readonly ffprobeVersion: string | null
  readonly version: string | null
  readonly source: 'env' | 'bundled' | 'managed' | 'dev_cache' | 'path' | 'none'
  readonly integrityVerified: boolean
  readonly capabilities: VideoToolCapabilities
  readonly plainSummary: string
}

export interface FfprobeMediaSummary {
  readonly containerReadable: boolean
  readonly formatName: string | null
  readonly durationMs: number | null
  readonly hasVideoStream: boolean
  readonly hasAudioStream: boolean
  readonly videoCodec: string | null
  readonly audioCodec: string | null
  readonly widthPx: number | null
  readonly heightPx: number | null
  readonly rotationDeg: number | null
  readonly frameRateFps: number | null
  readonly captureDateMs?: number | null
  readonly captureCalendarDate?: string | null
  readonly captureDateSource?: string | null
  readonly rawError: string | null
}

const shaCache = new Map<string, string>()
const shaInFlight = new Map<string, Promise<string>>()

function sha256FileCached(filePath: string): Promise<string> {
  const st = statSync(filePath)
  const key = `${resolve(filePath)}:${st.size}:${st.mtimeMs}`
  const cached = shaCache.get(key)
  if (cached) return Promise.resolve(cached)
  const inFlight = shaInFlight.get(key)
  if (inFlight) return inFlight

  const promise = new Promise<string>((resolvePromise, rejectPromise) => {
    const hash = createHash('sha256')
    const stream = createReadStream(filePath, { highWaterMark: 256 * 1024 })
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('error', (err) => rejectPromise(err))
    stream.on('end', () => {
      const digest = hash.digest('hex').toLowerCase()
      if (shaCache.size > 32) shaCache.clear()
      shaCache.set(key, digest)
      resolvePromise(digest)
    })
  }).finally(() => {
    shaInFlight.delete(key)
  })

  shaInFlight.set(key, promise)
  return promise
}

function findInPath(binaryName: string): string | null {
  const pathEnv = process.env.PATH ?? ''
  const dirs = pathEnv.split(delimiter).filter(Boolean)
  for (const dir of dirs) {
    const candidate = join(dir, binaryName)
    try {
      if (existsSync(candidate) && statSync(candidate).isFile()) {
        return resolve(candidate)
      }
    } catch {
      // ignore inaccessible PATH entry
    }
  }
  return null
}

function isReadableFile(filePath: string | null | undefined): filePath is string {
  if (!filePath || !filePath.trim()) return false
  try {
    return existsSync(filePath) && statSync(filePath).isFile()
  } catch {
    return false
  }
}

function probeVersion(binPath: string, timeoutMs = 5_000): Promise<string | null> {
  return new Promise((resolvePromise) => {
    let stdout = ''
    let settled = false
    const finish = (value: string | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolvePromise(value)
    }
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(binPath, ['-version'], {
        shell: false,
        stdio: ['ignore', 'pipe', 'ignore']
      })
    } catch {
      finish(null)
      return
    }
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {
        // ignore
      }
      finish(null)
    }, timeoutMs)

    child.stdout?.on('data', (chunk) => {
      if (stdout.length < 256) stdout = (stdout + String(chunk)).slice(0, 256)
    })
    child.on('error', () => finish(null))
    child.on('close', (code) => {
      if (code !== 0) {
        finish(null)
        return
      }
      const firstLine = stdout.split(/\r?\n/)[0]?.trim() ?? ''
      finish(firstLine || null)
    })
  })
}

async function verifyManifestSha256(
  dir: string,
  exeName: string,
  filePath: string
): Promise<boolean> {
  const manifestPath = join(dir, 'ffmpeg-manifest.json')
  if (!existsSync(manifestPath)) return false
  try {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      binaries?: Record<string, { sha256?: string }>
    }
    const expected = manifest.binaries?.[exeName]?.sha256?.toLowerCase()
    if (!expected) return false
    return (await sha256FileCached(filePath)) === expected
  } catch {
    return false
  }
}

function buildSummary(caps: VideoToolCapabilities): string {
  if (caps.videoRepair && caps.mediaInspection) {
    return 'Video checking, repair, conversion, and frame analysis are ready on this computer.'
  }
  if (caps.videoDecoding && !caps.mediaInspection) {
    return 'Video tools are partially available: conversion works, but full video verification requires FFprobe. Your original videos remain safely preserved.'
  }
  if (caps.mediaInspection && !caps.videoDecoding) {
    return 'Video checking is available, but repair and conversion require FFmpeg. Your original videos remain safely preserved.'
  }
  return 'Video repair and conversion tools aren’t installed in this build yet. Your original videos remain safely preserved.'
}

export async function resolveLocalFfmpeg(options?: {
  readonly resourcesPath?: string | null
  readonly userDataDir?: string | null
  readonly isPackaged?: boolean
  readonly allowPathFallback?: boolean
}): Promise<FfmpegResolution> {
  const exe = process.platform === 'win32' ? '.exe' : ''
  const ffmpegName = `ffmpeg${exe}`
  const ffprobeName = `ffprobe${exe}`
  const allowPath = options?.allowPathFallback === true

  const candidates: Array<{
    readonly source: 'env' | 'bundled' | 'managed' | 'dev_cache' | 'path'
    readonly dir: string | null
    readonly ffmpegPath: string | null
    readonly ffprobePath: string | null
    readonly requireManifest: boolean
  }> = [
    ...(!options?.isPackaged
      ? [
          {
            source: 'env' as const,
            dir: null,
            ffmpegPath: process.env.PV_FFMPEG_PATH?.trim() || null,
            ffprobePath: process.env.PV_FFPROBE_PATH?.trim() || null,
            requireManifest: false
          }
        ]
      : []),
    ...(options?.resourcesPath
      ? [
          {
            source: 'bundled' as const,
            dir: join(options.resourcesPath, 'bin'),
            ffmpegPath: join(options.resourcesPath, 'bin', ffmpegName),
            ffprobePath: join(options.resourcesPath, 'bin', ffprobeName),
            requireManifest: true
          }
        ]
      : []),
    ...(options?.userDataDir
      ? [
          {
            source: 'managed' as const,
            dir: join(options.userDataDir, 'tools', 'ffmpeg'),
            ffmpegPath: join(options.userDataDir, 'tools', 'ffmpeg', ffmpegName),
            ffprobePath: join(options.userDataDir, 'tools', 'ffmpeg', ffprobeName),
            requireManifest: true
          }
        ]
      : []),
    ...(!options?.isPackaged
      ? [
          {
            source: 'dev_cache' as const,
            dir: join(process.cwd(), 'build', 'ffmpeg-win-x64'),
            ffmpegPath: join(process.cwd(), 'build', 'ffmpeg-win-x64', ffmpegName),
            ffprobePath: join(process.cwd(), 'build', 'ffmpeg-win-x64', ffprobeName),
            requireManifest: true
          }
        ]
      : []),
    ...(allowPath
      ? [
          {
            source: 'path' as const,
            dir: null,
            ffmpegPath: findInPath(ffmpegName),
            ffprobePath: findInPath(ffprobeName),
            requireManifest: false
          }
        ]
      : [])
  ]

  for (const candidate of candidates) {
    let validFfmpeg: string | null = null
    let ffmpegVersion: string | null = null
    let ffmpegShaOk: boolean | null = null

    if (isReadableFile(candidate.ffmpegPath)) {
      if (candidate.requireManifest && candidate.dir) {
        ffmpegShaOk = await verifyManifestSha256(candidate.dir, ffmpegName, candidate.ffmpegPath)
      }
      if (ffmpegShaOk !== false) {
        const ver = await probeVersion(candidate.ffmpegPath)
        if (ver) {
          validFfmpeg = resolve(candidate.ffmpegPath)
          ffmpegVersion = ver
        }
      }
    }

    let validFfprobe: string | null = null
    let ffprobeVersion: string | null = null
    let ffprobeShaOk: boolean | null = null

    if (isReadableFile(candidate.ffprobePath)) {
      if (candidate.requireManifest && candidate.dir) {
        ffprobeShaOk = await verifyManifestSha256(candidate.dir, ffprobeName, candidate.ffprobePath)
      }
      if (ffprobeShaOk !== false) {
        const ver = await probeVersion(candidate.ffprobePath)
        if (ver) {
          validFfprobe = resolve(candidate.ffprobePath)
          ffprobeVersion = ver
        }
      }
    }

    if (validFfmpeg || validFfprobe) {
      const capabilities: VideoToolCapabilities = {
        mediaInspection: Boolean(validFfprobe),
        videoDecoding: Boolean(validFfmpeg),
        videoConversion: Boolean(validFfmpeg),
        videoRepair: Boolean(validFfmpeg && validFfprobe),
        keyframeExtraction: Boolean(validFfmpeg)
      }
      const integrityVerified = Boolean(
        (!validFfmpeg || ffmpegShaOk === true) && (!validFfprobe || ffprobeShaOk === true)
      )
      return {
        available: Boolean(validFfmpeg && validFfprobe),
        ffmpegPath: validFfmpeg,
        ffprobePath: validFfprobe,
        ffmpegVersion,
        ffprobeVersion,
        version: ffmpegVersion ?? ffprobeVersion,
        source: candidate.source,
        integrityVerified,
        capabilities,
        plainSummary: buildSummary(capabilities)
      }
    }
  }

  const noneCaps: VideoToolCapabilities = {
    mediaInspection: false,
    videoDecoding: false,
    videoConversion: false,
    videoRepair: false,
    keyframeExtraction: false
  }
  return {
    available: false,
    ffmpegPath: null,
    ffprobePath: null,
    ffmpegVersion: null,
    ffprobeVersion: null,
    version: null,
    source: 'none',
    integrityVerified: false,
    capabilities: noneCaps,
    plainSummary: buildSummary(noneCaps)
  }
}

export async function probeVideoWithFfprobe(
  filePath: string,
  ffprobePath: string,
  timeoutMs = 15_000
): Promise<FfprobeMediaSummary> {
  if (!isReadableFile(ffprobePath) || !isReadableFile(filePath)) {
    return {
      containerReadable: false,
      formatName: null,
      durationMs: null,
      hasVideoStream: false,
      hasAudioStream: false,
      videoCodec: null,
      audioCodec: null,
      widthPx: null,
      heightPx: null,
      rotationDeg: null,
      frameRateFps: null,
      rawError: !isReadableFile(ffprobePath) ? 'ffprobe_missing' : 'source_missing'
    }
  }

  const args = [
    '-v',
    'error',
    '-protocol_whitelist',
    'file',
    '-print_format',
    'json',
    '-show_format',
    '-show_streams',
    resolve(filePath)
  ]

  let releaseLimiter: (() => void) | null = null
  try {
    releaseLimiter = await globalFfmpegLimiter.acquire('interactive')
  } catch {
    return {
      containerReadable: false,
      formatName: null,
      durationMs: null,
      hasVideoStream: false,
      hasAudioStream: false,
      videoCodec: null,
      audioCodec: null,
      widthPx: null,
      heightPx: null,
      rotationDeg: null,
      frameRateFps: null,
      rawError: 'ffprobe_limiter_rejected'
    }
  }

  return new Promise((resolvePromise) => {
    let stdout = ''
    let stderr = ''
    let settled = false
    let timedOutOutcome: FfprobeMediaSummary | null = null
    let killFallbackTimer: ReturnType<typeof setTimeout> | null = null
    const finish = (summary: FfprobeMediaSummary) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (killFallbackTimer) {
        clearTimeout(killFallbackTimer)
        killFallbackTimer = null
      }
      releaseLimiter?.()
      releaseLimiter = null
      resolvePromise(summary)
    }

    let child: ReturnType<typeof spawn>
    try {
      child = spawn(ffprobePath, args, {
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe']
      })
      globalFfmpegLimiter.trackChild(child)
    } catch (err) {
      finish({
        containerReadable: false,
        formatName: null,
        durationMs: null,
        hasVideoStream: false,
        hasAudioStream: false,
        videoCodec: null,
        audioCodec: null,
        widthPx: null,
        heightPx: null,
        rotationDeg: null,
        frameRateFps: null,
        rawError: err instanceof Error ? err.message.slice(0, 256) : 'spawn_error'
      })
      return
    }

    const timer = setTimeout(() => {
      timedOutOutcome = {
        containerReadable: false,
        formatName: null,
        durationMs: null,
        hasVideoStream: false,
        hasAudioStream: false,
        videoCodec: null,
        audioCodec: null,
        widthPx: null,
        heightPx: null,
        rotationDeg: null,
        frameRateFps: null,
        rawError: 'ffprobe_timeout'
      }
      try {
        child.kill('SIGKILL')
      } catch {
        // ignore
      }
      // Defer limiter release until child emits 'close'/'error' (bounded safety fallback).
      killFallbackTimer = setTimeout(() => {
        if (timedOutOutcome) finish(timedOutOutcome)
      }, 2_000)
      killFallbackTimer.unref?.()
    }, timeoutMs)

    child.stdout?.on('data', (chunk) => {
      if (stdout.length < 256 * 1024) stdout += String(chunk)
    })
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < 2048) stderr += String(chunk)
    })
    child.on('error', (err) => {
      if (timedOutOutcome) {
        finish(timedOutOutcome)
        return
      }
      finish({
        containerReadable: false,
        formatName: null,
        durationMs: null,
        hasVideoStream: false,
        hasAudioStream: false,
        videoCodec: null,
        audioCodec: null,
        widthPx: null,
        heightPx: null,
        rotationDeg: null,
        frameRateFps: null,
        rawError: err.message.slice(0, 256)
      })
    })
    child.on('close', (code) => {
      if (timedOutOutcome) {
        finish(timedOutOutcome)
        return
      }
      if (code !== 0 || !stdout.trim()) {
        finish({
          containerReadable: false,
          formatName: null,
          durationMs: null,
          hasVideoStream: false,
          hasAudioStream: false,
          videoCodec: null,
          audioCodec: null,
          widthPx: null,
          heightPx: null,
          rotationDeg: null,
          frameRateFps: null,
          rawError: stderr.trim().slice(0, 256) || `exit_${code}`
        })
        return
      }
      try {
        const parsed = JSON.parse(stdout) as {
          format?: { format_name?: string; duration?: string; tags?: Record<string, string> }
          streams?: Array<{
            codec_type?: string
            codec_name?: string
            width?: number
            height?: number
            avg_frame_rate?: string
            tags?: Record<string, string>
            side_data_list?: Array<{ rotation?: number }>
          }>
        }
        const streams = parsed.streams ?? []
        const vStream = streams.find((s) => s.codec_type === 'video')
        const aStream = streams.find((s) => s.codec_type === 'audio')
        const rawDur = parsed.format?.duration ? Number.parseFloat(parsed.format.duration) : NaN
        const durationMs = Number.isFinite(rawDur) && rawDur >= 0 ? Math.round(rawDur * 1000) : null

        let rotationDeg: number | null = null
        if (vStream?.tags?.rotate) {
          const r = Number.parseFloat(vStream.tags.rotate)
          if (Number.isFinite(r)) rotationDeg = r
        } else if (vStream?.side_data_list) {
          for (const sd of vStream.side_data_list) {
            if (typeof sd.rotation === 'number' && Number.isFinite(sd.rotation)) {
              rotationDeg = sd.rotation
              break
            }
          }
        }

        let frameRateFps: number | null = null
        if (vStream?.avg_frame_rate) {
          const [numStr, denStr] = vStream.avg_frame_rate.split('/')
          const num = Number(numStr)
          const den = Number(denStr)
          if (Number.isFinite(num) && Number.isFinite(den) && den > 0 && num > 0) {
            frameRateFps = Math.round((num / den) * 100) / 100
          }
        }

        // Extract genuine embedded container creation_time (never fabricate from filesystem mtime)
        const rawCreationTime =
          vStream?.tags?.creation_time ??
          vStream?.tags?.CREATION_TIME ??
          parsed.format?.tags?.creation_time ??
          parsed.format?.tags?.CREATION_TIME ??
          null
        let captureDateMs: number | null = null
        let captureCalendarDate: string | null = null
        let captureDateSource: string | null = null
        if (typeof rawCreationTime === 'string' && rawCreationTime.trim().length > 0) {
          const trimmedTime = rawCreationTime.trim()
          const isoMatch = /^(\d{4})-(\d{2})-(\d{2})/.exec(trimmedTime)
          const parsedMs = Date.parse(trimmedTime)
          if (isoMatch && Number.isFinite(parsedMs) && parsedMs > 0) {
            const yr = Number(isoMatch[1])
            const mo = Number(isoMatch[2])
            const dy = Number(isoMatch[3])
            const probe = new Date(Date.UTC(yr, mo - 1, dy))
            const isValidCal =
              yr >= 1970 &&
              yr <= 2100 &&
              mo >= 1 &&
              mo <= 12 &&
              dy >= 1 &&
              probe.getUTCFullYear() === yr &&
              probe.getUTCMonth() === mo - 1 &&
              probe.getUTCDate() === dy
            if (isValidCal) {
              captureDateMs = parsedMs
              captureCalendarDate = `${isoMatch[1]}-${isoMatch[2]}-${isoMatch[3]}`
              captureDateSource =
                vStream?.tags?.creation_time || vStream?.tags?.CREATION_TIME
                  ? 'stream_creation_time'
                  : 'format_creation_time'
            }
          }
        }

        finish({
          containerReadable: true,
          formatName: parsed.format?.format_name ?? null,
          durationMs,
          hasVideoStream: Boolean(vStream),
          hasAudioStream: Boolean(aStream),
          videoCodec: vStream?.codec_name ?? null,
          audioCodec: aStream?.codec_name ?? null,
          widthPx: typeof vStream?.width === 'number' ? vStream.width : null,
          heightPx: typeof vStream?.height === 'number' ? vStream.height : null,
          rotationDeg,
          frameRateFps,
          captureDateMs,
          captureCalendarDate,
          captureDateSource,
          rawError: null
        })
      } catch {
        finish({
          containerReadable: false,
          formatName: null,
          durationMs: null,
          hasVideoStream: false,
          hasAudioStream: false,
          videoCodec: null,
          audioCodec: null,
          widthPx: null,
          heightPx: null,
          rotationDeg: null,
          frameRateFps: null,
          rawError: 'ffprobe_invalid_json'
        })
      }
    })
  })
}

export async function verifyVideoDecodeWithFfmpeg(
  filePath: string,
  ffmpegPath: string,
  options?: {
    readonly fullDecode?: boolean
    readonly timeoutMs?: number
    readonly signal?: AbortSignal
  }
): Promise<{
  readonly ok: boolean
  readonly level: 'full_decode' | 'sample_decode' | 'failed'
  readonly errorDetail: string | null
}> {
  if (!isReadableFile(ffmpegPath) || !isReadableFile(filePath)) {
    return { ok: false, level: 'failed', errorDetail: 'binary_or_file_missing' }
  }
  const full = options?.fullDecode === true
  const args = [
    '-nostdin',
    '-hide_banner',
    '-v',
    'error',
    '-protocol_whitelist',
    'file',
    '-i',
    resolve(filePath),
    ...(full ? [] : ['-t', '3']),
    '-f',
    'null',
    '-'
  ]
  const timeoutMs = options?.timeoutMs ?? (full ? 120_000 : 15_000)

  let releaseLimiter: (() => void) | null = null
  try {
    releaseLimiter = await globalFfmpegLimiter.acquire('background', options?.signal)
  } catch {
    return {
      ok: false,
      level: 'failed',
      errorDetail: options?.signal?.aborted ? 'cancelled' : 'decode_limiter_rejected'
    }
  }

  if (options?.signal?.aborted) {
    releaseLimiter?.()
    releaseLimiter = null
    return { ok: false, level: 'failed', errorDetail: 'cancelled' }
  }

  return new Promise((resolvePromise) => {
    let stderr = ''
    let settled = false
    const finish = (res: {
      ok: boolean
      level: 'full_decode' | 'sample_decode' | 'failed'
      errorDetail: string | null
    }) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      options?.signal?.removeEventListener('abort', onAbortDelayed)
      releaseLimiter?.()
      releaseLimiter = null
      resolvePromise(res)
    }
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(ffmpegPath, args, { shell: false, stdio: ['ignore', 'ignore', 'pipe'] })
      globalFfmpegLimiter.trackChild(child)
    } catch (err) {
      finish({
        ok: false,
        level: 'failed',
        errorDetail: err instanceof Error ? err.message.slice(0, 256) : 'spawn_error'
      })
      return
    }
    let pendingOutcome: {
      ok: boolean
      level: 'full_decode' | 'sample_decode' | 'failed'
      errorDetail: string | null
    } | null = null
    const timer = setTimeout(() => {
      pendingOutcome = { ok: false, level: 'failed', errorDetail: 'decode_timeout' }
      try {
        child.kill('SIGKILL')
      } catch {
        finish(pendingOutcome)
      }
    }, timeoutMs)
    const onAbortDelayed = () => {
      pendingOutcome = { ok: false, level: 'failed', errorDetail: 'cancelled' }
      try {
        child.kill('SIGKILL')
      } catch {
        finish(pendingOutcome)
      }
    }
    options?.signal?.addEventListener('abort', onAbortDelayed, { once: true })
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < 2048) stderr += String(chunk)
    })
    child.on('error', (err) => {
      options?.signal?.removeEventListener('abort', onAbortDelayed)
      finish(
        pendingOutcome ?? {
          ok: false,
          level: 'failed',
          errorDetail: err.message.slice(0, 256)
        }
      )
    })
    child.on('close', (code) => {
      options?.signal?.removeEventListener('abort', onAbortDelayed)
      if (pendingOutcome) {
        finish(pendingOutcome)
      } else if (code === 0 && !stderr.trim()) {
        finish({ ok: true, level: full ? 'full_decode' : 'sample_decode', errorDetail: null })
      } else {
        finish({
          ok: false,
          level: 'failed',
          errorDetail: stderr.trim().slice(0, 256) || `exit_${code}`
        })
      }
    })
  })
}
