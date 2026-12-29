// @vitest-environment jsdom
import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { App } from '../../src/renderer/src/App'
import { useUnifiedSearch } from '../../src/renderer/src/hooks/useUnifiedSearch'
import type { VaultApi } from '../../src/preload/index.d'
import type { DocumentSummaryItem } from '../../src/shared/validation/document-schemas'
import type {
  PhotoItem,
  UnifiedSearchDocumentsResponse,
  UnifiedSearchPhotosResponse
} from '../../src/shared/validation/ipc-schemas'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makePhoto(id: number, overrides: Partial<PhotoItem> = {}): PhotoItem {
  return {
    id,
    sourceId: 1,
    originalPath: `D:\\Fixtures\\photo_${id}.jpg`,
    fileName: `photo_${id}.jpg`,
    extension: '.jpg',
    category: 'photo',
    discoveryObservationId: id,
    byteSize: 4096,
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

function makePhotoResult(id: number, score = 0.27, rank = 1, overrides: Partial<PhotoItem> = {}) {
  return {
    photo: makePhoto(id, overrides),
    score,
    rank
  }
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
    byteSize: 2048,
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

function makeDocResult(
  fileLocationId: number,
  overrides: Partial<{
    score: number
    textSourceKind: 'native' | 'ocr'
    fileName: string
    extension: string
    winningSnippet: string
    truncated: boolean
    normalizedCharCount: number
    indexedCharCount: number
    coverageRatio: number
    byteSize: number
  }> = {}
) {
  const fileName = overrides.fileName ?? `doc_${fileLocationId}.pdf`
  return {
    fileLocationId,
    score: overrides.score ?? 0.81,
    winningChunkId: fileLocationId * 10,
    winningChunkIndex: 0,
    textSourceKind: overrides.textSourceKind ?? 'native',
    charOffsetStart: 0,
    charOffsetEnd: 42,
    truncated: overrides.truncated ?? false,
    normalizedCharCount: overrides.normalizedCharCount ?? 100,
    indexedCharCount: overrides.indexedCharCount ?? 100,
    coverageRatio: overrides.coverageRatio ?? 1,
    originalPath: `D:\\Fixtures\\${fileName}`,
    fileName,
    extension: overrides.extension ?? '.pdf',
    winningSnippet: overrides.winningSnippet ?? `Snippet for ${fileName}`,
    byteSize: overrides.byteSize ?? 2048
  }
}

function makePhotosResponse(
  overrides: Partial<UnifiedSearchPhotosResponse> & {
    items?: ReturnType<typeof makePhotoResult>[]
    totalMatched?: number
    offset?: number
    limit?: number
    hasMore?: boolean
    eligibleCount?: number
    unindexedCount?: number
    staleCount?: number
    corruptCount?: number
    truncated?: boolean
    tokenCount?: number
  } = {}
): UnifiedSearchPhotosResponse {
  const items = overrides.items ?? []
  return {
    status: overrides.status ?? 'ready',
    modelId: 'Xenova/clip-vit-base-patch32',
    errorMessage: overrides.errorMessage ?? null,
    result:
      'result' in overrides
        ? (overrides.result ?? null)
        : {
            items,
            totalMatched: overrides.totalMatched ?? items.length,
            eligibleCount: overrides.eligibleCount ?? Math.max(items.length, 1),
            unindexedCount: overrides.unindexedCount ?? 0,
            staleCount: overrides.staleCount ?? 0,
            corruptCount: overrides.corruptCount ?? 0,
            offset: overrides.offset ?? 0,
            limit: overrides.limit ?? 20,
            hasMore: overrides.hasMore ?? false,
            queryLatencyMs: 14,
            truncated: overrides.truncated ?? false,
            tokenCount: overrides.tokenCount ?? 2,
            modelStatus: 'ready'
          }
  }
}

function makeDocsResponse(
  overrides: Partial<UnifiedSearchDocumentsResponse> & {
    items?: ReturnType<typeof makeDocResult>[]
    totalMatched?: number
    hasMore?: boolean
    eligibleChunkCount?: number
    corruptChunkCount?: number
    queryTokenCount?: number
    queryTruncated?: boolean
    clutterFilterActive?: boolean
    indexedDocuments?: number
    unindexedTracks?: number
    staleTracks?: number
  } = {}
): UnifiedSearchDocumentsResponse {
  const items = overrides.items ?? []
  return {
    status: overrides.status ?? 'ready',
    modelId: 'Xenova/bge-small-en-v1.5',
    errorMessage: overrides.errorMessage ?? null,
    result:
      'result' in overrides
        ? (overrides.result ?? null)
        : {
            items,
            totalMatched: overrides.totalMatched ?? items.length,
            hasMore: overrides.hasMore ?? false,
            eligibleChunkCount: overrides.eligibleChunkCount ?? Math.max(items.length, 1),
            corruptChunkCount: overrides.corruptChunkCount ?? 0,
            queryTokenCount: overrides.queryTokenCount ?? 3,
            queryTruncated: overrides.queryTruncated ?? false,
            queryLatencyMs: 19,
            clutterFilterActive: overrides.clutterFilterActive,
            coverage: {
              totalExtractableTracks: 2,
              totalDocumentsWithText: 2,
              indexedTracks: 2,
              truncatedTracks: 0,
              emptyTextTracks: 0,
              failedTracks: 0,
              unindexedTracks: overrides.unindexedTracks ?? 0,
              staleTracks: overrides.staleTracks ?? 0,
              corruptChunks: 0,
              indexedDocuments: overrides.indexedDocuments ?? Math.max(items.length, 1)
            }
          }
  }
}

function installMockApi(overrides: Partial<VaultApi> = {}): VaultApi {
  const api = {
    getAppInfo: vi.fn(async () => ({
      name: 'Personal Vault',
      version: '0.1.0',
      platform: 'win32',
      isPackaged: false
    })),
    getVaultStatus: vi.fn(async () => ({ sourceCount: 1, itemCount: 12, isReady: true })),
    setTab: vi.fn(async () => true),
    selectRoots: vi.fn(async () => ({ cancelled: true, rootPaths: [] })),
    getActiveScanJob: vi.fn(async () => ({ job: null })),
    getLatestScanJob: vi.fn(async () => ({ job: null })),
    onScanProgress: vi.fn(() => () => {}),
    getPhotosPage: vi.fn(async (req: { filenameQuery?: string }) => {
      // Return filename match ONLY if filenameQuery matches sample or default empty when searching
      if (req?.filenameQuery) {
        return {
          items: [],
          totalCount: 0,
          offset: 0,
          limit: 20,
          hasMore: false
        }
      }
      return {
        items: [],
        totalCount: 0,
        offset: 0,
        limit: 50,
        hasMore: false
      }
    }),
    getThumbnail: vi.fn(async ({ locationId }: { locationId: number }) => ({
      status: 'ready' as const,
      locationId,
      dataUrl: 'data:image/webp;base64,TEST',
      mimeType: 'image/webp',
      width: 120,
      height: 90
    })),
    cancelThumbnail: vi.fn(async ({ locationId }: { locationId: number }) => ({
      success: true,
      locationId
    })),
    getOriginalPhoto: vi.fn(async ({ locationId }: { locationId: number }) => ({
      status: 'ready' as const,
      locationId,
      dataUrl: 'data:image/jpeg;base64,FULL',
      mimeType: 'image/jpeg'
    })),
    getPhotosDiagnostics: vi.fn(async () => ({
      activeWorkers: 0,
      queuedJobs: 0,
      totalDecodes: 0,
      cacheHits: 0,
      cacheMisses: 0
    })),
    listCollections: vi.fn(async () => ({ items: [], total: 0, offset: 0, limit: 50 })),
    getSemanticModelStatus: vi.fn(async () => ({
      state: 'ready' as const,
      error: null,
      activeDir: 'C:\\models\\clip',
      verifiedAtMs: 1700000000000
    })),
    onSemanticModelStatus: vi.fn(() => () => {}),
    getSemanticIndexProgress: vi.fn(async () => ({
      jobId: null,
      status: 'idle' as const,
      totalCatalogPhotos: 1,
      currentIndexedPhotos: 1,
      unindexedPhotos: 0,
      stalePhotos: 0,
      corruptPhotos: 0,
      processedPhotos: 0,
      reusedPhotos: 0,
      unsupportedPhotos: 0,
      failedPhotos: 0,
      pendingPhotos: 0,
      lastError: null
    })),
    onSemanticIndexProgress: vi.fn(() => () => {}),
    getPhotoMetadataProgress: vi.fn(async () => ({
      jobId: null,
      status: 'idle' as const,
      totalPhotos: 1,
      processedPhotos: 1,
      extractedPhotos: 1,
      absentMetadataPhotos: 0,
      reusedPhotos: 0,
      unsupportedPhotos: 0,
      failedPhotos: 0,
      unavailablePhotos: 0,
      pendingPhotos: 0,
      lastError: null,
      coverage: {
        parserRecipeVersion: 'exif_tech_v2',
        totalPhotos: 1,
        extractedCount: 1,
        noMetadataCount: 0,
        unsupportedCount: 0,
        failedCount: 0,
        unavailableCount: 0,
        staleCount: 0,
        unprocessedCount: 0
      }
    })),
    onPhotoMetadataProgress: vi.fn(() => () => {}),
    getPhotoMetadataFacets: vi.fn(async () => ({
      field: 'detected_format' as const,
      items: [{ normalizedValue: 'jpeg', displayLabel: 'JPEG', count: 5 }],
      unknownCount: 1,
      unprocessedCount: 0,
      offset: 0,
      limit: 50,
      hasMore: false
    })),
    searchPhotosSemantic: vi.fn(async () => ({
      items: [],
      totalMatched: 0,
      eligibleCount: 0,
      unindexedCount: 0,
      staleCount: 0,
      corruptCount: 0,
      offset: 0,
      limit: 50,
      hasMore: false,
      queryLatencyMs: 5,
      truncated: false,
      tokenCount: 1,
      modelStatus: 'ready' as const
    })),
    cancelPhotosSemanticSearch: vi.fn(async () => ({ cancelled: true })),
    getDocumentsPage: vi.fn(async (req: { filenameQuery?: string }) => {
      if (req?.filenameQuery) {
        return {
          items: [],
          totalCount: 0,
          offset: 0,
          limit: 20,
          hiddenClutterCount: 0
        }
      }
      return {
        items: [makeDocSummary(501, { fileName: 'tax.pdf' })],
        totalCount: 1,
        offset: 0,
        limit: 50,
        hiddenClutterCount: 0
      }
    }),
    getDocumentDetail: vi.fn(async () => ({ item: null })),
    getDocumentExtensionFacets: vi.fn(async () => ({
      items: [
        { extension: '.pdf', count: 3 },
        { extension: '.txt', count: 2 }
      ],
      totalCount: 2
    })),
    getDocumentPreview: vi.fn(async () => ({ preview: null })),
    openDocument: vi.fn(async () => ({ error: null })),
    getDocumentExtractionProgress: vi.fn(async () => null),
    onDocumentExtractionProgress: vi.fn(() => () => {}),
    getOcrModelStatus: vi.fn(async () => ({
      state: 'unprovisioned' as const,
      modelId: 'tesseract-fast-eng',
      modelManifestSha256: 'b'.repeat(64),
      language: 'eng',
      requiredBytes: 4113088,
      downloadedBytes: 0,
      currentArtifact: null,
      errorMessage: null
    })),
    onOcrModelStatus: vi.fn(() => () => {}),
    getDocumentOcrProgress: vi.fn(async () => null),
    onDocumentOcrProgress: vi.fn(() => () => {}),
    getDocSemanticModelStatus: vi.fn(async () => ({
      state: 'ready' as const,
      modelId: 'Xenova/bge-small-en-v1.5',
      modelCommit: 'ea104dac',
      manifestSha256: 'a'.repeat(64),
      totalBytes: 34726996,
      downloadedBytes: 34726996,
      currentFile: null,
      installDir: 'C:\\temp\\models',
      errorCode: null,
      errorMessage: null,
      updatedAtMs: 1000
    })),
    onDocSemanticModelStatus: vi.fn(() => () => {}),
    getDocumentSemanticProgress: vi.fn(async () => ({
      jobId: null,
      status: 'idle' as const,
      scopeKind: null,
      docModelId: 'Xenova/bge-small-en-v1.5',
      docModelCommit: 'ea104dac',
      docModelManifestSha256: 'a'.repeat(64),
      chunkingRecipeVersion: 'doc_tok_chunk_v1',
      totalItems: 1,
      processedItems: 1,
      indexedItems: 1,
      truncatedItems: 0,
      emptyTextItems: 0,
      failedItems: 0,
      reusedItems: 0,
      skippedStaleItems: 0,
      pendingItems: 0,
      activeFileLocationId: null,
      activeTextSourceKind: null,
      startedAtMs: null,
      updatedAtMs: null,
      completedAtMs: null,
      lastError: null,
      coverageReady: true,
      coverageRefreshing: false,
      coverage: makeDocsResponse({ indexedDocuments: 1 }).result!.coverage
    })),
    onDocumentSemanticProgress: vi.fn(() => () => {}),
    getDocumentClassificationProgress: vi.fn(async () => null),
    onDocumentClassificationProgress: vi.fn(() => () => {}),
    getDocumentClassificationFacets: vi.fn(async () => null),
    searchDocumentsSemantic: vi.fn(async () => makeDocsResponse().result!),
    cancelDocumentSemanticSearch: vi.fn(async () => ({ cancelled: true })),
    searchUnifiedPhotos: vi.fn(async () => makePhotosResponse()),
    searchUnifiedDocuments: vi.fn(async () => makeDocsResponse()),
    cancelUnifiedSearch: vi.fn(async () => ({ cancelled: true })),
    ...overrides
  } as unknown as VaultApi

  window.api = api
  return api
}

async function mountApp() {
  let utils!: ReturnType<typeof render>
  await act(async () => {
    utils = render(<App />)
  })
  await waitFor(() => {
    expect(screen.getByRole('searchbox', { name: /search/i })).toBeInTheDocument()
  })
  return utils
}

function submitHeaderSearch(query: string) {
  const input = screen.getByRole('searchbox', { name: /search/i })
  fireEvent.change(input, { target: { value: query } })
  fireEvent.submit(input.closest('form')!)
  return input
}

describe('All Items Library Search Redesign & Regressions', () => {
  const originalApi = window.api
  const originalMatchMedia = window.matchMedia

  beforeEach(() => {
    window.localStorage.clear()
    vi.restoreAllMocks()
  })

  afterEach(() => {
    document.documentElement.removeAttribute('data-theme')
    window.api = originalApi
    window.matchMedia = originalMatchMedia
  })

  it('hides empty global search when sourceCount === 0 and submits on Enter only when sourceCount > 0', async () => {
    window.localStorage.setItem(
      'pv.consumer.features.v1',
      JSON.stringify({
        onboardingStatus: 'skipped',
        photoSearchEnabled: false,
        peoplePetsEnabled: false,
        documentSearchEnabled: false,
        scannedOcrEnabled: false
      })
    )
    const emptyApi = installMockApi({
      getVaultStatus: vi.fn(async () => ({ sourceCount: 0, itemCount: 0, isReady: true }))
    })
    let first!: ReturnType<typeof render>
    await act(async () => {
      first = render(<App />)
    })
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Home' })).toBeInTheDocument()
    })
    expect(screen.queryByRole('searchbox', { name: /search/i })).not.toBeInTheDocument()
    expect(emptyApi.searchUnifiedPhotos).not.toHaveBeenCalled()
    first.unmount()

    const populatedApi = installMockApi()
    await mountApp()
    await act(async () => {
      fireEvent.click(screen.getByTestId('app-menu-btn'))
    })
    await act(async () => {
      fireEvent.click(screen.getByTestId('menu-browse-all-files'))
    })
    expect(screen.getByTestId('all-items-library-view')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Your library' })).toBeInTheDocument()

    const searchInput = screen.getByRole('searchbox', { name: /search/i })
    await act(async () => {
      fireEvent.change(searchInput, { target: { value: 'sunset' } })
    })
    expect(populatedApi.searchUnifiedPhotos).not.toHaveBeenCalled()

    await act(async () => {
      fireEvent.submit(searchInput.closest('form')!)
    })

    expect(populatedApi.searchUnifiedPhotos).toHaveBeenCalledWith(
      expect.objectContaining({ query: 'sunset', ownerSurface: 'unified', offset: 0, limit: 20 })
    )
    expect(populatedApi.searchUnifiedDocuments).toHaveBeenCalledWith(
      expect.objectContaining({ query: 'sunset', ownerSurface: 'unified', offset: 0, limit: 20 })
    )
    expect(screen.getByTestId('unified-search-panel')).toBeInTheDocument()
  })

  it('runs one visual search after the metadata probe for the long CLIP query', async () => {
    const query = `mountain ${'a '.repeat(85).trim()}`
    const probe = deferred<{ mode: string; interpretedFilters: object }>()
    const searchPhotosMetadataAware = vi.fn().mockReturnValue(probe.promise)
    const searchUnifiedPhotos = vi.fn().mockResolvedValue(makePhotosResponse({}))
    installMockApi({ searchPhotosMetadataAware, searchUnifiedPhotos })
    const { result, unmount } = renderHook(() => useUnifiedSearch({ isSurfaceActive: true }))
    try {
      act(() => {
        result.current.submitSearch(query)
      })
      expect(searchUnifiedPhotos).not.toHaveBeenCalled()
      expect(searchPhotosMetadataAware).toHaveBeenCalledWith(
        expect.objectContaining({ queryText: query, onlyIfStructuredOrSubject: true })
      )
      await act(async () => {
        probe.resolve({ mode: 'visual_only', interpretedFilters: {} })
      })
      expect(searchUnifiedPhotos).toHaveBeenCalledTimes(1)
      expect(searchUnifiedPhotos).toHaveBeenCalledWith(expect.objectContaining({ query }))
    } finally {
      unmount()
    }
  })

  it('keeps unrelated visual guesses out of a recognized name search', async () => {
    installMockApi({
      getPhotosPage: vi.fn(async () => ({
        matchedSubjects: true,
        subjectNotice: 'Recognition can miss dogs.',
        items: [makePhoto(1, { fileName: 'portrait.jpg' })],
        totalCount: 1,
        offset: 0,
        limit: 20,
        hasMore: false
      })),
      searchUnifiedPhotos: vi.fn(async () =>
        makePhotosResponse({
          items: [makePhotoResult(2, 0.77, 1, { fileName: 'unrelated.jpg' })],
          totalMatched: 1
        })
      )
    })
    await mountApp()
    await act(async () => {
      submitHeaderSearch('photos of Bo without other dogs')
    })
    expect(screen.getByText('Recognition can miss dogs.')).toBeInTheDocument()
    expect(screen.getByTestId('unified-photo-result-1')).toBeInTheDocument()
    expect(screen.queryByTestId('unified-photo-result-2')).toBeNull()
  })

  it('cancels in-flight visual search when subject match resolves after semantic race and never retries visual search', async () => {
    const semDeferred = deferred<UnifiedSearchPhotosResponse>()
    const nameDeferred = deferred<{
      matchedSubjects: true
      subjectNotice: string
      items: PhotoItem[]
      totalCount: number
      offset: number
      limit: number
      hasMore: boolean
    }>()
    const cancelUnifiedSearch = vi.fn(async () => ({ cancelled: true }))
    const searchUnifiedPhotos = vi.fn(() => semDeferred.promise)
    const getPhotosPage = vi
      .fn()
      .mockImplementationOnce(() => nameDeferred.promise)
      .mockRejectedValueOnce(new Error('temporary db error'))

    installMockApi({
      cancelUnifiedSearch,
      searchUnifiedPhotos,
      getPhotosPage
    })

    const { result, unmount } = renderHook(() => useUnifiedSearch({ isSurfaceActive: true }))
    act(() => {
      result.current.submitSearch('photos of Dobby')
    })

    // Visual search resolves first with unrelated photo
    await act(async () => {
      semDeferred.resolve(
        makePhotosResponse({
          items: [makePhotoResult(99, 0.88, 1, { fileName: 'visual_guess.jpg' })],
          totalMatched: 1
        })
      )
    })

    // Recognized subject search resolves second -> drops visual guess and cancels semantic search
    await act(async () => {
      nameDeferred.resolve({
        matchedSubjects: true,
        subjectNotice: 'Only recognized photos shown.',
        items: [makePhoto(7, { fileName: 'dobby_real.jpg' })],
        totalCount: 1,
        offset: 0,
        limit: 20,
        hasMore: false
      })
    })

    expect(result.current.photos.matchedSubjects).toBe(true)
    expect(result.current.photos.displayedItems.map((i) => i.photo.id)).toEqual([7])
    expect(cancelUnifiedSearch).toHaveBeenCalledWith(
      expect.objectContaining({
        ownerSurface: 'unified',
        modality: 'photos'
      })
    )

    // Retrying photos on a matched-subject search must NOT dispatch searchUnifiedPhotos again
    await act(async () => {
      result.current.retryPhotos()
    })
    expect(searchUnifiedPhotos).toHaveBeenCalledTimes(1)
    unmount()
  })

  it('deduplicates files matching both filename and content and reports one accurate total heading', async () => {
    installMockApi({
      getVaultStatus: vi.fn(async () => ({ sourceCount: 1, itemCount: 150, isReady: true })),
      getPhotosPage: vi.fn(async () => ({
        items: [makePhoto(1, { fileName: 'staircase_oak.jpg', byteSize: 5120 })],
        totalCount: 1,
        offset: 0,
        limit: 20,
        hasMore: false
      })),
      searchUnifiedPhotos: vi.fn(async () =>
        makePhotosResponse({
          items: [
            makePhotoResult(1, 0.91, 1, { fileName: 'staircase_oak.jpg', byteSize: 5120 }),
            makePhotoResult(2, 0.77, 2, { fileName: 'atrium_steps.jpg', byteSize: 3072 })
          ],
          totalMatched: 2
        })
      ),
      getDocumentsPage: vi.fn(async () => ({
        items: [makeDocSummary(10, { fileName: 'Staircase_Blueprint.pdf', byteSize: 10240 })],
        totalCount: 1,
        offset: 0,
        limit: 20
      })),
      searchUnifiedDocuments: vi.fn(async () =>
        makeDocsResponse({
          items: [
            makeDocResult(10, {
              fileName: 'Staircase_Blueprint.pdf',
              byteSize: 10240,
              winningSnippet: 'Spiral staircase riser height is 7 inches.'
            }),
            makeDocResult(11, {
              fileName: 'renovation_notes.txt',
              extension: '.txt',
              byteSize: 1536,
              winningSnippet: 'Replace treads on the basement staircase.'
            })
          ],
          totalMatched: 2
        })
      )
    })

    await mountApp()
    await act(async () => {
      submitHeaderSearch('staircase')
    })

    // Single accurate deduplicated heading (2 photos + 2 documents = 4, NOT 6)
    expect(screen.getByTestId('unified-search-heading')).toHaveTextContent(
      '4 results for “staircase”'
    )
    // Library total remains separate in top status bar
    expect(screen.getByText('150 items in library')).toBeInTheDocument()

    // Duplicate items appear exactly once
    expect(screen.getAllByTestId('unified-photo-result-1')).toHaveLength(1)
    expect(screen.getAllByTestId('unified-doc-result-10')).toHaveLength(1)

    // Photos appear before Documents in mixed results
    const photoSection = screen.getByTestId('unified-photos-section')
    const docSection = screen.getByTestId('unified-documents-section')
    expect(
      Boolean(photoSection.compareDocumentPosition(docSection) & Node.DOCUMENT_POSITION_FOLLOWING)
    ).toBe(true)

    // No technical badges, percentages, scores, timings, or disclaimer in normal screen
    const panel = screen.getByTestId('unified-search-panel')
    expect((screen.getByTestId('unified-search-details') as HTMLDetailsElement).open).toBe(false)
    expect(within(photoSection).queryByText(/% CLIP|similarity|\bms\b/i)).not.toBeInTheDocument()
    expect(
      within(docSection).queryByText(/% BGE|similarity|Native text|OCR text|\bms\b/i)
    ).not.toBeInTheDocument()
    expect(within(panel).queryByText(/not comparable/i)).not.toBeInTheDocument()
    // Prominent All / Photos / Documents toggle is removed
    expect(within(panel).queryByTestId('unified-modality-all')).not.toBeInTheDocument()
  })

  it('uses "Showing N matches" when exact total is unknown across paginated name and content streams', async () => {
    installMockApi({
      getPhotosPage: vi.fn(async () => ({
        items: [],
        totalCount: 0,
        offset: 0,
        limit: 20,
        hasMore: false
      })),
      searchUnifiedPhotos: vi.fn(async () => makePhotosResponse({ items: [], totalMatched: 0 })),
      getDocumentsPage: vi.fn(async () => ({
        items: Array.from({ length: 20 }, (_, i) =>
          makeDocSummary(100 + i, { fileName: `staircase_plan_${i}.pdf` })
        ),
        totalCount: 35,
        offset: 0,
        limit: 20
      })),
      searchUnifiedDocuments: vi.fn(async () =>
        makeDocsResponse({
          items: Array.from({ length: 20 }, (_, i) =>
            makeDocResult(200 + i, { fileName: `content_doc_${i}.txt`, extension: '.txt' })
          ),
          totalMatched: 40,
          hasMore: true
        })
      )
    })

    await mountApp()
    await act(async () => {
      submitHeaderSearch('staircase')
    })

    // Single type (Documents only) renders directly with up to 20 items & unknown total heading
    expect(screen.queryByTestId('unified-photos-section')).not.toBeInTheDocument()
    expect(screen.getByTestId('unified-search-heading')).toHaveTextContent(
      'Showing 20 matches for “staircase”'
    )
    expect(screen.getAllByTestId(/^unified-doc-result-/)).toHaveLength(20)
    expect(screen.getByTestId('unified-show-more-documents-btn')).toBeInTheDocument()
  })

  it('appends results via Show more while preserving order, existing items, and focus', async () => {
    const first20Docs = Array.from({ length: 20 }, (_, i) =>
      makeDocResult(i + 1, { fileName: `doc_${String(i + 1).padStart(2, '0')}.pdf` })
    )
    const next6Docs = Array.from({ length: 6 }, (_, i) =>
      makeDocResult(i + 21, { fileName: `doc_${String(i + 21).padStart(2, '0')}.pdf` })
    )

    const searchUnifiedDocuments = vi
      .fn()
      .mockResolvedValueOnce(
        makeDocsResponse({ items: first20Docs, totalMatched: 26, hasMore: true })
      )
      .mockResolvedValueOnce(
        makeDocsResponse({ items: next6Docs, totalMatched: 26, hasMore: false })
      )

    installMockApi({
      searchUnifiedPhotos: vi.fn(async () => makePhotosResponse({ items: [], totalMatched: 0 })),
      searchUnifiedDocuments
    })

    await mountApp()
    await act(async () => {
      submitHeaderSearch('staircase')
    })

    expect(screen.getByTestId('unified-search-heading')).toHaveTextContent(
      '26 results for “staircase”'
    )
    expect(screen.getAllByTestId(/^unified-doc-result-/)).toHaveLength(20)

    const showMoreBtn = screen.getByTestId('unified-show-more-documents-btn')
    showMoreBtn.focus()
    await act(async () => {
      fireEvent.click(showMoreBtn)
    })

    expect(searchUnifiedDocuments).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ offset: 20, limit: 20 })
    )
    const rendered = screen.getAllByTestId(/^unified-doc-result-/)
    expect(rendered).toHaveLength(26)
    expect(screen.getByText('doc_01.pdf')).toBeInTheDocument()
    expect(screen.getByText('doc_26.pdf')).toBeInTheDocument()
    // Button unmounted when all loaded; focus moves to first newly appended item
    expect(screen.queryByTestId('unified-show-more-documents-btn')).not.toBeInTheDocument()
    expect(document.activeElement).toBe(screen.getByTestId('unified-doc-open-21'))
  })

  it('refreshes the active query automatically when setup completes in background or after returning from Photos/Documents', async () => {
    let photoProgressCb: ((p: { status: string }) => void) | null = null
    let docProgressCb: ((p: { status: string }) => void) | null = null

    const searchUnifiedPhotos = vi
      .fn()
      .mockResolvedValueOnce(makePhotosResponse({ status: 'unprovisioned', result: null }))
      .mockResolvedValueOnce(
        makePhotosResponse({
          items: [makePhotoResult(23, 0.8, 1, { fileName: 'stairs_ready.jpg' })],
          totalMatched: 1
        })
      )
      .mockResolvedValueOnce(
        makePhotosResponse({
          items: [makePhotoResult(23, 0.8, 1, { fileName: 'stairs_ready.jpg' })],
          totalMatched: 1
        })
      )

    const searchUnifiedDocuments = vi
      .fn()
      .mockResolvedValueOnce(makeDocsResponse({ status: 'unprovisioned', result: null }))
      .mockResolvedValueOnce(makeDocsResponse({ status: 'unprovisioned', result: null }))
      .mockResolvedValue(
        makeDocsResponse({
          items: [makeDocResult(44, { fileName: 'stairs_content.txt', extension: '.txt' })],
          totalMatched: 1
        })
      )

    installMockApi({
      onSemanticIndexProgress: vi.fn((cb) => {
        photoProgressCb = cb as (p: { status: string }) => void
        return () => {
          photoProgressCb = null
        }
      }),
      onDocumentSemanticProgress: vi.fn((cb) => {
        docProgressCb = cb as (p: { status: string }) => void
        return () => {
          docProgressCb = null
        }
      }),
      searchUnifiedPhotos,
      searchUnifiedDocuments
    })

    await mountApp()
    await act(async () => submitHeaderSearch('staircase'))

    // Direct one-click Smart Photo Search enablement is offered right from Search; leaving and returning also refreshes newly ready photos
    expect(screen.getByTestId('unified-enable-photo-search-btn')).toHaveTextContent(
      'Turn on Smart Photo Search'
    )
    const nav = screen.getByRole('navigation', { name: /views/i })
    await act(async () => {
      fireEvent.click(within(nav).getByRole('button', { name: 'Photos' }))
    })
    await act(async () => {
      fireEvent.click(within(nav).getByRole('button', { name: 'Home' }))
    })
    expect(screen.getByText('stairs_ready.jpg')).toBeInTheDocument()

    // Background document indexing completion while viewing All Items refreshes query automatically
    expect(docProgressCb).not.toBeNull()
    await act(async () => {
      docProgressCb?.({ status: 'completed' })
    })
    expect(screen.getByText('stairs_content.txt')).toBeInTheDocument()
    void photoProgressCb
  })

  it('reuses Gallery default, List toggle, photo viewer, openDocument, and Details drawer with safe highlighted plain-text excerpts', async () => {
    const openDocument = vi.fn().mockResolvedValue({ error: null })
    const api = installMockApi({
      openDocument,
      searchUnifiedPhotos: vi.fn(async () =>
        makePhotosResponse({
          items: [
            makePhotoResult(11, 0.72, 1, { fileName: 'spiral_staircase.jpg', byteSize: 8192 })
          ]
        })
      ),
      searchUnifiedDocuments: vi.fn(async () =>
        makeDocsResponse({
          items: [
            makeDocResult(21, {
              fileName: 'lease_addendum.pdf',
              byteSize: 16384,
              textSourceKind: 'ocr',
              winningSnippet: '<script>alert(1)</script> Oak staircase repair covered by landlord.'
            })
          ]
        })
      )
    })

    await mountApp()
    await act(async () => submitHeaderSearch('staircase'))

    // Gallery view is default
    const galleryBtn = screen.getByRole('button', { name: 'Gallery' })
    const listBtn = screen.getByRole('button', { name: 'List' })
    expect(galleryBtn).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByTestId('unified-photos-grid')).toHaveAttribute('data-view', 'gallery')

    // Document excerpt highlights exact word safely without HTML injection
    const docCard = screen.getByTestId('unified-doc-result-21')
    const mark = docCard.querySelector('mark')
    expect(mark?.textContent?.toLowerCase()).toBe('staircase')
    expect(docCard.textContent).toContain('<script>alert(1)</script>')
    expect(docCard.querySelector('script')).toBeNull()

    // Switch to List view
    await act(async () => fireEvent.click(listBtn))
    expect(listBtn).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByTestId('unified-photos-grid')).toHaveAttribute('data-view', 'list')

    // Click document row opens document
    await act(async () => fireEvent.click(screen.getByTestId('unified-doc-open-21')))
    expect(openDocument).toHaveBeenCalledWith({ fileLocationId: 21 })

    // Click document Details opens drawer with full excerpt + diagnostics inside disclosure, then Escape restores focus
    const detailsTrigger = screen.getByTestId('unified-doc-details-btn-21')
    await act(async () => fireEvent.click(detailsTrigger))
    const drawer = screen.getByTestId('unified-result-details-drawer')
    expect(drawer.querySelector('.unified-detail-excerpt')?.textContent).toMatch(
      /Oak staircase repair covered by landlord/i
    )
    expect(within(drawer).getByText('Search diagnostics')).toBeInTheDocument()
    await act(async () => {
      fireEvent.keyDown(document, { key: 'Escape' })
    })
    expect(screen.queryByTestId('unified-result-details-drawer')).not.toBeInTheDocument()
    expect(document.activeElement).toBe(detailsTrigger)

    // Click photo opens MediaViewerModal
    await act(async () => fireEvent.click(screen.getByTestId('unified-photo-open-11')))
    expect(api.getOriginalPhoto).toHaveBeenCalledWith({ locationId: 11 })
  })

  it('keeps filename matches usable before and during optional content search setup and handles partial failure', async () => {
    installMockApi({
      getPhotosPage: vi.fn(async () => ({
        items: [makePhoto(5, { fileName: 'Staircase_snapshot.jpg' })],
        totalCount: 1,
        offset: 0,
        limit: 20,
        hasMore: false
      })),
      getDocumentsPage: vi.fn(async () => ({
        items: [makeDocSummary(22, { fileName: 'Staircase plans.pdf' })],
        totalCount: 1,
        offset: 0,
        limit: 20
      })),
      searchUnifiedPhotos: vi.fn(async () =>
        makePhotosResponse({ status: 'timed_out', result: null, errorMessage: 'Timed out' })
      ),
      searchUnifiedDocuments: vi.fn(async () =>
        makeDocsResponse({ status: 'unprovisioned', result: null, errorMessage: 'Model missing' })
      )
    })

    await mountApp()
    await act(async () => submitHeaderSearch('staircase'))

    expect(screen.getByTestId('unified-search-heading')).toHaveTextContent(
      '2 results for “staircase”'
    )
    expect(screen.getByText('Staircase_snapshot.jpg')).toBeInTheDocument()
    expect(screen.getByText('Staircase plans.pdf')).toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: 'Turn on Smart Document Search' })
    ).toBeInTheDocument()
    expect(screen.getByTestId('unified-photos-retry-btn')).toBeInTheDocument()
  })

  it('handles no-match empty state, collapsed Filters scope switching, keyboard Escape clear, narrow viewport, and themes', async () => {
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query.includes('767px') || query.includes('900px'),
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn()
    }))

    const api = installMockApi({
      searchUnifiedPhotos: vi.fn(async () => makePhotosResponse({ items: [], totalMatched: 0 })),
      searchUnifiedDocuments: vi.fn(async () => makeDocsResponse({ items: [], totalMatched: 0 }))
    })

    await mountApp()

    // Switch theme via App menu to verify both themes stay supported alongside All Items search
    await act(async () => fireEvent.click(screen.getByTestId('app-menu-btn')))
    await act(async () => fireEvent.click(screen.getByTestId('theme-option-dark')))
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark')

    await act(async () => {
      submitHeaderSearch('unmatched-xyz')
    })

    expect(screen.getByTestId('unified-search-heading')).toHaveTextContent(
      'No results for “unmatched-xyz”'
    )
    expect(screen.getByTestId('unified-empty-results')).toBeInTheDocument()

    // Filters disclosure is collapsed by default; opening exposes File type scope + relevant controls
    const filtersDisclosure = screen.getByTestId('unified-filters-disclosure') as HTMLDetailsElement
    expect(filtersDisclosure.open).toBe(false)
    filtersDisclosure.open = true
    const scopeSelect = screen.getByTestId('unified-scope-select') as HTMLSelectElement
    await act(async () => {
      fireEvent.change(scopeSelect, { target: { value: 'documents' } })
    })
    expect(api.cancelUnifiedSearch).toHaveBeenCalledWith(
      expect.objectContaining({ ownerSurface: 'unified', modality: 'photos' })
    )
    // Photo-only filter is hidden when scope is Documents only
    expect(screen.queryByTestId('unified-photo-format-basis')).not.toBeInTheDocument()
    expect(screen.getByTestId('unified-doc-hide-clutter')).toBeEnabled()

    // Escape clears search and returns focus to input
    const activeSearchInput = screen.getByRole('searchbox', { name: /search/i })
    activeSearchInput.focus()
    await act(async () => {
      fireEvent.keyDown(activeSearchInput, { key: 'Escape' })
    })
    expect(screen.queryByTestId('unified-search-panel')).not.toBeInTheDocument()
    expect(document.activeElement).toBe(screen.getByRole('searchbox', { name: /search/i }))
  })

  it('discards stale responses on rapid replacement and preserves monotonic ownerGen across tabs and remounts', async () => {
    const firstPhoto = deferred<UnifiedSearchPhotosResponse>()
    const secondPhoto = deferred<UnifiedSearchPhotosResponse>()

    const searchUnifiedPhotos = vi
      .fn()
      .mockImplementationOnce(() => firstPhoto.promise)
      .mockImplementationOnce(() => secondPhoto.promise)
      .mockResolvedValue(
        makePhotosResponse({ items: [makePhotoResult(300, 0.4, 1, { fileName: 'remount_p.jpg' })] })
      )

    const api = installMockApi({ searchUnifiedPhotos })
    const mount1 = await mountApp()

    await act(async () => submitHeaderSearch('first'))
    await act(async () => submitHeaderSearch('second'))

    await act(async () => {
      secondPhoto.resolve(
        makePhotosResponse({ items: [makePhotoResult(2, 0.5, 1, { fileName: 'fresh_photo.jpg' })] })
      )
    })
    await act(async () => {
      firstPhoto.resolve(
        makePhotosResponse({ items: [makePhotoResult(1, 0.9, 1, { fileName: 'stale_photo.jpg' })] })
      )
    })

    expect(screen.getByText('fresh_photo.jpg')).toBeInTheDocument()
    expect(screen.queryByText('stale_photo.jpg')).not.toBeInTheDocument()

    const gen2 = vi.mocked(api.searchUnifiedPhotos).mock.calls[1]![0].ownerGen
    const nav = screen.getByRole('navigation', { name: /views/i })
    await act(async () => {
      fireEvent.click(within(nav).getByRole('button', { name: 'Photos' }))
    })
    const photosTabInput = screen.getByRole('textbox', { name: /search photos by description/i })
    await act(async () => {
      fireEvent.change(photosTabInput, { target: { value: 'lake' } })
      fireEvent.submit(photosTabInput.closest('form')!)
    })
    const photosTabGen = vi.mocked(api.searchPhotosSemantic).mock.calls[0]![0].ownerGen!
    expect(photosTabGen).toBeGreaterThan(gen2)

    mount1.unmount()
    await mountApp()
    await act(async () => submitHeaderSearch('third'))
    const genAfterRemount = vi.mocked(api.searchUnifiedPhotos).mock.calls[2]![0].ownerGen
    expect(genAfterRemount).toBeGreaterThan(photosTabGen)

    const { result, unmount } = renderHook(() => useUnifiedSearch({ isSurfaceActive: true }))
    expect(result.current.viewMode).toBe('gallery')
    unmount()
  })

  it('isolates Documents retry when Documents errors and dismisses stale Details drawer on query replacement', async () => {
    const searchUnifiedPhotos = vi
      .fn()
      .mockResolvedValueOnce(
        makePhotosResponse({
          items: [makePhotoResult(3, 0.4, 1, { fileName: 'ready_photo.jpg' })],
          totalMatched: 1
        })
      )
      .mockResolvedValueOnce(makePhotosResponse({ items: [], totalMatched: 0 }))

    const searchUnifiedDocuments = vi
      .fn()
      .mockRejectedValueOnce(new Error('Document worker overloaded'))
      .mockResolvedValueOnce(
        makeDocsResponse({
          items: [makeDocResult(8, { fileName: 'retried_doc.pdf' })],
          totalMatched: 1
        })
      )
      .mockResolvedValueOnce(
        makeDocsResponse({
          items: [makeDocResult(9, { fileName: 'next_query_doc.pdf' })],
          totalMatched: 1
        })
      )

    installMockApi({ searchUnifiedPhotos, searchUnifiedDocuments })
    await mountApp()

    await act(async () => submitHeaderSearch('invoice'))
    expect(screen.getByText('ready_photo.jpg')).toBeInTheDocument()
    expect(screen.getByTestId('unified-documents-retry-btn')).toBeInTheDocument()

    // Open Details on ready photo, then retry Documents -> only Documents re-queries & photo drawer remains open
    await act(async () => fireEvent.click(screen.getByTestId('unified-photo-details-btn-3')))
    expect(screen.getByTestId('unified-result-details-drawer')).toBeInTheDocument()

    await act(async () => fireEvent.click(screen.getByTestId('unified-documents-retry-btn')))
    expect(searchUnifiedPhotos).toHaveBeenCalledTimes(1)
    expect(searchUnifiedDocuments).toHaveBeenCalledTimes(2)
    expect(screen.getByText('retried_doc.pdf')).toBeInTheDocument()

    // Submitting a new query where photo 3 does not appear dismisses stale Details drawer automatically
    await act(async () => submitHeaderSearch('other'))
    expect(screen.queryByTestId('unified-result-details-drawer')).not.toBeInTheDocument()
    expect(screen.getByText('next_query_doc.pdf')).toBeInTheDocument()
  })
})
