// @vitest-environment node
import { describe, expect, it } from 'vitest'
import {
  buildExcerptPreviewSegments,
  computeInitialDisplayCounts,
  formatFileSize,
  formatResultsHeading,
  mergeDocumentMatches,
  mergePhotoMatches,
  splitHighlightedText
} from '../../src/renderer/src/utils/search-results'
import type {
  HydratedDocSearchItemDto,
  DocumentSummaryItem
} from '../../src/shared/validation/document-schemas'
import type { PhotoItem, SemanticSearchResultItem } from '../../src/shared/validation/ipc-schemas'

function makePhoto(id: number, overrides: Partial<PhotoItem> = {}): PhotoItem {
  return {
    id,
    sourceId: 1,
    originalPath: `D:\\Fixtures\\photo_${id}.jpg`,
    fileName: `photo_${id}.jpg`,
    extension: '.jpg',
    category: 'photo',
    discoveryObservationId: id,
    byteSize: 2048,
    filesystemBirthtimeMs: 1700000000000,
    filesystemMtimeMs: 1700000000000,
    inferredCaptureTimeMs: null,
    firstDiscoveredAtMs: 1700000000000,
    lastSeenAtMs: 1700000000000,
    activeHash: 'a'.repeat(64),
    activeHashVerifiedAtMs: 1700000000000,
    rating: null,
    flag: 'none',
    annotationVersion: 0,
    ...overrides
  }
}

function makeSemanticPhoto(
  id: number,
  score: number,
  rank: number,
  overrides: Partial<PhotoItem> = {}
): SemanticSearchResultItem {
  return { photo: makePhoto(id, overrides), score, rank }
}

function makeDocSummary(
  fileLocationId: number,
  overrides: Partial<DocumentSummaryItem> = {}
): DocumentSummaryItem {
  const fileName = overrides.fileName ?? `doc_${fileLocationId}.pdf`
  return {
    fileLocationId,
    sourceId: 1,
    fileName,
    extension: '.pdf',
    originalPath: `D:\\Fixtures\\${fileName}`,
    byteSize: 4096,
    filesystemBirthtimeMs: 1700000000000,
    filesystemMtimeMs: 1700000000000,
    firstDiscoveredAtMs: 1700000000000,
    lastSeenAtMs: 1700000000000,
    discoveryObservationId: fileLocationId,
    activeHash: 'b'.repeat(64),
    activeHashVerifiedAtMs: 1700000000000,
    extractionStatus: 'extracted',
    previewStatus: 'ready',
    ...overrides
  }
}

function makeSemanticDoc(
  fileLocationId: number,
  overrides: Partial<HydratedDocSearchItemDto> = {}
): HydratedDocSearchItemDto {
  const fileName = overrides.fileName ?? `doc_${fileLocationId}.pdf`
  return {
    fileLocationId,
    score: 0.78,
    winningChunkId: fileLocationId * 10,
    winningChunkIndex: 0,
    textSourceKind: 'native',
    charOffsetStart: 0,
    charOffsetEnd: 40,
    truncated: false,
    normalizedCharCount: 40,
    indexedCharCount: 40,
    coverageRatio: 1,
    originalPath: `D:\\Fixtures\\${fileName}`,
    fileName,
    extension: '.pdf',
    winningSnippet: `Content snippet for ${fileName}`,
    byteSize: 8192,
    ...overrides
  }
}

