import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { chmod, copyFile, mkdir, readdir, stat, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, extname, isAbsolute, join } from 'node:path'
import { resolveReadableFileLocation } from '../backup/recovered-file-resolver'
import type { CatalogDatabase } from '../catalog'
import { DEFAULT_DOCUMENT_EXTENSIONS } from '../discovery/policy'
import { assertSourcePathAllowed, DEFAULT_SOURCE_READER_FS_DEPS } from './source-reader'

async function openPdfInDraw(path: string): Promise<string | null> {
  const programFolders = new Set([
    process.env.ProgramW6432,
    process.env.ProgramFiles,
    process.env['ProgramFiles(x86)']
  ])

  for (const folder of programFolders) {
    if (!folder || !isAbsolute(folder)) continue
    const draw = join(folder, 'LibreOffice', 'program', 'sdraw.exe')
    const file = await stat(draw).catch(() => null)
    if (!file?.isFile()) continue

    await new Promise<void>((resolve, reject) => {
      const child = spawn(draw, [path], { detached: true, stdio: 'ignore' })
      child.once('error', reject)
      child.once('spawn', () => {
        child.unref()
        resolve()
      })
    })
    return null
  }
  return 'LibreOffice Draw was not found in the standard install folders.'
}

function sanitizeTempDocName(fileName: string, extension: string): string {
  const rawStem = extname(fileName) ? fileName.slice(0, -extname(fileName).length) : fileName
  const safeStem = rawStem.replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 64) || 'document'
  return `${safeStem}${extension}`
}

const TEMP_PREFIX_LENGTH = 16
const DEFAULT_STALE_TEMP_MS = 24 * 60 * 60 * 1000

function sha256File(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    const stream = createReadStream(filePath)
    stream.on('error', reject)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('end', () => resolve(hash.digest('hex')))
  })
}

/**
 * Stage a read-only copy of a vault document for opening in an external app.
 * - Never overwrites a file whose content no longer matches the vault copy: an
 *   externally edited copy is preserved and a new numbered copy is opened instead.
 * - The file name starts with the vault copy's SHA-256 prefix, so cleanup can tell
 *   untouched copies (safe to delete) from edited ones (always kept).
 */
async function prepareReadOnlyTempCopy(args: {
  readonly tempRoot: string
  readonly prefix: string
  readonly safeName: string
  readonly vaultFilePath: string
  readonly expectedSha256: string
}): Promise<{ readonly path: string }> {
  const ext = extname(args.safeName)
  const stem = args.safeName.slice(0, args.safeName.length - ext.length)
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const suffix = attempt === 0 ? '' : `-${attempt + 1}`
    const candidate = join(args.tempRoot, `${args.prefix}-${stem}${suffix}${ext}`)
    const existing = await stat(candidate).catch(() => null)
    if (!existing) {
      await copyFile(args.vaultFilePath, candidate)
      await chmod(candidate, 0o444).catch(() => {})
      return { path: candidate }
    }
    if ((await sha256File(candidate).catch(() => null)) === args.expectedSha256) {
      await chmod(candidate, 0o444).catch(() => {})
      return { path: candidate }
    }
    // Existing file differs (edited or damaged): keep it and try the next name.
  }
  throw new Error('Too many staged copies of this document')
}

export interface StagedDocumentCleanupResult {
  readonly removed: number
  readonly keptEdited: number
  readonly keptRecent: number
}

/**
 * Remove stale, unmodified staged copies. Edited copies are never deleted.
 */
