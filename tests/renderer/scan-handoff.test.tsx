// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { VaultApi } from '../../src/preload/index.d'
import { App } from '../../src/renderer/src/App'
import type {
  DocSemanticModelStatusDto,
  DocumentExtractionProgressDto,
  DocumentOcrProgressDto,
  DocumentSearchExceptionItemDto,
  DocumentSemanticProgressDto,
  DocumentSummaryItem,
  OcrModelStatusDto
} from '../../src/shared/validation/document-schemas'
import type {
  PhotoItem,
  ScanJobProgress,
  SemanticIndexProgressResponse,
  SemanticModelStatusResponse,
  VaultStatus
} from '../../src/shared/validation/ipc-schemas'

function makePhoto(id: number, fileName: string): PhotoItem {
  return {
    id,
    sourceId: 1,
    originalPath: `D:/photos/${fileName}`,
    fileName,
    extension: '.jpg',
    category: 'photo',
    mediaKind: 'photo',
    discoveryObservationId: id,
    byteSize: 4096 + id,
    filesystemBirthtimeMs: 1700000000000,
    filesystemMtimeMs: 1700000000000,
    inferredCaptureTimeMs: null,
    firstDiscoveredAtMs: 1700000000000,
    lastSeenAtMs: 1700000000000,
    activeHash: null,
    activeHashVerifiedAtMs: null,
    rating: null,
    flag: 'none',
    annotationVersion: 0
  }
}

function makeDoc(id: number, fileName: string): DocumentSummaryItem {
  return {
    fileLocationId: id,
    sourceId: 2,
    originalPath: `D:/documents/${fileName}`,
    fileName,
    extension: fileName.endsWith('.md') ? '.md' : '.txt',
    byteSize: 1024 + id,
    filesystemBirthtimeMs: 1700000000000,
    filesystemMtimeMs: 1700000000000,
    firstDiscoveredAtMs: 1700000000000,
    lastSeenAtMs: 1700000000000,
    discoveryObservationId: id,
    activeHash: null,
    activeHashVerifiedAtMs: null,
    extractionStatus: 'extracted',
    previewStatus: 'ready'
  }
}

function makeDocExtProgress(
  status: DocumentExtractionProgressDto['status'] = 'completed',
  total = 2,
  failed = 0
): DocumentExtractionProgressDto {
  return {
    jobId: 'ext-1',
    status,
    scopeKind: 'all',
    recipeVersion: 'v1',
    totalDocuments: total,
    processedDocuments: status === 'completed' ? total : 1,
    extractedDocuments: total - failed,
    noTextDocuments: 0,
    passwordProtectedDocuments: 0,
    unsupportedDocuments: 0,
    failedDocuments: failed,
    truncatedDocuments: 0,
    reusedDocuments: 0,
    pendingDocuments: status === 'completed' ? 0 : total - 1,
    activeFileLocationId: null,
    startedAtMs: 1000,
    updatedAtMs: 2000,
    completedAtMs: status === 'completed' ? 2000 : null,
    lastError: failed > 0 ? 'Extraction error on 1 file' : null,
    coverage: {
      totalDocuments: total,
      notExtractedDocuments: 0,
      extractedDocuments: total - failed,
      noTextDocuments: 0,
      passwordProtectedDocuments: 0,
      unsupportedDocuments: 0,
      failedDocuments: failed,
      truncatedDocuments: 0,
      staleDocuments: 0
    }
  }
}

function makeDocOcrProgress(
  status: DocumentOcrProgressDto['status'] = 'completed'
): DocumentOcrProgressDto {
  return {
    jobId: 'ocr-1',
    status,
    scopeKind: 'ocr_needed',
    recipeVersion: 'ocr-v1',
    ocrModelId: 'ocr-model',
    ocrModelManifestSha256: 'a'.repeat(64),
    ocrLanguage: 'eng',
    totalItems: 0,
    processedItems: 0,
    extractedItems: 0,
    noTextItems: 0,
    passwordProtectedItems: 0,
    unsupportedItems: 0,
    failedItems: 0,
    truncatedItems: 0,
    reusedItems: 0,
    skippedStaleItems: 0,
    pendingItems: 0,
    activeFileLocationId: null,
    startedAtMs: 1000,
    updatedAtMs: 2000,
    completedAtMs: 2000,
    lastError: null,
    coverageReady: true,
    coverageRefreshing: false,
    coverage: {
      totalDocuments: 2,
      ocrNeededDocuments: 0,
      notProcessedDocuments: 0,
      extractedDocuments: 0,
      noTextDocuments: 0,
      passwordProtectedDocuments: 0,
      unsupportedDocuments: 0,
      failedDocuments: 0,
      truncatedDocuments: 0,
      staleDocuments: 0,
      selectedImageOcrCount: 0
    }
  }
}

