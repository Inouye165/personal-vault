#!/usr/bin/env node
/**
 * Obtain and SHA-256 verify the pinned Windows x64 FFmpeg + FFprobe 9.1 essentials build
 * into `build/ffmpeg-win-x64/` (gitignored) for local media inspection, recovery, playback
 * conversion, and keyframe extraction.
 *
 * Usage:
 *   node scripts/fetch-ffmpeg-win-x64.mjs
 *   node scripts/fetch-ffmpeg-win-x64.mjs --verify-only
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'

const __dirname = resolve(fileURLToPath(import.meta.url), '..')
const rootDir = resolve(__dirname, '..')
const outDir = join(rootDir, 'build', 'ffmpeg-win-x64')
const manifestPath = join(outDir, 'ffmpeg-manifest.json')

export const PINNED_FFMPEG = {
  version: '9.1',
  variant: 'essentials_build',
  source: 'GyanD/codexffmpeg (https://www.gyan.dev/ffmpeg/builds/)',
  url: 'https://github.com/GyanD/codexffmpeg/releases/download/9.1/ffmpeg-9.1-essentials_build.zip',
  archiveSha256: 'b9bbbb3acece000cbeec994f856649354e52c773807841e78908374b24d658fd',
  license: 'GPL-3.0-or-later'
}

function sha256File(filePath) {
  const hash = createHash('sha256')
  hash.update(readFileSync(filePath))
  return hash.digest('hex').toLowerCase()
}

function verifyInstalled() {
  if (!existsSync(manifestPath)) {
    throw new Error(`Missing ${manifestPath}`)
  }
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  if (manifest.version !== PINNED_FFMPEG.version) {
    throw new Error(`Version mismatch: expected ${PINNED_FFMPEG.version}, got ${manifest.version}`)
  }
  for (const name of ['ffmpeg.exe', 'ffprobe.exe']) {
    const filePath = join(outDir, name)
    if (!existsSync(filePath)) throw new Error(`Missing ${filePath}`)
    const actual = sha256File(filePath)
    const expected = manifest.binaries?.[name]?.sha256
    if (!expected || actual !== expected) {
      throw new Error(`SHA-256 mismatch for ${name}: expected ${expected}, got ${actual}`)
    }
  }
  return manifest
}

async function main() {
  const verifyOnly = process.argv.includes('--verify-only')
  if (verifyOnly) {
    const m = verifyInstalled()
    console.log(
      `OK: FFmpeg ${m.version} verified (ffmpeg=${m.binaries['ffmpeg.exe'].sha256.slice(0, 12)}..., ffprobe=${m.binaries['ffprobe.exe'].sha256.slice(0, 12)}...)`
    )
    return
  }

  try {
    const existing = verifyInstalled()
    console.log(`Already verified: FFmpeg ${existing.version} in ${outDir}`)
    return
  } catch {
    // proceed to download
  }

  const tempWork = join(tmpdir(), `pv-ffmpeg-fetch-${Date.now()}`)
  const zipPath = join(tempWork, 'ffmpeg-9.1-essentials_build.zip')
  const extractDir = join(tempWork, 'extract')
  mkdirSync(extractDir, { recursive: true })
  mkdirSync(outDir, { recursive: true })

  try {
    console.log(`Downloading ${PINNED_FFMPEG.url} ...`)
    const res = await fetch(PINNED_FFMPEG.url, { redirect: 'follow' })
    if (!res.ok || !res.body) {
      throw new Error(`Download failed: HTTP ${res.status} ${res.statusText}`)
    }
    await pipeline(Readable.fromWeb(res.body), createWriteStream(zipPath))

    const actualArchiveSha = sha256File(zipPath)
    if (actualArchiveSha !== PINNED_FFMPEG.archiveSha256) {
      throw new Error(
        `Archive SHA-256 mismatch: expected ${PINNED_FFMPEG.archiveSha256}, got ${actualArchiveSha}`
      )
    }
    console.log(`Archive SHA-256 verified: ${actualArchiveSha}`)

    const psCmd = `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${extractDir.replace(/'/g, "''")}' -Force`
    const unzip = spawnSync('powershell.exe', ['-NoProfile', '-Command', psCmd], {
      stdio: 'inherit'
    })
    if (unzip.status !== 0) {
      throw new Error(`Failed to extract archive (exit ${unzip.status})`)
    }

    const innerRoot = join(extractDir, 'ffmpeg-9.1-essentials_build')
    const ffmpegSrc = join(innerRoot, 'bin', 'ffmpeg.exe')
    const ffprobeSrc = join(innerRoot, 'bin', 'ffprobe.exe')
    const licenseSrc = join(innerRoot, 'LICENSE')

    if (!existsSync(ffmpegSrc) || !existsSync(ffprobeSrc)) {
      throw new Error('Extracted archive missing bin/ffmpeg.exe or bin/ffprobe.exe')
    }

    const ffmpegDest = join(outDir, 'ffmpeg.exe')
    const ffprobeDest = join(outDir, 'ffprobe.exe')
    const licenseDest = join(outDir, 'LICENSE')

    copyFileSync(ffmpegSrc, ffmpegDest)
    copyFileSync(ffprobeSrc, ffprobeDest)
    if (existsSync(licenseSrc)) copyFileSync(licenseSrc, licenseDest)

    const ffmpegProbe = spawnSync(ffmpegDest, ['-version'], { encoding: 'utf8', shell: false })
    const ffprobeProbe = spawnSync(ffprobeDest, ['-version'], { encoding: 'utf8', shell: false })
    if (ffmpegProbe.status !== 0 || ffprobeProbe.status !== 0) {
      throw new Error('Extracted FFmpeg/FFprobe failed -version probe')
    }

    const manifest = {
      ...PINNED_FFMPEG,
      verifiedAt: new Date().toISOString(),
      binaries: {
        'ffmpeg.exe': {
          sha256: sha256File(ffmpegDest),
          byteSize: statSync(ffmpegDest).size,
          versionLine: ffmpegProbe.stdout.split(/\r?\n/)[0]?.trim() ?? ''
        },
        'ffprobe.exe': {
          sha256: sha256File(ffprobeDest),
          byteSize: statSync(ffprobeDest).size,
          versionLine: ffprobeProbe.stdout.split(/\r?\n/)[0]?.trim() ?? ''
        }
      }
    }
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8')
    console.log(`Installed & verified FFmpeg ${manifest.version} into ${outDir}`)
    console.log(`  ffmpeg.exe : ${manifest.binaries['ffmpeg.exe'].versionLine}`)
    console.log(`  ffprobe.exe: ${manifest.binaries['ffprobe.exe'].versionLine}`)
  } finally {
    rmSync(tempWork, { recursive: true, force: true })
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  })
}
