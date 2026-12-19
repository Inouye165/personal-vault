// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DocumentsPanel } from '../../src/renderer/src/components/DocumentsPanel'
import { DocumentSearchSetupController } from '../../src/renderer/src/hooks/document-search-setup'
import type {
  DocSemanticModelStatusDto,
  DocumentExtractionProgressDto,
  DocumentOcrProgressDto,
  DocumentSemanticProgressDto,
  DocumentSummaryItem,
  OcrModelStatusDto
} from '../../src/shared/validation/document-schemas'

function makeDoc(id: number, fileName: string, ext = '.txt'): DocumentSummaryItem {
  return {
    fileLocationId: id,
    sourceId: 1,
    fileName,
    extension: ext,
    originalPath: `D:\\docs\\${fileName}`,
    byteSize: 2048,
    filesystemBirthtimeMs: null,
    filesystemMtimeMs: 1_700_000_000_000,
    firstDiscoveredAtMs: 1_700_000_001_000,
    lastSeenAtMs: 1_700_000_002_000,
    discoveryObservationId: id + 100,
    activeHash: 'a'.repeat(64),
    activeHashVerifiedAtMs: 1_700_000_002_000,
    extractionStatus: 'not_extracted',
    previewStatus: 'not_extracted'
  }
}

function makeExtractionProgress(
  overrides: Partial<DocumentExtractionProgressDto> = {}
): DocumentExtractionProgressDto {
  const cov = {
    totalDocuments: 62,
    notExtractedDocuments: 62,
    extractedDocuments: 0,
    noTextDocuments: 0,
    passwordProtectedDocuments: 0,
    unsupportedDocuments: 0,
    failedDocuments: 0,
    truncatedDocuments: 0,
    staleDocuments: 0,
    ...(overrides.coverage ?? {})
  }
  return {
    jobId: null,
    status: 'idle',
    scopeKind: null,
    recipeVersion: 'doc_extract_v1',
    totalDocuments: 0,
    processedDocuments: 0,
    extractedDocuments: 0,
    noTextDocuments: 0,
    passwordProtectedDocuments: 0,
    unsupportedDocuments: 0,
    failedDocuments: 0,
    truncatedDocuments: 0,
    reusedDocuments: 0,
    pendingDocuments: 0,
    activeFileLocationId: null,
    startedAtMs: null,
    updatedAtMs: null,
    completedAtMs: null,
    lastError: null,
    ...overrides,
    coverage: cov
  }
}

function makeDocSemModel(
  overrides: Partial<DocSemanticModelStatusDto> = {}
): DocSemanticModelStatusDto {
  return {
    state: 'unprovisioned',
    modelId: 'Xenova/bge-small-en-v1.5',
    modelCommit: 'ea104dacec62c0de699686887e3f920caeb4f3e3',
    manifestSha256: 'a'.repeat(64),
    totalBytes: 34_726_996,
    downloadedBytes: 0,
    currentFile: null,
    installDir: null,
    errorCode: null,
    errorMessage: null,
    updatedAtMs: 1_700_000_000_000,
    ...overrides
  }
}

function makeOcrModel(overrides: Partial<OcrModelStatusDto> = {}): OcrModelStatusDto {
  return {
    state: 'missing',
    modelId: 'tesseract-ocr/tessdata_fast:eng@65727574',
    modelCommit: '65727574dfcd264acbb0c3e07860e4e9e9b22185',
    modelManifestSha256: 'b'.repeat(64),
    language: 'eng',
    enginePackage: 'tesseract.js-core@7.0.0',
    requiredBytes: 4_113_088,
    downloadedBytes: 0,
    currentArtifact: null,
    verifiedAtMs: null,
    error: null,
    lastReplacementError: null,
    ...overrides
  }
}

function makeOcrProgress(overrides: Partial<DocumentOcrProgressDto> = {}): DocumentOcrProgressDto {
  const cov = {
    totalDocuments: 62,
    ocrNeededDocuments: 0,
    notProcessedDocuments: 62,
    extractedDocuments: 0,
    noTextDocuments: 0,
    passwordProtectedDocuments: 0,
    unsupportedDocuments: 0,
    failedDocuments: 0,
    truncatedDocuments: 0,
    staleDocuments: 0,
    selectedImageOcrCount: 0,
    ...(overrides.coverage ?? {})
  }
  return {
    jobId: null,
    status: 'idle',
    scopeKind: null,
    recipeVersion: 'doc_ocr_v1',
    ocrModelId: 'tesseract-ocr/tessdata_fast:eng@65727574',
    ocrModelManifestSha256: 'b'.repeat(64),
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
    startedAtMs: null,
    updatedAtMs: null,
    completedAtMs: null,
    lastError: null,
    coverageReady: true,
    coverageRefreshing: false,
    ...overrides,
    coverage: cov
  }
}

function makeDocSemProgress(
  overrides: Partial<DocumentSemanticProgressDto> = {}
): DocumentSemanticProgressDto {
  const cov = {
    totalExtractableTracks: 0,
    totalDocumentsWithText: 0,
    indexedTracks: 0,
    truncatedTracks: 0,
    emptyTextTracks: 0,
    failedTracks: 0,
    unindexedTracks: 0,
    staleTracks: 0,
    corruptChunks: 0,
    indexedDocuments: 0,
    ...(overrides.coverage ?? {})
  }
  return {
    jobId: null,
    status: 'idle',
    scopeKind: null,
    docModelId: 'Xenova/bge-small-en-v1.5',
    docModelCommit: 'ea104dacec62c0de699686887e3f920caeb4f3e3',
    docModelManifestSha256: 'a'.repeat(64),
    chunkingRecipeVersion: 'doc_tok_chunk_v1',
    totalItems: 0,
    processedItems: 0,
    indexedItems: 0,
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
    ...overrides,
    coverage: cov
  }
}

