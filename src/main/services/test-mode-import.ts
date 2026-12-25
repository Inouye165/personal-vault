import { createHash } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  opendirSync,
  realpathSync,
  rmSync,
  statSync
} from 'node:fs'
import { open } from 'node:fs/promises'
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { EnabledTestModeConfig } from '../test-mode'
import {
  DEFAULT_DOCUMENT_EXTENSIONS,
  DEFAULT_PHOTO_EXTENSIONS,
  DEFAULT_VIDEO_EXTENSIONS
} from './discovery/policy'

const SUPPORTED_EXTENSIONS = new Set<string>([
  ...DEFAULT_PHOTO_EXTENSIONS,
  ...DEFAULT_VIDEO_EXTENSIONS,
  ...DEFAULT_DOCUMENT_EXTENSIONS
])

const MAX_EXTERNAL_IMPORT_FILES = 500
const MAX_EXTERNAL_IMPORT_BYTES = 2 * 1024 * 1024 * 1024 // 2 GiB safety bound

export interface ExternalTestImportOptions {
  readonly testModeConfig: EnabledTestModeConfig
  readonly forbiddenRoots: readonly string[]
  readonly activeVaultPath?: string | null
  readonly backupDestinations?: readonly string[]
}

export type ExternalTestPreviewResult =
  | {
      readonly ok: true
      readonly sourcePath: string
      readonly folderName: string
      readonly supportedCount: number
      readonly skippedCount: number
      readonly totalBytes: number
    }
  | {
      readonly ok: false
      readonly error: string
    }

export interface ExternalTestCopyResult {
  readonly success: boolean
  readonly destinationDir: string | null
  readonly copiedCount: number
  readonly skippedCount: number
  readonly verifiedHashesCount: number
  readonly error?: string
}

function normalizeForCompare(targetPath: string): string {
  const resolved = resolve(targetPath)
  const trimmed =
    resolved.length > 3 && (resolved.endsWith('\\') || resolved.endsWith('/'))
      ? resolved.replace(/[\\/]+$/, '')
      : resolved
  return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed
}

function isSameOrInside(candidate: string, parent: string): boolean {
  const normChild = normalizeForCompare(candidate)
  const normParent = normalizeForCompare(parent)
  if (normChild === normParent) return true
  const rel = relative(normParent, normChild)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

function pathsOverlap(a: string, b: string): boolean {
  return isSameOrInside(a, b) || isSameOrInside(b, a)
}

function sanitizeFolderName(name: string): string {
  const cleaned = name.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '')
  return (cleaned || 'test-files').slice(0, 60)
}

function validateExternalSourceDirectory(
  rawDir: string,
  options: ExternalTestImportOptions
): { ok: true; canonicalDir: string } | { ok: false; error: string } {
  if (!rawDir || !isAbsolute(rawDir) || rawDir.startsWith('\\\\') || rawDir.startsWith('//')) {
    return { ok: false, error: 'Choose a local folder on this computer.' }
  }
  if (!existsSync(rawDir)) {
    return { ok: false, error: 'That folder could not be found.' }
  }
  let lst
  try {
    lst = lstatSync(rawDir)
  } catch {
    return { ok: false, error: 'That folder could not be opened.' }
  }
  if (lst.isSymbolicLink() || !lst.isDirectory()) {
    return { ok: false, error: 'Choose a regular folder (links and shortcuts are skipped).' }
  }
  let canonicalDir: string
  try {
    canonicalDir = realpathSync.native(rawDir)
  } catch {
    return { ok: false, error: 'Could not verify that folder path safely.' }
  }

  const protectedRoots: string[] = [
    ...options.forbiddenRoots,
    options.testModeConfig.userDataDir,
    join(options.testModeConfig.rootDir, 'app'),
    join(options.testModeConfig.rootDir, 'profile'),
    join(options.testModeConfig.rootDir, 'vault'),
    join(options.testModeConfig.rootDir, 'backups'),
    join(options.testModeConfig.rootDir, 'logs')
  ]
  if (options.activeVaultPath) protectedRoots.push(options.activeVaultPath)
  if (options.backupDestinations) protectedRoots.push(...options.backupDestinations)
  if (process.platform === 'win32') {
    const winDir = process.env.WINDIR || 'C:\\Windows'
    protectedRoots.push(winDir)
    if (process.env.ProgramFiles) protectedRoots.push(process.env.ProgramFiles)
    if (process.env['ProgramFiles(x86)']) protectedRoots.push(process.env['ProgramFiles(x86)'])
    protectedRoots.push('D:\\organizer')
  }

  for (const forbidden of protectedRoots) {
    if (!forbidden) continue
    let canonicalForbidden = resolve(forbidden)
    try {
      if (existsSync(canonicalForbidden)) {
        canonicalForbidden = realpathSync.native(canonicalForbidden)
      }
    } catch {
      // Keep resolved fallback
    }
    if (pathsOverlap(canonicalDir, canonicalForbidden)) {
      return {
        ok: false,
        error:
          'That folder is protected and cannot be imported into the test environment. Choose a separate test photos folder.'
      }
    }
  }

  return { ok: true, canonicalDir }
}

