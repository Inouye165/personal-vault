import type {
  DocumentExtractionStatus,
  DocumentSummaryItem,
  HydratedDocSearchItemDto
} from '../../../shared/validation/document-schemas'
import type { PhotoItem, SemanticSearchResultItem } from '../../../shared/validation/ipc-schemas'

export type MatchSourceKind = 'filename' | 'content' | 'both'

export interface UnifiedPhotoMatch {
  readonly id: number
  readonly photo: PhotoItem
  readonly matchedBy: MatchSourceKind
  readonly score?: number
  readonly rank?: number
}

export interface UnifiedDocumentMatch {
  readonly fileLocationId: number
  readonly fileName: string
  readonly extension: string
  readonly originalPath: string
  readonly byteSize?: number
  readonly discoveryObservationId?: number
  readonly filesystemMtimeMs?: number | null
  readonly activeHash?: string | null
  readonly extractionStatus?: DocumentExtractionStatus
  readonly matchedBy: MatchSourceKind
  readonly excerpt?: string
  readonly score?: number
  readonly winningChunkId?: number
  readonly winningChunkIndex?: number
  readonly textSourceKind?: 'native' | 'ocr'
  readonly charOffsetStart?: number
  readonly charOffsetEnd?: number
  readonly truncated?: boolean
  readonly normalizedCharCount?: number
  readonly indexedCharCount?: number
  readonly coverageRatio?: number
}

export interface MergeStreamInput<TName, TSemantic> {
  readonly previousOrderedIds: readonly number[]
  readonly nameItems: readonly TName[]
  readonly semanticItems: readonly TSemantic[]
  readonly nameTotal: number
  readonly nameHasMore: boolean
  readonly semanticTotal: number
  readonly semanticHasMore: boolean
}

export interface MergeStreamResult<TMerged> {
  readonly items: readonly TMerged[]
  readonly orderedIds: readonly number[]
  readonly exactTotal: number | null
}

/**
 * Merges filename-match and content-match streams for one file type,
 * deduplicating each file to a single record while preserving prior Show more order.
 */
function mergeStreamMatches<TName, TSemantic, TMerged>(
  input: MergeStreamInput<TName, TSemantic>,
  config: {
    readonly getNameId: (item: TName) => number
    readonly getSemanticId: (item: TSemantic) => number
    readonly fromName: (item: TName) => TMerged
    readonly fromSemantic: (item: TSemantic) => TMerged
    readonly combine: (existing: TMerged, name?: TName, semantic?: TSemantic) => TMerged
  }
): MergeStreamResult<TMerged> {
  const byId = new Map<number, TMerged>()
  const nameIds = new Set<number>()
  const semanticIds = new Set<number>()
  const nameOrder: number[] = []
  const semanticOrder: number[] = []

  for (const item of input.nameItems) {
    const id = config.getNameId(item)
    if (!nameIds.has(id)) {
      nameIds.add(id)
      nameOrder.push(id)
    }
    const existing = byId.get(id)
    byId.set(id, existing ? config.combine(existing, item, undefined) : config.fromName(item))
  }

  for (const item of input.semanticItems) {
    const id = config.getSemanticId(item)
    if (!semanticIds.has(id)) {
      semanticIds.add(id)
      semanticOrder.push(id)
    }
    const existing = byId.get(id)
    byId.set(id, existing ? config.combine(existing, undefined, item) : config.fromSemantic(item))
  }

  const orderedIds: number[] = []
  const seenOrdered = new Set<number>()

  for (const id of input.previousOrderedIds) {
    if (byId.has(id) && !seenOrdered.has(id)) {
      seenOrdered.add(id)
      orderedIds.push(id)
    }
  }
  for (const id of nameOrder) {
    if (!seenOrdered.has(id)) {
      seenOrdered.add(id)
      orderedIds.push(id)
    }
  }
  for (const id of semanticOrder) {
    if (!seenOrdered.has(id)) {
      seenOrdered.add(id)
      orderedIds.push(id)
    }
  }

  const items = orderedIds.map((id) => byId.get(id)!).filter(Boolean)

  let exactTotal: number | null = null
  const effNameTotal = Math.max(input.nameTotal, nameIds.size)
  const effSemanticTotal = Math.max(input.semanticTotal, semanticIds.size)

  if (effSemanticTotal === 0) {
    exactTotal = effNameTotal
  } else if (effNameTotal === 0) {
    exactTotal = effSemanticTotal
  } else if (!input.nameHasMore && !input.semanticHasMore) {
    exactTotal = items.length
  } else if (
    !input.nameHasMore &&
    nameIds.size > 0 &&
    Array.from(nameIds).every((id) => semanticIds.has(id))
  ) {
    exactTotal = effSemanticTotal
  } else if (
    !input.semanticHasMore &&
    semanticIds.size > 0 &&
    Array.from(semanticIds).every((id) => nameIds.has(id))
  ) {
    exactTotal = effNameTotal
  }

  return { items, orderedIds, exactTotal }
}

