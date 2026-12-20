/**
 * Personal Vault — Trusted Local FFmpeg / FFprobe Binary Resolver
 *
 * Strictly read-only discovery: checks explicit env overrides, bundled
 * app resources/bin/, and system PATH. Never uses shell interpolation.
 */

import { spawn } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { delimiter, join, resolve } from 'node:path'

export interface FfmpegResolution {
  readonly available: boolean
  readonly ffmpegPath: string | null
  readonly ffprobePath: string | null
  readonly version: string | null
  readonly source: 'env' | 'bundled' | 'path' | 'none'
  readonly plainSummary: string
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
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {
        // ignore
      }
      finish(null)
    }, timeoutMs)

    const child = spawn(binPath, ['-version'], {
      shell: false,
      stdio: ['ignore', 'pipe', 'ignore']
    })
    child.stdout.on('data', (chunk) => {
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

export async function resolveLocalFfmpeg(options?: {
  readonly resourcesPath?: string | null
}): Promise<FfmpegResolution> {
  const exe = process.platform === 'win32' ? '.exe' : ''
  const ffmpegName = `ffmpeg${exe}`
  const ffprobeName = `ffprobe${exe}`

  const candidates: Array<{
    readonly source: 'env' | 'bundled' | 'path'
    readonly ffmpegPath: string | null
    readonly ffprobePath: string | null
  }> = [
    {
      source: 'env',
      ffmpegPath: process.env.PV_FFMPEG_PATH?.trim() || null,
      ffprobePath: process.env.PV_FFPROBE_PATH?.trim() || null
    },
    ...(options?.resourcesPath
      ? [
          {
            source: 'bundled' as const,
            ffmpegPath: join(options.resourcesPath, 'bin', ffmpegName),
            ffprobePath: join(options.resourcesPath, 'bin', ffprobeName)
          }
        ]
      : []),
    {
      source: 'path',
      ffmpegPath: findInPath(ffmpegName),
      ffprobePath: findInPath(ffprobeName)
    }
  ]

  for (const candidate of candidates) {
    if (!candidate.ffmpegPath) continue
    try {
      if (!existsSync(candidate.ffmpegPath) || !statSync(candidate.ffmpegPath).isFile()) {
        continue
      }
    } catch {
      continue
    }
    const version = await probeVersion(candidate.ffmpegPath)
    if (!version) continue

    let resolvedProbe: string | null = null
    if (candidate.ffprobePath && existsSync(candidate.ffprobePath)) {
      try {
        if (statSync(candidate.ffprobePath).isFile()) {
          resolvedProbe = resolve(candidate.ffprobePath)
        }
      } catch {
        resolvedProbe = null
      }
    }

    return {
      available: true,
      ffmpegPath: resolve(candidate.ffmpegPath),
      ffprobePath: resolvedProbe,
      version,
      source: candidate.source,
      plainSummary: 'Video repair and frame analysis tools are ready on this computer.'
    }
  }

  return {
    available: false,
    ffmpegPath: null,
    ffprobePath: null,
    version: null,
    source: 'none',
    plainSummary:
      'Video repair and conversion tools aren’t installed in this build yet. Your original videos remain safely preserved.'
  }
}
