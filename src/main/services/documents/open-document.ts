import { spawn } from 'node:child_process'
import { stat } from 'node:fs/promises'
import { basename, extname, isAbsolute, join } from 'node:path'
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

export async function openCatalogedDocument(
  catalog: CatalogDatabase,
  fileLocationId: number,
  openPath: (path: string) => Promise<string>,
  openPdf: (path: string) => Promise<string | null> = openPdfInDraw
): Promise<{ error: string | null }> {
  const doc = catalog.getDocumentDetail(fileLocationId)
  const source = catalog.getLocationReadResolutionContext(fileLocationId)
  const extension = doc?.extension.toLowerCase()
  if (!source || !extension || !DEFAULT_DOCUMENT_EXTENSIONS.includes(extension)) {
    return { error: 'This document is unavailable.' }
  }
  if (source.sourceKind !== 'user') {
    return { error: 'Open a separate restored copy to edit this document.' }
  }
  const original = source.originalPath
  if (
    !isAbsolute(original) ||
    basename(original).includes(':') ||
    extname(original).toLowerCase() !== extension
  ) {
    return { error: 'This document’s file type could not be verified.' }
  }

  let path: string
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