export function mergePhotoMatches(
  input: MergeStreamInput<PhotoItem, SemanticSearchResultItem>
): MergeStreamResult<UnifiedPhotoMatch> {
  return mergeStreamMatches<PhotoItem, SemanticSearchResultItem, UnifiedPhotoMatch>(input, {
    getNameId: (item) => item.id,
    getSemanticId: (item) => item.photo.id,
    fromName: (photo) => ({
      id: photo.id,
      photo,
      matchedBy: 'filename'
    }),
    fromSemantic: (sem) => ({
      id: sem.photo.id,
      photo: sem.photo,
      matchedBy: 'content',
      score: sem.score,
      rank: sem.rank
    }),
    combine: (existing, name, sem) => {
      if (name) {
        return {
          ...existing,
          photo: name,
          matchedBy: existing.matchedBy === 'content' ? 'both' : existing.matchedBy
        }
      }
      if (sem) {
        return {
          ...existing,
          photo: sem.photo,
          matchedBy: existing.matchedBy === 'filename' ? 'both' : existing.matchedBy,
          score: sem.score,
          rank: sem.rank
        }
      }
      return existing
    }
  })
}

export function mergeDocumentMatches(
  input: MergeStreamInput<
    Partial<DocumentSummaryItem> & Pick<DocumentSummaryItem, 'fileLocationId' | 'fileName'>,
    HydratedDocSearchItemDto
  >
): MergeStreamResult<UnifiedDocumentMatch> {
  type NameDoc = Partial<DocumentSummaryItem> &
    Pick<DocumentSummaryItem, 'fileLocationId' | 'fileName'>

  return mergeStreamMatches<NameDoc, HydratedDocSearchItemDto, UnifiedDocumentMatch>(input, {
    getNameId: (item) => item.fileLocationId,
    getSemanticId: (item) => item.fileLocationId,
    fromName: (doc) => ({
      fileLocationId: doc.fileLocationId,
      fileName: doc.fileName,
      extension: doc.extension ?? '',
      originalPath: doc.originalPath ?? doc.fileName,
      byteSize: doc.byteSize,
      discoveryObservationId: doc.discoveryObservationId,
      filesystemMtimeMs: doc.filesystemMtimeMs,
      activeHash: doc.activeHash,
      extractionStatus: doc.extractionStatus,
      matchedBy: 'filename'
    }),
    fromSemantic: (doc) => ({
      fileLocationId: doc.fileLocationId,
      fileName: doc.fileName,
      extension: doc.extension,
      originalPath: doc.originalPath,
      byteSize: doc.byteSize,
      matchedBy: 'content',
      excerpt: doc.winningSnippet,
      score: doc.score,
      winningChunkId: doc.winningChunkId,
      winningChunkIndex: doc.winningChunkIndex,
      textSourceKind: doc.textSourceKind,
      charOffsetStart: doc.charOffsetStart,
      charOffsetEnd: doc.charOffsetEnd,
      truncated: doc.truncated,
      normalizedCharCount: doc.normalizedCharCount,
      indexedCharCount: doc.indexedCharCount,
      coverageRatio: doc.coverageRatio
    }),
    combine: (existing, name, sem) => {
      if (name) {
        return {
          ...existing,
          fileName: name.fileName,
          extension: name.extension ?? existing.extension,
          originalPath: name.originalPath ?? existing.originalPath,
          byteSize: name.byteSize ?? existing.byteSize,
          discoveryObservationId: name.discoveryObservationId ?? existing.discoveryObservationId,
          filesystemMtimeMs: name.filesystemMtimeMs ?? existing.filesystemMtimeMs,
          activeHash: name.activeHash ?? existing.activeHash,
          extractionStatus: name.extractionStatus ?? existing.extractionStatus,
          matchedBy: existing.matchedBy === 'content' ? 'both' : existing.matchedBy
        }
      }
      if (sem) {
        return {
          ...existing,
          fileName: sem.fileName || existing.fileName,
          extension: sem.extension || existing.extension,
          originalPath: sem.originalPath || existing.originalPath,
          byteSize: existing.byteSize ?? sem.byteSize,
          matchedBy: existing.matchedBy === 'filename' ? 'both' : existing.matchedBy,
          excerpt: sem.winningSnippet,
          score: sem.score,
          winningChunkId: sem.winningChunkId,
          winningChunkIndex: sem.winningChunkIndex,
          textSourceKind: sem.textSourceKind,
          charOffsetStart: sem.charOffsetStart,
          charOffsetEnd: sem.charOffsetEnd,
          truncated: sem.truncated,
          normalizedCharCount: sem.normalizedCharCount,
          indexedCharCount: sem.indexedCharCount,
          coverageRatio: sem.coverageRatio
        }
      }
      return existing
    }
  })
}

