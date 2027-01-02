import { describe, expect, it } from 'vitest'
import {
  assertDamagedDocumentHandled,
  assertDocumentSearchReadiness,
  assertSemanticDocumentSearchMatch,
  assertUnifiedDocumentSearchMatch,
  assertValidDocumentOcr,
  assertValidDocumentPreview
} from '../../scripts/lib/document-acceptance-assertions.mjs'

function makeValidPreview(overrides: Record<string, unknown> = {}) {
  return {
    preview: {
      fileLocationId: 10,
      extractionStatus: 'extracted',
      previewStatus: 'ready',
      extractedText: 'Dobby Annual Rabies Vaccination Certificate 2026 Harbor Animal Clinic',
      extractedCharCount: 69,
      previewCharCount: 69,
      previewTruncated: false,
      extractionTruncated: false,
      truncationReason: null,
      pageCount: 1,
      statusDetail: null,
      recipeVersion: 'doc-extract-v1',
      detectedEncoding: 'utf-8',
      extractedAtMs: 1700000000000,
      contentRevision: 'rev-1',
      ...overrides
    }
  }
}

function makeValidOcrState(overrides: Record<string, unknown> = {}) {
  return {
    state: {
      fileLocationId: 40,
      category: 'document',
      fileName: 'scanned_passport_receipt.pdf',
      extension: '.pdf',
      originalPath: 'D:\\tmp\\scanned_passport_receipt.pdf',
      byteSize: 12345,
      filesystemMtimeMs: 1700000000000,
      discoveryObservationId: 4,
      activeHash: 'a'.repeat(64),
      ocrStatus: 'extracted',
      previewStatus: 'ready',
      recipeVersion: 'ocr-v1',
      ocrModelId: 'tessdata_fast_eng',
      ocrModelManifestSha256: 'b'.repeat(64),
      ocrLanguage: 'eng',
      extractionMethod: 'ocr_pdf_tesseract',
      extractedCharCount: 54,
      pageCount: 1,
      ocrPageCount: 1,
      nativeOnlyPageCount: 0,
      skippedBlankPageCount: 0,
      meanConfidence: 92.4,
      truncated: false,
      truncationReason: null,
      statusDetail: null,
      extractedAtMs: 1700000000000,
      contentRevision: 'rev-4',
      contentSha256: 'c'.repeat(64),
      ...overrides
    }
  }
}

function makeValidOcrPreview(overrides: Record<string, unknown> = {}) {
  const base = makeValidOcrState().state
  return {
    preview: {
      ...base,
      extractedText: 'PASSPORT RENEWAL RECEIPT 7742 CONSULAR PROCESSING FEE PAID',
      previewCharCount: 58,
      previewTruncated: false,
      ...overrides
    }
  }
}

function makeValidCoverage(overrides: Record<string, unknown> = {}) {
  return {
    totalExtractableTracks: 4,
    totalDocumentsWithText: 4,
    indexedTracks: 4,
    truncatedTracks: 0,
    emptyTextTracks: 0,
    failedTracks: 0,
    unindexedTracks: 0,
    staleTracks: 0,
    corruptChunks: 0,
    indexedDocuments: 4,
    ...overrides
  }
}

function makeValidProgress(overrides: Record<string, unknown> = {}) {
  return {
    jobId: 'job-1',
    status: 'completed',
    scopeKind: 'all',
    docModelId: 'Xenova/bge-small-en-v1.5',
    docModelCommit: 'deadbeef',
    docModelManifestSha256: 'd'.repeat(64),
    chunkingRecipeVersion: 'chunk-v1',
    totalItems: 4,
    processedItems: 4,
    indexedItems: 4,
    truncatedItems: 0,
    emptyTextItems: 0,
    failedItems: 0,
    reusedItems: 0,
    skippedStaleItems: 0,
    pendingItems: 0,
    activeFileLocationId: null,
    activeTextSourceKind: null,
    startedAtMs: 1700000000000,
    updatedAtMs: 1700000001000,
    completedAtMs: 1700000001000,
    lastError: null,
    coverage: makeValidCoverage(),
    coverageReady: true,
    coverageRefreshing: false,
    ...overrides
  }
}

