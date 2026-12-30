import { useCallback, useEffect, useRef, useState } from 'react'
import { ExternalLink, FileText, FolderPlus, LayoutGrid, List, Search, X } from 'lucide-react'
import { CopyTextButton } from './CopyTextButton'
import { DocVisualSearchSection } from './DocVisualSearchSection'
import { DocumentThumbnail, getDocumentFileType } from './DocumentThumbnail'
import { ScanJobsPanel, type ScanJobsPanelProps } from './ScanJobsPanel'
import type {
  DocumentClutterFilter,
  DocumentClutterOverride,
  DocumentEffectiveClassificationSummary,
  DocumentExtractionStatus,
  DocumentOcrStatusDto,
  DocumentOriginFilter,
  DocumentOriginLabel,
  DocumentPurposeFilter,
  DocumentPurposeLabel,
  DocumentSearchExceptionItemDto
} from '../../../shared/validation/document-schemas'
import {
  DOC_SEMANTIC_MODEL_TOTAL_BYTES,
  OCR_MODEL_TOTAL_BYTES
} from '../../../shared/constants/document-model-manifests'
import { formatApproxMb, formatDownloadProgress } from '../hooks/document-search-setup'
import { useDocuments } from '../hooks/useDocuments'
import { useFocusTrap } from '../hooks/useFocusTrap'
import { useMediaQuery } from '../hooks/useMediaQuery'
import { classifyFeatureError } from '../utils/feature-status'

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function formatTimestampOrUnknown(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return 'Unknown'
  return new Date(ms).toLocaleString()
}

export function formatExtractionStatusLabel(status: DocumentExtractionStatus): string {
  switch (status) {
    case 'not_extracted':
      return 'Not extracted'
    case 'processing':
      return 'Processing'
    case 'extracted':
      return 'Extracted'
    case 'no_text_ocr_required':
      return 'No embedded text (scanned)'
    case 'password_protected':
      return 'Password protected'
    case 'unsupported':
      return 'Unsupported'
    case 'corrupt_or_failed':
      return 'Corrupt or failed'
    case 'stale':
      return 'Stale'
    case 'truncated':
      return 'Truncated'
  }
}

export function formatOcrStatusLabel(status: DocumentOcrStatusDto): string {
  switch (status) {
    case 'not_processed':
      return 'Not processed'
    case 'processing':
      return 'Processing'
    case 'extracted':
      return 'Scanned text read'
    case 'ocr_no_text':
      return 'No text recognized'
    case 'truncated':
      return 'Truncated'
    case 'password_protected':
      return 'Password protected'
    case 'unsupported':
      return 'Unsupported'
    case 'corrupt_or_failed':
      return 'Failed'
    case 'stale':
      return 'Stale'
  }
}

const PURPOSE_LABELS: readonly { value: DocumentPurposeLabel; label: string }[] = [
  { value: 'legal', label: 'Legal' },
  { value: 'lists', label: 'Lists' },
  { value: 'instructions', label: 'Instructions' },
  { value: 'receipts', label: 'Receipts' },
  { value: 'recipes', label: 'Recipes' }
]

const ORIGIN_LABELS: readonly { value: DocumentOriginLabel; label: string }[] = [
  { value: 'personal', label: 'Personal' },
  { value: 'software_project', label: 'Software project' },
  { value: 'application_system', label: 'Application / System' }
]

function formatPurposeSummary(cls: DocumentEffectiveClassificationSummary | undefined): string {
  if (!cls) return 'Uncategorized'
  if (cls.effectivePurposeLabels.length > 0) {
    return cls.effectivePurposeLabels
      .map((l) => PURPOSE_LABELS.find((p) => p.value === l)?.label ?? l)
      .join(', ')
  }
  if (cls.effectivePurposeStatus === 'other') return 'Other / No structured match'
  return 'Unclassified / Needs text reading'
}

function formatOriginSummary(cls: DocumentEffectiveClassificationSummary | undefined): string {
  if (!cls || cls.effectiveOriginLabels.length === 0) return 'Unknown'
  return cls.effectiveOriginLabels
    .map((l) => ORIGIN_LABELS.find((o) => o.value === l)?.label ?? l)
    .join(', ')
}