describe('search-results merge, count, Show more, and excerpt helpers', () => {
  it('deduplicates photos and documents matching both filename and content and counts each file once', () => {
    const mergedPhotos = mergePhotoMatches({
      previousOrderedIds: [],
      nameItems: [makePhoto(1, { fileName: 'oak_staircase.jpg', byteSize: 3000 })],
      semanticItems: [
        makeSemanticPhoto(1, 0.85, 1, { fileName: 'oak_staircase.jpg', byteSize: 3000 }),
        makeSemanticPhoto(2, 0.75, 2, { fileName: 'hallway.jpg', byteSize: 4000 })
      ],
      nameTotal: 1,
      nameHasMore: false,
      semanticTotal: 2,
      semanticHasMore: false
    })

    expect(mergedPhotos.items).toHaveLength(2)
    expect(mergedPhotos.items[0]?.id).toBe(1)
    expect(mergedPhotos.items[0]?.matchedBy).toBe('both')
    expect(mergedPhotos.items[0]?.score).toBe(0.85)
    expect(mergedPhotos.items[1]?.id).toBe(2)
    expect(mergedPhotos.items[1]?.matchedBy).toBe('content')
    expect(mergedPhotos.exactTotal).toBe(2)

    const mergedDocs = mergeDocumentMatches({
      previousOrderedIds: [],
      nameItems: [makeDocSummary(10, { fileName: 'Staircase_plans.pdf', byteSize: 5120 })],
      semanticItems: [
        makeSemanticDoc(10, {
          fileName: 'Staircase_plans.pdf',
          byteSize: 5120,
          winningSnippet: 'Spiral staircase railing quote'
        }),
        makeSemanticDoc(11, {
          fileName: 'remodel_notes.txt',
          extension: '.txt',
          winningSnippet: 'Install oak treads on the staircase.'
        })
      ],
      nameTotal: 1,
      nameHasMore: false,
      semanticTotal: 2,
      semanticHasMore: false
    })

    expect(mergedDocs.items).toHaveLength(2)
    expect(mergedDocs.items.map((d) => d.fileLocationId)).toEqual([10, 11])
    expect(mergedDocs.items[0]?.matchedBy).toBe('both')
    expect(mergedDocs.items[0]?.excerpt).toBe('Spiral staircase railing quote')
    expect(mergedDocs.items[0]?.byteSize).toBe(5120)
    expect(mergedDocs.exactTotal).toBe(2)
  })

  it('computes exact vs unknown totals honestly when pages remain unloaded', () => {
    // Only filename has results -> exactTotal is known even when paginated
    const fnOnly = mergeDocumentMatches({
      previousOrderedIds: [],
      nameItems: [makeDocSummary(1)],
      semanticItems: [],
      nameTotal: 59,
      nameHasMore: true,
      semanticTotal: 0,
      semanticHasMore: false
    })
    expect(fnOnly.exactTotal).toBe(59)
    expect(
      formatResultsHeading({
        query: 'staircase',
        isLoading: false,
        exactTotal: 59,
        displayedCount: 20
      })
    ).toBe('59 results for “staircase”')

    // Overlap between unloaded name page and unloaded content page cannot be known -> exactTotal is null
    const unknownOverlap = mergeDocumentMatches({
      previousOrderedIds: [],
      nameItems: [makeDocSummary(1), makeDocSummary(2)],
      semanticItems: [makeSemanticDoc(3), makeSemanticDoc(4)],
      nameTotal: 25,
      nameHasMore: true,
      semanticTotal: 30,
      semanticHasMore: true
    })
    expect(unknownOverlap.exactTotal).toBeNull()
    expect(
      formatResultsHeading({
        query: 'staircase',
        isLoading: false,
        exactTotal: null,
        displayedCount: 20
      })
    ).toBe('Showing 20 matches for “staircase”')

    // Single-stream subset containment yields exact count without double-counting
    const containedSubset = mergeDocumentMatches({
      previousOrderedIds: [],
      nameItems: [makeDocSummary(3)],
      semanticItems: [makeSemanticDoc(3), makeSemanticDoc(4)],
      nameTotal: 1,
      nameHasMore: false,
      semanticTotal: 40,
      semanticHasMore: true
    })
    expect(containedSubset.exactTotal).toBe(40)
  })

  it('preserves displayed order and enriches duplicates in place on Show more append', () => {
    // First fetch: name matches doc 1 & 2, content matches doc 2 & 3
    const first = mergeDocumentMatches({
      previousOrderedIds: [],
      nameItems: [
        makeDocSummary(1, { fileName: 'staircase_1.pdf' }),
        makeDocSummary(2, { fileName: 'staircase_2.pdf' })
      ],
      semanticItems: [
        makeSemanticDoc(2, { fileName: 'staircase_2.pdf', winningSnippet: 'Staircase beam spec' }),
        makeSemanticDoc(3, { fileName: 'notes_a.txt', winningSnippet: 'Staircase stain notes' })
      ],
      nameTotal: 2,
      nameHasMore: false,
      semanticTotal: 4,
      semanticHasMore: true
    })
    expect(first.orderedIds).toEqual([1, 2, 3])

    // Second fetch (Show more): doc 1 finally appears in content page 2, plus new doc 4
    const second = mergeDocumentMatches({
      previousOrderedIds: first.orderedIds,
      nameItems: [
        makeDocSummary(1, { fileName: 'staircase_1.pdf' }),
        makeDocSummary(2, { fileName: 'staircase_2.pdf' })
      ],
      semanticItems: [
        makeSemanticDoc(2, { fileName: 'staircase_2.pdf', winningSnippet: 'Staircase beam spec' }),
        makeSemanticDoc(3, { fileName: 'notes_a.txt', winningSnippet: 'Staircase stain notes' }),
        makeSemanticDoc(1, {
          fileName: 'staircase_1.pdf',
          winningSnippet: 'Late staircase excerpt'
        }),
        makeSemanticDoc(4, { fileName: 'notes_b.txt', winningSnippet: 'Baluster spacing guide' })
      ],
      nameTotal: 2,
      nameHasMore: false,
      semanticTotal: 4,
      semanticHasMore: false
    })

    // Order of existing items stays [1, 2, 3] and doc 4 appends; doc 1 gains its excerpt in place
    expect(second.orderedIds).toEqual([1, 2, 3, 4])
    expect(second.items[0]?.excerpt).toBe('Late staircase excerpt')
    expect(second.items[0]?.matchedBy).toBe('both')
    expect(second.exactTotal).toBe(4)
  })

  it('splits initial display budget of 12-20 cleanly between Photos and Documents', () => {
    expect(computeInitialDisplayCounts(15, 15, 20)).toEqual({ photos: 10, documents: 10 })
    expect(computeInitialDisplayCounts(3, 18, 20)).toEqual({ photos: 3, documents: 17 })
    expect(computeInitialDisplayCounts(25, 0, 20)).toEqual({ photos: 20, documents: 0 })
    expect(computeInitialDisplayCounts(0, 25, 20)).toEqual({ photos: 0, documents: 20 })
  })

  it('windows and safely highlights plain-text excerpts around exact query words', () => {
    const longSnippet =
      'Introductory paragraph about general carpentry supplies and lumber delivery dates from January through March. ' +
      'Later section discusses the curved oak staircase landing and custom spindle spacing for the upper foyer.'
    const preview = buildExcerptPreviewSegments(longSnippet, 'staircase', 110)
    const joined = preview.map((s) => s.text).join('')
    expect(joined.length).toBeLessThanOrEqual(116)
    expect(preview.some((s) => s.highlight && s.text.toLowerCase() === 'staircase')).toBe(true)

    // Semantic match without literal word renders clean plain text with zero highlights
    const noLiteral = splitHighlightedText('Wooden steps ascending between floors', 'staircase')
    expect(noLiteral).toEqual([{ text: 'Wooden steps ascending between floors', highlight: false }])

    // HTML/script tags stay inert plain text
    const xss = buildExcerptPreviewSegments(
      '<script>alert("xss")</script> staircase note',
      'staircase',
      180
    )
    expect(xss.map((s) => s.text).join('')).toContain('<script>alert("xss")</script>')
  })

  it('formats file sizes cleanly in B/KB/MB/GB', () => {
    expect(formatFileSize(undefined)).toBeNull()
    expect(formatFileSize(400)).toBe('Under 1 KB')
    expect(formatFileSize(1536)).toBe('1.5 KB')
    expect(formatFileSize(2 * 1024 * 1024)).toBe('2.0 MB')
  })
})