function makeSearchItem(overrides: Record<string, unknown> = {}) {
  return {
    fileLocationId: 10,
    score: 0.87,
    winningChunkId: 101,
    winningChunkIndex: 0,
    textSourceKind: 'native',
    charOffsetStart: 0,
    charOffsetEnd: 69,
    truncated: false,
    normalizedCharCount: 69,
    indexedCharCount: 69,
    coverageRatio: 1,
    originalPath: 'D:\\tmp\\veterinary_vaccination_record.pdf',
    fileName: 'veterinary_vaccination_record.pdf',
    extension: '.pdf',
    winningSnippet: 'Dobby Annual Rabies Vaccination Certificate 2026 Harbor Animal Clinic',
    byteSize: 2048,
    ...overrides
  }
}

describe('document acceptance contract assertions', () => {
  describe('assertValidDocumentPreview', () => {
    it('accepts a valid GetDocumentPreviewResponse with matching text', () => {
      const preview = assertValidDocumentPreview(makeValidPreview(), {
        fileLocationId: 10,
        expectedSubstrings: ['Rabies Vaccination', 'harbor animal clinic'],
        caseInsensitive: true
      })
      expect(preview.fileLocationId).toBe(10)
    })

    it('rejects old broken flat DTO shape missing .preview', () => {
      expect(() =>
        assertValidDocumentPreview(
          { hasText: true, previewText: 'Rabies Vaccination' },
          { fileLocationId: 10, expectedSubstrings: ['Rabies Vaccination'] }
        )
      ).toThrow(/preview/i)
    })

    it('rejects missing expected substring or wrong fileLocationId', () => {
      expect(() =>
        assertValidDocumentPreview(makeValidPreview(), {
          fileLocationId: 99,
          expectedSubstrings: ['Rabies']
        })
      ).toThrow(/fileLocationId/i)

      expect(() =>
        assertValidDocumentPreview(makeValidPreview(), {
          fileLocationId: 10,
          expectedSubstrings: ['NonexistentToken']
        })
      ).toThrow(/NonexistentToken/)
    })

    it('rejects non-extracted or empty preview responses', () => {
      expect(() =>
        assertValidDocumentPreview(
          makeValidPreview({ extractionStatus: 'corrupt_or_failed', extractedText: null }),
          { fileLocationId: 10, expectedSubstrings: [] }
        )
      ).toThrow(/extractionStatus/i)

      expect(() =>
        assertValidDocumentPreview(
          makeValidPreview({ extractedText: '   ', extractedCharCount: 0 }),
          {
            fileLocationId: 10,
            expectedSubstrings: []
          }
        )
      ).toThrow(/extractedText|extractedCharCount/i)
    })
  })

  describe('assertValidDocumentOcr', () => {
    it('accepts a valid OCR PDF state and preview', () => {
      const result = assertValidDocumentOcr(makeValidOcrState(), makeValidOcrPreview(), {
        fileLocationId: 40,
        expectedSubstrings: ['PASSPORT', '7742']
      })
      expect(result.preview.extractionMethod).toBe('ocr_pdf_tesseract')
    })

    it('rejects missing .state/.preview, wrong method, failed status, or missing text', () => {
      expect(() =>
        assertValidDocumentOcr({ ocrStatus: 'extracted' }, makeValidOcrPreview(), {
          fileLocationId: 40,
          expectedSubstrings: ['PASSPORT']
        })
      ).toThrow(/state/i)

      expect(() =>
        assertValidDocumentOcr(
          makeValidOcrState({ extractionMethod: 'native_pdf_passthrough' }),
          makeValidOcrPreview(),
          { fileLocationId: 40, expectedSubstrings: ['PASSPORT'] }
        )
      ).toThrow(/extractionMethod/i)

      expect(() =>
        assertValidDocumentOcr(
          makeValidOcrState({ ocrStatus: 'corrupt_or_failed' }),
          makeValidOcrPreview({ ocrStatus: 'corrupt_or_failed' }),
          { fileLocationId: 40, expectedSubstrings: ['PASSPORT'] }
        )
      ).toThrow(/ocrStatus/i)

      expect(() =>
        assertValidDocumentOcr(makeValidOcrState(), makeValidOcrPreview(), {
          fileLocationId: 40,
          expectedSubstrings: ['9999']
        })
      ).toThrow(/9999/)
    })
  })

  describe('assertDamagedDocumentHandled', () => {
    const validExceptions = {
      items: [
        {
          fileLocationId: 50,
          fileName: 'damaged_corrupt_statement.pdf',
          extension: '.pdf',
          reasonCode: 'extraction_failed',
          recoverable: false,
          plainReason: 'This PDF could not be read because its structure is damaged.',
          guidance: 'Try opening the file with another PDF reader or replacing it from a backup.',
          technicalDetail: 'Invalid PDF structure'
        }
      ],
      totalCount: 1,
      truncated: false
    }

    it('accepts damaged PDF marked corrupt_or_failed and listed in search exceptions', () => {
      const damagedPreview = makeValidPreview({
        fileLocationId: 50,
        extractionStatus: 'corrupt_or_failed',
        previewStatus: 'corrupt_or_failed',
        extractedText: null,
        extractedCharCount: 0,
        previewCharCount: 0
      })
      const entry = assertDamagedDocumentHandled(damagedPreview, validExceptions, {
        fileLocationId: 50,
        fileName: 'damaged_corrupt_statement.pdf'
      })
      expect(entry.reasonCode).toBe('extraction_failed')
    })

    it('rejects damaged document marked extracted or missing from exceptions', () => {
      expect(() =>
        assertDamagedDocumentHandled(
          makeValidPreview({ fileLocationId: 50, extractionStatus: 'extracted' }),
          validExceptions,
          { fileLocationId: 50, fileName: 'damaged_corrupt_statement.pdf' }
        )
      ).toThrow(/corrupt_or_failed/i)

      expect(() =>
        assertDamagedDocumentHandled(
          makeValidPreview({
            fileLocationId: 50,
            extractionStatus: 'corrupt_or_failed',
            previewStatus: 'corrupt_or_failed',
            extractedText: null,
            extractedCharCount: 0,
            previewCharCount: 0
          }),
          { items: [], totalCount: 0, truncated: false },
          { fileLocationId: 50, fileName: 'damaged_corrupt_statement.pdf' }
        )
      ).toThrow(/exception/i)
    })
  })

  describe('assertDocumentSearchReadiness', () => {
    it('accepts completed indexing progress with clean coverage', () => {
      const prog = assertDocumentSearchReadiness(makeValidProgress(), { minIndexedDocuments: 4 })
      expect(prog.coverage.indexedDocuments).toBe(4)
    })

    it('allows idle status on restart when allowIdleOnRestart is true', () => {
      const prog = assertDocumentSearchReadiness(makeValidProgress({ status: 'idle' }), {
        minIndexedDocuments: 4,
        allowIdleOnRestart: true
      })
      expect(prog.status).toBe('idle')
    })

    it('rejects failed, pending, unindexed, corrupt, or insufficient coverage', () => {
      expect(() =>
        assertDocumentSearchReadiness(makeValidProgress({ status: 'failed' }), {
          minIndexedDocuments: 4
        })
      ).toThrow(/status/i)

      expect(() =>
        assertDocumentSearchReadiness(makeValidProgress({ failedItems: 1 }), {
          minIndexedDocuments: 4
        })
      ).toThrow(/failedItems/i)

      expect(() =>
        assertDocumentSearchReadiness(makeValidProgress({ pendingItems: 1 }), {
          minIndexedDocuments: 4
        })
      ).toThrow(/pendingItems/i)

      expect(() =>
        assertDocumentSearchReadiness(
          makeValidProgress({ coverage: makeValidCoverage({ unindexedTracks: 1 }) }),
          { minIndexedDocuments: 4 }
        )
      ).toThrow(/unindexedTracks/i)

      expect(() =>
        assertDocumentSearchReadiness(
          makeValidProgress({ coverage: makeValidCoverage({ corruptChunks: 1 }) }),
          { minIndexedDocuments: 4 }
        )
      ).toThrow(/corruptChunks/i)

      expect(() =>
        assertDocumentSearchReadiness(
          makeValidProgress({ coverage: makeValidCoverage({ indexedDocuments: 2 }) }),
          { minIndexedDocuments: 4 }
        )
      ).toThrow(/indexedDocuments/i)
    })
  })

  describe('assertUnifiedDocumentSearchMatch', () => {
    const validUnified = {
      status: 'ready',
      modelId: 'Xenova/bge-small-en-v1.5',
      result: {
        items: [makeSearchItem()],
        totalMatched: 1,
        hasMore: false,
        eligibleChunkCount: 4,
        corruptChunkCount: 0,
        queryTokenCount: 3,
        queryTruncated: false,
        queryLatencyMs: 12,
        coverage: makeValidCoverage()
      },
      errorMessage: null
    }

    it('accepts a valid UnifiedSearchDocumentsResponse matching expected identity and source', () => {
      const match = assertUnifiedDocumentSearchMatch(validUnified, {
        expectedFileLocationId: 10,
        expectedFileName: 'veterinary_vaccination_record.pdf',
        expectedTextSourceKind: 'native',
        expectedSnippetSubstring: 'Rabies',
        requireTopRank: true
      })
      expect(match.fileLocationId).toBe(10)
    })

    it('rejects old top-level { items } shape missing status and result', () => {
      expect(() =>
        assertUnifiedDocumentSearchMatch(
          { items: [makeSearchItem()], totalMatched: 1 },
          {
            expectedFileLocationId: 10,
            expectedFileName: 'veterinary_vaccination_record.pdf'
          }
        )
      ).toThrow(/status|result/i)
    })

    it('rejects unprovisioned/failed status, empty items, wrong identity, and wrong textSourceKind', () => {
      expect(() =>
        assertUnifiedDocumentSearchMatch(
          { ...validUnified, status: 'unprovisioned', result: null },
          {
            expectedFileLocationId: 10,
            expectedFileName: 'veterinary_vaccination_record.pdf'
          }
        )
      ).toThrow(/status/i)

      expect(() =>
        assertUnifiedDocumentSearchMatch(
          { ...validUnified, result: { ...validUnified.result, items: [], totalMatched: 0 } },
          {
            expectedFileLocationId: 10,
            expectedFileName: 'veterinary_vaccination_record.pdf'
          }
        )
      ).toThrow(/empty/i)

      expect(() =>
        assertUnifiedDocumentSearchMatch(validUnified, {
          expectedFileLocationId: 999,
          expectedFileName: 'veterinary_vaccination_record.pdf'
        })
      ).toThrow(/Expected document/i)

      expect(() =>
        assertUnifiedDocumentSearchMatch(validUnified, {
          expectedFileLocationId: 10,
          expectedFileName: 'veterinary_vaccination_record.pdf',
          expectedTextSourceKind: 'ocr'
        })
      ).toThrow(/textSourceKind|Expected document/i)
    })
  })

  describe('assertSemanticDocumentSearchMatch', () => {
    const validSemantic = {
      items: [
        makeSearchItem({
          fileLocationId: 40,
          fileName: 'scanned_passport_receipt.pdf',
          textSourceKind: 'ocr',
          winningSnippet: 'PASSPORT RENEWAL RECEIPT 7742'
        })
      ],
      totalMatched: 1,
      hasMore: false,
      eligibleChunkCount: 4,
      corruptChunkCount: 0,
      queryTokenCount: 4,
      queryTruncated: false,
      queryLatencyMs: 9,
      coverage: makeValidCoverage()
    }

    it('accepts valid DocSemanticSearchResponseDto', () => {
      const match = assertSemanticDocumentSearchMatch(validSemantic, {
        expectedFileLocationId: 40,
        expectedFileName: 'scanned_passport_receipt.pdf',
        expectedTextSourceKind: 'ocr',
        requireTopRank: true
      })
      expect(match.textSourceKind).toBe('ocr')
    })

    it('rejects missing items, corrupt chunks, and wrong identity', () => {
      expect(() =>
        assertSemanticDocumentSearchMatch(
          { result: validSemantic },
          { expectedFileLocationId: 40, expectedFileName: 'scanned_passport_receipt.pdf' }
        )
      ).toThrow(/items/i)

      expect(() =>
        assertSemanticDocumentSearchMatch(
          { ...validSemantic, corruptChunkCount: 1 },
          { expectedFileLocationId: 40, expectedFileName: 'scanned_passport_receipt.pdf' }
        )
      ).toThrow(/corruptChunkCount/i)

      expect(() =>
        assertSemanticDocumentSearchMatch(validSemantic, {
          expectedFileLocationId: 10,
          expectedFileName: 'other.pdf'
        })
      ).toThrow(/Expected document/i)
    })
  })
})