function makeDocSemanticProgress(options?: {
  status?: DocumentSemanticProgressDto['status']
  indexedDocuments?: number
  totalDocumentsWithText?: number
  failedTracks?: number
  coverageReady?: boolean
  lastError?: string | null
}): DocumentSemanticProgressDto {
  const status = options?.status ?? 'completed'
  const indexed = options?.indexedDocuments ?? 2
  const withText = options?.totalDocumentsWithText ?? 2
  const failed = options?.failedTracks ?? 0
  return {
    jobId: 'doc-sem-1',
    status,
    scopeKind: 'unindexed_or_stale',
    docModelId: 'bge-small',
    docModelCommit: 'abc',
    docModelManifestSha256: 'b'.repeat(64),
    chunkingRecipeVersion: 'v1',
    totalItems: withText,
    processedItems: status === 'completed' ? withText : 0,
    indexedItems: indexed,
    truncatedItems: 0,
    emptyTextItems: 0,
    failedItems: failed,
    reusedItems: 0,
    skippedStaleItems: 0,
    pendingItems: status === 'completed' ? 0 : withText,
    activeFileLocationId: null,
    activeTextSourceKind: null,
    startedAtMs: 1000,
    updatedAtMs: 2000,
    completedAtMs: status === 'completed' ? 2000 : null,
    lastError: options?.lastError ?? null,
    coverageReady: options?.coverageReady ?? true,
    coverageRefreshing: false,
    coverage: {
      totalExtractableTracks: withText,
      totalDocumentsWithText: withText,
      indexedTracks: indexed,
      truncatedTracks: 0,
      emptyTextTracks: 0,
      failedTracks: failed,
      unindexedTracks: Math.max(0, withText - indexed - failed),
      staleTracks: 0,
      corruptChunks: 0,
      indexedDocuments: indexed
    }
  }
}

