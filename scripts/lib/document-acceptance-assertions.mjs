/**
 * Contract-strict assertions for Personal Vault document acceptance checks.
 *
 * Matches the real IPC response shapes defined in:
 * - src/shared/validation/document-schemas.ts
 * - src/shared/validation/ipc-schemas.ts
 *
 * Designed to fail fast on malformed DTOs, missing wrappers (.preview, .state,
 * .result), empty unexpected results, wrong document identities, wrong text
 * source provenance, failed/incomplete processing, or misclassified failures.
 */

function assertCondition(condition, message) {
  if (!condition) {
    throw new Error(message)
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function includesExpected(haystack, needle, caseInsensitive) {
  if (caseInsensitive) {
    return haystack.toLowerCase().includes(needle.toLowerCase())
  }
  return haystack.includes(needle)
}

/**
 * Validates GetDocumentPreviewResponse ({ preview: DocumentPreviewPayload | null }).
 */
export function assertValidDocumentPreview(
  resp,
  { fileLocationId, expectedSubstrings = [], caseInsensitive = false }
) {
  assertCondition(
    isPlainObject(resp) && isPlainObject(resp.preview),
    `Expected GetDocumentPreviewResponse with non-null .preview object; got keys=${
      isPlainObject(resp) ? Object.keys(resp).join(',') : typeof resp
    }`
  )
  const preview = resp.preview
  assertCondition(
    preview.fileLocationId === fileLocationId,
    `Expected preview.fileLocationId=${fileLocationId}; got ${preview.fileLocationId}`
  )
  assertCondition(
    preview.extractionStatus === 'extracted',
    `Expected preview.extractionStatus='extracted' for fileLocationId=${fileLocationId}; got '${preview.extractionStatus}'`
  )
  assertCondition(
    preview.previewStatus === 'ready',
    `Expected preview.previewStatus='ready' for fileLocationId=${fileLocationId}; got '${preview.previewStatus}'`
  )
  assertCondition(
    typeof preview.extractedText === 'string' && preview.extractedText.trim().length > 0,
    `Expected non-empty preview.extractedText for fileLocationId=${fileLocationId}`
  )
  assertCondition(
    typeof preview.extractedCharCount === 'number' && preview.extractedCharCount > 0,
    `Expected preview.extractedCharCount > 0 for fileLocationId=${fileLocationId}; got ${preview.extractedCharCount}`
  )
  assertCondition(
    typeof preview.previewCharCount === 'number' && preview.previewCharCount > 0,
    `Expected preview.previewCharCount > 0 for fileLocationId=${fileLocationId}; got ${preview.previewCharCount}`
  )

  for (const token of expectedSubstrings) {
    assertCondition(
      includesExpected(preview.extractedText, token, caseInsensitive),
      `Expected preview.extractedText for fileLocationId=${fileLocationId} to contain "${token}"`
    )
  }
  return preview
}

/**
 * Validates GetDocumentOcrStateResponse ({ state }) and GetDocumentOcrPreviewResponse ({ preview }).
 */
export function assertValidDocumentOcr(
  stateResp,
  previewResp,
  {
    fileLocationId,
    expectedSubstrings = [],
    expectedMethods = ['ocr_pdf_tesseract', 'ocr_image_tesseract', 'ocr_hybrid_pdf'],
    caseInsensitive = false
  }
) {
  assertCondition(
    isPlainObject(stateResp) && isPlainObject(stateResp.state),
    `Expected GetDocumentOcrStateResponse with non-null .state object; got keys=${
      isPlainObject(stateResp) ? Object.keys(stateResp).join(',') : typeof stateResp
    }`
  )
  assertCondition(
    isPlainObject(previewResp) && isPlainObject(previewResp.preview),
    `Expected GetDocumentOcrPreviewResponse with non-null .preview object; got keys=${
      isPlainObject(previewResp) ? Object.keys(previewResp).join(',') : typeof previewResp
    }`
  )

  const state = stateResp.state
  const preview = previewResp.preview

  assertCondition(
    state.fileLocationId === fileLocationId,
    `Expected ocr state.fileLocationId=${fileLocationId}; got ${state.fileLocationId}`
  )
  assertCondition(
    state.ocrStatus === 'extracted',
    `Expected ocr state.ocrStatus='extracted' for fileLocationId=${fileLocationId}; got '${state.ocrStatus}'`
  )
  assertCondition(
    expectedMethods.includes(state.extractionMethod),
    `Expected ocr state.extractionMethod in [${expectedMethods.join(', ')}] for fileLocationId=${fileLocationId}; got '${state.extractionMethod}'`
  )
  assertCondition(
    preview.fileLocationId === fileLocationId,
    `Expected ocr preview.fileLocationId=${fileLocationId}; got ${preview.fileLocationId}`
  )
  assertCondition(
    preview.ocrStatus === 'extracted',
    `Expected ocr preview.ocrStatus='extracted' for fileLocationId=${fileLocationId}; got '${preview.ocrStatus}'`
  )
  assertCondition(
    preview.previewStatus === 'ready',
    `Expected ocr preview.previewStatus='ready' for fileLocationId=${fileLocationId}; got '${preview.previewStatus}'`
  )
  assertCondition(
    typeof preview.extractedText === 'string' && preview.extractedText.trim().length > 0,
    `Expected non-empty ocr preview.extractedText for fileLocationId=${fileLocationId}`
  )
  assertCondition(
    typeof preview.extractedCharCount === 'number' && preview.extractedCharCount > 0,
    `Expected ocr preview.extractedCharCount > 0 for fileLocationId=${fileLocationId}; got ${preview.extractedCharCount}`
  )

  for (const token of expectedSubstrings) {
    assertCondition(
      includesExpected(preview.extractedText, token, caseInsensitive),
      `Expected ocr preview.extractedText for fileLocationId=${fileLocationId} to contain "${token}"`
    )
  }

  return { state, preview }
}

/**
 * Validates that a damaged/corrupt document fails extraction honestly and appears
 * in getDocumentSearchExceptions() with plain-language reason & guidance.
 */
export function assertDamagedDocumentHandled(
  previewResp,
  exceptionsResp,
  {
    fileLocationId,
    fileName,
    allowedReasons = ['extraction_failed', 'no_readable_text', 'ocr_failed']
  }
) {
  assertCondition(
    isPlainObject(previewResp) && isPlainObject(previewResp.preview),
    `Expected GetDocumentPreviewResponse with non-null .preview for damaged document ${fileName}`
  )
  const preview = previewResp.preview
  assertCondition(
    preview.fileLocationId === fileLocationId,
    `Expected damaged preview.fileLocationId=${fileLocationId}; got ${preview.fileLocationId}`
  )
  assertCondition(
    preview.extractionStatus === 'corrupt_or_failed',
    `Expected damaged document ${fileName} extractionStatus='corrupt_or_failed'; got '${preview.extractionStatus}'`
  )
  assertCondition(
    preview.extractedText === null,
    `Expected damaged document ${fileName} preview.extractedText=null; got ${typeof preview.extractedText}`
  )
  assertCondition(
    isPlainObject(exceptionsResp) && Array.isArray(exceptionsResp.items),
    `Expected getDocumentSearchExceptions() response with .items array`
  )

  const match = exceptionsResp.items.find(
    (item) => item && item.fileLocationId === fileLocationId && item.fileName === fileName
  )
  assertCondition(
    Boolean(match),
    `Expected damaged document ${fileName} (fileLocationId=${fileLocationId}) in document search exceptions list`
  )
  assertCondition(
    allowedReasons.includes(match.reasonCode),
    `Expected exception reasonCode in [${allowedReasons.join(', ')}] for ${fileName}; got '${match.reasonCode}'`
  )
  assertCondition(
    typeof match.plainReason === 'string' && match.plainReason.trim().length > 0,
    `Expected non-empty exception plainReason for ${fileName}`
  )
  assertCondition(
    typeof match.guidance === 'string' && match.guidance.trim().length > 0,
    `Expected non-empty exception guidance for ${fileName}`
  )
  return match
}

/**
 * Validates DocumentSemanticProgressDto confirms indexing completed cleanly and
 * search coverage is ready with zero unindexed/stale/failed/corrupt items.
 */
export function assertDocumentSearchReadiness(
  semProgress,
  { minIndexedDocuments = 1, allowIdleOnRestart = false } = {}
) {
  assertCondition(
    isPlainObject(semProgress) && isPlainObject(semProgress.coverage),
    `Expected DocumentSemanticProgressDto with .coverage object`
  )
  const allowedStatuses = allowIdleOnRestart ? ['completed', 'idle'] : ['completed']
  assertCondition(
    allowedStatuses.includes(semProgress.status),
    `Expected document semantic progress status in [${allowedStatuses.join(', ')}]; got '${semProgress.status}'`
  )
  assertCondition(
    semProgress.failedItems === 0,
    `Expected failedItems=0; got ${semProgress.failedItems}`
  )
  assertCondition(
    semProgress.pendingItems === 0,
    `Expected pendingItems=0; got ${semProgress.pendingItems}`
  )
  assertCondition(
    semProgress.coverageReady === true,
    `Expected coverageReady=true; got ${semProgress.coverageReady}`
  )

  const cov = semProgress.coverage
  assertCondition(
    cov.unindexedTracks === 0,
    `Expected coverage.unindexedTracks=0; got ${cov.unindexedTracks}`
  )
  assertCondition(cov.staleTracks === 0, `Expected coverage.staleTracks=0; got ${cov.staleTracks}`)
  assertCondition(
    cov.failedTracks === 0,
    `Expected coverage.failedTracks=0; got ${cov.failedTracks}`
  )
  assertCondition(
    cov.corruptChunks === 0,
    `Expected coverage.corruptChunks=0; got ${cov.corruptChunks}`
  )
  assertCondition(
    typeof cov.indexedDocuments === 'number' && cov.indexedDocuments >= minIndexedDocuments,
    `Expected coverage.indexedDocuments >= ${minIndexedDocuments}; got ${cov.indexedDocuments}`
  )
  return semProgress
}

function assertSearchItemsMatch(
  items,
  {
    expectedFileLocationId,
    expectedFileName,
    expectedTextSourceKind,
    expectedSnippetSubstring,
    requireTopRank = false,
    caseInsensitive = false,
    contextLabel
  }
) {
  assertCondition(
    Array.isArray(items) && items.length > 0,
    `[${contextLabel}] Expected non-empty search results array; got ${
      Array.isArray(items) ? 'empty array' : typeof items
    }`
  )

  const candidates = requireTopRank ? [items[0]] : items
  const match = candidates.find((item) => {
    if (!isPlainObject(item)) return false
    if (item.fileLocationId !== expectedFileLocationId) return false
    if (item.fileName !== expectedFileName) return false
    if (expectedTextSourceKind && item.textSourceKind !== expectedTextSourceKind) return false
    return true
  })

  if (!match) {
    const summary = candidates
      .slice(0, 5)
      .map(
        (i) =>
          `${i?.fileName ?? '?'}(id=${i?.fileLocationId ?? '?'},src=${i?.textSourceKind ?? '?'})`
      )
      .join(', ')
    throw new Error(
      `[${contextLabel}] Expected document ${expectedFileName} (id=${expectedFileLocationId}${
        expectedTextSourceKind ? `, src=${expectedTextSourceKind}` : ''
      })${requireTopRank ? ' at rank 1' : ''}; got [${summary}]`
    )
  }

  assertCondition(
    typeof match.winningSnippet === 'string' && match.winningSnippet.trim().length > 0,
    `[${contextLabel}] Expected non-empty winningSnippet for ${expectedFileName}`
  )
  if (expectedSnippetSubstring) {
    assertCondition(
      includesExpected(match.winningSnippet, expectedSnippetSubstring, caseInsensitive),
      `[${contextLabel}] Expected winningSnippet for ${expectedFileName} to contain "${expectedSnippetSubstring}"`
    )
  }
  return match
}

/**
 * Validates UnifiedSearchDocumentsResponse:
 * { status: 'ready', modelId, result: DocSemanticSearchResponseDto, errorMessage: null }
 */
export function assertUnifiedDocumentSearchMatch(resp, options) {
  assertCondition(
    isPlainObject(resp),
    `Expected UnifiedSearchDocumentsResponse object; got ${typeof resp}`
  )
  assertCondition(
    resp.status === 'ready',
    `Expected unified search status='ready'; got '${resp.status}' (error=${resp.errorMessage})`
  )
  assertCondition(
    resp.errorMessage === null,
    `Expected unified search errorMessage=null; got '${resp.errorMessage}'`
  )
  assertCondition(
    isPlainObject(resp.result),
    `Expected unified search .result object; got ${typeof resp.result}`
  )
  assertCondition(
    resp.result.corruptChunkCount === 0,
    `Expected unified search result.corruptChunkCount=0; got ${resp.result.corruptChunkCount}`
  )
  const matched = assertSearchItemsMatch(resp.result.items, {
    ...options,
    contextLabel: 'UnifiedDocumentSearch'
  })
  assertCondition(
    typeof resp.result.totalMatched === 'number' && resp.result.totalMatched >= 1,
    `Expected unified search result.totalMatched >= 1; got ${resp.result.totalMatched}`
  )
  return matched
}

/**
 * Validates DocSemanticSearchResponseDto:
 * { items, totalMatched, corruptChunkCount, ... }
 */
export function assertSemanticDocumentSearchMatch(resp, options) {
  assertCondition(
    isPlainObject(resp) && Array.isArray(resp.items),
    `Expected DocSemanticSearchResponseDto with top-level .items array; got keys=${
      isPlainObject(resp) ? Object.keys(resp).join(',') : typeof resp
    }`
  )
  assertCondition(
    resp.corruptChunkCount === 0,
    `Expected semantic search corruptChunkCount=0; got ${resp.corruptChunkCount}`
  )
  const matched = assertSearchItemsMatch(resp.items, {
    ...options,
    contextLabel: 'SemanticDocumentSearch'
  })
  assertCondition(
    typeof resp.totalMatched === 'number' && resp.totalMatched >= 1,
    `Expected semantic search totalMatched >= 1; got ${resp.totalMatched}`
  )
  return matched
}