interface DiscoveredTestFile {
  readonly sourceFile: string
  readonly relativePath: string
  readonly byteSize: number
}

function collectSupportedFilesReadOnly(canonicalRoot: string): {
  readonly supported: DiscoveredTestFile[]
  readonly skippedCount: number
  readonly totalBytes: number
  readonly error?: string
} {
  const supported: DiscoveredTestFile[] = []
  let skippedCount = 0
  let totalBytes = 0
  const queue: string[] = [canonicalRoot]

  while (queue.length > 0) {
    const currentDir = queue.shift()!
    let dir
    try {
      dir = opendirSync(currentDir)
    } catch {
      skippedCount++
      continue
    }
    try {
      while (true) {
        const entry = dir.readSync()
        if (!entry) break
        const fullPath = join(currentDir, entry.name)
        let lst
        try {
          lst = lstatSync(fullPath)
        } catch {
          skippedCount++
          continue
        }
        if (lst.isSymbolicLink()) {
          skippedCount++
          continue
        }
        if (lst.isDirectory()) {
          queue.push(fullPath)
          continue
        }
        if (!lst.isFile()) {
          skippedCount++
          continue
        }
        const ext = extname(entry.name).toLowerCase()
        if (!SUPPORTED_EXTENSIONS.has(ext)) {
          skippedCount++
          continue
        }
        let realFile: string
        try {
          realFile = realpathSync.native(fullPath)
        } catch {
          skippedCount++
          continue
        }
        if (!isSameOrInside(realFile, canonicalRoot)) {
          skippedCount++
          continue
        }
        let st: ReturnType<typeof statSync>
        try {
          st = statSync(realFile)
        } catch {
          skippedCount++
          continue
        }
        if (supported.length + 1 > MAX_EXTERNAL_IMPORT_FILES) {
          return {
            supported,
            skippedCount,
            totalBytes,
            error: `Choose a folder with ${MAX_EXTERNAL_IMPORT_FILES} or fewer supported files for test import.`
          }
        }
        if (totalBytes + st.size > MAX_EXTERNAL_IMPORT_BYTES) {
          return {
            supported,
            skippedCount,
            totalBytes,
            error: 'Selected test folder exceeds the 2 GB isolated copy limit.'
          }
        }
        supported.push({
          sourceFile: realFile,
          relativePath: relative(canonicalRoot, realFile),
          byteSize: st.size
        })
        totalBytes += st.size
      }
    } finally {
      dir.closeSync()
    }
  }

  return { supported, skippedCount, totalBytes }
}

async function computeSha256ReadOnly(filePath: string): Promise<string> {
  const handle = await open(filePath, 'r')
  try {
    const hash = createHash('sha256')
    const buf = Buffer.allocUnsafe(64 * 1024)
    let pos = 0
    while (true) {
      const { bytesRead } = await handle.read(buf, 0, buf.length, pos)
      if (bytesRead <= 0) break
      hash.update(buf.subarray(0, bytesRead))
      pos += bytesRead
    }
    return hash.digest('hex')
  } finally {
    await handle.close()
  }
}

export async function previewExternalTestFolder(
  rawDir: string,
  options: ExternalTestImportOptions
): Promise<ExternalTestPreviewResult> {
  const check = validateExternalSourceDirectory(rawDir, options)
  if (!check.ok) return check

  const scan = collectSupportedFilesReadOnly(check.canonicalDir)
  if (scan.error) return { ok: false, error: scan.error }

  return {
    ok: true,
    sourcePath: check.canonicalDir,
    folderName: basename(check.canonicalDir),
    supportedCount: scan.supported.length,
    skippedCount: scan.skippedCount,
    totalBytes: scan.totalBytes
  }
}

