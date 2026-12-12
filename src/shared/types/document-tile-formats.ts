export const PLAIN_TEXT_TILE_EXTENSIONS = new Set(['.txt', '.md', '.markdown', '.csv', '.tsv'])
export const STRUCTURED_TEXT_TILE_EXTENSIONS = new Set(['.docx', '.rtf'])

export function supportsDocumentTile(extension: string): boolean {
  return (
    extension === '.pdf' ||
    PLAIN_TEXT_TILE_EXTENSIONS.has(extension) ||
    STRUCTURED_TEXT_TILE_EXTENSIONS.has(extension)
  )
}
