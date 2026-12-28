// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { DocumentsPanel } from '../../src/renderer/src/components/DocumentsPanel'

function buildDocsApi(overrides: Record<string, unknown> = {}) {
  return {
    getDocumentsPage: vi.fn(async () => ({
      items: [
        {
          fileLocationId: 1,
          sourceId: 1,
          originalPath: 'D:\\docs\\warranty.pdf',
          fileName: 'warranty.pdf',
          extension: '.pdf',
          category: 'document',
          discoveryObservationId: 1,
          byteSize: 2048,
          filesystemBirthtimeMs: 1000,
          filesystemMtimeMs: 2000,
          firstDiscoveredAtMs: 1000,
          lastSeenAtMs: 2000,
          activeHash: 'a'.repeat(64),
          activeHashVerifiedAtMs: 2000,
          extractionStatus: 'extracted',
          hasExtractedText: true,
          ocrStatus: 'not_needed',
          classificationCategory: null,
          isClutter: false
        }
      ],
      totalCount: 1,
      offset: 0,
      limit: 50,
      hasMore: false
    })),
    getDocumentDetail: vi.fn(async () => ({
      item: {
        fileLocationId: 1,
        sourceId: 1,
        sourceRootPath: 'D:\\docs',
        originalPath: 'D:\\docs\\warranty.pdf',
        fileName: 'warranty.pdf',
        extension: '.pdf',
        byteSize: 2048,
        filesystemBirthtimeMs: 1000,
        filesystemMtimeMs: 2000,
        firstDiscoveredAtMs: 1000,
        lastSeenAtMs: 2000,
        discoveryObservationId: 1,
        activeHash: 'a'.repeat(64),
        activeHashVerifiedAtMs: 2000,
        extractionStatus: 'extracted',
        recipeVersion: 'v1',
        extractedAtMs: 2000,
        pageCount: 1,
        detectedEncoding: 'utf-8',
        statusDetail: null,
        classification: null
      }
    })),
    getDocumentPreview: vi.fn(async () => ({
      preview: {
        extractionStatus: 'extracted',
        extractedText: 'Warranty valid for 2 years.',
        extractedCharCount: 27,
        previewCharCount: 27,
        extractionTruncated: false,
        previewTruncated: false,
        truncationReason: null,
        statusDetail: null
      }
    })),
    getDocumentExtensionFacets: vi.fn(async () => ({
      items: [],
      totalCount: 0,
      offset: 0,
      limit: 100
    })),
    getDocumentExtractionProgress: vi.fn(async () => ({
      jobId: 'ext-1',
      status: 'completed',
      scopeKind: 'all',
      totalDocuments: 4,
      processedDocuments: 4,
      extractedDocuments: 4,
      noTextDocuments: 0,
      passwordProtectedDocuments: 0,
      unsupportedDocuments: 0,
      failedDocuments: 0,
      truncatedDocuments: 0,
      coverage: {
        totalDocuments: 4,
        notExtractedDocuments: 0,
        extractedDocuments: 4,
        noTextDocuments: 0,
        passwordProtectedDocuments: 0,
        unsupportedDocuments: 0,
        failedDocuments: 0,
        truncatedDocuments: 0,
        staleDocuments: 0
      }
    })),
    getOcrModelStatus: vi.fn(async () => ({
      state: 'ready',
      modelId: 'tessdata_fast_eng',
      language: 'eng',
      requiredBytes: 4_100_000,
      downloadedBytes: 4_100_000,
      currentArtifact: null,
      error: null,
      lastReplacementError: null
    })),
    getDocumentOcrProgress: vi.fn(async () => ({
      jobId: null,
      status: 'idle',
      coverageReady: true,
      coverageRefreshing: false,
      coverage: {
        ocrNeededDocuments: 0,
        extractedDocuments: 0,
        totalDocuments: 4
      }
    })),
    getDocSemanticModelStatus: vi.fn(async () => ({
      state: 'ready',
      modelId: 'bge-small-en-v1.5',
      totalBytes: 33_000_000,
      downloadedBytes: 33_000_000,
      currentFile: null,
      errorMessage: null
    })),
    getDocumentSemanticProgress: vi.fn(async () => ({
      jobId: 'sem-1',
      status: 'completed',
      scopeKind: 'unindexed_or_stale',
      totalItems: 4,
      processedItems: 4,
      indexedItems: 4,
      failedItems: 0,
      coverageReady: true,
      coverageRefreshing: false,
      coverage: {
        indexedDocuments: 4,
        indexedTracks: 4,
        unindexedTracks: 0,
        staleTracks: 0,
        truncatedTracks: 0,
        failedTracks: 0,
        emptyTextTracks: 0,
        corruptChunks: 0
      }
    })),
    getDocumentClassificationProgress: vi.fn(async () => ({
      jobId: null,
      status: 'idle',
      totalItems: 0,
      processedItems: 0,
      coverage: {
        classifiedDocuments: 0,
        otherDocuments: 0,
        unknownDocuments: 4,
        unclassifiedDocuments: 4,
        hiddenClutterCount: 0,
        overriddenDocuments: 0
      }
    })),
    getDocumentSearchExceptions: vi.fn(async () => ({
      items: [],
      totalCount: 0,
      truncated: false
    })),
    extractSelectedDocuments: vi.fn(async () => ({})),
    ocrDocument: vi.fn(async () => ({})),
    onDocumentExtractionProgress: vi.fn(() => () => {}),
    onOcrModelStatus: vi.fn(() => () => {}),
    onDocumentOcrProgress: vi.fn(() => () => {}),
    onDocSemanticModelStatus: vi.fn(() => () => {}),
    onDocSemanticIndexProgress: vi.fn(() => () => {}),
    onDocumentClassificationProgress: vi.fn(() => () => {}),
    ...overrides
  }
}