function createApiHarness(
  opts: {
    totalCount?: number
    items?: DocumentSummaryItem[]
    extractionProgress?: DocumentExtractionProgressDto
    docSemModel?: DocSemanticModelStatusDto
    ocrModel?: OcrModelStatusDto
    ocrProgress?: DocumentOcrProgressDto
    docSemProgress?: DocumentSemanticProgressDto
  } = {}
) {
  let extProg = opts.extractionProgress ?? makeExtractionProgress()
  let docModel = opts.docSemModel ?? makeDocSemModel()
  let ocrModel = opts.ocrModel ?? makeOcrModel()
  let ocrProg = opts.ocrProgress ?? makeOcrProgress()
  let semProg = opts.docSemProgress ?? makeDocSemProgress()

  const extListeners = new Set<(p: DocumentExtractionProgressDto) => void>()
  const docModelListeners = new Set<(s: DocSemanticModelStatusDto) => void>()
  const ocrModelListeners = new Set<(s: OcrModelStatusDto) => void>()
  const ocrProgListeners = new Set<(p: DocumentOcrProgressDto) => void>()
  const semProgListeners = new Set<(p: DocumentSemanticProgressDto) => void>()

  const docs = opts.items ?? [
    makeDoc(1, 'apartment_lease.txt'),
    makeDoc(2, 'scanned_form.pdf', '.pdf')
  ]
  const totalCount = opts.totalCount ?? 62

  const api = {
    getDocumentsPage: vi.fn(async (req: { filenameQuery?: string }) => {
      const q = (req?.filenameQuery ?? '').trim().toLowerCase()
      const filtered = q ? docs.filter((d) => d.fileName.toLowerCase().includes(q)) : docs
      return {
        items: filtered,
        totalCount: q ? filtered.length : totalCount,
        offset: 0,
        limit: 50,
        hiddenClutterCount: 0
      }
    }),
    getDocumentDetail: vi.fn().mockResolvedValue({ item: null }),
    getDocumentExtensionFacets: vi.fn().mockResolvedValue({
      items: [{ extension: '.txt', count: totalCount }],
      totalCount: 1,
      offset: 0,
      limit: 50
    }),
    getDocumentPreview: vi.fn().mockResolvedValue({ preview: null }),
    getDocumentExtractionProgress: vi.fn(async () => extProg),
    onDocumentExtractionProgress: vi.fn((cb: (p: DocumentExtractionProgressDto) => void) => {
      extListeners.add(cb)
      return () => extListeners.delete(cb)
    }),
    startDocumentExtraction: vi.fn(async () => extProg),
    resumeDocumentExtraction: vi.fn(async () => extProg),
    pauseDocumentExtraction: vi.fn(async () => extProg),
    cancelDocumentExtraction: vi.fn(async () => extProg),
    getOcrModelStatus: vi.fn(async () => ocrModel),
    onOcrModelStatus: vi.fn((cb: (s: OcrModelStatusDto) => void) => {
      ocrModelListeners.add(cb)
      return () => ocrModelListeners.delete(cb)
    }),
    downloadOcrModel: vi.fn(async () => ocrModel),
    cancelOcrModel: vi.fn(async () => ocrModel),
    getDocumentOcrProgress: vi.fn(async () => ocrProg),
    onDocumentOcrProgress: vi.fn((cb: (p: DocumentOcrProgressDto) => void) => {
      ocrProgListeners.add(cb)
      return () => ocrProgListeners.delete(cb)
    }),
    startDocumentOcr: vi.fn(async () => ocrProg),
    resumeDocumentOcr: vi.fn(async () => ocrProg),
    pauseDocumentOcr: vi.fn(async () => ocrProg),
    cancelDocumentOcr: vi.fn(async () => ocrProg),
    getDocumentOcrState: vi.fn().mockResolvedValue({ state: null }),
    getDocumentOcrPreview: vi.fn().mockResolvedValue({ preview: null }),
    getDocSemanticModelStatus: vi.fn(async () => docModel),
    onDocSemanticModelStatus: vi.fn((cb: (s: DocSemanticModelStatusDto) => void) => {
      docModelListeners.add(cb)
      return () => docModelListeners.delete(cb)
    }),
    downloadDocSemanticModel: vi.fn(async () => docModel),
    cancelDocSemanticModel: vi.fn(async () => docModel),
    getDocumentSemanticProgress: vi.fn(async () => semProg),
    onDocumentSemanticProgress: vi.fn((cb: (p: DocumentSemanticProgressDto) => void) => {
      semProgListeners.add(cb)
      return () => semProgListeners.delete(cb)
    }),
    startDocumentSemanticIndexing: vi.fn(async () => semProg),
    resumeDocumentSemanticIndexing: vi.fn(async () => semProg),
    pauseDocumentSemanticIndexing: vi.fn(async () => semProg),
    cancelDocumentSemanticIndexing: vi.fn(async () => semProg),
    searchDocumentsSemantic: vi.fn().mockResolvedValue({
      items: [],
      totalMatched: 0,
      hasMore: false,
      eligibleChunkCount: 0,
      corruptChunkCount: 0,
      queryTokenCount: 2,
      queryTruncated: false,
      queryLatencyMs: 8,
      coverage: semProg.coverage
    }),
    cancelDocumentSemanticSearch: vi.fn().mockResolvedValue({ cancelled: true })
  }

  return {
    api,
    emitExtraction: (next: DocumentExtractionProgressDto) => {
      extProg = next
      for (const cb of extListeners) cb(next)
    },
    emitDocModel: (next: DocSemanticModelStatusDto) => {
      docModel = next
      for (const cb of docModelListeners) cb(next)
    },
    emitOcrModel: (next: OcrModelStatusDto) => {
      ocrModel = next
      for (const cb of ocrModelListeners) cb(next)
    },
    emitOcrProgress: (next: DocumentOcrProgressDto) => {
      ocrProg = next
      for (const cb of ocrProgListeners) cb(next)
    },
    emitSemProgress: (next: DocumentSemanticProgressDto) => {
      semProg = next
      for (const cb of semProgListeners) cb(next)
    }
  }
}

