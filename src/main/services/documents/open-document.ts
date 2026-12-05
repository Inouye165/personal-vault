import { basename, extname, isAbsolute } from 'node:path'
import type { CatalogDatabase } from '../catalog'
import { DEFAULT_DOCUMENT_EXTENSIONS } from '../discovery/policy'
import { assertSourcePathAllowed, DEFAULT_SOURCE_READER_FS_DEPS } from './source-reader'

export async function openCatalogedDocument(
  catalog: CatalogDatabase,
  fileLocationId: number,
  openPath: (path: string) => Promise<string>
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

  try {
    if (!(await openPath(path))) return { error: null }
  } catch {
    // Present the same next step if the OS rejects the launch.
  }
  return {
    error: 'Windows couldn’t open this document. Check which app is set to open this file type.'
  }
}