export async function cleanupStagedDocumentCopies(
  tempRoot: string,
  options: { readonly maxAgeMs?: number; readonly now?: number } = {}
): Promise<StagedDocumentCleanupResult> {
  const maxAge = options.maxAgeMs ?? DEFAULT_STALE_TEMP_MS
  const now = options.now ?? Date.now()
  const pattern = new RegExp(`^([0-9a-f]{${TEMP_PREFIX_LENGTH}})-`)
  let removed = 0
  let keptEdited = 0
  let keptRecent = 0
  const names = await readdir(tempRoot).catch(() => [] as string[])
  for (const name of names) {
    const m = pattern.exec(name)
    if (!m) continue
    const full = join(tempRoot, name)
    const st = await stat(full).catch(() => null)
    if (!st?.isFile()) continue
    if (now - st.mtimeMs < maxAge) {
      keptRecent += 1
      continue
    }
    const digest = await sha256File(full).catch(() => null)
    if (!digest || !digest.startsWith(m[1]!)) {
      keptEdited += 1
      continue
    }
    await chmod(full, 0o600).catch(() => {})
    if (
      await unlink(full).then(
        () => true,
        () => false
      )
    )
      removed += 1
  }
  return { removed, keptEdited, keptRecent }
}

export async function openCatalogedDocument(
  catalog: CatalogDatabase,
  fileLocationId: number,
  openPath: (path: string) => Promise<string>,
  openPdf: (path: string) => Promise<string | null> = openPdfInDraw,
  options?: { readonly tempOpenDir?: string }
): Promise<{ error: string | null }> {
  const doc = catalog.getDocumentDetail(fileLocationId)
  const source = catalog.getLocationReadResolutionContext(fileLocationId)
  const extension = doc?.extension.toLowerCase()
  if (!source || !extension || !DEFAULT_DOCUMENT_EXTENSIONS.includes(extension)) {
    return { error: 'This document is unavailable.' }
  }
  const original = source.originalPath
  if (
    !isAbsolute(original) ||
    basename(original).includes(':') ||
    extname(original).toLowerCase() !== extension
  ) {
    return { error: 'This document’s file type could not be verified.' }
  }

  let path: string | null = null
  if (source.sourceKind === 'user') {
    try {
      const { canonicalSource } = await assertSourcePathAllowed(
        original,
        [source.sourceRootPath],
        DEFAULT_SOURCE_READER_FS_DEPS
      )
      if (extname(canonicalSource).toLowerCase() !== extension) {
        return { error: 'This document’s file type could not be verified.' }
      }
      path = canonicalSource
    } catch {
      path = null
    }
  }

  // If the original is unavailable (or this is a restored profile), open a verified
  // read-only temporary copy from the active vault without mutating the vault copy.
  if (!path) {
    const resolvedVault = resolveReadableFileLocation(catalog, fileLocationId, {
      verifyPayloadHash: true,
      allowVaultCopyFallbackForUnavailableSource: true
    })
    if (resolvedVault.ok && resolvedVault.mode === 'vault_copy') {
      const tempRoot = options?.tempOpenDir ?? join(tmpdir(), 'pv-doc-open-readonly')
      await mkdir(tempRoot, { recursive: true })
      let expected: string
      try {
        expected = (
          resolvedVault.expectedSha256 ?? (await sha256File(resolvedVault.filePath))
        ).toLowerCase()
      } catch {
        return { error: 'Could not prepare a read-only copy of this restored document.' }
      }
      const prefix = expected.slice(0, TEMP_PREFIX_LENGTH)
      const safeName = sanitizeTempDocName(basename(original), extension)
      try {
        const prepared = await prepareReadOnlyTempCopy({
          tempRoot,
          prefix,
          safeName,
          vaultFilePath: resolvedVault.filePath,
          expectedSha256: expected
        })
        path = prepared.path
      } catch {
        return { error: 'Could not prepare a read-only copy of this restored document.' }
      }
    }
  }
  if (!path) {
    if (source.sourceKind !== 'user') {
      return { error: 'Open a separate restored copy to edit this document.' }
    }
    return { error: 'The original is unavailable. Check that its folder or drive is connected.' }
  }

  if (extension === '.pdf' && process.platform === 'win32') {
    try {
      return { error: await openPdf(path) }
    } catch {
      return { error: "LibreOffice Draw couldn't start. Try opening it from the Start menu." }
    }
  }

  try {
    if (!(await openPath(path))) return { error: null }
  } catch {
    // Present the same next step if the OS rejects the launch.
  }
  return {
    error: 'Windows couldn’t open this document. Check which app is set to open this file type.'
  }
}