beforeEach(() => {
  window.localStorage.clear()
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('DocumentsPanel readiness & skipped-files UX (B7)', () => {
  it('prominently shows "Your documents are ready to search." and keeps optional reruns collapsed', async () => {
    window.api = buildDocsApi() as unknown as typeof window.api
    render(<DocumentsPanel />)

    const completeCard = await screen.findByTestId('documents-setup-complete')
    expect(completeCard).toHaveTextContent('Your documents are ready to search.')

    // Open document details and verify optional reruns disclosure starts collapsed
    fireEvent.click(await screen.findByRole('button', { name: /warranty\.pdf/i }))
    const reruns = (await screen.findByTestId('document-rerun-actions')) as HTMLDetailsElement
    expect(reruns.open).toBe(false)
    expect(reruns.querySelector('summary')).toHaveTextContent('More actions (optional reruns)')
  })

  it('shows clear status distinctions and expands Review skipped files with targeted retry actions', async () => {
    const extractSelectedDocuments = vi.fn(async () => ({
      jobId: 'ext-retry',
      status: 'completed',
      scopeKind: 'single',
      totalDocuments: 1,
      processedDocuments: 1,
      extractedDocuments: 1,
      noTextDocuments: 0,
      passwordProtectedDocuments: 0,
      unsupportedDocuments: 0,
      failedDocuments: 0,
      truncatedDocuments: 0,
      coverage: {
        totalDocuments: 6,
        notExtractedDocuments: 0,
        extractedDocuments: 4,
        noTextDocuments: 1,
        passwordProtectedDocuments: 1,
        unsupportedDocuments: 0,
        failedDocuments: 0,
        truncatedDocuments: 0,
        staleDocuments: 0
      }
    }))
    const getDocumentSearchExceptions = vi.fn(async () => ({
      items: [
        {
          fileLocationId: 2,
          fileName: 'bank_statement_locked.pdf',
          extension: '.pdf',
          reasonCode: 'password_protected',
          recoverable: false,
          plainReason: 'This file is password-protected.',
          guidance: 'Personal Vault cannot open encrypted files without a password.',
          technicalDetail: null
        },
        {
          fileLocationId: 3,
          fileName: 'damaged_invoice.pdf',
          extension: '.pdf',
          reasonCode: 'extraction_failed',
          recoverable: true,
          plainReason: 'Text could not be read from this file.',
          guidance: 'Try again to check if the file can be read.',
          technicalDetail: 'parse_error'
        },
        {
          fileLocationId: 4,
          fileName: 'scanned_receipt.pdf',
          extension: '.pdf',
          reasonCode: 'no_readable_text',
          recoverable: true,
          plainReason: 'This scanned document has no embedded text yet.',
          guidance: 'Run scan reading to make its words searchable.',
          technicalDetail: null
        }
      ],
      totalCount: 3,
      truncated: false
    }))

    window.api = buildDocsApi({
      getDocumentsPage: vi.fn(async () => ({
        items: [],
        totalCount: 6,
        offset: 0,
        limit: 50,
        hasMore: false
      })),
      getDocumentExtractionProgress: vi.fn(async () => ({
        jobId: 'ext-1',
        status: 'completed',
        scopeKind: 'all',
        totalDocuments: 6,
        processedDocuments: 6,
        extractedDocuments: 3,
        noTextDocuments: 1,
        passwordProtectedDocuments: 1,
        unsupportedDocuments: 0,
        failedDocuments: 1,
        truncatedDocuments: 0,
        coverage: {
          totalDocuments: 6,
          notExtractedDocuments: 0,
          extractedDocuments: 3,
          noTextDocuments: 1,
          passwordProtectedDocuments: 1,
          unsupportedDocuments: 0,
          failedDocuments: 1,
          truncatedDocuments: 0,
          staleDocuments: 0
        }
      })),
      getOcrModelStatus: vi.fn(async () => ({
        state: 'missing',
        modelId: 'tessdata_fast_eng',
        language: 'eng',
        requiredBytes: 4_100_000,
        downloadedBytes: 0,
        currentArtifact: null,
        error: null,
        lastReplacementError: null
      })),
      getDocumentOcrProgress: vi.fn(async () => ({
        jobId: null,
        status: 'idle',
        coverageReady: true,
        coverageRefreshing: false,
        coverage: {
          ocrNeededDocuments: 1,
          extractedDocuments: 0,
          totalDocuments: 6
        }
      })),
      getDocumentSemanticProgress: vi.fn(async () => ({
        jobId: 'sem-1',
        status: 'completed',
        scopeKind: 'unindexed_or_stale',
        totalItems: 3,
        processedItems: 3,
        indexedItems: 3,
        failedItems: 0,
        coverageReady: true,
        coverageRefreshing: false,
        coverage: {
          indexedDocuments: 3,
          indexedTracks: 3,
          unindexedTracks: 0,
          staleTracks: 0,
          truncatedTracks: 0,
          failedTracks: 0,
          emptyTextTracks: 0,
          corruptChunks: 0
        }
      })),
      getDocumentSearchExceptions,
      extractSelectedDocuments
    }) as unknown as typeof window.api

    render(<DocumentsPanel />)

    const breakdown = await screen.findByTestId('documents-status-breakdown')
    expect(breakdown).toHaveTextContent('Documents found: 6')
    expect(breakdown).toHaveTextContent('Text available: 3')
    expect(breakdown).toHaveTextContent('Scanned pages needing text reading: 1')
    expect(breakdown).toHaveTextContent('Ready to search: 3')
    expect(breakdown).toHaveTextContent('Files that could not be processed: 1')
    expect(breakdown).toHaveTextContent('Unsupported or password-protected files: 1')

    const reviewSkipped = screen.getByTestId('documents-review-skipped') as HTMLDetailsElement
    expect(reviewSkipped.open).toBe(false)
    fireEvent.click(reviewSkipped.querySelector('summary')!)
    reviewSkipped.open = true
    fireEvent(reviewSkipped, new Event('toggle'))

    await waitFor(() => {
      expect(getDocumentSearchExceptions).toHaveBeenCalled()
    })
    expect(await screen.findByTestId('documents-skipped-item-2')).toHaveTextContent(
      'bank_statement_locked.pdf'
    )
    expect(screen.queryByTestId('documents-skipped-retry-2')).toBeNull()

    const retryBtn = await screen.findByTestId('documents-skipped-retry-3')
    fireEvent.click(retryBtn)
    await waitFor(() => {
      expect(extractSelectedDocuments).toHaveBeenCalled()
    })
  })
})
