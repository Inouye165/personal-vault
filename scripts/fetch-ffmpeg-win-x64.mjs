/**
 * Obtain and SHA-256 verify the pinned Windows x64 FFmpeg + FFprobe 9.1 essentials build
 * into `build/ffmpeg-win-x64/` (gitignored) for local media inspection, recovery, playback
 * conversion, and keyframe extraction.
 *
 * Uses pure Node.js `fflate` streaming ZIP extraction (zero PowerShell / .NET overload issues),
 * isolated `mkdtempSync` temp dirs, strict zip-slip path containment checks, and cleanup on error.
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
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import { Unzip, UnzipInflate } from 'fflate'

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
  license: 'GPL-3.0-or-later',
  binarySha256: {
    'ffmpeg.exe': 'ed8f66cb877087a96f5bbb40a2944f0e764f2ad8870d5cb647360d912e62bc07',
    'ffprobe.exe': 'df0199f606faa88e9ad192732a7c3987acfb647663534c297772e17730611a08'
  }
}

const TARGET_FILES = new Map([
  ['ffmpeg-9.1-essentials_build/bin/ffmpeg.exe', 'ffmpeg.exe'],
  ['ffmpeg-9.1-essentials_build/bin/ffprobe.exe', 'ffprobe.exe'],
  ['ffmpeg-9.1-essentials_build/LICENSE', 'LICENSE']
])

function sha256File(filePath) {
  const hash = createHash('sha256')
  hash.update(readFileSync(filePath))
  return hash.digest('hex').toLowerCase()
}

export function extractTargetFilesFromZip(zipFilePath, destDir) {
  const resolvedDest = resolve(destDir)
  mkdirSync(resolvedDest, { recursive: true })
  const zipBytes = readFileSync(zipFilePath)
  const extracted = new Set()
  let firstError = null

  const unzip = new Unzip()
  unzip.register(UnzipInflate)

  unzip.onfile = (file) => {
    const normalized = file.name.replace(/\\/g, '/')
    if (normalized.startsWith('/') || normalized.includes('..') || /^[a-zA-Z]:/.test(normalized)) {
      firstError = firstError ?? new Error(`Unsafe archive path rejected: ${file.name}`)
      return
    }
    const targetName = TARGET_FILES.get(normalized)
    if (!targetName) return

    const outPath = resolve(join(resolvedDest, targetName))
    if (!outPath.startsWith(resolvedDest + sep)) {
      firstError = firstError ?? new Error(`Archive path escaped target dir: ${file.name}`)
      return
    }
    mkdirSync(dirname(outPath), { recursive: true })
    const chunks = []
    file.ondata = (err, data, final) => {
      if (firstError) return
      if (err) {
        firstError = err
        return
      }
      if (data && data.length > 0) chunks.push(data)
      if (final) {
        writeFileSync(outPath, Buffer.concat(chunks))
        extracted.add(targetName)
      }
    }
    file.start()
  }

  unzip.push(new Uint8Array(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength), true)

  if (firstError) throw firstError
  for (const required of ['ffmpeg.exe', 'ffprobe.exe']) {
    if (!extracted.has(required)) {
      throw new Error(`Extracted archive missing required file: ${required}`)
    }
  }
  return Array.from(extracted)
}

function verifyInstalled(targetDir = outDir) {
  const targetManifest = join(targetDir, 'ffmpeg-manifest.json')
  if (!existsSync(targetManifest)) {
    throw new Error(`Missing ${targetManifest}`)
  }
  const manifest = JSON.parse(readFileSync(targetManifest, 'utf8'))
  if (manifest.version !== PINNED_FFMPEG.version) {
    throw new Error(`Version mismatch: expected ${PINNED_FFMPEG.version}, got ${manifest.version}`)
  }
  for (const name of ['ffmpeg.exe', 'ffprobe.exe']) {
    const filePath = join(targetDir, name)
    if (!existsSync(filePath)) throw new Error(`Missing ${filePath}`)
    const actual = sha256File(filePath)
    const pinnedExpected = PINNED_FFMPEG.binarySha256[name]?.toLowerCase()
    const manifestExpected = manifest.binaries?.[name]?.sha256?.toLowerCase()
    if (!pinnedExpected || actual !== pinnedExpected) {
      throw new Error(
        `Pinned SHA-256 mismatch for ${name}: expected ${pinnedExpected}, got ${actual}`
      )
    }
    if (!manifestExpected || actual !== manifestExpected) {
      throw new Error(
        `Manifest SHA-256 mismatch for ${name}: expected ${manifestExpected}, got ${actual}`
      )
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
    // proceed to download and replace incomplete/corrupted cache
  }

  const tempWork = mkdtempSync(join(tmpdir(), 'pv-ffmpeg-fetch-'))
  const zipPath = join(tempWork, 'ffmpeg-9.1-essentials_build.zip')
  const extractDir = join(tempWork, 'extract')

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

    const extracted = extractTargetFilesFromZip(zipPath, extractDir)
    console.log(`Extracted ${extracted.join(', ')} safely with pure Node.js fflate`)

    const ffmpegSrc = join(extractDir, 'ffmpeg.exe')
    const ffprobeSrc = join(extractDir, 'ffprobe.exe')
    const licenseSrc = join(extractDir, 'LICENSE')

    const ffmpegProbe = spawnSync(ffmpegSrc, ['-version'], { encoding: 'utf8', shell: false })
    const ffprobeProbe = spawnSync(ffprobeSrc, ['-version'], { encoding: 'utf8', shell: false })
    if (ffmpegProbe.status !== 0 || ffprobeProbe.status !== 0) {
      throw new Error('Extracted FFmpeg/FFprobe failed -version probe')
    }

    mkdirSync(outDir, { recursive: true })
    copyFileSync(ffmpegSrc, join(outDir, 'ffmpeg.exe'))
    copyFileSync(ffprobeSrc, join(outDir, 'ffprobe.exe'))
    if (existsSync(licenseSrc)) copyFileSync(licenseSrc, join(outDir, 'LICENSE'))

    const manifest = {
      ...PINNED_FFMPEG,
      verifiedAt: new Date().toISOString(),
      binaries: {
        'ffmpeg.exe': {
          sha256: sha256File(join(outDir, 'ffmpeg.exe')),
          byteSize: statSync(join(outDir, 'ffmpeg.exe')).size,
          versionLine: ffmpegProbe.stdout.split(/\r?\n/)[0]?.trim() ?? ''
        },
        'ffprobe.exe': {
          sha256: sha256File(join(outDir, 'ffprobe.exe')),
          byteSize: statSync(join(outDir, 'ffprobe.exe')).size,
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