export async function copyExternalTestFolder(
  rawDir: string,
  options: ExternalTestImportOptions & { readonly confirmed: boolean }
): Promise<ExternalTestCopyResult> {
  if (!options.confirmed) {
    return {
      success: false,
      destinationDir: null,
      copiedCount: 0,
      skippedCount: 0,
      verifiedHashesCount: 0,
      error: 'Please confirm before copying test files into the isolated test environment.'
    }
  }

  const check = validateExternalSourceDirectory(rawDir, options)
  if (!check.ok) {
    return {
      success: false,
      destinationDir: null,
      copiedCount: 0,
      skippedCount: 0,
      verifiedHashesCount: 0,
      error: check.error
    }
  }

  const scan = collectSupportedFilesReadOnly(check.canonicalDir)
  if (scan.error) {
    return {
      success: false,
      destinationDir: null,
      copiedCount: 0,
      skippedCount: scan.skippedCount,
      verifiedHashesCount: 0,
      error: scan.error
    }
  }

  const userTestBase = join(options.testModeConfig.rootDir, 'sources', 'user-test-files')
  mkdirSync(userTestBase, { recursive: true })
  const canonicalRoot = realpathSync.native(options.testModeConfig.rootDir)
  const canonicalBase = realpathSync.native(userTestBase)
  if (!isSameOrInside(canonicalBase, canonicalRoot)) {
    return {
      success: false,
      destinationDir: null,
      copiedCount: 0,
      skippedCount: 0,
      verifiedHashesCount: 0,
      error: 'Test destination folder escapes the isolated test environment.'
    }
  }
  const baseName = sanitizeFolderName(basename(check.canonicalDir))
  let destDir = join(canonicalBase, baseName)
  if (existsSync(destDir)) {
    destDir = join(canonicalBase, `${baseName}-${Date.now()}`)
  }
  mkdirSync(destDir, { recursive: true })
  const canonicalDest = realpathSync.native(destDir)
  if (!isSameOrInside(canonicalDest, canonicalRoot)) {
    return {
      success: false,
      destinationDir: null,
      copiedCount: 0,
      skippedCount: 0,
      verifiedHashesCount: 0,
      error: 'Test copy folder escapes the isolated test environment.'
    }
  }

  let copiedCount = 0
  let verifiedHashesCount = 0

  try {
    for (const file of scan.supported) {
      const targetPath = join(destDir, file.relativePath)
      mkdirSync(resolve(targetPath, '..'), { recursive: true })
      const sourceHash = await computeSha256ReadOnly(file.sourceFile)
      copyFileSync(file.sourceFile, targetPath)
      const destHash = await computeSha256ReadOnly(targetPath)
      if (sourceHash !== destHash) {
        try {
          rmSync(targetPath, { force: true })
        } catch {
          // ignore cleanup failure
        }
        throw new Error(`Copied file verification failed for ${basename(file.sourceFile)}.`)
      }
      copiedCount++
      verifiedHashesCount++
    }
    return {
      success: true,
      destinationDir: destDir,
      copiedCount,
      skippedCount: scan.skippedCount,
      verifiedHashesCount
    }
  } catch (err) {
    return {
      success: false,
      destinationDir: destDir,
      copiedCount,
      skippedCount: scan.skippedCount,
      verifiedHashesCount,
      error: err instanceof Error ? err.message : String(err)
    }
  }
}

export function resolveTestModeSampleFolderPath(
  testModeConfig: EnabledTestModeConfig
): string | null {
  const sampleDir = join(testModeConfig.rootDir, 'sources')
  if (!existsSync(sampleDir)) return null
  try {
    return realpathSync.native(sampleDir)
  } catch {
    return null
  }
}

export function getTestModeSampleFolderInfo(testModeConfig: EnabledTestModeConfig): {
  readonly available: boolean
  readonly sampleDir: string | null
  readonly fileCount: number
} {
  const sampleDir = join(testModeConfig.rootDir, 'sources')
  if (!existsSync(sampleDir)) {
    return { available: false, sampleDir: null, fileCount: 0 }
  }
  try {
    const canonical = realpathSync.native(sampleDir)
    const scan = collectSupportedFilesReadOnly(canonical)
    return {
      available: scan.supported.length > 0,
      sampleDir: canonical,
      fileCount: scan.supported.length
    }
  } catch {
    return { available: false, sampleDir: null, fileCount: 0 }
  }
}