export function computeInitialDisplayCounts(
  photoAvailable: number,
  docAvailable: number,
  budget = 20
): { photos: number; documents: number } {
  const safePhotos = Math.max(0, photoAvailable)
  const safeDocs = Math.max(0, docAvailable)
  if (safePhotos === 0 && safeDocs === 0) return { photos: 0, documents: 0 }
  if (safeDocs === 0) return { photos: Math.min(safePhotos, budget), documents: 0 }
  if (safePhotos === 0) return { photos: 0, documents: Math.min(safeDocs, budget) }

  const half = Math.floor(budget / 2)
  if (safePhotos >= half && safeDocs >= half) {
    return { photos: half, documents: budget - half }
  }
  if (safePhotos < half) {
    return { photos: safePhotos, documents: Math.min(safeDocs, budget - safePhotos) }
  }
  return { photos: Math.min(safePhotos, budget - safeDocs), documents: safeDocs }
}

export function formatResultsHeading(options: {
  readonly query: string
  readonly isLoading: boolean
  readonly exactTotal: number | null
  readonly displayedCount: number
}): string {
  const { query, isLoading, exactTotal, displayedCount } = options
  if (isLoading && displayedCount === 0) {
    return `Searching for “${query}”…`
  }
  if (!isLoading && exactTotal !== null) {
    if (exactTotal === 0) return `No results for “${query}”`
    return `${exactTotal} ${exactTotal === 1 ? 'result' : 'results'} for “${query}”`
  }
  return `Showing ${displayedCount} ${displayedCount === 1 ? 'match' : 'matches'} for “${query}”`
}

export function formatFileSize(bytes: number | undefined | null): string | null {
  if (bytes === undefined || bytes === null || !Number.isFinite(bytes) || bytes < 0) {
    return null
  }
  if (bytes < 1024) return 'Under 1 KB'
  const kb = bytes / 1024
  if (kb < 1024) return `${kb.toFixed(kb >= 100 ? 0 : 1)} KB`
  const mb = kb / 1024
  if (mb < 1024) return `${mb.toFixed(mb >= 100 ? 0 : 1)} MB`
  const gb = mb / 1024
  return `${gb.toFixed(gb >= 100 ? 0 : 2)} GB`
}

export interface TextSegment {
  readonly text: string
  readonly highlight: boolean
}

const TOKEN_SPLIT_RE = /([\p{L}\p{N}]+|[^\p{L}\p{N}]+)/gu
const WORD_TEST_RE = /^[\p{L}\p{N}]+$/u

function extractQueryWordSet(query: string): Set<string> {
  const tokens = Array.from(query.matchAll(/[\p{L}\p{N}]+/gu), (m) => m[0].toLowerCase())
  const multiChar = tokens.filter((t) => t.length >= 2)
  const chosen = multiChar.length > 0 ? multiChar : tokens
  return new Set(chosen)
}

export function splitHighlightedText(text: string, query: string): readonly TextSegment[] {
  if (!text) return []
  const wordSet = extractQueryWordSet(query)
  if (wordSet.size === 0) {
    return [{ text, highlight: false }]
  }

  const segments: TextSegment[] = []
  for (const match of text.matchAll(TOKEN_SPLIT_RE)) {
    const part = match[0]
    const highlight = WORD_TEST_RE.test(part) && wordSet.has(part.toLowerCase())
    const prev = segments[segments.length - 1]
    if (prev && prev.highlight === highlight) {
      segments[segments.length - 1] = { text: prev.text + part, highlight }
    } else {
      segments.push({ text: part, highlight })
    }
  }
  return segments
}

export function buildExcerptPreviewSegments(
  rawText: string,
  query: string,
  maxChars = 180
): readonly TextSegment[] {
  const normalized = rawText.replace(/\s+/g, ' ').trim()
  if (!normalized) return []
  if (normalized.length <= maxChars) {
    return splitHighlightedText(normalized, query)
  }

  const wordSet = extractQueryWordSet(query)
  let firstMatchOffset = -1
  if (wordSet.size > 0) {
    let cursor = 0
    for (const match of normalized.matchAll(TOKEN_SPLIT_RE)) {
      const part = match[0]
      if (WORD_TEST_RE.test(part) && wordSet.has(part.toLowerCase())) {
        firstMatchOffset = cursor
        break
      }
      cursor += part.length
    }
  }

  let start = 0
  if (firstMatchOffset > Math.floor(maxChars * 0.55)) {
    start = Math.max(0, firstMatchOffset - Math.floor(maxChars * 0.3))
    while (start > 0 && !/\s/.test(normalized[start - 1] ?? '')) {
      start -= 1
    }
    while (start < normalized.length && /\s/.test(normalized[start] ?? '')) {
      start += 1
    }
  }

  let end = Math.min(normalized.length, start + maxChars)
  if (end < normalized.length) {
    const lastSpace = normalized.lastIndexOf(' ', end)
    if (lastSpace > start + Math.floor(maxChars * 0.5)) {
      end = lastSpace
    }
  }

  const prefix = start > 0 ? '…' : ''
  const suffix = end < normalized.length ? '…' : ''
  const slice = `${prefix}${normalized.slice(start, end).trim()}${suffix}`
  return splitHighlightedText(slice, query)
}