function createHarness() {
  let vaultStatus: VaultStatus = { sourceCount: 0, itemCount: 0, isReady: true }
  const scanProgressListeners = new Set<(p: ScanJobProgress) => void>()
  const docSemProgressListeners = new Set<(p: DocumentSemanticProgressDto) => void>()

  let photos: PhotoItem[] = []
  let docs: DocumentSummaryItem[] = []

  let photoModelStatus: SemanticModelStatusResponse = {
    state: 'missing',
    modelId: 'clip',
    modelCommit: '1',
    modelManifestSha256: '0'.repeat(64),
    preprocessingVersion: 'v1',
    dimensions: 512,
    requiredBytes: 156_000_000,
    downloadedBytes: 0,
    currentArtifact: null,
    verifiedAtMs: null,
    error: null,
    lastReplacementError: null
  }
  let photoIndexProgress: SemanticIndexProgressResponse = {
    jobId: null,
    status: 'idle',
    modelId: 'clip',
    modelCommit: '1',
    preprocessingVersion: 'v1',
    totalPhotos: 0,
    processedPhotos: 0,
    reusedPhotos: 0,
    unsupportedPhotos: 0,
    failedPhotos: 0,
    pendingPhotos: 0,
    totalCatalogPhotos: 0,
    currentIndexedPhotos: 0,
    startedAtMs: null,
    updatedAtMs: null,
    completedAtMs: null,
    lastError: null
  }

  let docSemModelStatus: DocSemanticModelStatusDto = {
    state: 'ready',
    modelId: 'bge',
    modelCommit: '1',
    manifestSha256: 'c'.repeat(64),
    totalBytes: 35_000_000,
    downloadedBytes: 35_000_000,
    currentFile: null,
    installDir: 'D:/models/bge',
    errorCode: null,
    errorMessage: null,
    updatedAtMs: 1000
  }
  const ocrModelStatus: OcrModelStatusDto = {
    state: 'ready',
    modelId: 'ocr',
    modelCommit: '1',
    modelManifestSha256: 'd'.repeat(64),
    language: 'eng',
    enginePackage: 'tesseract',
    requiredBytes: 14_000_000,
    downloadedBytes: 14_000_000,
    currentArtifact: null,
    verifiedAtMs: 1000,
    error: null,
    lastReplacementError: null
  }
  let extProgress = makeDocExtProgress('completed', 2, 0)
  const ocrProgress = makeDocOcrProgress('completed')
  let docExceptions: DocumentSearchExceptionItemDto[] = []
  let docSemProgress = makeDocSemanticProgress({
    status: 'completed',
    indexedDocuments: 2,
    totalDocumentsWithText: 2,
    coverageReady: true
  })

  let nextJobId = 1

  const api = {
    getAppInfo: vi.fn(async () => ({
      name: 'Personal Vault',
      version: '0.1.0',
      platform: 'win32',
      isPackaged: false
    })),
    getVaultStatus: vi.fn(async () => vaultStatus),
    setTab: vi.fn(async () => true),
    selectRoots: vi.fn(async () => ({
      cancelled: false,
      rootPaths: ['D:/photos', 'D:/documents']
    })),
    startScan: vi.fn(async ({ roots }: { roots: string[] }) => {
      const job: ScanJobProgress = {
        jobId: nextJobId++,
        status: 'running',
        phase: 'discovery',
        roots,
        discoveredCount: 0,
        hashedCount: 0,
        totalFilesToHash: 0,
        totalBytes: 0,
        hashedBytes: 0,
        skippedCount: 0,
        errorCount: 0,
        errors: [],
        startedAtMs: 1000,
        updatedAtMs: 1000,
        completedAtMs: null
      }
      return { success: true, job }
    }),
    pauseScan: vi.fn(async () => ({ success: true })),
    resumeScan: vi.fn(async () => ({ success: true })),
    cancelScan: vi.fn(async () => ({ success: true })),
    getActiveScanJob: vi.fn(async () => ({ job: null })),
    getLatestScanJob: vi.fn(async () => ({ job: null })),
    dismissScanJob: vi.fn(async () => ({ success: true })),
    onScanProgress: vi.fn((cb: (p: ScanJobProgress) => void) => {
      scanProgressListeners.add(cb)
      return () => {
        scanProgressListeners.delete(cb)
      }
    }),
    getPhotosPage: vi.fn(async () => ({
      items: photos,
      totalCount: photos.length,
      offset: 0,
      limit: 20,
      hasMore: false
    })),
    getThumbnail: vi.fn(async ({ locationId }: { locationId: number }) => ({
      status: 'missing' as const,
      locationId,
      reason: 'mock'
    })),
    cancelThumbnail: vi.fn(async ({ locationId }: { locationId: number }) => ({
      success: true,
      locationId
    })),
    getDocumentsPage: vi.fn(async () => ({
      items: docs,
      totalCount: docs.length,
      offset: 0,
      limit: 20
    })),
    getDocumentExtensionFacets: vi.fn(async () => ({ items: [] })),
    getDocumentClassificationProgress: vi.fn(async () => null),
    getDocumentClassificationFacets: vi.fn(async () => ({
      purposeCounts: {
        legal: 0,
        lists: 0,
        instructions: 0,
        receipts: 0,
        recipes: 0,
        other: 0,
        unknown: 0
      },
      originCounts: { personal: 0, software_project: 0, application_system: 0, unknown: 0 },
      clutterCount: 0,
      totalDocuments: docs.length,
      overriddenCount: 0
    })),
    getPhotoMetadataFacets: vi.fn(async () => ({ items: [] })),
    getSemanticModelStatus: vi.fn(async () => photoModelStatus),
    downloadSemanticModel: vi.fn(async () => {
      photoModelStatus = { ...photoModelStatus, state: 'ready', downloadedBytes: 156_000_000 }
      return photoModelStatus
    }),
    onSemanticModelStatus: vi.fn(() => () => {}),
    getSemanticIndexProgress: vi.fn(async () => photoIndexProgress),
    getSemanticIndexJobItems: vi.fn(async () => ({
      items: [],
      totalCount: 0,
      page: 1,
      pageSize: 100
    })),
    startSemanticIndexing: vi.fn(async () => {
      photoIndexProgress = {
        ...photoIndexProgress,
        jobId: 'clip-1',
        status: 'completed',
        totalPhotos: photos.length,
        processedPhotos: photos.length,
        currentIndexedPhotos: photos.length,
        totalCatalogPhotos: photos.length,
        completedAtMs: 3000
      }
      return photoIndexProgress
    }),
    resumeSemanticIndexing: vi.fn(async () => photoIndexProgress),
    onSemanticIndexProgress: vi.fn(() => () => {}),
    getDocumentExtractionProgress: vi.fn(async () => extProgress),
    startDocumentExtraction: vi.fn(async () => extProgress),
    resumeDocumentExtraction: vi.fn(async () => extProgress),
    onDocumentExtractionProgress: vi.fn(() => () => {}),
    getOcrModelStatus: vi.fn(async () => ocrModelStatus),
    downloadOcrModel: vi.fn(async () => ocrModelStatus),
    onOcrModelStatus: vi.fn(() => () => {}),
    getDocumentOcrProgress: vi.fn(async () => ocrProgress),
    startDocumentOcr: vi.fn(async () => ocrProgress),
    resumeDocumentOcr: vi.fn(async () => ocrProgress),
    onDocumentOcrProgress: vi.fn(() => () => {}),
    getDocSemanticModelStatus: vi.fn(async () => docSemModelStatus),
    downloadDocSemanticModel: vi.fn(async () => docSemModelStatus),
    onDocSemanticModelStatus: vi.fn(() => () => {}),
    getDocumentSemanticProgress: vi.fn(async () => docSemProgress),
    getDocumentSearchExceptions: vi.fn(async () => ({
      items: docExceptions,
      totalCount: docExceptions.length,
      truncated: false
    })),
    startDocumentSemanticIndexing: vi.fn(async () => docSemProgress),
    resumeDocumentSemanticIndexing: vi.fn(async () => docSemProgress),
    onDocumentSemanticProgress: vi.fn((cb: (p: DocumentSemanticProgressDto) => void) => {
      docSemProgressListeners.add(cb)
      return () => {
        docSemProgressListeners.delete(cb)
      }
    }),
    searchUnifiedPhotos: vi.fn(async () => ({
      status: 'ready' as const,
      items: [],
      totalMatched: 0,
      isComplete: true
    })),
    searchUnifiedDocuments: vi.fn(async () => ({
      status: 'ready' as const,
      items: [],
      totalMatched: 0,
      isComplete: true
    })),
    searchPhotosByFilename: vi.fn(async () => ({ items: [], totalMatched: 0 })),
    searchDocumentsByFilename: vi.fn(async () => ({ items: [], totalMatched: 0 })),
    getDuplicateGroups: vi.fn(async () => ({
      items: [],
      totalCount: 0,
      totalLibraryCount: vaultStatus.itemCount,
      unhashedFileCount: 0,
      connectedRoots: ['D:/photos', 'D:/documents'],
      offset: 0,
      limit: 20,
      hasMore: false
    })),
    onUpdateState: vi.fn(() => () => {}),
    getUpdateState: vi.fn(async () => ({ status: 'idle', updateAvailable: false }))
  } as unknown as VaultApi

  return {
    api,
    setVaultStatus(next: VaultStatus) {
      vaultStatus = next
    },
    setLibraryItems(nextPhotos: PhotoItem[], nextDocs: DocumentSummaryItem[]) {
      photos = nextPhotos
      docs = nextDocs
    },
    setExtProgress(next: DocumentExtractionProgressDto) {
      extProgress = next
    },
    setDocSemModelStatus(next: DocSemanticModelStatusDto) {
      docSemModelStatus = next
    },
    setDocSemProgress(next: DocumentSemanticProgressDto) {
      docSemProgress = next
      for (const cb of docSemProgressListeners) cb(next)
    },
    setDocExceptions(next: DocumentSearchExceptionItemDto[]) {
      docExceptions = next
    },
    setPhotoModelStatus(next: SemanticModelStatusResponse) {
      photoModelStatus = next
    },
    setPhotoIndexProgress(next: SemanticIndexProgressResponse) {
      photoIndexProgress = next
    },
    emitScanProgress(progress: ScanJobProgress) {
      for (const cb of scanProgressListeners) cb(progress)
    }
  }
}