export function DocumentsPanel({ scanJobs }: { readonly scanJobs?: ScanJobsPanelProps }) {
  const docs = useDocuments()
  const { reload } = docs
  const completedScanId = scanJobs?.job?.status === 'completed' ? scanJobs.job.jobId : null
  const lastScanId = useRef(completedScanId)
  useEffect(() => {
    if (completedScanId === null || completedScanId === lastScanId.current) return
    lastScanId.current = completedScanId
    reload()
  }, [completedScanId, reload])
  const isNarrowViewport = useMediaQuery('(max-width: 900px)')
  const detailDrawerRef = useRef<HTMLElement>(null)
  const lastRowButtonRef = useRef<HTMLButtonElement | null>(null)
  const [openingDocument, setOpeningDocument] = useState(false)
  const [openDocumentError, setOpenDocumentError] = useState<{
    fileLocationId: number
    message: string
  } | null>(null)
  const [openDocumentNotice, setOpenDocumentNotice] = useState<{
    fileLocationId: number
    message: string
  } | null>(null)

  const openDocument = async (fileLocationId: number) => {
    setOpeningDocument(true)
    setOpenDocumentError(null)
    setOpenDocumentNotice(null)
    try {
      const result = await window.api.openDocument({ fileLocationId })
      if (result.error) {
        setOpenDocumentError({ fileLocationId, message: result.error })
      } else if (result.notice) {
        setOpenDocumentNotice({ fileLocationId, message: result.notice })
      }
    } catch {
      setOpenDocumentError({
        fileLocationId,
        message: 'Personal Vault couldn’t open this document.'
      })
    } finally {
      setOpeningDocument(false)
    }
  }

  const closeDetail = useCallback(() => {
    setOpenDocumentError(null)
    setOpenDocumentNotice(null)
    void docs.selectDocument(null)
  }, [docs])

  const isDetailOpen = docs.selectedFileLocationId !== null
  const opensInDraw =
    docs.detail?.extension.toLowerCase() === '.pdf' && navigator.userAgent.includes('Windows')

  useFocusTrap({
    isOpen: isDetailOpen,
    isModal: isNarrowViewport,
    isActive: isDetailOpen,
    containerRef: detailDrawerRef,
    onClose: closeDetail,
    restoreFocusTo: () => lastRowButtonRef.current
  })

  const hasActiveFilter =
    docs.filenameQuery.trim().length > 0 ||
    docs.extensionFilter !== null ||
    docs.purposeFilter !== null ||
    docs.originFilter !== null ||
    docs.clutterFilter !== 'show_all'
  const currentPage = Math.floor(docs.offset / docs.limit) + 1
  const totalPages = Math.max(1, Math.ceil(docs.totalCount / docs.limit))

  const clsProgress = docs.classificationProgress
  const isClsRunning = clsProgress?.status === 'running'
  const isClsPausedOrInterrupted =
    clsProgress?.status === 'paused' || clsProgress?.status === 'interrupted'

  const [editingOverrideDocId, setEditingOverrideDocId] = useState<number | null>(null)
  const [editPurposeLabels, setEditPurposeLabels] = useState<DocumentPurposeLabel[]>([])
  const [editOriginLabels, setEditOriginLabels] = useState<DocumentOriginLabel[]>([])
  const [editClutterOverride, setEditClutterOverride] = useState<DocumentClutterOverride>('inherit')

  const openOverrideEditor = (cls: DocumentEffectiveClassificationSummary, docId: number) => {
    setEditingOverrideDocId(docId)
    setEditPurposeLabels([...cls.effectivePurposeLabels])
    setEditOriginLabels([...cls.effectiveOriginLabels])
    setEditClutterOverride(cls.clutterOverride)
  }

  const progress = docs.extractionProgress
  const isJobRunning = progress?.status === 'running'
  const isJobPausedOrInterrupted =
    progress?.status === 'paused' || progress?.status === 'interrupted'

  const ocrModel = docs.ocrModelStatus
  const isOcrModelReady = ocrModel?.state === 'ready'
  const isOcrModelInstalling = ocrModel?.state === 'installing'
  const ocrProgress = docs.ocrProgress
  const isOcrRunning = ocrProgress?.status === 'running'
  const isOcrPausedOrInterrupted =
    ocrProgress?.status === 'paused' || ocrProgress?.status === 'interrupted'

  const docSemModel = docs.docSemanticModelStatus
  const isDocSemModelReady = docSemModel?.state === 'ready'
  const isDocSemModelBusy =
    docSemModel?.state === 'downloading' ||
    docSemModel?.state === 'importing' ||
    docSemModel?.state === 'verifying'
  const docSemProgress = docs.docSemanticProgress
  const isDocSemRunning = docSemProgress?.status === 'running'
  const isDocSemPausedOrInterrupted =
    docSemProgress?.status === 'paused' || docSemProgress?.status === 'interrupted'
  const docSemCoverage = docSemProgress?.coverage
  const [docSearchDraft, setDocSearchDraft] = useState('')
  const [searchModeChoice, setSearchModeChoice] = useState<'auto' | 'content' | 'filename'>('auto')
  const [showScanPanel, setShowScanPanel] = useState(false)
  const [documentView, setDocumentView] = useState<'gallery' | 'list'>('gallery')
  const [skippedFiles, setSkippedFiles] = useState<readonly DocumentSearchExceptionItemDto[]>([])
  const [skippedTotalCount, setSkippedTotalCount] = useState(0)
  const [skippedLoading, setSkippedLoading] = useState(false)
  const [skippedError, setSkippedError] = useState<string | null>(null)

  const loadSkippedFiles = useCallback(async () => {
    if (typeof window.api?.getDocumentSearchExceptions !== 'function') return
    setSkippedLoading(true)
    setSkippedError(null)
    try {
      const res = await window.api.getDocumentSearchExceptions({ limit: 100, offset: 0 })
      setSkippedFiles(res.items ?? [])
      setSkippedTotalCount(res.totalCount ?? res.items?.length ?? 0)
    } catch {
      setSkippedError('Could not load the list of skipped files. Please try again.')
    } finally {
      setSkippedLoading(false)
    }
  }, [])
  const canBrowse = docs.totalCount > 0 || docs.items.length > 0 || hasActiveFilter
  const isEmpty = !canBrowse && !docs.isLoading && !docs.error
  const documentScanJob =
    scanJobs?.selectedRoots.length || (completedScanId !== null && !scanJobs?.job?.errorCount)
      ? null
      : (scanJobs?.job ?? null)

  const libraryCount = Math.max(docs.libraryDocumentCount, docs.totalCount)
  const searchModelBytes =
    docSemModel?.totalBytes && docSemModel.totalBytes > 0
      ? docSemModel.totalBytes
      : DOC_SEMANTIC_MODEL_TOTAL_BYTES
  const ocrModelBytes =
    ocrModel?.requiredBytes && ocrModel.requiredBytes > 0
      ? ocrModel.requiredBytes
      : OCR_MODEL_TOTAL_BYTES
  const setupDownloadBytes =
    (isDocSemModelReady ? 0 : searchModelBytes) +
    (docs.setupState.includeScannedPages && !isOcrModelReady ? ocrModelBytes : 0)

  const isContentSearchAvailable = isDocSemModelReady && (docSemCoverage?.indexedDocuments ?? 0) > 0
  const effectiveSearchMode: 'content' | 'filename' = !isContentSearchAvailable
    ? 'filename'
    : searchModeChoice === 'filename'
      ? 'filename'
      : searchModeChoice === 'content'
        ? 'content'
        : docs.filenameQuery.trim().length > 0
          ? 'filename'
          : 'content'
  const showContentSearchResults =
    effectiveSearchMode === 'content' &&
    (docs.docSearchResults !== null || docs.docSearchError !== null || docs.docSearchCancelled)

  const setup = docs.setupState
  const isBackendRunning =
    isJobRunning || isDocSemModelBusy || isOcrModelInstalling || isOcrRunning || isDocSemRunning
  const isSetupWorking = setup.isRunning || isBackendRunning
  const isSetupPausedOrInterrupted =
    !isSetupWorking &&
    (setup.resumePending ||
      isJobPausedOrInterrupted ||
      isOcrPausedOrInterrupted ||
      isDocSemPausedOrInterrupted)

  const rawBackendError =
    setup.failure?.detail ??
    docs.extractionActionError ??
    docs.docSemanticModelActionError ??
    docs.docSemanticIndexError ??
    docs.ocrModelActionError ??
    docs.ocrActionError ??
    (progress?.status === 'failed' ? (progress.lastError ?? 'Text extraction failed.') : null) ??
    (ocrProgress?.status === 'failed'
      ? (ocrProgress.lastError ?? 'Reading scanned pages failed.')
      : null) ??
    (docSemProgress?.status === 'failed'
      ? (docSemProgress.lastError ?? 'Search indexing failed.')
      : null) ??
    (docSemModel?.state === 'error' || docSemModel?.state === 'corrupt'
      ? (docSemModel.errorMessage ?? 'Search files failed verification.')
      : null) ??
    (ocrModel?.state === 'error' ? (ocrModel.error ?? 'Scan-reading files failed.') : null)
  const hasSetupFailure = !isSetupWorking && rawBackendError !== null

  const extCov = progress?.coverage
  const ocrCov = ocrProgress?.coverage
  const indexedDocs = docSemCoverage?.indexedDocuments ?? 0
  const remainingUnextracted = (extCov?.notExtractedDocuments ?? 0) + (extCov?.staleDocuments ?? 0)
  const remainingOcrNeeded =
    isOcrModelReady && ocrProgress?.coverageReady ? (ocrCov?.ocrNeededDocuments ?? 0) : 0
  const remainingUnindexed =
    (docSemCoverage?.unindexedTracks ?? 0) + (docSemCoverage?.staleTracks ?? 0)
  const hasRemainingWork =
    remainingUnextracted > 0 || remainingOcrNeeded > 0 || remainingUnindexed > 0
  const isSetupComplete =
    !isSetupWorking &&
    !hasSetupFailure &&
    !isSetupPausedOrInterrupted &&
    !hasRemainingWork &&
    isDocSemModelReady &&
    (indexedDocs > 0 || setup.completedRun || docSemProgress?.status === 'completed')

  const unpreparedCount = Math.max(0, libraryCount - indexedDocs)
  const ocrPendingCount = ocrProgress?.coverageReady ? (ocrCov?.ocrNeededDocuments ?? 0) : 0
  const scannedNoTextCount = Math.max(
    0,
    Math.max(
      ocrPendingCount,
      (extCov?.noTextDocuments ?? 0) -
        (ocrProgress?.coverageReady ? (ocrCov?.extractedDocuments ?? 0) : 0)
    )
  )
  const passwordProtectedCount = extCov?.passwordProtectedDocuments ?? 0
  const unsupportedCount = extCov?.unsupportedDocuments ?? 0
  const failedCount = (extCov?.failedDocuments ?? 0) + (docSemCoverage?.failedTracks ?? 0)
  const emptyTextCount = docSemCoverage?.emptyTextTracks ?? 0
  const truncatedTrackCount = docSemCoverage?.truncatedTracks ?? 0

  let activeLabel = ''
  let activeValue = 0
  let activeMax = Math.max(1, libraryCount)
  let activeIsDownload = false

  if (setup.activeStep === 'extracting' || isJobRunning) {
    const total = progress?.totalDocuments || libraryCount
    const done = progress?.processedDocuments ?? 0
    activeLabel = `Reading text · ${done} of ${total} ${total === 1 ? 'document' : 'documents'}`
    activeValue = done
    activeMax = Math.max(1, total)
  } else if (setup.activeStep === 'downloading_search' || isDocSemModelBusy) {
    activeIsDownload = true
    if (docSemModel?.state === 'verifying') {
      activeLabel = 'Checking search files…'
      activeValue = searchModelBytes
      activeMax = Math.max(1, searchModelBytes)
    } else {
      const doneBytes = docSemModel?.downloadedBytes ?? 0
      activeLabel = `Downloading search files · ${formatDownloadProgress(doneBytes, searchModelBytes)}`
      activeValue = doneBytes
      activeMax = Math.max(1, searchModelBytes)
    }
  } else if (setup.activeStep === 'downloading_ocr' || isOcrModelInstalling) {
    activeIsDownload = true
    const doneBytes = ocrModel?.downloadedBytes ?? 0
    activeLabel = `Downloading scan-reading files · ${formatDownloadProgress(doneBytes, ocrModelBytes)}`
    activeValue = doneBytes
    activeMax = Math.max(1, ocrModelBytes)
  } else if (setup.activeStep === 'reading_scans' || isOcrRunning) {
    const total = ocrProgress?.totalItems || ocrCov?.ocrNeededDocuments || libraryCount
    const done = ocrProgress?.processedItems ?? 0
    activeLabel = `Reading scanned pages · ${done} of ${total} ${total === 1 ? 'document' : 'documents'}`
    activeValue = done
    activeMax = Math.max(1, total)
  } else if (setup.activeStep === 'indexing' || isDocSemRunning) {
    const total = docSemProgress?.totalItems || libraryCount
    const done = docSemProgress?.processedItems ?? 0
    activeLabel = `Preparing search · ${done} of ${total} text sources`
    activeValue = done
    activeMax = Math.max(1, total)
  } else if (setup.isRunning) {
    activeLabel = 'Preparing documents for search…'
  }

  let interruptedSummary = 'Search setup paused. Your progress is saved.'
  if (isJobPausedOrInterrupted && progress) {
    interruptedSummary = `Reading text stopped at ${progress.processedDocuments} of ${progress.totalDocuments} documents. Your progress is saved.`
  } else if (isOcrPausedOrInterrupted && ocrProgress) {
    interruptedSummary = `Reading scanned pages stopped at ${ocrProgress.processedItems} of ${ocrProgress.totalItems} documents. Your progress is saved.`
  } else if (isDocSemPausedOrInterrupted && docSemProgress) {
    interruptedSummary = `Search preparation stopped at ${docSemProgress.processedItems} of ${docSemProgress.totalItems} text sources. Your progress is saved.`
  }

  return (
    <section className="documents-panel" aria-labelledby="documents-heading">
      <div className="documents-header-row">
        <div>
          <h2 id="documents-heading" className="documents-title">
            Documents
          </h2>
          {canBrowse && (
            <p className="documents-subtitle" data-testid="documents-total-count">
              {docs.totalCount} {docs.totalCount === 1 ? 'document' : 'documents'}
              {hasActiveFilter ? ' found' : ''}
            </p>
          )}
        </div>
        {canBrowse && scanJobs && (
          <button
            type="button"
            className="btn btn-secondary"
            aria-expanded={showScanPanel}
            onClick={() => setShowScanPanel(!showScanPanel)}
          >
            <FolderPlus size={16} aria-hidden="true" />
            {showScanPanel ? 'Hide add documents' : 'Add documents'}
          </button>
        )}
      </div>

      {scanJobs && (showScanPanel || isEmpty || documentScanJob?.status === 'running') && (
        <section className="backup-restore-step" aria-labelledby="documents-add-heading">
          <div className="backup-restore-step-header">
            <h3 id="documents-add-heading">Add documents</h3>
          </div>
          <p className="documents-subtitle">
            Choose folders on this computer. You can make their text searchable after Personal Vault
            finds the documents, including words on scanned pages.
          </p>
          <ScanJobsPanel {...scanJobs} job={documentScanJob} selectButtonLabel="Choose folders" />
        </section>
      )}
      {canBrowse && (
        <div className="documents-toolbar">
          {effectiveSearchMode === 'content' ? (
            <form
              className="documents-search-form"
              data-testid="doc-semantic-search-form"
              role="search"
              onSubmit={(e) => {
                e.preventDefault()
                void docs.runDocSemanticSearch(docSearchDraft, 0)
              }}
            >
              <div className="documents-search-box">
                <Search size={16} aria-hidden="true" />
                <input
                  type="search"
                  className="documents-search-input"
                  data-testid="doc-semantic-search-input"
                  placeholder="Search documents…"
                  aria-label="Search your documents"
                  maxLength={500}
                  value={docSearchDraft}
                  onChange={(e) => {
                    const next = e.target.value
                    setDocSearchDraft(next)
                    if (
                      next.length === 0 &&
                      (docs.docSearchResults !== null || docs.docSearchError)
                    ) {
                      docs.clearDocSemanticSearch()
                    }
                  }}
                />
                {(docs.docSearchResults !== null ||
                  docSearchDraft.length > 0 ||
                  docs.docSearchError) && (
                  <button
                    type="button"
                    className="documents-clear-btn"
                    data-testid="doc-semantic-search-clear-btn"
                    aria-label="Clear document search"
                    onClick={() => {
                      setDocSearchDraft('')
                      docs.clearDocSemanticSearch()
                    }}
                  >
                    <X size={14} aria-hidden="true" />
                  </button>
                )}
              </div>
              <button
                type="submit"
                className="btn btn-primary"
                data-testid="doc-semantic-search-submit-btn"
                disabled={docSearchDraft.trim().length === 0 || docs.isDocSearching}
              >
                {docs.isDocSearching ? 'Searching…' : 'Search'}
              </button>
              {docs.isDocSearching && (
                <button
                  type="button"
                  className="btn btn-secondary"
                  data-testid="doc-semantic-search-cancel-btn"
                  onClick={() => void docs.cancelDocSemanticSearch()}
                >
                  Cancel
                </button>
              )}
            </form>
          ) : (
            <div className="documents-search-box">
              <Search size={16} aria-hidden="true" />
              <input
                type="search"
                className="documents-search-input"
                placeholder="Search by filename"
                aria-label="Filter documents by filename"
                maxLength={200}
                value={docs.filenameQuery}
                onChange={(e) => docs.setFilenameQuery(e.target.value)}
              />
              {docs.filenameQuery.length > 0 && (
                <button
                  type="button"
                  className="documents-clear-btn"
                  onClick={() => docs.setFilenameQuery('')}
                  aria-label="Clear filename filter"
                >
                  <X size={14} aria-hidden="true" />
                </button>
              )}
            </div>
          )}

          {isContentSearchAvailable && (
            <label className="documents-filename-only-toggle">
              <input
                type="checkbox"
                data-testid="documents-filename-only-toggle"
                checked={effectiveSearchMode === 'filename'}
                onChange={(e) => {
                  if (e.target.checked) {
                    setSearchModeChoice('filename')
                    setDocSearchDraft('')
                    docs.clearDocSemanticSearch()
                  } else {
                    setSearchModeChoice('content')
                    docs.setFilenameQuery('')
                  }
                }}
              />
              <span>Filename only</span>
            </label>
          )}

          <details className="documents-filters">
            <summary>Filters{hasActiveFilter ? ' (active)' : ''}</summary>
            <div className="documents-filter-group">
              {isContentSearchAvailable && (
                <>
                  <label htmlFor="doc-semantic-track-filter" className="visually-hidden">
                    Filter search results by text source
                  </label>
                  <select
                    id="doc-semantic-track-filter"
                    className="documents-ext-select"
                    aria-label="Filter search results by text source"
                    data-testid="doc-semantic-track-filter"
                    value={docs.docSearchTrackFilter ?? ''}
                    onChange={(e) =>
                      docs.setDocSearchTrackFilter(
                        e.target.value === 'native' || e.target.value === 'ocr'
                          ? e.target.value
                          : null
                      )
                    }
                  >
                    <option value="">All document text</option>
                    <option value="native">Typed text</option>
                    <option value="ocr">Text from scans</option>
                  </select>
                </>
              )}
              <label htmlFor="documents-ext-filter" className="visually-hidden">
                Filter by file extension
              </label>
              <select
                id="documents-ext-filter"
                className="documents-ext-select"
                aria-label="Filter by file extension"
                value={docs.extensionFilter ?? ''}
                onChange={(e) => docs.setExtensionFilter(e.target.value || null)}
              >
                <option value="">All file types</option>
                {docs.facets.map((f) => (
                  <option key={f.extension || '__none__'} value={f.extension}>
                    {f.extension || '(no extension)'} ({f.count})
                  </option>
                ))}
              </select>

              <label htmlFor="documents-purpose-filter" className="visually-hidden">
                Filter by document purpose
              </label>
              <select
                id="documents-purpose-filter"
                data-testid="documents-purpose-filter"
                className="documents-ext-select"
                aria-label="Filter by document purpose"
                value={docs.purposeFilter ?? ''}
                onChange={(e) =>
                  docs.setPurposeFilter((e.target.value || null) as DocumentPurposeFilter | null)
                }
              >
                <option value="">All categories</option>
                {PURPOSE_LABELS.map((p) => (
                  <option key={p.value} value={p.value}>
                    {p.label}
                    {docs.classificationFacets
                      ? ` (${docs.classificationFacets.purposeCounts[p.value]})`
                      : ''}
                  </option>
                ))}
                <option value="other">
                  Other / No structured match
                  {docs.classificationFacets
                    ? ` (${docs.classificationFacets.purposeCounts.other})`
                    : ''}
                </option>
                <option value="unknown">
                  Unclassified / Needs text reading
                  {docs.classificationFacets
                    ? ` (${docs.classificationFacets.purposeCounts.unknown})`
                    : ''}
                </option>
              </select>

              <label htmlFor="documents-origin-filter" className="visually-hidden">
                Filter by document origin
              </label>
              <select
                id="documents-origin-filter"
                data-testid="documents-origin-filter"
                className="documents-ext-select"
                aria-label="Filter by document origin"
                value={docs.originFilter ?? ''}
                onChange={(e) =>
                  docs.setOriginFilter((e.target.value || null) as DocumentOriginFilter | null)
                }
              >
                <option value="">All sources</option>
                {ORIGIN_LABELS.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                    {docs.classificationFacets
                      ? ` (${docs.classificationFacets.originCounts[o.value]})`
                      : ''}
                  </option>
                ))}
                <option value="unknown">
                  Unknown
                  {docs.classificationFacets
                    ? ` (${docs.classificationFacets.originCounts.unknown})`
                    : ''}
                </option>
              </select>

              <label htmlFor="documents-clutter-filter" className="visually-hidden">
                Clutter visibility
              </label>
              <select
                id="documents-clutter-filter"
                data-testid="documents-clutter-filter"
                className="documents-ext-select"
                aria-label="Clutter visibility"
                value={docs.clutterFilter}
                onChange={(e) => docs.setClutterFilter(e.target.value as DocumentClutterFilter)}
              >
                <option value="show_all">Show all documents</option>
                <option value="hide_clutter">Hide background files</option>
                <option value="only_clutter">
                  Show background files ({docs.hiddenClutterCount})
                </option>
              </select>

              {docs.facets.length < docs.facetsTotalCount && (
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => void docs.loadMoreFacets()}
                  disabled={docs.isLoadingMoreFacets}
                >
                  {docs.isLoadingMoreFacets
                    ? 'Loading extensions…'
                    : `More extensions (${docs.facets.length}/${docs.facetsTotalCount})`}
                </button>
              )}

              {hasActiveFilter && (
                <button type="button" className="btn btn-secondary" onClick={docs.resetFilters}>
                  Reset filters
                </button>
              )}
            </div>
          </details>
        </div>
      )}

      {canBrowse && (
        <DocVisualSearchSection
          query={docs.docSearchQuery}
          onSelectDocument={(fileLocationId) => {
            void docs.selectDocument(fileLocationId)
          }}
        />
      )}

      {canBrowse && (
        <section
          className={`documents-setup-card${isSetupComplete ? ' documents-setup-card--compact' : ''}`}
          data-testid="documents-search-setup-card"
          aria-label="Document search setup"
        >
          {isSetupWorking ? (
            <div
              className="documents-setup-status"
              data-testid="documents-setup-status"
              role="status"
            >
              <div
                className="documents-setup-status-row"
                style={{ flexWrap: 'wrap', gap: '8px', alignItems: 'center' }}
              >
                <span className="documents-setup-status-text" style={{ minWidth: 0 }}>
                  Search preparation underway — getting your documents ready for search…
                </span>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  data-testid="documents-setup-stop-btn"
                  onClick={() => void docs.pauseOrCancelSetup()}
                >
                  {activeIsDownload ? 'Cancel' : 'Pause'}
                </button>
              </div>
              <progress
                className="documents-progress-bar"
                value={activeValue}
                max={activeMax}
                aria-label="Document search setup progress"
              />
              <p className="documents-subtitle">{activeLabel}. You can continue browsing.</p>
            </div>
          ) : hasSetupFailure ? (
            <div className="documents-setup-error" data-testid="documents-setup-error" role="alert">
              <div
                className="documents-setup-status-row"
                style={{ flexWrap: 'wrap', gap: '8px', alignItems: 'center' }}
              >
                <div style={{ minWidth: 0, flex: '1 1 240px' }}>
                  <p className="documents-setup-error-summary">
                    {setup.failure?.summary ?? classifyFeatureError(rawBackendError).userMessage}{' '}
                    Completed work was saved.
                  </p>
                </div>
                <button
                  type="button"
                  className="btn btn-primary"
                  data-testid="documents-setup-retry-btn"
                  onClick={() => void docs.startOrResumeSetup({ isRetry: true })}
                >
                  Try again
                </button>
              </div>
              <details className="documents-setup-details">
                <summary>Details</summary>
                <p className="documents-subtitle">{rawBackendError}</p>
              </details>
            </div>
          ) : isSetupPausedOrInterrupted ? (
            <div
              className="documents-setup-interrupted"
              data-testid="documents-setup-interrupted"
              role="status"
            >
              <div
                className="documents-setup-status-row"
                style={{ flexWrap: 'wrap', gap: '8px', alignItems: 'center' }}
              >
                <p
                  className="documents-setup-summary-line"
                  style={{ minWidth: 0, flex: '1 1 240px' }}
                >
                  {interruptedSummary}
                </p>
                <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="btn btn-primary"
                    data-testid="documents-setup-resume-btn"
                    onClick={() => void docs.startOrResumeSetup()}
                  >
                    Resume setup
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    data-testid="documents-setup-dismiss-btn"
                    onClick={() => docs.dismissSetup()}
                  >
                    Dismiss
                  </button>
                </div>
              </div>
            </div>
          ) : isSetupComplete ? (
            <div
              className={`documents-setup-complete ${
                unpreparedCount === 0 &&
                ocrPendingCount === 0 &&
                failedCount === 0 &&
                unsupportedCount === 0 &&
                passwordProtectedCount === 0
                  ? ''
                  : 'documents-setup-exceptions'
              }`}
              data-testid="documents-setup-complete"
            >
              {unpreparedCount === 0 &&
              ocrPendingCount === 0 &&
              failedCount === 0 &&
              unsupportedCount === 0 &&
              passwordProtectedCount === 0 ? (
                <>
                  <p className="documents-setup-summary-line">
                    Your documents are ready to search.
                  </p>
                  <p className="documents-subtitle" style={{ marginTop: '2px' }}>
                    {indexedDocs === 1
                      ? "Your document is searchable. You're all set."
                      : `All ${indexedDocs} documents are searchable. You're all set.`}
                    {isDocSemModelReady ? ' New documents you add are prepared automatically.' : ''}
                  </p>
                </>
              ) : (
                <>
                  <div
                    className="documents-setup-status-row"
                    style={{ flexWrap: 'wrap', gap: '8px', alignItems: 'center' }}
                  >
                    <div style={{ minWidth: 0, flex: '1 1 240px' }}>
                      <p className="documents-setup-summary-line">
                        {unpreparedCount > 0
                          ? `${indexedDocs} of ${libraryCount} ${libraryCount === 1 ? 'document is' : 'documents are'} ready.`
                          : `${indexedDocs} ${indexedDocs === 1 ? 'document is' : 'documents are'} searchable.`}
                      </p>
                      <p className="documents-subtitle" style={{ marginTop: '2px' }}>
                        {unpreparedCount > 0
                          ? failedCount === unpreparedCount
                            ? `${unpreparedCount === 1 ? 'One document' : `${unpreparedCount} documents`} couldn’t be read.`
                            : `${unpreparedCount === 1 ? 'One document' : `${unpreparedCount} documents`} couldn’t be prepared.`
                          : `${ocrPendingCount} ${ocrPendingCount === 1 ? 'document has' : 'documents have'} scanned pages ready to read.`}
                      </p>
                    </div>
                    <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                      {unpreparedCount > 0 && failedCount > 0 && (
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          data-testid="documents-partial-retry-btn"
                          onClick={() => void docs.startOrResumeSetup({ isRetry: true })}
                        >
                          Try again
                        </button>
                      )}
                      {ocrPendingCount > 0 && !isOcrRunning && (
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          data-testid="documents-read-scans-inline-btn"
                          onClick={() =>
                            void docs.startOrResumeSetup({
                              includeScannedPages: true,
                              ocrOnly: true
                            })
                          }
                        >
                          Read scanned pages
                        </button>
                      )}
                    </div>
                  </div>

                  <div
                    className="documents-status-summary-grid"
                    data-testid="documents-status-breakdown"
                    style={{
                      display: 'flex',
                      flexWrap: 'wrap',
                      gap: '6px 14px',
                      marginTop: '8px',
                      fontSize: '0.85rem'
                    }}
                  >
                    <span>
                      <strong>Documents found:</strong> {libraryCount}
                    </span>
                    <span>
                      <strong>Text available:</strong> {extCov?.extractedDocuments ?? 0}
                    </span>
                    {scannedNoTextCount > 0 && (
                      <span>
                        <strong>Scanned pages needing text reading:</strong> {scannedNoTextCount}
                      </span>
                    )}
                    <span>
                      <strong>Ready to search:</strong> {indexedDocs}
                    </span>
                    {failedCount > 0 && (
                      <span>
                        <strong>Files that could not be processed:</strong> {failedCount}
                      </span>
                    )}
                    {unsupportedCount + passwordProtectedCount > 0 && (
                      <span>
                        <strong>Unsupported or password-protected files:</strong>{' '}
                        {unsupportedCount + passwordProtectedCount}
                      </span>
                    )}
                  </div>

                  <details
                    className="documents-setup-details"
                    data-testid="documents-setup-details"
                  >
                    <summary>View details</summary>
                    <ul className="documents-setup-reasons">
                      {scannedNoTextCount > 0 && (
                        <li>
                          {scannedNoTextCount} scanned without text
                          {!isOcrRunning && (
                            <>
                              {' '}
                              <button
                                type="button"
                                className="btn btn-secondary btn-xs"
                                onClick={() =>
                                  void docs.startOrResumeSetup({
                                    includeScannedPages: true,
                                    ocrOnly: true
                                  })
                                }
                              >
                                Read scanned pages
                              </button>
                            </>
                          )}
                        </li>
                      )}
                      {passwordProtectedCount > 0 && (
                        <li>{passwordProtectedCount} password-protected</li>
                      )}
                      {unsupportedCount > 0 && <li>{unsupportedCount} unsupported format</li>}
                      {failedCount > 0 && (
                        <li>
                          {failedCount} couldn’t be read{' '}
                          <button
                            type="button"
                            className="btn btn-secondary btn-xs"
                            onClick={() => void docs.startOrResumeSetup({ isRetry: true })}
                          >
                            Retry failed
                          </button>
                        </li>
                      )}
                      {emptyTextCount > 0 && <li>{emptyTextCount} had no readable words</li>}
                      {scannedNoTextCount === 0 &&
                        passwordProtectedCount === 0 &&
                        unsupportedCount === 0 &&
                        failedCount === 0 &&
                        emptyTextCount === 0 && (
                          <li>{unpreparedCount} didn’t have indexable text yet</li>
                        )}
                      {truncatedTrackCount > 0 && (
                        <li>
                          {truncatedTrackCount} text{' '}
                          {truncatedTrackCount === 1 ? 'source was' : 'sources were'} partially
                          indexed
                        </li>
                      )}
                    </ul>
                    <p className="documents-subtitle">
                      This searches document text and words read from scans. Pictures and charts
                      without words aren’t analyzed yet.
                    </p>
                  </details>

                  <details
                    className="documents-setup-details"
                    data-testid="documents-review-skipped"
                    onToggle={(e) => {
                      if ((e.currentTarget as HTMLDetailsElement).open) {
                        void loadSkippedFiles()
                      }
                    }}
                  >
                    <summary>Review skipped files</summary>
                    <div
                      className="documents-review-skipped-body"
                      data-testid="documents-review-skipped-body"
                      style={{ marginTop: '8px' }}
                    >
                      {skippedLoading && (
                        <p className="documents-subtitle" role="status">
                          Loading skipped files…
                        </p>
                      )}
                      {skippedError && (
                        <p className="notice notice-error" role="alert">
                          {skippedError}
                        </p>
                      )}
                      {!skippedLoading && !skippedError && skippedFiles.length === 0 && (
                        <p className="documents-subtitle">
                          No individual skipped file entries were returned.
                        </p>
                      )}
                      {!skippedLoading && skippedFiles.length > 0 && (
                        <ul
                          className="documents-setup-reasons"
                          style={{ listStyle: 'none', paddingLeft: 0 }}
                        >
                          {skippedFiles.map((item) => (
                            <li
                              key={item.fileLocationId}
                              data-testid={`documents-skipped-item-${item.fileLocationId}`}
                              style={{
                                display: 'flex',
                                flexWrap: 'wrap',
                                justifyContent: 'space-between',
                                alignItems: 'center',
                                gap: '8px',
                                padding: '6px 0',
                                borderBottom: '1px solid var(--border-subtle, rgba(0,0,0,0.08))'
                              }}
                            >
                              <div style={{ minWidth: 0, flex: '1 1 220px' }}>
                                <strong>{item.fileName}</strong>
                                <div className="documents-subtitle" style={{ marginTop: '2px' }}>
                                  {item.plainReason} {item.guidance}
                                </div>
                              </div>
                              {item.reasonCode === 'no_readable_text' ||
                              item.reasonCode === 'ocr_failed' ? (
                                <button
                                  type="button"
                                  className="btn btn-secondary btn-xs"
                                  data-testid={`documents-skipped-retry-${item.fileLocationId}`}
                                  disabled={isOcrRunning}
                                  onClick={() => {
                                    if (isOcrModelReady) {
                                      void Promise.resolve(
                                        docs.ocrDocument(item.fileLocationId, true)
                                      ).finally(() => void loadSkippedFiles())
                                    } else {
                                      void docs.startOrResumeSetup({
                                        includeScannedPages: true,
                                        ocrOnly: true
                                      })
                                    }
                                  }}
                                >
                                  {item.reasonCode === 'ocr_failed'
                                    ? 'Retry reading pages'
                                    : 'Read scanned pages'}
                                </button>
                              ) : item.recoverable ? (
                                <button
                                  type="button"
                                  className="btn btn-secondary btn-xs"
                                  data-testid={`documents-skipped-retry-${item.fileLocationId}`}
                                  disabled={isJobRunning}
                                  onClick={() =>
                                    void Promise.resolve(
                                      docs.extractDocument(item.fileLocationId, true)
                                    ).finally(() => void loadSkippedFiles())
                                  }
                                >
                                  Retry
                                </button>
                              ) : null}
                            </li>
                          ))}
                        </ul>
                      )}
                      {skippedTotalCount > skippedFiles.length && (
                        <p className="documents-subtitle">
                          Showing {skippedFiles.length} of {skippedTotalCount} skipped files.
                        </p>
                      )}
                    </div>
                  </details>
                </>
              )}
            </div>
          ) : (
            <div className="documents-setup-before">
              <div className="documents-setup-primary-row">
                <button
                  type="button"
                  className="btn btn-primary"
                  data-testid="documents-make-searchable-btn"
                  onClick={() => void docs.startOrResumeSetup()}
                >
                  {indexedDocs > 0
                    ? `Make remaining documents searchable (${indexedDocs} of ${libraryCount} ready)`
                    : `Make ${libraryCount} ${libraryCount === 1 ? 'document' : 'documents'} searchable`}
                </button>
              </div>
              <p className="documents-subtitle">
                Search the words inside your documents.{' '}
                <strong>Your documents stay on this computer.</strong>
                {setupDownloadBytes > 0 &&
                  ` One-time download: about ${formatApproxMb(setupDownloadBytes)}. Search works offline after setup.`}
              </p>
              <details
                className="documents-prepare-options"
                data-testid="documents-prepare-options"
              >
                <summary>Options</summary>
                <label className="documents-option-checkbox">
                  <input
                    type="checkbox"
                    data-testid="documents-option-read-scans"
                    checked={setup.includeScannedPages}
                    onChange={(e) => docs.setIncludeScannedPages(e.target.checked)}
                  />
                  <span>Read scanned pages</span>
                </label>
                <p className="documents-subtitle">
                  Turn this on to read scanned PDFs and text inside Word images. You can add them
                  later.
                </p>
                {setup.includeScannedPages && (
                  <p className="documents-subtitle" data-testid="documents-ocr-download-disclosure">
                    {isOcrModelReady
                      ? 'The scan-reading files are already installed.'
                      : `The total above includes about ${formatApproxMb(ocrModelBytes)} for reading scanned pages.`}
                  </p>
                )}
                <details>
                  <summary>Search details</summary>
                  <p className="documents-subtitle">
                    Search covers words, including captions and chart labels that can be read from
                    scanned PDFs. Picture-only matches are unavailable. The text-search files come
                    from Hugging Face and the scan-reading files come from GitHub.
                  </p>
                </details>
              </details>
            </div>
          )}
        </section>
      )}

      {docs.error && (
        <div className="notice notice-error" role="alert">
          <div>
            <strong>Couldn’t load your documents.</strong>
            <details>
              <summary>Show details</summary>
              {docs.error}
            </details>
          </div>
          <button type="button" className="btn btn-secondary" onClick={docs.reload}>
            Retry
          </button>
        </div>
      )}

      {docs.clutterFilter === 'hide_clutter' && docs.hiddenClutterCount > 0 && (
        <div
          className="notice documents-clutter-banner"
          role="status"
          data-testid="documents-hidden-clutter-banner"
        >
          <span>
            {docs.hiddenClutterCount} background {docs.hiddenClutterCount === 1 ? 'file' : 'files'}{' '}
            hidden in this view.
          </span>
          <div className="documents-clutter-banner-actions">
            <button
              type="button"
              className="btn btn-secondary"
              data-testid="documents-show-all-btn"
              onClick={() => docs.setClutterFilter('show_all')}
            >
              Show all
            </button>
            <button
              type="button"
              className="btn btn-secondary"
              data-testid="documents-inspect-hidden-btn"
              onClick={() => docs.setClutterFilter('only_clutter')}
            >
              Inspect hidden ({docs.hiddenClutterCount})
            </button>
          </div>
        </div>
      )}

      {docs.clutterFilter === 'only_clutter' && (
        <div
          className="notice documents-clutter-banner"
          role="status"
          data-testid="documents-inspect-hidden-banner"
        >
          <span>Showing background files only.</span>
          <button
            type="button"
            className="btn btn-secondary"
            data-testid="documents-exit-inspect-btn"
            onClick={() => docs.setClutterFilter('show_all')}
          >
            Show all
          </button>
        </div>
      )}

      {!docs.error && docs.isLoading && docs.items.length === 0 && (
        <div className="notice" role="status">
          Loading cataloged documents…
        </div>
      )}

      {!docs.error && !docs.isLoading && hasActiveFilter && docs.items.length === 0 && (
        <div className="empty-state-card documents-empty-card">
          <h3 className="empty-title">No matching documents</h3>
          <p className="empty-description">Try a different filename or clear your filters.</p>
          <button type="button" className="btn btn-secondary" onClick={docs.resetFilters}>
            Clear search and filters
          </button>
        </div>
      )}

      {isEmpty && (
        <div className="empty-state-card documents-empty-card">
          <div className="empty-icon-wrap" aria-hidden="true">
            <FileText size={24} />
          </div>
          <h3 className="empty-title">No documents yet</h3>
          <p className="empty-description">
            Your documents will appear here after you add a folder.
          </p>
        </div>
      )}

      {(docs.items.length > 0 || showContentSearchResults || isDetailOpen) && (
        <div className="documents-workspace">
          {(docs.items.length > 0 || showContentSearchResults) && (
            <div className="documents-list-pane">
              <div className="documents-view-toolbar">
                <div className="documents-view-toggle" role="group" aria-label="Document view">
                  <button
                    type="button"
                    className="btn btn-secondary"
                    aria-pressed={documentView === 'gallery'}
                    onClick={() => setDocumentView('gallery')}
                  >
                    <LayoutGrid size={16} aria-hidden="true" /> Gallery
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    aria-pressed={documentView === 'list'}
                    onClick={() => setDocumentView('list')}
                  >
                    <List size={16} aria-hidden="true" /> List
                  </button>
                </div>
              </div>
              {showContentSearchResults ? (
                <div className="documents-content-results-pane">
                  {docs.docSearchCancelled && !docs.docSearchError && (
                    <div
                      className="notice"
                      role="status"
                      data-testid="doc-semantic-search-cancelled"
                      style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}
                    >
                      <span>Document content search cancelled. You can run it again anytime.</span>
                      {docSearchDraft.trim().length > 0 && (
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          data-testid="doc-semantic-search-rerun-btn"
                          onClick={() => void docs.runDocSemanticSearch(docSearchDraft, 0)}
                        >
                          Search again
                        </button>
                      )}
                    </div>
                  )}

                  {docs.docSearchError && (
                    <div
                      className="notice notice-error"
                      role="alert"
                      data-testid="doc-semantic-search-error"
                    >
                      {docs.docSearchError}
                    </div>
                  )}

                  {docs.docSearchResults && (
                    <div
                      className="doc-semantic-results"
                      data-testid="doc-semantic-search-results"
                      aria-label="Document Semantic Search Results"
                    >
                      <div className="doc-semantic-results-header">
                        <span>
                          {docs.docSearchResults.totalMatched} matching{' '}
                          {docs.docSearchResults.totalMatched === 1 ? 'document' : 'documents'}
                        </span>
                        {docs.docSearchResults.corruptChunkCount > 0 && (
                          <span className="notice-inline-warning">
                            {docs.docSearchResults.corruptChunkCount} corrupt chunks excluded
                          </span>
                        )}
                        {(docs.docSearchResults.clutterFilterActive ||
                          docs.clutterFilter !== 'show_all') && (
                          <span
                            className="notice-inline-warning"
                            data-testid="doc-semantic-clutter-disclosure"
                          >
                            Clutter filter active: clutter documents are excluded before semantic
                            ranking.
                          </span>
                        )}
                      </div>

                      {docs.docSearchResults.items.length === 0 ? (
                        <div className="doc-semantic-empty" data-testid="doc-semantic-search-empty">
                          <p>No matching document text found.</p>
                          {(docs.docSearchResults.coverage.unindexedTracks > 0 ||
                            docs.docSearchResults.coverage.staleTracks > 0) && (
                            <p role="status" data-testid="doc-semantic-empty-coverage-notice">
                              {docs.docSearchResults.coverage.unindexedTracks > 0
                                ? `${docs.docSearchResults.coverage.unindexedTracks} document${docs.docSearchResults.coverage.unindexedTracks === 1 ? ' is' : 's are'} still waiting to be indexed. `
                                : ''}
                              {docs.docSearchResults.coverage.staleTracks > 0
                                ? `${docs.docSearchResults.coverage.staleTracks} document${docs.docSearchResults.coverage.staleTracks === 1 ? ' needs' : 's need'} updating after file changes.`
                                : ''}
                            </p>
                          )}
                        </div>
                      ) : documentView === 'gallery' ? (
                        <ul
                          className="documents-list documents-list--gallery"
                          aria-label="Best matching documents"
                        >
                          {docs.docSearchResults.items.map((item) => {
                            const selected = docs.selectedFileLocationId === item.fileLocationId
                            return (
                              <li
                                key={item.fileLocationId}
                                className="documents-list-item"
                                data-testid={`doc-semantic-result-${item.fileLocationId}`}
                              >
                                <button
                                  type="button"
                                  className={`documents-row-btn${selected ? ' is-selected' : ''}`}
                                  aria-pressed={selected}
                                  onClick={(event) => {
                                    lastRowButtonRef.current = event.currentTarget
                                    void docs.selectDocument(item.fileLocationId)
                                  }}
                                >
                                  <DocumentThumbnail
                                    document={item}
                                    fallbackExcerpt={item.winningSnippet.slice(0, 220)}
                                  />
                                  <span className="documents-row-main">
                                    <span className="documents-row-title" title={item.fileName}>
                                      {item.fileName}
                                    </span>
                                    <span className="documents-row-caption">
                                      {getDocumentFileType(item.extension)}
                                    </span>
                                  </span>
                                </button>
                              </li>
                            )
                          })}
                        </ul>
                      ) : (
                        <ul className="doc-semantic-result-list">
                          {docs.docSearchResults.items.map((item) => (
                            <li
                              key={`${item.fileLocationId}:${item.winningChunkId}`}
                              className="doc-semantic-result-card"
                              data-testid={`doc-semantic-result-${item.fileLocationId}`}
                            >
                              <div className="doc-semantic-result-top">
                                <button
                                  type="button"
                                  className="doc-semantic-result-title-btn"
                                  onClick={() => docs.selectDocument(item.fileLocationId)}
                                >
                                  {item.fileName}
                                </button>
                                <span className="doc-semantic-score-badge">
                                  {Math.round(Math.max(0, item.score) * 100)}% match
                                </span>
                                <span
                                  className={`doc-semantic-track-badge doc-semantic-track-${item.textSourceKind}`}
                                >
                                  {item.textSourceKind === 'ocr'
                                    ? 'OCR text (machine-recognized)'
                                    : 'Native text'}
                                </span>
                                {item.truncated && (
                                  <span
                                    className="doc-semantic-partial-badge"
                                    data-testid={`doc-semantic-partial-${item.fileLocationId}`}
                                  >
                                    Partially indexed: first{' '}
                                    {item.indexedCharCount.toLocaleString()} of{' '}
                                    {item.normalizedCharCount.toLocaleString()} chars (
                                    {Math.round(item.coverageRatio * 100)}%)
                                  </span>
                                )}
                              </div>
                              <pre className="doc-semantic-snippet">{item.winningSnippet}</pre>
                            </li>
                          ))}
                        </ul>
                      )}

                      {(docs.docSearchOffset > 0 || docs.docSearchResults.hasMore) && (
                        <div className="doc-semantic-pagination">
                          <button
                            type="button"
                            className="btn btn-secondary"
                            disabled={docs.docSearchOffset === 0 || docs.isDocSearching}
                            onClick={() =>
                              void docs.runDocSemanticSearch(
                                docs.docSearchQuery,
                                Math.max(0, docs.docSearchOffset - docs.limit)
                              )
                            }
                          >
                            Previous
                          </button>
                          <button
                            type="button"
                            className="btn btn-secondary"
                            disabled={!docs.docSearchResults.hasMore || docs.isDocSearching}
                            onClick={() =>
                              void docs.runDocSemanticSearch(
                                docs.docSearchQuery,
                                docs.docSearchOffset + docs.limit
                              )
                            }
                          >
                            Next
                          </button>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              ) : (
                <>
                  <ul
                    className={'documents-list documents-list--' + documentView}
                    aria-label="Document list"
                  >
                    {docs.items.map((doc) => {
                      const isSelected = docs.selectedFileLocationId === doc.fileLocationId
                      return (
                        <li key={doc.fileLocationId} className="documents-list-item">
                          <button
                            type="button"
                            className={'documents-row-btn' + (isSelected ? ' is-selected' : '')}
                            aria-pressed={isSelected}
                            onClick={(e) => {
                              lastRowButtonRef.current = e.currentTarget
                              void docs.selectDocument(doc.fileLocationId)
                            }}
                          >
                            {documentView === 'gallery' ? (
                              <DocumentThumbnail
                                key={doc.discoveryObservationId + ':' + doc.extractionStatus}
                                document={doc}
                              />
                            ) : (
                              <span className="documents-row-icon" aria-hidden="true">
                                <FileText size={18} />
                              </span>
                            )}
                            <span className="documents-row-main">
                              <span className="documents-row-title" title={doc.fileName}>
                                {doc.fileName}
                              </span>
                              <span className="documents-row-caption">
                                {getDocumentFileType(doc.extension)} ·{' '}
                                {doc.byteSize < 1024 ? 'Under 1 KB' : formatBytes(doc.byteSize)}
                                {doc.classification?.effectivePurposeLabels.length ? (
                                  <span data-testid={'document-purpose-' + doc.fileLocationId}>
                                    {' · '}
                                    {formatPurposeSummary(doc.classification)}
                                  </span>
                                ) : null}
                              </span>
                            </span>
                          </button>
                        </li>
                      )
                    })}
                  </ul>

                  {(totalPages > 1 || docs.offset > 0) && (
                    <div className="documents-pagination">
                      <button
                        type="button"
                        className="btn btn-secondary"
                        disabled={docs.offset === 0 || docs.isLoading}
                        onClick={() => docs.goToPage(docs.offset - docs.limit)}
                      >
                        Previous
                      </button>
                      <span className="documents-page-indicator">
                        Page {currentPage} of {totalPages}
                      </span>
                      <button
                        type="button"
                        className="btn btn-secondary"
                        disabled={docs.offset + docs.limit >= docs.totalCount || docs.isLoading}
                        onClick={() => docs.goToPage(docs.offset + docs.limit)}
                      >
                        Next
                      </button>
                    </div>
                  )}
                </>
              )}
            </div>
          )}

          {isDetailOpen && (
            <>
              {isNarrowViewport && (
                <div className="photos-drawer-backdrop" aria-hidden="true" onClick={closeDetail} />
              )}
              <aside
                ref={detailDrawerRef}
                className={`documents-detail-drawer${isNarrowViewport ? ' is-modal-drawer' : ''}`}
                aria-label="Document Details"
                role={isNarrowViewport ? 'dialog' : undefined}
                aria-modal={isNarrowViewport ? 'true' : undefined}
              >
                <div className="documents-detail-toolbar">
                  <div className="documents-detail-header">
                    <h3 data-testid="document-detail-filename">
                      {docs.detail?.fileName ?? 'Document details'}
                    </h3>
                    <button
                      type="button"
                      className="documents-close-btn"
                      onClick={closeDetail}
                      aria-label="Close document details"
                    >
                      <X size={16} aria-hidden="true" />
                    </button>
                  </div>

                  {docs.isDetailLoading && (
                    <p className="documents-detail-status" role="status">
                      Loading document provenance…
                    </p>
                  )}

                  {docs.detailError && (
                    <div className="notice notice-error" role="alert">
                      {docs.detailError}
                    </div>
                  )}

                  {!docs.isDetailLoading && !docs.detailError && docs.detail && (
                    <>
                      <div className="documents-detail-actions">
                        <button
                          type="button"
                          className="btn btn-primary"
                          disabled={openingDocument}
                          onClick={() => void openDocument(docs.detail!.fileLocationId)}
                        >
                          <ExternalLink size={16} aria-hidden="true" />
                          {openingDocument
                            ? 'Opening document…'
                            : opensInDraw
                              ? 'Open in LibreOffice Draw'
                              : 'Open document'}
                        </button>
                      </div>
                      <p className="documents-detail-status">
                        {opensInDraw
                          ? 'Export as PDF from Draw to save your changes.'
                          : 'Opens the original in your usual app. Saving edits there changes the original.'}
                      </p>
                      {openDocumentError?.fileLocationId === docs.detail.fileLocationId && (
                        <p className="notice notice-error" role="alert">
                          {openDocumentError.message}
                        </p>
                      )}
                      {openDocumentNotice?.fileLocationId === docs.detail.fileLocationId && (
                        <p className="notice" role="status">
                          {openDocumentNotice.message}
                        </p>
                      )}
                      {docs.detail.extractionStatus === 'not_extracted' &&
                      !docs.detail.classification?.isClassified ? (
                        <div className="documents-detail-actions">
                          <button
                            type="button"
                            className="btn btn-secondary"
                            data-testid="document-extract-selected-btn"
                            disabled={isJobRunning}
                            onClick={() =>
                              void docs.extractDocument(docs.detail!.fileLocationId, true)
                            }
                          >
                            Extract Text
                          </button>
                          <button
                            type="button"
                            className="btn btn-secondary"
                            data-testid="document-ocr-selected-btn"
                            disabled={!isOcrModelReady || isOcrRunning}
                            title={
                              isOcrModelReady
                                ? 'Read text from scanned pages in this document'
                                : 'Install the offline reading model first'
                            }
                            onClick={() => void docs.ocrDocument(docs.detail!.fileLocationId, true)}
                          >
                            {docs.ocrState && docs.ocrState.ocrStatus !== 'not_processed'
                              ? 'Re-read scans'
                              : 'Read scans'}
                          </button>
                          <button
                            type="button"
                            className="btn btn-secondary"
                            data-testid="document-classify-selected-btn"
                            disabled={isClsRunning}
                            onClick={() =>
                              void docs.classifyDocument(docs.detail!.fileLocationId, true)
                            }
                          >
                            Classify
                          </button>
                        </div>
                      ) : (
                        <details
                          className="documents-disclosure"
                          data-testid="document-rerun-actions"
                        >
                          <summary>More actions (optional reruns)</summary>
                          <div className="documents-detail-actions" style={{ marginTop: '8px' }}>
                            <button
                              type="button"
                              className="btn btn-secondary btn-sm"
                              data-testid="document-extract-selected-btn"
                              disabled={isJobRunning}
                              onClick={() =>
                                void docs.extractDocument(docs.detail!.fileLocationId, true)
                              }
                            >
                              {docs.detail.extractionStatus === 'not_extracted'
                                ? 'Extract Text'
                                : 'Re-extract Text'}
                            </button>
                            <button
                              type="button"
                              className="btn btn-secondary btn-sm"
                              data-testid="document-ocr-selected-btn"
                              disabled={!isOcrModelReady || isOcrRunning}
                              title={
                                isOcrModelReady
                                  ? 'Read text from scanned pages in this document'
                                  : 'Install the offline reading model first'
                              }
                              onClick={() =>
                                void docs.ocrDocument(docs.detail!.fileLocationId, true)
                              }
                            >
                              {docs.ocrState && docs.ocrState.ocrStatus !== 'not_processed'
                                ? 'Re-read scans'
                                : 'Read scans'}
                            </button>
                            <button
                              type="button"
                              className="btn btn-secondary btn-sm"
                              data-testid="document-classify-selected-btn"
                              disabled={isClsRunning}
                              onClick={() =>
                                void docs.classifyDocument(docs.detail!.fileLocationId, true)
                              }
                            >
                              {docs.detail.classification?.isClassified ? 'Reclassify' : 'Classify'}
                            </button>
                          </div>
                        </details>
                      )}
                    </>
                  )}
                </div>
                {!docs.isDetailLoading && !docs.detailError && docs.detail && (
                  <>
                    <section className="documents-preview-section" aria-label="Extracted text">
                      <div className="documents-preview-header">
                        <h4>Text preview</h4>
                        {docs.preview && docs.preview.extractedCharCount > 0 && (
                          <span className="documents-preview-meta">
                            {docs.preview.previewCharCount.toLocaleString()} /{' '}
                            {docs.preview.extractedCharCount.toLocaleString()} chars
                          </span>
                        )}
                      </div>

                      {docs.isPreviewLoading && (
                        <p className="documents-detail-status" role="status">
                          Loading extracted text…
                        </p>
                      )}

                      {docs.previewError && (
                        <div className="notice notice-error" role="alert">
                          {docs.previewError}
                        </div>
                      )}

                      {!docs.isPreviewLoading && !docs.previewError && docs.preview && (
                        <>
                          {(docs.preview.extractionTruncated || docs.preview.previewTruncated) && (
                            <div
                              className="documents-truncation-notice"
                              role="note"
                              data-testid="document-preview-truncated-notice"
                            >
                              <strong>Truncated:</strong>{' '}
                              {docs.preview.truncationReason ??
                                'Preview truncated to bounded display length.'}
                            </div>
                          )}

                          {docs.preview.extractedText !== null &&
                          docs.preview.extractedText.length > 0 ? (
                            <>
                              <div className="extracted-text-actions-row">
                                <CopyTextButton
                                  text={docs.preview.extractedText}
                                  testId="document-copy-extracted-text-btn"
                                  ariaLabel="Copy extracted document text"
                                />
                              </div>
                              <pre
                                className="documents-extracted-text"
                                data-testid="document-extracted-text-preview"
                              >
                                {docs.preview.extractedText}
                              </pre>
                            </>
                          ) : (
                            <p
                              className="documents-preview-empty"
                              data-testid="document-preview-empty-state"
                            >
                              {docs.preview.statusDetail ??
                                (docs.preview.extractionStatus === 'not_extracted'
                                  ? 'Not extracted yet. Click "Extract Text" to extract text locally.'
                                  : `No extracted text available (${formatExtractionStatusLabel(docs.preview.extractionStatus)}).`)}
                            </p>
                          )}
                        </>
                      )}
                    </section>

                    <details className="documents-disclosure">
                      <summary>File details</summary>
                      <div className="documents-disclosure-body">
                        <dl className="documents-detail-list">
                          <div className="documents-detail-row">
                            <dt>Type</dt>
                            <dd>{docs.detail.extension || 'Unknown'}</dd>
                          </div>
                          <div className="documents-detail-row">
                            <dt>Source Root</dt>
                            <dd className="documents-mono">{docs.detail.sourceRootPath}</dd>
                          </div>
                          <div className="documents-detail-row">
                            <dt>Original Path</dt>
                            <dd className="documents-mono">{docs.detail.originalPath}</dd>
                          </div>
                          <div className="documents-detail-row">
                            <dt>Recorded Size</dt>
                            <dd>
                              {formatBytes(docs.detail.byteSize)} ({docs.detail.byteSize} bytes)
                            </dd>
                          </div>
                          <div className="documents-detail-row">
                            <dt>Created (Filesystem)</dt>
                            <dd>{formatTimestampOrUnknown(docs.detail.filesystemBirthtimeMs)}</dd>
                          </div>
                          <div className="documents-detail-row">
                            <dt>Modified (Filesystem)</dt>
                            <dd>{formatTimestampOrUnknown(docs.detail.filesystemMtimeMs)}</dd>
                          </div>
                          <div className="documents-detail-row">
                            <dt>First Discovered</dt>
                            <dd>{formatTimestampOrUnknown(docs.detail.firstDiscoveredAtMs)}</dd>
                          </div>
                          <div className="documents-detail-row">
                            <dt>Last Seen</dt>
                            <dd>{formatTimestampOrUnknown(docs.detail.lastSeenAtMs)}</dd>
                          </div>
                          <div className="documents-detail-row">
                            <dt>Observation ID</dt>
                            <dd>#{docs.detail.discoveryObservationId}</dd>
                          </div>
                          <div className="documents-detail-row">
                            <dt>SHA-256 Hash</dt>
                            <dd className="documents-mono">
                              {docs.detail.activeHash ?? 'Unknown'}
                            </dd>
                          </div>
                          <div className="documents-detail-row">
                            <dt>Hash Verified</dt>
                            <dd>{formatTimestampOrUnknown(docs.detail.activeHashVerifiedAtMs)}</dd>
                          </div>
                          <div className="documents-detail-row">
                            <dt>Text Extraction</dt>
                            <dd data-testid="document-detail-extraction-status">
                              {formatExtractionStatusLabel(docs.detail.extractionStatus)}
                              {docs.detail.recipeVersion ? ` (${docs.detail.recipeVersion})` : ''}
                            </dd>
                          </div>
                          {docs.detail.extractedAtMs && (
                            <div className="documents-detail-row">
                              <dt>Extracted At</dt>
                              <dd>{formatTimestampOrUnknown(docs.detail.extractedAtMs)}</dd>
                            </div>
                          )}
                          {docs.detail.pageCount !== null &&
                            docs.detail.pageCount !== undefined && (
                              <div className="documents-detail-row">
                                <dt>Pages</dt>
                                <dd>{docs.detail.pageCount}</dd>
                              </div>
                            )}
                          {docs.detail.detectedEncoding && (
                            <div className="documents-detail-row">
                              <dt>Encoding</dt>
                              <dd>{docs.detail.detectedEncoding}</dd>
                            </div>
                          )}
                          {docs.detail.statusDetail && (
                            <div className="documents-detail-row">
                              <dt>Extraction Note</dt>
                              <dd data-testid="document-detail-status-detail">
                                {docs.detail.statusDetail}
                              </dd>
                            </div>
                          )}
                        </dl>
                      </div>
                    </details>

                    {docs.detail.classification && (
                      <section
                        className="documents-preview-section documents-classification-section"
                        data-testid="document-classification-section"
                        aria-label="Classification & Inference Provenance"
                      >
                        <h4>Classification &amp; Inference Provenance</h4>
                        <p
                          className="documents-preview-meta"
                          data-testid="doc-classify-effective-summary"
                        >
                          <strong>Purpose:</strong>{' '}
                          {formatPurposeSummary(docs.detail.classification)} ·{' '}
                          <strong>Origin:</strong> {formatOriginSummary(docs.detail.classification)}{' '}
                          · <strong>Clutter:</strong>{' '}
                          {docs.detail.classification.effectiveIsClutter
                            ? 'Clutter candidate'
                            : 'Visible'}
                        </p>

                        <p
                          className="documents-preview-meta"
                          data-testid="doc-classify-provenance-meta"
                        >
                          <strong>State:</strong>{' '}
                          {!docs.detail.classification.isClassified
                            ? 'Unclassified'
                            : docs.detail.classification.isStale
                              ? 'Stale classification (needs reclassification)'
                              : 'Classified'}{' '}
                          · <strong>Confidence:</strong> {docs.detail.classification.confidenceBand}
                          {docs.detail.classification.machineRuleVersion
                            ? ` · Rule: ${docs.detail.classification.machineRuleVersion}`
                            : ''}
                          {docs.detail.classification.machineTextSourceKind
                            ? ` · Source: ${docs.detail.classification.machineTextSourceKind}`
                            : ''}
                          {docs.detail.classification.hasPersonalVeto
                            ? ' · Personal-protection veto active'
                            : ''}
                        </p>

                        {docs.detail.classification.uncertaintyReasons.length > 0 && (
                          <p
                            className="documents-preview-meta"
                            data-testid="doc-classify-uncertainty"
                          >
                            <strong>Uncertainty:</strong>{' '}
                            {docs.detail.classification.uncertaintyReasons.join(', ')}
                          </p>
                        )}

                        {docs.detail.classification.hasStaleOverride && (
                          <div
                            className="notice"
                            role="note"
                            data-testid="doc-classify-stale-override-note"
                          >
                            A previous user override became stale after file content changed.
                          </div>
                        )}

                        {docs.detail.classification.hasUnverifiedOverride && (
                          <div
                            className="notice"
                            role="note"
                            data-testid="doc-classify-unverified-override-note"
                          >
                            A previous user override is pending hash verification on this
                            observation.
                          </div>
                        )}

                        {docs.detail.classification.evidence &&
                          docs.detail.classification.evidence.length > 0 && (
                            <ul
                              className="documents-evidence-list"
                              data-testid="doc-classify-evidence-list"
                            >
                              {docs.detail.classification.evidence.map((ev, idx) => (
                                <li key={`${ev.ruleId}-${idx}`}>
                                  <code>{ev.ruleId}</code> ({ev.axis}: {ev.targetLabel}) —{' '}
                                  {ev.summary}
                                </li>
                              ))}
                            </ul>
                          )}

                        {docs.overrideAckNotice && (
                          <div
                            className={`notice${docs.overrideAckNotice.ok && !docs.overrideAckNotice.persistencePending ? '' : ' notice-error'}`}
                            role={docs.overrideAckNotice.ok ? 'status' : 'alert'}
                            data-testid="doc-classify-override-notice"
                          >
                            <span>{docs.overrideAckNotice.message}</span>
                            <button
                              type="button"
                              className="btn btn-secondary"
                              onClick={docs.dismissOverrideNotice}
                            >
                              Dismiss
                            </button>
                          </div>
                        )}

                        <div className="documents-detail-actions">
                          {docs.detail.classification.effectiveIsClutter && (
                            <button
                              type="button"
                              className="btn btn-primary"
                              data-testid="doc-classify-not-clutter-btn"
                              disabled={docs.isSavingOverride}
                              onClick={() =>
                                void docs.setClassificationOverride({
                                  fileLocationId: docs.detail!.fileLocationId,
                                  expectedRevision: docs.detail!.classification!.contentRevision,
                                  expectedOverrideVersion:
                                    docs.detail!.classification!.overrideVersion,
                                  purposeLabels: docs.detail!.classification!.hasOverride
                                    ? docs.detail!.classification!.effectivePurposeLabels
                                    : null,
                                  originLabels: docs.detail!.classification!.hasOverride
                                    ? docs.detail!.classification!.effectiveOriginLabels
                                    : null,
                                  clutterOverride: 'force_keep'
                                })
                              }
                            >
                              Not clutter — Always show
                            </button>
                          )}

                          <button
                            type="button"
                            className="btn btn-secondary"
                            data-testid="doc-classify-edit-btn"
                            onClick={() =>
                              openOverrideEditor(
                                docs.detail!.classification!,
                                docs.detail!.fileLocationId
                              )
                            }
                          >
                            Edit classification
                          </button>

                          {(docs.detail.classification.hasOverride ||
                            docs.detail.classification.hasStaleOverride ||
                            docs.detail.classification.hasUnverifiedOverride) && (
                            <button
                              type="button"
                              className="btn btn-secondary"
                              data-testid="doc-classify-reset-override-btn"
                              disabled={docs.isSavingOverride}
                              onClick={() =>
                                void docs.resetClassificationOverride({
                                  fileLocationId: docs.detail!.fileLocationId,
                                  expectedRevision: docs.detail!.classification!.contentRevision,
                                  expectedOverrideVersion:
                                    docs.detail!.classification!.overrideVersion
                                })
                              }
                            >
                              Reset to automatic
                            </button>
                          )}
                        </div>

                        {editingOverrideDocId === docs.detail.fileLocationId && (
                          <div
                            className="documents-override-editor"
                            data-testid="doc-classify-override-editor"
                          >
                            <fieldset className="documents-override-fieldset">
                              <legend>Purpose labels</legend>
                              {PURPOSE_LABELS.map((p) => (
                                <label key={p.value} className="documents-override-checkbox">
                                  <input
                                    type="checkbox"
                                    checked={editPurposeLabels.includes(p.value)}
                                    onChange={(e) => {
                                      setEditPurposeLabels((prev) =>
                                        e.target.checked
                                          ? [...prev, p.value]
                                          : prev.filter((v) => v !== p.value)
                                      )
                                    }}
                                  />
                                  {p.label}
                                </label>
                              ))}
                            </fieldset>

                            <fieldset className="documents-override-fieldset">
                              <legend>Origin labels</legend>
                              {ORIGIN_LABELS.map((o) => (
                                <label key={o.value} className="documents-override-checkbox">
                                  <input
                                    type="checkbox"
                                    checked={editOriginLabels.includes(o.value)}
                                    onChange={(e) => {
                                      setEditOriginLabels((prev) =>
                                        e.target.checked
                                          ? [...prev, o.value]
                                          : prev.filter((v) => v !== o.value)
                                      )
                                    }}
                                  />
                                  {o.label}
                                </label>
                              ))}
                            </fieldset>

                            <label className="documents-override-clutter-select">
                              Clutter visibility override
                              <select
                                data-testid="doc-classify-override-clutter-select"
                                value={editClutterOverride}
                                onChange={(e) =>
                                  setEditClutterOverride(e.target.value as DocumentClutterOverride)
                                }
                              >
                                <option value="inherit">Automatic (inherit rules)</option>
                                <option value="force_keep">Always show (not clutter)</option>
                                <option value="force_clutter">Mark as clutter</option>
                              </select>
                            </label>

                            <div className="documents-detail-actions">
                              <button
                                type="button"
                                className="btn btn-primary"
                                data-testid="doc-classify-save-override-btn"
                                disabled={docs.isSavingOverride}
                                onClick={async () => {
                                  const ack = await docs.setClassificationOverride({
                                    fileLocationId: docs.detail!.fileLocationId,
                                    expectedRevision: docs.detail!.classification!.contentRevision,
                                    expectedOverrideVersion:
                                      docs.detail!.classification!.overrideVersion,
                                    purposeLabels: editPurposeLabels,
                                    originLabels: editOriginLabels,
                                    clutterOverride: editClutterOverride
                                  })
                                  if (ack?.ok) {
                                    setEditingOverrideDocId(null)
                                  }
                                }}
                              >
                                Save override
                              </button>
                              <button
                                type="button"
                                className="btn btn-secondary"
                                onClick={() => setEditingOverrideDocId(null)}
                              >
                                Cancel
                              </button>
                            </div>
                          </div>
                        )}
                      </section>
                    )}

                    <section
                      className="documents-preview-section"
                      aria-label="Text from scanned pages"
                      data-testid="document-ocr-section"
                    >
                      <div className="documents-preview-header">
                        <h4>Text from scanned pages</h4>
                        {docs.ocrPreview && docs.ocrPreview.extractedCharCount > 0 && (
                          <span className="documents-preview-meta">
                            {docs.ocrPreview.previewCharCount.toLocaleString()} /{' '}
                            {docs.ocrPreview.extractedCharCount.toLocaleString()} chars
                          </span>
                        )}
                      </div>

                      {docs.ocrState && (
                        <div data-testid="document-ocr-provenance">
                          <dl className="documents-detail-list">
                            <div className="documents-detail-row">
                              <dt>Status</dt>
                              <dd data-testid="document-detail-ocr-status">
                                {formatOcrStatusLabel(docs.ocrState.ocrStatus)}
                              </dd>
                            </div>
                            {docs.ocrState.pageCount !== null && (
                              <div className="documents-detail-row">
                                <dt>Pages read</dt>
                                <dd>
                                  {docs.ocrState.ocrPageCount} scanned / {docs.ocrState.pageCount}{' '}
                                  total
                                  {docs.ocrState.nativeOnlyPageCount > 0
                                    ? ` (${docs.ocrState.nativeOnlyPageCount} with embedded text)`
                                    : ''}
                                  {docs.ocrState.skippedBlankPageCount > 0
                                    ? ` (${docs.ocrState.skippedBlankPageCount} blank skipped)`
                                    : ''}
                                </dd>
                              </div>
                            )}
                          </dl>
                          {(docs.ocrState.ocrModelId ||
                            (docs.ocrState.extractionMethod &&
                              docs.ocrState.extractionMethod !== 'none') ||
                            docs.ocrState.meanConfidence !== null ||
                            docs.ocrState.extractedAtMs) && (
                            <details className="documents-disclosure-inline">
                              <summary>Recognition details</summary>
                              <dl className="documents-detail-list">
                                {docs.ocrState.ocrModelId && (
                                  <div className="documents-detail-row">
                                    <dt>Model</dt>
                                    <dd>
                                      {docs.ocrState.ocrModelId} (
                                      {docs.ocrState.ocrLanguage ?? 'eng'})
                                      {docs.ocrState.recipeVersion
                                        ? ` · ${docs.ocrState.recipeVersion}`
                                        : ''}
                                    </dd>
                                  </div>
                                )}
                                {docs.ocrState.extractionMethod &&
                                  docs.ocrState.extractionMethod !== 'none' && (
                                    <div className="documents-detail-row">
                                      <dt>Method</dt>
                                      <dd>{docs.ocrState.extractionMethod}</dd>
                                    </div>
                                  )}
                                {docs.ocrState.meanConfidence !== null && (
                                  <div className="documents-detail-row">
                                    <dt>Average confidence</dt>
                                    <dd>{Math.round(docs.ocrState.meanConfidence)}%</dd>
                                  </div>
                                )}
                                {docs.ocrState.extractedAtMs && (
                                  <div className="documents-detail-row">
                                    <dt>Recorded</dt>
                                    <dd>{formatTimestampOrUnknown(docs.ocrState.extractedAtMs)}</dd>
                                  </div>
                                )}
                              </dl>
                            </details>
                          )}
                        </div>
                      )}

                      {docs.isOcrPreviewLoading && (
                        <p className="documents-detail-status" role="status">
                          Loading scanned text…
                        </p>
                      )}

                      {docs.ocrPreviewError && (
                        <div className="notice notice-error" role="alert">
                          {docs.ocrPreviewError}
                        </div>
                      )}

                      {!docs.isOcrPreviewLoading && !docs.ocrPreviewError && docs.ocrPreview && (
                        <>
                          {(docs.ocrPreview.truncated || docs.ocrPreview.previewTruncated) && (
                            <div
                              className="documents-truncation-notice"
                              role="note"
                              data-testid="document-ocr-truncated-notice"
                            >
                              <strong>Truncated:</strong>{' '}
                              {docs.ocrPreview.truncationReason ??
                                'Showing the beginning of the scanned text.'}
                            </div>
                          )}

                          {docs.ocrPreview.extractedText !== null &&
                          docs.ocrPreview.extractedText.length > 0 ? (
                            <>
                              <div className="extracted-text-actions-row">
                                <CopyTextButton
                                  text={docs.ocrPreview.extractedText}
                                  testId="document-copy-ocr-text-btn"
                                  ariaLabel="Copy document scanned text"
                                />
                              </div>
                              <pre
                                className="documents-extracted-text"
                                data-testid="document-ocr-text-preview"
                              >
                                {docs.ocrPreview.extractedText}
                              </pre>
                            </>
                          ) : (
                            <p
                              className="documents-preview-empty"
                              data-testid="document-ocr-empty-state"
                            >
                              {docs.ocrPreview.statusDetail ??
                                (docs.ocrPreview.ocrStatus === 'not_processed'
                                  ? 'Scanned text has not been read yet. Use "Make documents searchable" with "Read scanned pages" enabled.'
                                  : `No scanned text available (${formatOcrStatusLabel(docs.ocrPreview.ocrStatus)}).`)}
                            </p>
                          )}
                        </>
                      )}
                    </section>
                  </>
                )}
              </aside>
            </>
          )}
        </div>
      )}
      {(canBrowse ||
        isJobRunning ||
        isJobPausedOrInterrupted ||
        isOcrRunning ||
        isOcrPausedOrInterrupted ||
        isClsRunning ||
        isClsPausedOrInterrupted ||
        isDocSemRunning ||
        isDocSemPausedOrInterrupted ||
        isDocSemModelBusy ||
        isOcrModelInstalling) && (
        <details className="documents-disclosure" data-testid="documents-tools">
          <summary>Organize by category (optional)</summary>
          <div className="documents-disclosure-body">
            <p className="documents-subtitle" style={{ marginTop: 0 }}>
              Automatically group documents into helpful categories like receipts, bills, and
              manuals so they are easier to filter. You can change any category anytime.
            </p>
            <div className="documents-ocr-panel-row" style={{ alignItems: 'center', gap: '12px' }}>
              <div className="documents-ocr-model-actions">
                {!isClsRunning && !isClsPausedOrInterrupted && (
                  <button
                    type="button"
                    className="btn btn-secondary"
                    data-testid="documents-classify-start-btn"
                    aria-label="Suggest document categories"
                    onClick={() => void docs.startClassification('unclassified_or_stale', false)}
                  >
                    Suggest categories
                  </button>
                )}
                {isClsRunning && (
                  <>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      data-testid="documents-classify-pause-btn"
                      onClick={() => void docs.pauseClassification()}
                    >
                      Pause
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      data-testid="documents-classify-cancel-btn"
                      onClick={() => void docs.cancelClassification()}
                    >
                      Cancel
                    </button>
                  </>
                )}
                {isClsPausedOrInterrupted && (
                  <>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      data-testid="documents-classify-resume-btn"
                      onClick={() => void docs.resumeClassification()}
                    >
                      Resume
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      data-testid="documents-classify-cancel-btn"
                      onClick={() => void docs.cancelClassification()}
                    >
                      Cancel
                    </button>
                  </>
                )}
              </div>
            </div>
            {isClsRunning && clsProgress && (
              <div
                className="documents-ocr-coverage-row"
                data-testid="documents-classify-progress"
                role="status"
              >
                <span>
                  Organizing documents… {clsProgress.processedItems} of {clsProgress.totalItems}{' '}
                  completed.
                </span>
              </div>
            )}
            {docs.classificationActionError && (
              <div
                className="notice notice-error"
                role="alert"
                data-testid="doc-classify-error-notice"
              >
                <strong>Could not organize categories:</strong> {docs.classificationActionError}
              </div>
            )}
            <p className="documents-subtitle" style={{ marginBottom: 0 }}>
              Need to rebuild document search or manage offline model files? Open Settings →
              Advanced.
            </p>
          </div>
        </details>
      )}
    </section>
  )
}