describe('Documents simplified search setup and primary search box', () => {
  beforeEach(() => {
    window.localStorage.removeItem('personal-vault:pending-document-search-setup')
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn()
    }))
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('remembers the scan-reading choice if the app closes before OCR starts', async () => {
    const harness = createApiHarness({ totalCount: 2 })
    harness.api.getDocumentExtractionProgress.mockResolvedValue(
      makeExtractionProgress({ status: 'interrupted' })
    )
    harness.api.resumeDocumentExtraction.mockResolvedValue(
      makeExtractionProgress({ status: 'paused' })
    )
    window.api = harness.api as unknown as typeof window.api

    const beforeRestart = new DocumentSearchSetupController()
    await beforeRestart.startOrResume({ includeScannedPages: true })
    const afterRestart = new DocumentSearchSetupController()
    expect(afterRestart.getSnapshot()).toMatchObject({
      includeScannedPages: true,
      resumePending: true,
      isRunning: false
    })
    expect(harness.api.downloadOcrModel).not.toHaveBeenCalled()
  })

  it('first-time setup runs text extraction -> download -> optional OCR -> indexing with one status area and shrinks to one line', async () => {
    const h = createApiHarness({ totalCount: 62 })
    let resolveDownload!: (s: DocSemanticModelStatusDto) => void
    let resolveIndexing!: (p: DocumentSemanticProgressDto) => void

    h.api.startDocumentExtraction.mockImplementation(async () => {
      const running = makeExtractionProgress({
        jobId: 'ext-1',
        status: 'running',
        totalDocuments: 62,
        processedDocuments: 14
      })
      queueMicrotask(() => h.emitExtraction(running))
      return running
    })
    h.api.downloadDocSemanticModel.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveDownload = resolve
        })
    )
    h.api.startDocumentSemanticIndexing.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveIndexing = resolve
        })
    )

    window.api = h.api as unknown as typeof window.api
    const { container } = render(<DocumentsPanel />)

    // No standalone step badges anywhere
    await waitFor(() => {
      expect(screen.getByTestId('documents-make-searchable-btn')).toBeVisible()
    })
    expect(container.querySelectorAll('.backup-step-badge')).toHaveLength(0)
    expect(screen.queryByTestId('documents-content-search')).not.toBeInTheDocument()

    // One primary button with actual library count and manifest-derived disclosure
    expect(screen.getByTestId('documents-make-searchable-btn')).toHaveTextContent(
      'Make 62 documents searchable'
    )
    const setupCard = screen.getByTestId('documents-search-setup-card')
    expect(setupCard).toHaveTextContent(
      'Your documents stay on this computer. One-time download: about 35 MB.'
    )
    expect(setupCard).toHaveTextContent(/Search the words inside your documents/i)

    // Library count stays 62 even while a filename filter narrows visible list
    const filenameInput = screen.getByRole('searchbox', { name: 'Filter documents by filename' })
    fireEvent.change(filenameInput, { target: { value: 'lease' } })
    await waitFor(() => {
      expect(screen.getByTestId('documents-total-count')).toHaveTextContent('1 document found')
    })
    expect(screen.getByTestId('documents-make-searchable-btn')).toHaveTextContent(
      'Make 62 documents searchable'
    )
    fireEvent.click(screen.getByRole('button', { name: 'Clear filename filter' }))

    // Options disclosure contains Read scanned pages and discloses additional download when checked
    const options = screen.getByTestId('documents-prepare-options')
    expect(within(options).getByText('Options')).toBeVisible()
    const readScansCheckbox = screen.getByTestId('documents-option-read-scans')
    expect(readScansCheckbox).not.toBeChecked()
    fireEvent.click(readScansCheckbox)
    expect(options).toHaveTextContent(/about 4 MB for reading scanned pages/i)
    expect(setupCard).toHaveTextContent(/One-time download: about 39 MB/i)
    // Uncheck for the non-OCR first-time pass
    fireEvent.click(readScansCheckbox)

    // Click primary button -> Step 1: Reading text
    fireEvent.click(screen.getByTestId('documents-make-searchable-btn'))
    await waitFor(() => {
      expect(screen.getByTestId('documents-setup-status')).toHaveTextContent(
        'Reading text · 14 of 62 documents'
      )
    })
    // Gallery stays visible and usable throughout setup
    expect(screen.getByRole('list', { name: 'Document list' })).toBeVisible()
    expect(h.api.downloadDocSemanticModel).not.toHaveBeenCalled()

    // Finish extraction -> Step 2: Downloading search files
    await act(async () => {
      h.emitExtraction(
        makeExtractionProgress({
          jobId: 'ext-1',
          status: 'completed',
          totalDocuments: 62,
          processedDocuments: 62,
          extractedDocuments: 62,
          coverage: {
            totalDocuments: 62,
            notExtractedDocuments: 0,
            extractedDocuments: 62,
            noTextDocuments: 0,
            passwordProtectedDocuments: 0,
            unsupportedDocuments: 0,
            failedDocuments: 0,
            truncatedDocuments: 0,
            staleDocuments: 0
          }
        })
      )
    })

    await waitFor(() => {
      expect(h.api.downloadDocSemanticModel).toHaveBeenCalledTimes(1)
    })
    await act(async () => {
      h.emitDocModel(
        makeDocSemModel({
          state: 'downloading',
          downloadedBytes: 18_000_000,
          totalBytes: 34_726_996
        })
      )
    })
    await waitFor(() => {
      expect(screen.getByTestId('documents-setup-status')).toHaveTextContent(
        'Downloading search files · 18 of 35 MB'
      )
    })

    // Finish model download -> Step 3: Indexing for search
    await act(async () => {
      const ready = makeDocSemModel({ state: 'ready', downloadedBytes: 34_726_996 })
      h.emitDocModel(ready)
      resolveDownload(ready)
    })

    await waitFor(() => {
      expect(h.api.startDocumentSemanticIndexing).toHaveBeenCalledWith(
        expect.objectContaining({ scope: 'unindexed_or_stale' })
      )
    })
    await act(async () => {
      h.emitSemProgress(
        makeDocSemProgress({
          jobId: 'sem-1',
          status: 'running',
          totalItems: 62,
          processedItems: 20
        })
      )
    })
    await waitFor(() => {
      expect(screen.getByTestId('documents-setup-status')).toHaveTextContent(
        'Preparing search · 20 of 62 text sources'
      )
    })

    // Finish indexing -> card shrinks to one line and primary search box upgrades to content search
    await act(async () => {
      const done = makeDocSemProgress({
        jobId: 'sem-1',
        status: 'completed',
        totalItems: 62,
        processedItems: 62,
        indexedItems: 62,
        coverage: {
          totalExtractableTracks: 62,
          totalDocumentsWithText: 62,
          indexedTracks: 62,
          truncatedTracks: 0,
          emptyTextTracks: 0,
          failedTracks: 0,
          unindexedTracks: 0,
          staleTracks: 0,
          corruptChunks: 0,
          indexedDocuments: 62
        }
      })
      h.emitSemProgress(done)
      resolveIndexing(done)
    })

    await waitFor(() => {
      expect(screen.getByTestId('documents-setup-complete')).toHaveTextContent(
        '62 documents are searchable'
      )
    })
    expect(screen.queryByTestId('documents-make-searchable-btn')).not.toBeInTheDocument()
    expect(screen.getByTestId('doc-semantic-search-input')).toHaveAttribute(
      'placeholder',
      expect.stringContaining('my lease')
    )
  })

  it('skips search-files download when already installed', async () => {
    const h = createApiHarness({
      totalCount: 62,
      docSemModel: makeDocSemModel({ state: 'ready', downloadedBytes: 34_726_996 }),
      extractionProgress: makeExtractionProgress({
        coverage: {
          totalDocuments: 62,
          notExtractedDocuments: 62,
          extractedDocuments: 0,
          noTextDocuments: 0,
          passwordProtectedDocuments: 0,
          unsupportedDocuments: 0,
          failedDocuments: 0,
          truncatedDocuments: 0,
          staleDocuments: 0
        }
      })
    })
    h.api.startDocumentExtraction.mockImplementation(async () => {
      const done = makeExtractionProgress({
        jobId: 'ext-1',
        status: 'completed',
        totalDocuments: 62,
        processedDocuments: 62,
        extractedDocuments: 62,
        coverage: {
          totalDocuments: 62,
          notExtractedDocuments: 0,
          extractedDocuments: 62,
          noTextDocuments: 0,
          passwordProtectedDocuments: 0,
          unsupportedDocuments: 0,
          failedDocuments: 0,
          truncatedDocuments: 0,
          staleDocuments: 0
        }
      })
      h.emitExtraction(done)
      return done
    })
    h.api.startDocumentSemanticIndexing.mockImplementation(async () => {
      const done = makeDocSemProgress({
        jobId: 'sem-1',
        status: 'completed',
        totalItems: 62,
        processedItems: 62,
        indexedItems: 62,
        coverage: {
          totalExtractableTracks: 62,
          totalDocumentsWithText: 62,
          indexedTracks: 62,
          truncatedTracks: 0,
          emptyTextTracks: 0,
          failedTracks: 0,
          unindexedTracks: 0,
          staleTracks: 0,
          corruptChunks: 0,
          indexedDocuments: 62
        }
      })
      h.emitSemProgress(done)
      return done
    })

    window.api = h.api as unknown as typeof window.api
    render(<DocumentsPanel />)

    await waitFor(() => {
      expect(screen.getByTestId('documents-make-searchable-btn')).toBeVisible()
    })
    expect(screen.getByTestId('documents-search-setup-card')).not.toHaveTextContent(
      'One-time download · about 35 MB'
    )

    fireEvent.click(screen.getByTestId('documents-make-searchable-btn'))
    await waitFor(() => {
      expect(screen.getByTestId('documents-setup-complete')).toHaveTextContent(
        '62 documents are searchable'
      )
    })
    expect(h.api.downloadDocSemanticModel).not.toHaveBeenCalled()
  })

  it('resumes interrupted work and retries failed download/indexing without redoing completed work', async () => {
    const h = createApiHarness({
      totalCount: 62,
      ocrProgress: makeOcrProgress({
        coverage: {
          totalDocuments: 62,
          ocrNeededDocuments: 2,
          notProcessedDocuments: 62,
          extractedDocuments: 0,
          noTextDocuments: 0,
          passwordProtectedDocuments: 0,
          unsupportedDocuments: 0,
          failedDocuments: 0,
          truncatedDocuments: 0,
          staleDocuments: 0,
          selectedImageOcrCount: 0
        }
      }),
      extractionProgress: makeExtractionProgress({
        jobId: 'ext-int',
        status: 'interrupted',
        totalDocuments: 62,
        processedDocuments: 40,
        extractedDocuments: 40,
        pendingDocuments: 22,
        coverage: {
          totalDocuments: 62,
          notExtractedDocuments: 22,
          extractedDocuments: 40,
          noTextDocuments: 0,
          passwordProtectedDocuments: 0,
          unsupportedDocuments: 0,
          failedDocuments: 0,
          truncatedDocuments: 0,
          staleDocuments: 0
        }
      })
    })

    h.api.resumeDocumentExtraction.mockImplementation(async () => {
      const done = makeExtractionProgress({
        jobId: 'ext-int',
        status: 'completed',
        totalDocuments: 62,
        processedDocuments: 62,
        extractedDocuments: 62,
        coverage: {
          totalDocuments: 62,
          notExtractedDocuments: 0,
          extractedDocuments: 62,
          noTextDocuments: 0,
          passwordProtectedDocuments: 0,
          unsupportedDocuments: 0,
          failedDocuments: 0,
          truncatedDocuments: 0,
          staleDocuments: 0
        }
      })
      h.emitExtraction(done)
      return done
    })
    // First download fails, second succeeds
    h.api.downloadDocSemanticModel
      .mockRejectedValueOnce(new Error('Network timeout from huggingface.co'))
      .mockImplementationOnce(async () => {
        const ready = makeDocSemModel({ state: 'ready', downloadedBytes: 34_726_996 })
        h.emitDocModel(ready)
        return ready
      })
    h.api.startDocumentSemanticIndexing.mockImplementation(async () => {
      const done = makeDocSemProgress({
        jobId: 'sem-1',
        status: 'completed',
        totalItems: 62,
        processedItems: 62,
        indexedItems: 62,
        coverage: {
          totalExtractableTracks: 62,
          totalDocumentsWithText: 62,
          indexedTracks: 62,
          truncatedTracks: 0,
          emptyTextTracks: 0,
          failedTracks: 0,
          unindexedTracks: 0,
          staleTracks: 0,
          corruptChunks: 0,
          indexedDocuments: 62
        }
      })
      h.emitSemProgress(done)
      return done
    })

    window.api = h.api as unknown as typeof window.api
    render(<DocumentsPanel />)

    await waitFor(() => {
      expect(screen.getByTestId('documents-setup-resume-btn')).toBeVisible()
    })
    expect(screen.getByTestId('documents-setup-interrupted')).toHaveTextContent('40 of 62')

    fireEvent.click(screen.getByTestId('documents-setup-resume-btn'))
    await waitFor(() => {
      expect(screen.getByTestId('documents-setup-error')).toBeVisible()
    })
    expect(h.api.resumeDocumentExtraction).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('documents-setup-error')).toHaveTextContent('Network timeout')
    expect(screen.getByTestId('documents-setup-retry-btn')).toBeVisible()

    // Retry skips already-completed extraction and finishes download + indexing
    fireEvent.click(screen.getByTestId('documents-setup-retry-btn'))
    await waitFor(() => {
      expect(screen.getByTestId('documents-setup-complete')).toHaveTextContent(
        '62 documents are searchable'
      )
    })
    expect(h.api.startDocumentExtraction).not.toHaveBeenCalled()
    expect(h.api.resumeDocumentExtraction).toHaveBeenCalledTimes(1)
    expect(h.api.downloadDocSemanticModel).toHaveBeenCalledTimes(2)
  })

  it('shows partial success count and puts reasons behind Details while keeping gallery usable', async () => {
    const h = createApiHarness({
      totalCount: 62,
      docSemModel: makeDocSemModel({ state: 'ready', downloadedBytes: 34_726_996 }),
      extractionProgress: makeExtractionProgress({
        jobId: 'ext-1',
        status: 'completed',
        totalDocuments: 62,
        processedDocuments: 62,
        extractedDocuments: 58,
        noTextDocuments: 1,
        passwordProtectedDocuments: 1,
        unsupportedDocuments: 1,
        failedDocuments: 1,
        coverage: {
          totalDocuments: 62,
          notExtractedDocuments: 0,
          extractedDocuments: 58,
          noTextDocuments: 1,
          passwordProtectedDocuments: 1,
          unsupportedDocuments: 1,
          failedDocuments: 1,
          truncatedDocuments: 0,
          staleDocuments: 0
        }
      }),
      docSemProgress: makeDocSemProgress({
        jobId: 'sem-1',
        status: 'completed',
        totalItems: 58,
        processedItems: 58,
        indexedItems: 58,
        coverage: {
          totalExtractableTracks: 58,
          totalDocumentsWithText: 58,
          indexedTracks: 58,
          truncatedTracks: 0,
          emptyTextTracks: 0,
          failedTracks: 0,
          unindexedTracks: 0,
          staleTracks: 0,
          corruptChunks: 0,
          indexedDocuments: 58
        }
      })
    })

    window.api = h.api as unknown as typeof window.api
    render(<DocumentsPanel />)

    await waitFor(() => {
      expect(screen.getByTestId('documents-setup-complete')).toHaveTextContent(
        /58 of 62 documents are ready\./
      )
      expect(screen.getByTestId('documents-setup-complete')).toHaveTextContent(
        /4 documents couldn’t be prepared\./
      )
    })
    const details = screen.getByTestId('documents-setup-details')
    expect(details).toHaveTextContent(/1 scanned without text/i)
    expect(details).toHaveTextContent(/1 password-protected/i)
    expect(details).toHaveTextContent(/1 unsupported format/i)
    expect(details).toHaveTextContent(/1 couldn’t be read/i)
    expect(screen.getByRole('list', { name: 'Document list' })).toBeVisible()
  })

  it('upgrades the single primary search box to content search and offers Filename only as a secondary choice', async () => {
    const h = createApiHarness({
      totalCount: 62,
      docSemModel: makeDocSemModel({ state: 'ready', downloadedBytes: 34_726_996 }),
      extractionProgress: makeExtractionProgress({
        status: 'completed',
        coverage: {
          totalDocuments: 62,
          notExtractedDocuments: 0,
          extractedDocuments: 62,
          noTextDocuments: 0,
          passwordProtectedDocuments: 0,
          unsupportedDocuments: 0,
          failedDocuments: 0,
          truncatedDocuments: 0,
          staleDocuments: 0
        }
      }),
      docSemProgress: makeDocSemProgress({
        status: 'completed',
        coverage: {
          totalExtractableTracks: 62,
          totalDocumentsWithText: 62,
          indexedTracks: 62,
          truncatedTracks: 0,
          emptyTextTracks: 0,
          failedTracks: 0,
          unindexedTracks: 0,
          staleTracks: 0,
          corruptChunks: 0,
          indexedDocuments: 62
        }
      })
    })
    h.api.searchDocumentsSemantic.mockResolvedValue({
      items: [
        {
          fileLocationId: 1,
          score: 0.92,
          winningChunkId: 10,
          winningChunkIndex: 0,
          textSourceKind: 'native',
          charOffsetStart: 0,
          charOffsetEnd: 32,
          truncated: false,
          normalizedCharCount: 32,
          indexedCharCount: 32,
          coverageRatio: 1,
          originalPath: 'D:\\docs\\apartment_lease.txt',
          fileName: 'apartment_lease.txt',
          extension: '.txt',
          winningSnippet: 'Monthly rent is $2,400 due on the 1st.'
        }
      ],
      totalMatched: 1,
      hasMore: false,
      eligibleChunkCount: 62,
      corruptChunkCount: 0,
      queryTokenCount: 2,
      queryTruncated: false,
      queryLatencyMs: 6.5,
      coverage: makeDocSemProgress().coverage
    })

    window.api = h.api as unknown as typeof window.api
    render(<DocumentsPanel />)

    await waitFor(() => {
      expect(screen.getByTestId('doc-semantic-search-input')).toBeVisible()
    })
    // Only one primary searchbox in toolbar
    expect(screen.getAllByRole('searchbox')).toHaveLength(1)
    expect(screen.getByTestId('doc-semantic-search-input')).toHaveAttribute(
      'placeholder',
      expect.stringContaining('my lease')
    )

    // Submit content search
    fireEvent.change(screen.getByTestId('doc-semantic-search-input'), {
      target: { value: 'my lease' }
    })
    fireEvent.submit(screen.getByTestId('doc-semantic-search-form'))
    await waitFor(() => {
      expect(h.api.searchDocumentsSemantic).toHaveBeenCalledWith(
        expect.objectContaining({ query: 'my lease' })
      )
      expect(screen.getByTestId('doc-semantic-result-1')).toBeVisible()
    })

    // Switch secondary choice to Filename only
    const filenameOnly = screen.getByTestId('documents-filename-only-toggle')
    fireEvent.click(filenameOnly)
    await waitFor(() => {
      expect(screen.getByRole('searchbox', { name: 'Filter documents by filename' })).toBeVisible()
    })
    expect(screen.getAllByRole('searchbox')).toHaveLength(1)
    expect(screen.queryByTestId('doc-semantic-search-results')).not.toBeInTheDocument()

    fireEvent.change(screen.getByRole('searchbox', { name: 'Filter documents by filename' }), {
      target: { value: 'scanned' }
    })
    await waitFor(() => {
      expect(h.api.getDocumentsPage).toHaveBeenLastCalledWith(
        expect.objectContaining({ filenameQuery: 'scanned' })
      )
    })

    // Uncheck Filename only -> returns to content search
    fireEvent.click(screen.getByTestId('documents-filename-only-toggle'))
    await waitFor(() => {
      expect(screen.getByTestId('doc-semantic-search-input')).toBeVisible()
    })
  })

  it('continues setup sequence across unmount and remount (tab switch)', async () => {
    const h = createApiHarness({ totalCount: 62 })
    h.api.startDocumentExtraction.mockImplementation(async () => {
      const running = makeExtractionProgress({
        jobId: 'ext-1',
        status: 'running',
        totalDocuments: 62,
        processedDocuments: 10
      })
      h.emitExtraction(running)
      return running
    })
    h.api.downloadDocSemanticModel.mockImplementation(async () => {
      const ready = makeDocSemModel({ state: 'ready', downloadedBytes: 34_726_996 })
      h.emitDocModel(ready)
      return ready
    })
    h.api.startDocumentSemanticIndexing.mockImplementation(async () => {
      const done = makeDocSemProgress({
        jobId: 'sem-1',
        status: 'completed',
        totalItems: 62,
        processedItems: 62,
        indexedItems: 62,
        coverage: {
          totalExtractableTracks: 62,
          totalDocumentsWithText: 62,
          indexedTracks: 62,
          truncatedTracks: 0,
          emptyTextTracks: 0,
          failedTracks: 0,
          unindexedTracks: 0,
          staleTracks: 0,
          corruptChunks: 0,
          indexedDocuments: 62
        }
      })
      h.emitSemProgress(done)
      return done
    })

    window.api = h.api as unknown as typeof window.api
    const { unmount } = render(<DocumentsPanel />)
    await waitFor(() => {
      expect(screen.getByTestId('documents-make-searchable-btn')).toBeVisible()
    })

    fireEvent.click(screen.getByTestId('documents-make-searchable-btn'))
    await waitFor(() => {
      expect(screen.getByTestId('documents-setup-status')).toHaveTextContent(
        'Reading text · 10 of 62 documents'
      )
    })

    // Unmount (simulate user switching to Photos tab)
    unmount()

    // Extraction finishes while away -> controller automatically triggers download and indexing
    await act(async () => {
      h.emitExtraction(
        makeExtractionProgress({
          jobId: 'ext-1',
          status: 'completed',
          totalDocuments: 62,
          processedDocuments: 62,
          extractedDocuments: 62,
          coverage: {
            totalDocuments: 62,
            notExtractedDocuments: 0,
            extractedDocuments: 62,
            noTextDocuments: 0,
            passwordProtectedDocuments: 0,
            unsupportedDocuments: 0,
            failedDocuments: 0,
            truncatedDocuments: 0,
            staleDocuments: 0
          }
        })
      )
      await new Promise((r) => setTimeout(r, 20))
    })

    expect(h.api.downloadDocSemanticModel).toHaveBeenCalledTimes(1)
    expect(h.api.startDocumentSemanticIndexing).toHaveBeenCalledTimes(1)

    // Remount DocumentsPanel -> shows finished compact state
    render(<DocumentsPanel />)
    await waitFor(() => {
      expect(screen.getByTestId('documents-setup-complete')).toHaveTextContent(
        '62 documents are searchable'
      )
    })
  })

  it('runs optional Read scanned pages (OCR download + OCR) before indexing when selected under Options', async () => {
    const callOrder: string[] = []
    const h = createApiHarness({
      totalCount: 62,
      ocrProgress: makeOcrProgress({
        coverage: {
          totalDocuments: 62,
          ocrNeededDocuments: 2,
          notProcessedDocuments: 62,
          extractedDocuments: 0,
          noTextDocuments: 0,
          passwordProtectedDocuments: 0,
          unsupportedDocuments: 0,
          failedDocuments: 0,
          truncatedDocuments: 0,
          staleDocuments: 0,
          selectedImageOcrCount: 0
        }
      }),
      extractionProgress: makeExtractionProgress({
        coverage: {
          totalDocuments: 62,
          notExtractedDocuments: 62,
          extractedDocuments: 0,
          noTextDocuments: 0,
          passwordProtectedDocuments: 0,
          unsupportedDocuments: 0,
          failedDocuments: 0,
          truncatedDocuments: 0,
          staleDocuments: 0
        }
      })
    })
    let resolveOcrDownload!: (s: OcrModelStatusDto) => void
    let resolveOcrJob!: (p: DocumentOcrProgressDto) => void

    h.api.startDocumentExtraction.mockImplementation(async () => {
      callOrder.push('extract')
      const done = makeExtractionProgress({
        jobId: 'ext-1',
        status: 'completed',
        totalDocuments: 62,
        processedDocuments: 62,
        extractedDocuments: 60,
        noTextDocuments: 2,
        coverage: {
          totalDocuments: 62,
          notExtractedDocuments: 0,
          extractedDocuments: 60,
          noTextDocuments: 2,
          passwordProtectedDocuments: 0,
          unsupportedDocuments: 0,
          failedDocuments: 0,
          truncatedDocuments: 0,
          staleDocuments: 0
        }
      })
      h.emitExtraction(done)
      return done
    })
    h.api.downloadDocSemanticModel.mockImplementation(async () => {
      callOrder.push('download_search')
      const ready = makeDocSemModel({ state: 'ready', downloadedBytes: 34_726_996 })
      h.emitDocModel(ready)
      return ready
    })
    h.api.downloadOcrModel.mockImplementation(
      () =>
        new Promise((resolve) => {
          callOrder.push('download_ocr')
          resolveOcrDownload = resolve
        })
    )
    h.api.startDocumentOcr.mockImplementation(
      () =>
        new Promise((resolve) => {
          callOrder.push('ocr')
          resolveOcrJob = resolve
        })
    )
    h.api.startDocumentSemanticIndexing.mockImplementation(async () => {
      callOrder.push('index')
      const done = makeDocSemProgress({
        jobId: 'sem-1',
        status: 'completed',
        totalItems: 62,
        processedItems: 62,
        indexedItems: 62,
        coverage: {
          totalExtractableTracks: 62,
          totalDocumentsWithText: 62,
          indexedTracks: 62,
          truncatedTracks: 0,
          emptyTextTracks: 0,
          failedTracks: 0,
          unindexedTracks: 0,
          staleTracks: 0,
          corruptChunks: 0,
          indexedDocuments: 62
        }
      })
      h.emitSemProgress(done)
      return done
    })

    window.api = h.api as unknown as typeof window.api
    render(<DocumentsPanel />)

    await waitFor(() => {
      expect(screen.getByTestId('documents-make-searchable-btn')).toBeVisible()
    })

    // Select Read scanned pages under Options
    fireEvent.click(screen.getByTestId('documents-option-read-scans'))
    expect(screen.getByTestId('documents-ocr-download-disclosure')).toHaveTextContent(
      'The total above includes about 4 MB for reading scanned pages.'
    )

    fireEvent.click(screen.getByTestId('documents-make-searchable-btn'))
    await waitFor(() => {
      expect(h.api.downloadOcrModel).toHaveBeenCalledTimes(1)
    })

    await act(async () => {
      h.emitOcrModel(
        makeOcrModel({
          state: 'installing',
          downloadedBytes: 2_000_000,
          requiredBytes: 4_113_088
        })
      )
    })
    await waitFor(() => {
      expect(screen.getByTestId('documents-setup-status')).toHaveTextContent(
        'Downloading scan-reading files · 2 of 4 MB'
      )
    })

    await act(async () => {
      const readyOcr = makeOcrModel({ state: 'ready', downloadedBytes: 4_113_088 })
      h.emitOcrModel(readyOcr)
      resolveOcrDownload(readyOcr)
    })

    await waitFor(() => {
      expect(h.api.startDocumentOcr).toHaveBeenCalledWith(
        expect.objectContaining({ scope: 'ocr_needed' })
      )
    })

    await act(async () => {
      h.emitOcrProgress(
        makeOcrProgress({
          jobId: 'ocr-1',
          status: 'running',
          totalItems: 2,
          processedItems: 1
        })
      )
    })
    await waitFor(() => {
      expect(screen.getByTestId('documents-setup-status')).toHaveTextContent(
        'Reading scanned pages · 1 of 2 documents'
      )
    })

    await act(async () => {
      const doneOcr = makeOcrProgress({
        jobId: 'ocr-1',
        status: 'completed',
        totalItems: 2,
        processedItems: 2,
        extractedItems: 2,
        coverage: {
          totalDocuments: 62,
          ocrNeededDocuments: 0,
          notProcessedDocuments: 60,
          extractedDocuments: 2,
          noTextDocuments: 0,
          passwordProtectedDocuments: 0,
          unsupportedDocuments: 0,
          failedDocuments: 0,
          truncatedDocuments: 0,
          staleDocuments: 0,
          selectedImageOcrCount: 0
        }
      })
      h.emitOcrProgress(doneOcr)
      resolveOcrJob(doneOcr)
    })

    await waitFor(() => {
      expect(screen.getByTestId('documents-setup-complete')).toHaveTextContent(
        '62 documents are searchable'
      )
    })
    expect(callOrder).toEqual(['extract', 'download_search', 'download_ocr', 'ocr', 'index'])
  })

  it('R4-HIGH-4. Stops setup even if getDocSemanticModelStatus returns ready while stopping, and lets users dismiss interrupted resumePending card', async () => {
    window.localStorage.setItem('personal-vault:pending-document-search-setup', 'text')
    const h = createApiHarness({
      totalCount: 5,
      extractionProgress: makeExtractionProgress({
        status: 'completed',
        coverage: {
          totalDocuments: 5,
          notExtractedDocuments: 0,
          extractedDocuments: 5,
          noTextDocuments: 0,
          passwordProtectedDocuments: 0,
          unsupportedDocuments: 0,
          failedDocuments: 0,
          truncatedDocuments: 0,
          staleDocuments: 0
        }
      }),
      docSemProgress: makeDocSemProgress({
        status: 'idle',
        totalItems: 5,
        processedItems: 0,
        indexedItems: 0
      })
    })
    let resolveModelStatus!: (val: ReturnType<typeof makeDocSemModel>) => void
    h.api.getDocSemanticModelStatus = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveModelStatus = resolve
        })
    )
    window.api = h.api as unknown as typeof window.api

    render(<DocumentsPanel />)

    // Interrupted card must offer a Dismiss button alongside Resume setup
    await screen.findByTestId('documents-setup-interrupted')
    expect(screen.getByTestId('documents-setup-dismiss-btn')).toBeInTheDocument()

    // Start/Resume setup, request Stop while awaiting modelStatus -> resolve with 'ready' -> indexing must NOT start
    fireEvent.click(screen.getByTestId('documents-setup-resume-btn'))
    await waitFor(() => {
      expect(h.api.getDocSemanticModelStatus).toHaveBeenCalled()
    })
    fireEvent.click(screen.getByTestId('documents-setup-stop-btn'))

    await act(async () => {
      resolveModelStatus(makeDocSemModel({ state: 'ready', downloadedBytes: 35_000_000 }))
      await Promise.resolve()
    })

    await waitFor(() => {
      expect(screen.getByTestId('documents-setup-interrupted')).toBeInTheDocument()
    })
    expect(h.api.startDocumentSemanticIndexing).not.toHaveBeenCalled()

    // Dismissing clears pendingSetupKey and hides the interrupted card
    fireEvent.click(screen.getByTestId('documents-setup-dismiss-btn'))
    await waitFor(() => {
      expect(screen.queryByTestId('documents-setup-interrupted')).not.toBeInTheDocument()
    })
    expect(window.localStorage.getItem('personal-vault:pending-document-search-setup')).toBeNull()
  })
})