describe('Post-scan handoff redesign', () => {
  const originalApi = window.api

  beforeEach(() => {
    window.localStorage.clear()
    // These tests exercise the Home scan-handoff surface explicitly.
    window.localStorage.setItem('pv.preferences.startupPage', 'home')
    window.localStorage.setItem('pv.preferences.startupPageExplicit', 'true')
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
  })

  afterEach(() => {
    cleanup()
    window.api = originalApi
    vi.restoreAllMocks()
  })

  const mountApp = async () => {
    await act(async () => {
      render(<App />)
    })
  }

  it('shows one completion card after two-folder scan, keeps document search running across Continue to library, and updates when verified', async () => {
    const h = createHarness()
    h.setDocSemProgress(
      makeDocSemanticProgress({
        status: 'idle',
        indexedDocuments: 0,
        totalDocumentsWithText: 2,
        coverageReady: true
      })
    )
    const scannedPhotos = [
      makePhoto(1, 'mountain_lake.jpg'),
      makePhoto(2, 'dinner_01.jpg'),
      makePhoto(3, 'dinner_02.jpg')
    ]
    const scannedDocs = [makeDoc(101, 'lease_agreement.txt'), makeDoc(102, 'receipts.md')]

    let resolveDocIndexing!: (p: DocumentSemanticProgressDto) => void
    const deferredDocIndexing = new Promise<DocumentSemanticProgressDto>((resolve) => {
      resolveDocIndexing = resolve
    })
    h.api.startDocumentSemanticIndexing = vi.fn(async () => deferredDocIndexing)

    window.api = h.api
    await mountApp()

    await act(async () => {
      fireEvent.click(
        screen.getByRole('button', { name: /add photos and documents|select source folders/i })
      )
    })
    expect(screen.getByRole('checkbox', { name: /smart photo search/i })).toBeChecked()
    expect(screen.getByRole('checkbox', { name: /smart document search/i })).toBeChecked()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /scan and set up smart search/i }))
    })

    // Only one scan card with queued search notice; no Catalog Inventory
    expect(
      screen.getByText('Photo and document search setup will start after the scan.')
    ).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'Catalog Inventory' })).not.toBeInTheDocument()

    // Populate catalog & emit scan completion with skipped reasons
    h.setLibraryItems(scannedPhotos, scannedDocs)
    h.setVaultStatus({ sourceCount: 2, itemCount: 5, isReady: true })

    await act(async () => {
      h.emitScanProgress({
        jobId: 1,
        status: 'completed',
        phase: 'completed',
        roots: ['D:/photos', 'D:/documents'],
        discoveredCount: 5,
        hashedCount: 5,
        totalFilesToHash: 5,
        totalBytes: 25_000,
        hashedBytes: 25_000,
        skippedCount: 2,
        skippedReasons: {
          unsupported_extension: 1,
          hidden_or_system_entry: 1
        },
        errorCount: 0,
        errors: [],
        startedAtMs: 1000,
        updatedAtMs: 2500,
        completedAtMs: 2500
      })
    })

    const card = await screen.findByTestId('scan-completion-card')
    expect(
      within(card).getByRole('heading', { name: 'Your library is ready to browse' })
    ).toBeInTheDocument()
    expect(within(card).getByTestId('scan-completion-counts')).toHaveTextContent(
      '5 items across 2 folders'
    )

    // No redundant sidebar buttons or Catalog Inventory
    expect(within(card).queryByRole('button', { name: /open photos/i })).not.toBeInTheDocument()
    expect(within(card).queryByRole('button', { name: /open documents/i })).not.toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'Catalog Inventory' })).not.toBeInTheDocument()

    // Photos became ready while documents are still indexing
    await waitFor(() => {
      expect(within(card).getByTestId('scan-completion-search-status')).toHaveTextContent(
        'Photo search is ready. We’re still preparing document search. You can browse while it finishes.'
      )
    })
    expect(within(card).getByTestId('scan-readiness-photos')).toHaveTextContent(
      '3 photos ready for search.'
    )

    // Skipped counts & plain-language reasons sit in collapsed Details
    const details = within(card).getByTestId('scan-completion-details') as HTMLDetailsElement
    expect(details.open).toBe(false)
    expect(within(details).getByTestId('scan-details-skipped-count')).toHaveTextContent('2')
    expect(within(details).getByTestId('scan-details-skip-reasons')).toHaveTextContent(
      'Unsupported file types: 1'
    )
    expect(within(details).getByTestId('scan-details-skip-reasons')).toHaveTextContent(
      'Hidden or system files: 1'
    )

    // Primary Continue to library dismisses completion card, reveals library items, keeps doc prep running
    await act(async () => {
      fireEvent.click(within(card).getByTestId('scan-continue-to-library-btn'))
    })
    expect(h.api.dismissScanJob).toHaveBeenCalledWith(1)
    expect(screen.queryByTestId('scan-completion-card')).not.toBeInTheDocument()

    await act(async () => {
      fireEvent.click(screen.getByTestId('app-menu-btn'))
    })
    await act(async () => {
      fireEvent.click(await screen.findByTestId('menu-browse-all-files'))
    })

    const libraryView = await screen.findByTestId('all-items-library-view')
    expect(within(libraryView).getByText('mountain_lake.jpg')).toBeInTheDocument()
    expect(within(libraryView).getByText('lease_agreement.txt')).toBeInTheDocument()

    // Ongoing compact search banner stays on All Items while doc indexing completes
    const banner = screen.getByTestId('compact-search-prep-banner')
    expect(banner).toHaveTextContent(
      'Photo search is ready. We’re still preparing document search. You can browse while it finishes.'
    )

    // Hidden on Settings / Backup & Restore and Review duplicates; 6 primary + Settings in sidebar
    expect(
      screen.getAllByRole('button', {
        name: /^(Home|Photos|People & Pets|Documents|Favorites|Albums|Settings)$/i
      })
    ).toHaveLength(7)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
    })
    expect(screen.queryByTestId('compact-search-prep-banner')).not.toBeInTheDocument()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Home' }))
    })
    expect(screen.queryByTestId('compact-search-prep-banner')).not.toBeInTheDocument()

    // Finish document indexing with verified coverage -> updates banner in unified search & enables content search
    const finishedDocSem = makeDocSemanticProgress({
      status: 'completed',
      indexedDocuments: 2,
      totalDocumentsWithText: 2,
      coverageReady: true
    })
    h.setDocSemProgress(finishedDocSem)
    await act(async () => {
      resolveDocIndexing(finishedDocSem)
    })

    // Searching via Settings -> Browse all files triggers real unified search while compact status stays available
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
    })
    await act(async () => {
      fireEvent.click(screen.getByTestId('settings-browse-all-btn'))
    })
    const searchBox = screen.getByRole('searchbox', { name: /search/i })
    await act(async () => {
      fireEvent.change(searchBox, { target: { value: 'lease' } })
      fireEvent.submit(searchBox.closest('form')!)
    })
    await waitFor(() => {
      expect(screen.getByTestId('compact-search-prep-banner')).toHaveTextContent(
        'Search setup complete.'
      )
    })
    expect(screen.getByTestId('compact-search-prep-banner')).toHaveTextContent(
      '2 documents are searchable.'
    )
    expect(h.api.searchUnifiedDocuments).toHaveBeenCalledWith(
      expect.objectContaining({ query: 'lease' })
    )
    expect(screen.getByTestId('compact-search-prep-banner')).toBeInTheDocument()
  })

  it('omits searchable document count when coverageReady is false', async () => {
    const h = createHarness()
    h.setDocSemProgress(
      makeDocSemanticProgress({
        status: 'completed',
        indexedDocuments: 0,
        totalDocumentsWithText: 2,
        coverageReady: false
      })
    )
    window.api = h.api
    await mountApp()

    await act(async () => {
      fireEvent.click(
        screen.getByRole('button', { name: /add photos and documents|select source folders/i })
      )
    })
    // Uncheck Photo search so only Document search runs
    await act(async () => {
      fireEvent.click(screen.getByRole('checkbox', { name: /smart photo search/i }))
    })
    expect(screen.getByRole('checkbox', { name: /smart document search/i })).toBeChecked()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /scan and set up smart search/i }))
    })

    h.setLibraryItems([], [makeDoc(1, 'notes.txt'), makeDoc(2, 'lease.md')])
    h.setVaultStatus({ sourceCount: 1, itemCount: 2, isReady: true })

    await act(async () => {
      h.emitScanProgress({
        jobId: 1,
        status: 'completed',
        phase: 'completed',
        roots: ['D:/documents'],
        discoveredCount: 2,
        hashedCount: 2,
        totalFilesToHash: 2,
        totalBytes: 4000,
        hashedBytes: 4000,
        skippedCount: 0,
        errorCount: 0,
        errors: [],
        startedAtMs: 1000,
        updatedAtMs: 2000,
        completedAtMs: 2000
      })
    })

    const card = await screen.findByTestId('scan-completion-card')
    await waitFor(() => {
      expect(within(card).getByTestId('scan-completion-search-status')).toHaveTextContent(
        'Search setup complete.'
      )
    })
    expect(within(card).getByTestId('scan-readiness-documents')).toHaveTextContent(
      'Document search is ready.'
    )
    expect(within(card).getByTestId('scan-readiness-documents')).not.toHaveTextContent(
      /0 documents/i
    )
  })

  it('handles skipped setup cleanly without claiming search setup complete', async () => {
    const h = createHarness()
    window.api = h.api
    await mountApp()

    await act(async () => {
      fireEvent.click(
        screen.getByRole('button', { name: /add photos and documents|select source folders/i })
      )
    })
    await act(async () => {
      fireEvent.click(screen.getByRole('checkbox', { name: /smart photo search/i }))
      fireEvent.click(screen.getByRole('checkbox', { name: /smart document search/i }))
    })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /^scan$/i }))
    })

    h.setLibraryItems([makePhoto(1, 'vacation.jpg')], [])
    h.setVaultStatus({ sourceCount: 1, itemCount: 1, isReady: true })

    await act(async () => {
      h.emitScanProgress({
        jobId: 1,
        status: 'completed',
        phase: 'completed',
        roots: ['D:/photos'],
        discoveredCount: 1,
        hashedCount: 1,
        totalFilesToHash: 1,
        totalBytes: 1000,
        hashedBytes: 1000,
        skippedCount: 0,
        errorCount: 0,
        errors: [],
        startedAtMs: 1000,
        updatedAtMs: 2000,
        completedAtMs: 2000
      })
    })

    const card = await screen.findByTestId('scan-completion-card')
    expect(within(card).getByTestId('scan-completion-counts')).toHaveTextContent(
      '1 item across 1 folder'
    )
    expect(within(card).getByTestId('scan-completion-search-status')).toHaveTextContent(
      /search by filename right away/i
    )
    expect(within(card).queryByText('Search setup complete.')).not.toBeInTheDocument()
    expect(within(card).queryByTestId('scan-readiness-photos')).not.toBeInTheDocument()
    expect(within(card).queryByTestId('scan-readiness-documents')).not.toBeInTheDocument()
  })

  it('shows partial/failed setup clearly with working Retry actions and scan error summaries', async () => {
    const h = createHarness()
    h.setDocSemProgress(
      makeDocSemanticProgress({
        status: 'idle',
        indexedDocuments: 0,
        totalDocumentsWithText: 2,
        coverageReady: true
      })
    )
    let failDoc = true
    h.api.startDocumentSemanticIndexing = vi.fn(async () => {
      if (failDoc) {
        return makeDocSemanticProgress({
          status: 'failed',
          indexedDocuments: 0,
          totalDocumentsWithText: 2,
          failedTracks: 2,
          coverageReady: true,
          lastError: 'Embedding worker exited cleanly test fault'
        })
      }
      const recovered = makeDocSemanticProgress({
        status: 'completed',
        indexedDocuments: 2,
        totalDocumentsWithText: 2,
        failedTracks: 0,
        coverageReady: true
      })
      h.setDocSemProgress(recovered)
      return recovered
    })
    window.api = h.api
    await mountApp()

    await act(async () => {
      fireEvent.click(
        screen.getByRole('button', { name: /add photos and documents|select source folders/i })
      )
    })
    expect(screen.getByRole('checkbox', { name: /smart photo search/i })).toBeChecked()
    expect(screen.getByRole('checkbox', { name: /smart document search/i })).toBeChecked()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /scan and set up smart search/i }))
    })

    h.setLibraryItems([makePhoto(1, 'a.jpg')], [makeDoc(2, 'doc.txt'), makeDoc(3, 'doc2.txt')])
    h.setVaultStatus({ sourceCount: 2, itemCount: 3, isReady: true })

    await act(async () => {
      h.emitScanProgress({
        jobId: 1,
        status: 'completed',
        phase: 'completed',
        roots: ['D:/photos', 'D:/documents'],
        discoveredCount: 5,
        hashedCount: 4,
        totalFilesToHash: 5,
        totalBytes: 5000,
        hashedBytes: 4000,
        skippedCount: 0,
        errorCount: 1,
        errors: [
          {
            path: 'D:/documents/locked.pdf',
            code: 'EACCES',
            message: 'Permission denied',
            phase: 'hashing'
          }
        ],
        startedAtMs: 1000,
        updatedAtMs: 2000,
        completedAtMs: 2000
      })
    })

    const card = await screen.findByTestId('scan-completion-card')
    // Visible summary of scan error with honest 80% progress
    expect(within(card).getByRole('alert')).toHaveTextContent('Some files couldn’t be scanned')
    expect(within(card).getByRole('progressbar', { name: 'Scan completion' })).toHaveAttribute(
      'aria-valuenow',
      '80'
    )

    // Photos ready, documents failed -> explicit retry offered
    await waitFor(() => {
      expect(within(card).getByTestId('scan-completion-search-status')).toHaveTextContent(
        'Photo search is ready. Document search needs attention.'
      )
    })
    const retryBtn = within(card).getByTestId('scan-retry-doc-search-btn')

    failDoc = false
    await act(async () => {
      fireEvent.click(retryBtn)
    })

    await waitFor(() => {
      expect(within(card).getByTestId('scan-completion-search-status')).toHaveTextContent(
        'Search setup complete.'
      )
    })

    // Also verify partial readiness shows plain-language status (no "Partial" badge) + accessible ? explanation + retry
    h.setDocExceptions([
      {
        fileLocationId: 3,
        fileName: 'doc2.txt',
        extension: '.txt',
        reasonCode: 'indexing_failed',
        plainReason: 'Personal Vault could not finish indexing this document for Smart Search.',
        guidance: 'Click Retry to try preparing this document again.',
        technicalDetail: 'Worker exited with code 1',
        recoverable: true
      },
      {
        fileLocationId: 4,
        fileName: 'legacy.doc',
        extension: '.doc',
        reasonCode: 'unsupported',
        plainReason: 'This file format is not supported for text extraction.',
        guidance: 'You can still find this file in your library by filename.',
        technicalDetail: null,
        recoverable: false
      }
    ])
    const partialProgress = makeDocSemanticProgress({
      status: 'completed',
      indexedDocuments: 1,
      totalDocumentsWithText: 3,
      failedTracks: 1,
      coverageReady: true,
      lastError: '1 document failed to embed'
    })
    h.setLibraryItems(
      [makePhoto(1, 'a.jpg')],
      [makeDoc(2, 'doc.txt'), makeDoc(3, 'doc2.txt'), makeDoc(4, 'legacy.doc')]
    )
    h.setExtProgress(makeDocExtProgress('completed', 3, 0))
    await act(async () => {
      h.setDocSemProgress(partialProgress)
    })
    await waitFor(() => {
      expect(within(card).getByTestId('scan-completion-search-status')).toHaveTextContent(
        'Photo search is ready. Search setup finished. 2 documents’ contents couldn’t be searched. 1 of 3 documents are searchable.'
      )
    })
    expect(within(card).queryByText(/^Partial$/i)).not.toBeInTheDocument()
    expect(within(card).getByTestId('scan-readiness-documents')).toHaveTextContent(
      'Finished with exceptions'
    )
    expect(within(card).getByTestId('scan-readiness-documents')).toHaveTextContent(
      'Search setup finished. 2 documents’ contents couldn’t be searched. 1 of 3 documents are searchable.'
    )
    expect(within(card).getByTestId('scan-retry-doc-search-btn')).toBeInTheDocument()

    // Open accessible ? button, inspect affected files & Details, then close with Escape and confirm focus returns
    const helpBtn = within(card).getByTestId('scan-doc-exceptions-help-btn')
    await act(async () => {
      fireEvent.click(helpBtn)
    })
    const helpPanel = await within(card).findByTestId('scan-doc-exceptions-help-panel')
    expect(helpPanel).toHaveTextContent('doc2.txt')
    expect(helpPanel).toHaveTextContent('legacy.doc')
    expect(helpPanel).toHaveTextContent('Worker exited with code 1')
    expect(
      within(helpPanel).getByTestId('scan-doc-exceptions-help-retry-docs-btn')
    ).toBeInTheDocument()

    await act(async () => {
      fireEvent.keyDown(window, { key: 'Escape' })
    })
    await waitFor(() => {
      expect(within(card).queryByTestId('scan-doc-exceptions-help-panel')).not.toBeInTheDocument()
    })
    expect(document.activeElement).toBe(helpBtn)
  })

  it('R2-HIGH-5. Fetches unsupported photo items alongside failed items in SearchExceptionsHelpButton', async () => {
    const h = createHarness()
    h.api.getSemanticIndexJobItems = vi
      .fn()
      .mockImplementation(async (req?: { status?: string }) => {
        if (req?.status === 'unsupported') {
          return {
            jobId: 'job-photo-1',
            items: [
              {
                id: 11,
                jobId: 'job-photo-1',
                fileLocationId: 77,
                originalPath: 'D:\\Photos\\corrupt-raw.xyz',
                discoveryObservationId: 77,
                expectedByteSize: 128,
                expectedMtimeMs: 1000,
                status: 'unsupported',
                errorCode: 'unsupported_format',
                errorMessage: 'Unsupported image format',
                updatedAtMs: 1000
              }
            ],
            totalCount: 1,
            page: 1,
            pageSize: 100
          }
        }
        return { jobId: 'job-photo-1', items: [], totalCount: 0, page: 1, pageSize: 100 }
      })
    const partialPhotoProgress: SemanticIndexProgressResponse = {
      jobId: 'job-photo-1',
      status: 'completed',
      modelId: 'clip',
      modelCommit: '1',
      preprocessingVersion: 'v1',
      totalPhotos: 2,
      processedPhotos: 2,
      reusedPhotos: 0,
      unsupportedPhotos: 1,
      failedPhotos: 0,
      pendingPhotos: 0,
      totalCatalogPhotos: 2,
      currentIndexedPhotos: 1,
      startedAtMs: 1000,
      updatedAtMs: 2000,
      completedAtMs: 2000,
      lastError: null
    }
    h.setPhotoModelStatus({
      state: 'ready',
      modelId: 'clip',
      modelCommit: '1',
      modelManifestSha256: '0'.repeat(64),
      preprocessingVersion: 'v1',
      dimensions: 512,
      requiredBytes: 156_000_000,
      downloadedBytes: 156_000_000,
      currentArtifact: null,
      verifiedAtMs: 1000,
      error: null,
      lastReplacementError: null
    })
    h.setPhotoIndexProgress(partialPhotoProgress)
    h.api.startSemanticIndexing = vi.fn(async () => {
      h.setPhotoIndexProgress(partialPhotoProgress)
      return partialPhotoProgress
    })
    h.setLibraryItems([makePhoto(1, 'ok.jpg'), makePhoto(77, 'corrupt-raw.xyz')], [])
    window.api = h.api
    await mountApp()

    await act(async () => {
      fireEvent.click(
        screen.getByRole('button', { name: /add photos and documents|select source folders/i })
      )
    })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /scan and set up smart search/i }))
    })
    await act(async () => {
      h.emitScanProgress({
        jobId: 1,
        status: 'completed',
        phase: 'completed',
        roots: ['D:/Photos'],
        discoveredCount: 2,
        hashedCount: 2,
        totalFilesToHash: 2,
        totalBytes: 2000,
        hashedBytes: 2000,
        skippedCount: 0,
        errorCount: 0,
        errors: [],
        startedAtMs: 1000,
        updatedAtMs: 2000,
        completedAtMs: 2000
      })
    })

    const card = await screen.findByTestId('scan-completion-card')

    const helpBtn = await within(card).findByTestId('scan-photo-exceptions-help-btn')
    await act(async () => {
      fireEvent.click(helpBtn)
    })
    const helpPanel = await within(card).findByTestId('scan-photo-exceptions-help-panel')
    expect(helpPanel).toHaveTextContent('corrupt-raw.xyz')
    expect(helpPanel).not.toHaveTextContent(/No specific file details were reported/i)
  })

  it('R4-HIGH-3. Never emits Photo search Ready when photo model is unready and index is idle at 0 of N photos', async () => {
    const h = createHarness()
    h.setLibraryItems([makePhoto(1, 'p1.jpg'), makePhoto(2, 'p2.jpg')], [])
    // Resolve downloadSemanticModel with missing/unready state and leave index idle with 0/2 indexed
    h.setPhotoIndexProgress({
      jobId: null,
      status: 'idle',
      modelId: 'clip',
      modelCommit: '1',
      preprocessingVersion: 'v1',
      totalPhotos: 0,
      processedPhotos: 0,
      reusedPhotos: 0,
      unsupportedPhotos: 0,
      failedPhotos: 0,
      pendingPhotos: 0,
      totalCatalogPhotos: 2,
      currentIndexedPhotos: 0,
      startedAtMs: null,
      updatedAtMs: null,
      completedAtMs: null,
      lastError: null
    })
    h.api.downloadSemanticModel = vi.fn(async () => ({
      state: 'missing' as const,
      modelId: 'clip',
      modelCommit: '1',
      modelManifestSha256: '0'.repeat(64),
      preprocessingVersion: 'v1',
      dimensions: 512,
      requiredBytes: 156_000_000,
      downloadedBytes: 0,
      currentArtifact: null,
      verifiedAtMs: null,
      error: null,
      lastReplacementError: null
    }))
    window.api = h.api
    await mountApp()

    await act(async () => {
      fireEvent.click(
        screen.getByRole('button', { name: /add photos and documents|select source folders/i })
      )
    })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /scan and set up smart search/i }))
    })
    await act(async () => {
      h.emitScanProgress({
        jobId: 1,
        status: 'completed',
        phase: 'completed',
        roots: ['D:/Photos'],
        discoveredCount: 2,
        hashedCount: 2,
        totalFilesToHash: 2,
        totalBytes: 2000,
        hashedBytes: 2000,
        skippedCount: 0,
        errorCount: 0,
        errors: [],
        startedAtMs: 1000,
        updatedAtMs: 2000,
        completedAtMs: 2000
      })
    })

    const photoRow = await screen.findByTestId('scan-readiness-photos')
    // Must not falsely display "Ready" while model is missing / 0 of 2 indexed
    await waitFor(() => {
      expect(h.api.downloadSemanticModel).toHaveBeenCalled()
    })
    expect(photoRow.querySelector('.backup-status-pill-success')?.textContent).not.toBe('Ready')
  })

  it('supports adding more folders to an existing library and preserves Review duplicates route', async () => {
    const h = createHarness()
    h.setLibraryItems([makePhoto(1, 'existing.jpg')], [makeDoc(2, 'existing.txt')])
    h.setVaultStatus({ sourceCount: 1, itemCount: 2, isReady: true })
    window.api = h.api
    await mountApp()

    await act(async () => {
      fireEvent.click(screen.getByTestId('app-menu-btn'))
    })
    await act(async () => {
      fireEvent.click(await screen.findByTestId('menu-browse-all-files'))
    })

    const libraryView = await screen.findByTestId('all-items-library-view')
    expect(within(libraryView).getByTestId('all-items-library-counts')).toHaveTextContent(
      '2 items across 1 folder'
    )
    expect(
      screen.queryByRole('heading', { name: /add folders to your library/i })
    ).not.toBeInTheDocument()
    expect(screen.getByTestId('all-items-add-folders-btn')).toBeInTheDocument()

    // Verify Review duplicates menu route still opens from All Items "..." and hides handoff UI
    await act(async () => {
      fireEvent.click(screen.getByTestId('app-menu-btn'))
    })
    await act(async () => {
      fireEvent.click(screen.getByTestId('menu-review-duplicates'))
    })
    expect(screen.getByTestId('review-duplicates-view')).toBeInTheDocument()
    await act(async () => {
      fireEvent.click(screen.getByTestId('review-duplicates-back-btn'))
    })
    expect(screen.getByTestId('all-items-library-view')).toBeInTheDocument()

    // Click Add folders from populated library view
    h.api.selectRoots = vi
      .fn()
      .mockResolvedValueOnce({ cancelled: true, rootPaths: [] })
      .mockResolvedValueOnce({ cancelled: false, rootPaths: ['D:/more-docs'] })

    // Cancelled picker changes nothing
    await act(async () => {
      fireEvent.click(screen.getByTestId('all-items-add-folders-btn'))
    })
    expect(
      screen.queryByRole('button', { name: /scan and set up smart search|^scan$/i })
    ).not.toBeInTheDocument()

    // Select folder -> stages Start Scan while keeping existing library visible underneath
    await act(async () => {
      fireEvent.click(screen.getByTestId('all-items-add-folders-btn'))
    })
    expect(screen.getByText('D:/more-docs')).toBeInTheDocument()
    expect(screen.getByTestId('all-items-library-counts')).toHaveTextContent(
      '2 items across 1 folder'
    )

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /scan and set up smart search/i }))
    })

    h.setLibraryItems(
      [makePhoto(1, 'existing.jpg')],
      [makeDoc(2, 'existing.txt'), makeDoc(3, 'added.md')]
    )
    h.setVaultStatus({ sourceCount: 2, itemCount: 3, isReady: true })

    await act(async () => {
      h.emitScanProgress({
        jobId: 1,
        status: 'completed',
        phase: 'completed',
        roots: ['D:/more-docs'],
        discoveredCount: 1,
        hashedCount: 1,
        totalFilesToHash: 1,
        totalBytes: 1500,
        hashedBytes: 1500,
        skippedCount: 0,
        errorCount: 0,
        errors: [],
        startedAtMs: 3000,
        updatedAtMs: 4000,
        completedAtMs: 4000
      })
    })

    const card = await screen.findByTestId('scan-completion-card')
    expect(within(card).getByTestId('scan-completion-counts')).toHaveTextContent(
      '3 items across 2 folders · 1 item checked in latest scan'
    )

    // Cancelled Add folders on completion card keeps completion card open
    h.api.selectRoots = vi.fn().mockResolvedValueOnce({ cancelled: true, rootPaths: [] })
    await act(async () => {
      fireEvent.click(within(card).getByTestId('scan-add-folders-btn'))
    })
    expect(screen.getByTestId('scan-completion-card')).toBeInTheDocument()

    // Clicking Continue to library shows the updated library
    await act(async () => {
      fireEvent.click(within(card).getByTestId('scan-continue-to-library-btn'))
    })
    expect(await screen.findByTestId('all-items-library-view')).toBeInTheDocument()
    expect(screen.getByText('added.md')).toBeInTheDocument()
  })
})
