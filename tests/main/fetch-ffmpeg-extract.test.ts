// @vitest-environment node
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zipSync } from 'fflate'
import { afterEach, describe, expect, it } from 'vitest'
// @ts-expect-error ESM .mjs script has no generated .d.ts file
import { extractTargetFilesFromZip } from '../../scripts/fetch-ffmpeg-win-x64.mjs'

describe('Phase 1: fetch-ffmpeg-win-x64 pure-Node safe zip extraction', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
  })

  it('extracts ffmpeg.exe, ffprobe.exe, and LICENSE without PowerShell', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pv-ff-zip-'))
    dirs.push(dir)
    const zipPath = join(dir, 'ok.zip')
    const outDir = join(dir, 'out')
    writeFileSync(
      zipPath,
      Buffer.from(
        zipSync({
          'ffmpeg-9.1-essentials_build/bin/ffmpeg.exe': Buffer.from('FFMPEG_BIN'),
          'ffmpeg-9.1-essentials_build/bin/ffprobe.exe': Buffer.from('FFPROBE_BIN'),
          'ffmpeg-9.1-essentials_build/LICENSE': Buffer.from('GPL-3.0')
        })
      )
    )
    const files = extractTargetFilesFromZip(zipPath, outDir)
    expect(files.sort()).toEqual(['LICENSE', 'ffmpeg.exe', 'ffprobe.exe'])
    expect(readFileSync(join(outDir, 'ffmpeg.exe'), 'utf8')).toBe('FFMPEG_BIN')
    expect(readFileSync(join(outDir, 'ffprobe.exe'), 'utf8')).toBe('FFPROBE_BIN')
    expect(existsSync(join(outDir, 'LICENSE'))).toBe(true)
  })

  it('rejects zip-slip unsafe paths and incomplete archives', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pv-ff-zip-bad-'))
    dirs.push(dir)
    const badPath = join(dir, 'slip.zip')
    writeFileSync(
      badPath,
      Buffer.from(
        zipSync({
          '../evil.exe': Buffer.from('nope'),
          'ffmpeg-9.1-essentials_build/bin/ffmpeg.exe': Buffer.from('a'),
          'ffmpeg-9.1-essentials_build/bin/ffprobe.exe': Buffer.from('b')
        })
      )
    )
    expect(() => extractTargetFilesFromZip(badPath, join(dir, 'out1'))).toThrow(
      /Unsafe archive path/
    )

    const incompletePath = join(dir, 'incomplete.zip')
    writeFileSync(
      incompletePath,
      Buffer.from(
        zipSync({
          'ffmpeg-9.1-essentials_build/bin/ffmpeg.exe': Buffer.from('only-ffmpeg')
        })
      )
    )
    expect(() => extractTargetFilesFromZip(incompletePath, join(dir, 'out2'))).toThrow(
      /missing required file: ffprobe\.exe/
    )
  })
})
