// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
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
      totalCount: 4,
      offset: 0,
      limit: 50,
      hasMore: false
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
        extractedDocuments: 4,
        noTextDocuments: 0,
        passwordProtectedDocuments: 0,
        unsupportedDocuments: 0,
        failedDocuments: 0,
        pendingDocuments: 0,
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
        corruptChunks: 0
      }
    })),
    getDocumentSemanticModelStatus: vi.fn(async () => ({
      state: 'ready',
      modelId: 'bge-small-en-v1.5',
      totalBytes: 33_000_000,
      downloadedBytes: 33_000_000,
      currentFile: null,
      errorMessage: null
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
      counts: {
        totalUnprepared: 0,
        scannedNoText: 0,
        passwordProtected: 0,
        unsupported: 0,
        failed: 0,
        emptyText: 0,
        truncatedTracks: 0
      }
    })),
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

describe('DocumentsPanel goal-oriented consumer UX', () => {
  it('shows a calm all-set message with zero completed progress bars or technical tools when all 4 docs are searchable', async () => {
    ;(window as unknown as { api: unknown }).api = buildDocsApi()
    render(<DocumentsPanel />)

    const completeCard = await screen.findByTestId('documents-setup-complete')
    expect(completeCard).toHaveTextContent("All 4 documents are searchable. You're all set.")
    expect(completeCard).toHaveTextContent(/New documents you add are prepared automatically/i)

    // No completed progress bars in normal browsing
    expect(document.querySelector('progress')).toBeNull()

    // Expand Organize by category disclosure — NO legacy technical tools or raw model IDs
    const toolsDetails = screen.getByTestId('documents-tools') as HTMLDetailsElement
    expect(toolsDetails.open).toBe(false)
    fireEvent.click(toolsDetails.querySelector('summary')!)
    const text = toolsDetails.textContent ?? ''
    expect(text).toMatch(/Group documents into helpful categories/i)
    expect(text).toMatch(/Settings → Advanced/i)
    expect(text).not.toMatch(/Extract All Text/i)
    expect(text).not.toMatch(/Run OCR/i)
    expect(text).not.toMatch(/Prepare documents for search/i)
    expect(text).not.toMatch(/Re-import Offline Model/i)
    expect(text).not.toMatch(/Re-import Model Folder/i)
    expect(text).not.toMatch(/bge-small-en-v1\.5/i)
    expect(text).not.toMatch(/tessdata_fast_eng/i)
    expect(text).not.toMatch(/Semantic index:/i)
  })
})
