import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import { DocVisualSearchSection } from './DocVisualSearchSection'
import { VideoSearchSection } from './VideoSearchSection'
import {
  AlertCircle,
  ExternalLink,
  FileImage,
  FileText,
  LayoutGrid,
  List,
  Loader2,
  RotateCcw,
  SlidersHorizontal,
  X
} from 'lucide-react'
import type {
  NavigationTab,
  PhotoFileTypeBasis,
  PhotoItem,
  UnifiedSearchModality
} from '../../../shared/validation/ipc-schemas'
import type { PeopleLookupMatchDto } from '../../../shared/validation/people-ipc-schemas'
import type { UnifiedModalityPhase, UseUnifiedSearchResult } from '../hooks/useUnifiedSearch'
import { useFocusTrap } from '../hooks/useFocusTrap'
import { useMediaQuery } from '../hooks/useMediaQuery'
import { formatFileSize, formatResultsHeading } from '../utils/search-results'
import { getDocumentFileType } from './DocumentThumbnail'
import {
  HighlightedPlainText,
  LibraryDocumentCard,
  LibraryPhotoCard,
  getPhotoTypeLabel
} from './LibraryItemCards'
import { MediaViewerModal } from './MediaViewerModal'
import { SearchFilterChips, hasAnyVisibleInterpretedChip } from './search/SearchFilterChips'
import { IdentityDisambiguationCard } from './search/IdentityDisambiguationCard'
import { PortraitCropImage } from './people/PeopleMedia'

export interface UnifiedSearchPanelProps {
  readonly search: UseUnifiedSearchResult
  readonly isMobileViewport: boolean
  readonly isBackgroundHidden?: boolean
  readonly onNavigateTab: (tab: NavigationTab) => void
  readonly onSelectIdentity?: (identityId: string) => void
  readonly onFindSimilarPhoto?: (photo: PhotoItem) => void
  readonly onEnablePhotoSearch?: () => void
  readonly onEnableDocumentSearch?: () => void
  readonly onPeopleUpdated?: () => void
  readonly onFavoriteUpdated?: () => void
}

type SelectedResultDetail =
  | { readonly kind: 'photo'; readonly id: number }
  | { readonly kind: 'document'; readonly id: number }

function formatLatency(ms: number): string {
  if (!Number.isFinite(ms)) return '0 ms'
  return `${Math.round(ms)} ms`
}

function ModalitySetupOrErrorNotice({
  kind,
  phase,
  errorMessage,
  onNavigateTab,
  onEnableDirect,
  onRetry
}: {
  readonly kind: 'photos' | 'documents'
  readonly phase: UnifiedModalityPhase
  readonly errorMessage: string | null
  readonly onNavigateTab: (tab: NavigationTab) => void
  readonly onEnableDirect?: () => void
  readonly onRetry: () => void
}): ReactElement | null {
  if (phase === 'idle' || phase === 'ready') return null

  if (phase === 'loading') {
    return (
      <div className="unified-inline-status" role="status">
        <Loader2 size={15} className="spin" aria-hidden="true" />
        <span>
          {kind === 'photos' ? 'Searching photo contents…' : 'Searching inside documents…'}
        </span>
      </div>
    )
  }

  if (phase === 'unprovisioned') {
    return (
      <div className="notice unified-modality-notice" role="status">
        <AlertCircle size={15} aria-hidden="true" />
        <div>
          <strong>
            {kind === 'photos' ? 'Turn on Smart Photo Search' : 'Turn on Smart Document Search'}
          </strong>
          <p>
            {kind === 'photos'
              ? 'Matches by file name or recognized people and pets are shown. Turn on Smart Photo Search once to find pictures by what they show (about 156 MB, works offline, stays on this computer).'
              : 'Filename matches are shown. Turn on Smart Document Search once to search words inside PDFs, Word files, and scanned pages (about 39 MB, works offline, stays on this computer).'}
          </p>
        </div>
        {onEnableDirect ? (
          <button
            type="button"
            className="btn btn-primary btn-sm"
            data-testid={
              kind === 'photos'
                ? 'unified-enable-photo-search-btn'
                : 'unified-enable-doc-search-btn'
            }
            onClick={onEnableDirect}
          >
            {kind === 'photos' ? 'Turn on Smart Photo Search' : 'Turn on Smart Document Search'}
          </button>
        ) : (
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => onNavigateTab(kind === 'photos' ? 'photos' : 'documents')}
          >
            {kind === 'photos' ? 'Set up photo search' : 'Set up content search'}
          </button>
        )}
      </div>
    )
  }

  if (phase === 'corrupt') {
    return (
      <div className="notice notice-error unified-modality-notice" role="alert">
        <AlertCircle size={15} aria-hidden="true" />
        <div>
          <strong>
            {kind === 'photos'
              ? 'Photo search needs setup again.'
              : 'Document content search needs setup again.'}
          </strong>
          <p>Open setup to repair search on this computer.</p>
        </div>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={() => onNavigateTab(kind === 'photos' ? 'photos' : 'documents')}
        >
          {kind === 'photos' ? 'Open Photos' : 'Open Documents'}
        </button>
      </div>
    )
  }

  const label = kind === 'photos' ? 'Photo' : 'Document'
  if (phase === 'cancelled') {
    return (
      <div
        className="notice unified-modality-notice"
        role="status"
        data-testid={kind === 'photos' ? 'unified-photos-cancelled' : 'unified-documents-cancelled'}
      >
        <AlertCircle size={15} aria-hidden="true" />
        <div>
          <strong>{label} search paused</strong>
          <p>Filename matches remain available. You can resume content search anytime.</p>
        </div>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          data-testid={
            kind === 'photos' ? 'unified-photos-retry-btn' : 'unified-documents-retry-btn'
          }
          onClick={onRetry}
        >
          {kind === 'photos' ? 'Resume Photos' : 'Resume Documents'}
        </button>
      </div>
    )
  }

  const heading =
    phase === 'timed_out'
      ? `${label} content search timed out`
      : phase === 'overloaded'
        ? `${label} search is busy`
        : `${label} content search failed`
  const description =
    'Other healthy results and filename matches remain available. You can retry content search.'

  return (
    <div
      className="notice notice-error unified-modality-notice"
      role="alert"
      data-testid={
        kind === 'photos' ? `unified-photos-status-${phase}` : `unified-documents-status-${phase}`
      }
    >
      <AlertCircle size={15} aria-hidden="true" />
      <div>
        <strong>{heading}</strong>
        <p>{description}</p>
        {errorMessage && (
          <details>
            <summary>Details</summary>
            <p>{errorMessage}</p>
          </details>
        )}
      </div>
      <button
        type="button"
        className="btn btn-secondary btn-sm"
        data-testid={kind === 'photos' ? 'unified-photos-retry-btn' : 'unified-documents-retry-btn'}
        onClick={onRetry}
      >
        {kind === 'photos' ? 'Retry Photos' : 'Retry Documents'}
      </button>
    </div>
  )
}

export function UnifiedSearchPanel({
  search,
  isMobileViewport,
  isBackgroundHidden = false,
  onNavigateTab,
  onSelectIdentity,
  onFindSimilarPhoto,
  onEnablePhotoSearch,
  onEnableDocumentSearch,
  onPeopleUpdated,
  onFavoriteUpdated
}: UnifiedSearchPanelProps): ReactElement {
  const isNarrowMedia = useMediaQuery('(max-width: 900px)')
  const isNarrowViewport = isNarrowMedia || isMobileViewport
  const [selectedDetail, setSelectedDetail] = useState<SelectedResultDetail | null>(null)
  const [loadedDocPreviewText, setLoadedDocPreviewText] = useState<{
    readonly fileLocationId: number
    readonly text: string | null
  } | null>(null)
  const [docVisualStatus, setDocVisualStatus] = useState<{
    readonly count: number
    readonly totalCount: number | null
    readonly matchedIds: ReadonlySet<number>
    readonly searching: boolean
    readonly error: string | null
    readonly cancelled?: boolean
  }>({
    count: 0,
    totalCount: null,
    matchedIds: new Set<number>(),
    searching: false,
    error: null,
    cancelled: false
  })
  const [videoSearchStatus, setVideoSearchStatus] = useState<{
    readonly count: number
    readonly totalCount: number | null
    readonly matchedIds: ReadonlySet<number>
    readonly searching: boolean
    readonly error: string | null
    readonly cancelled: boolean
  }>({
    count: 0,
    totalCount: null,
    matchedIds: new Set<number>(),
    searching: false,
    error: null,
    cancelled: false
  })
  const [standaloneVideo, setStandaloneVideo] = useState<{
    readonly item: PhotoItem
    readonly seekMs: number | null
  } | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [peopleLookupError, setPeopleLookupError] = useState<string | null>(null)
  const [lookupResult, setLookupResult] = useState<{
    readonly query: string
    readonly items: readonly PeopleLookupMatchDto[]
  } | null>(null)
  const submittedTrimmed = search.submittedQuery.trim()
  const matchedPeople =
    search.hasActiveSearch && submittedTrimmed && lookupResult?.query === submittedTrimmed
      ? lookupResult.items
      : []
  const [viewerPhotoId, setViewerPhotoId] = useState<number | null>(null)
  const [openingDoc, setOpeningDoc] = useState(false)
  const [openDocError, setOpenDocError] = useState<string | null>(null)

  const detailsDrawerRef = useRef<HTMLElement>(null)
  const lastDetailTriggerRef = useRef<HTMLButtonElement | null>(null)
  const lastViewerTriggerRef = useRef<HTMLElement | null>(null)
  const photosGridRef = useRef<HTMLUListElement | null>(null)
  const docsGridRef = useRef<HTMLUListElement | null>(null)
  const pendingPhotoAppendFocusRef = useRef<number | null>(null)
  const pendingDocAppendFocusRef = useRef<number | null>(null)

  const photosActive = search.modality !== 'documents'
  const docsActive = search.modality !== 'photos'
  const displayedPhotos = search.photos.displayedItems
  const displayedDocs = search.documents.displayedItems
  const photoItemsForViewer = useMemo(
    () => displayedPhotos.map((entry) => entry.photo),
    [displayedPhotos]
  )

  const selectedPhotoItem =
    selectedDetail?.kind === 'photo'
      ? (displayedPhotos.find((entry) => entry.id === selectedDetail.id) ?? null)
      : null
  const selectedDocItem =
    selectedDetail?.kind === 'document'
      ? (displayedDocs.find((entry) => entry.fileLocationId === selectedDetail.id) ?? null)
      : null
  const isDetailVisible = selectedPhotoItem !== null || selectedDocItem !== null
  const resolvedViewerIndex =
    viewerPhotoId !== null
      ? (() => {
          const idx = displayedPhotos.findIndex((entry) => entry.id === viewerPhotoId)
          return idx >= 0 ? idx : null
        })()
      : null

  const showBothSections =
    search.modality === 'all' && displayedPhotos.length > 0 && displayedDocs.length > 0

  const closeDetails = useCallback(() => {
    setSelectedDetail(null)
    setOpenDocError(null)
  }, [])

  useFocusTrap({
    isOpen: isDetailVisible,
    isModal: isNarrowViewport,
    isActive: isDetailVisible && resolvedViewerIndex === null && !isBackgroundHidden,
    containerRef: detailsDrawerRef,
    onClose: closeDetails,
    restoreFocusTo: () => lastDetailTriggerRef.current
  })

  // Load extracted text preview on demand for filename-only documents opened in Details
  useEffect(() => {
    if (!selectedDocItem || selectedDocItem.excerpt) return
    const targetId = selectedDocItem.fileLocationId
    const getPreview = window.api?.getDocumentPreview
    if (typeof getPreview !== 'function') return
    let active = true
    void getPreview({ fileLocationId: targetId })
      .then((res) => {
        if (!active) return
        setLoadedDocPreviewText({
          fileLocationId: targetId,
          text: res.preview?.extractedText ?? null
        })
      })
      .catch(() => {})
    return () => {
      active = false
    }
  }, [selectedDocItem])

  useEffect(() => {
    const q = search.submittedQuery.trim()
    if (!search.hasActiveSearch || !q || typeof window.api?.lookupNamedIdentities !== 'function') {
      return
    }
    let active = true
    void window.api
      .lookupNamedIdentities({ query: q, limit: 8 })
      .then((res) => {
        if (active) {
          setPeopleLookupError(null)
          setLookupResult({ query: q, items: res.items })
        }
      })
      .catch(() => {
        if (active) {
          setLookupResult({ query: q, items: [] })
          setPeopleLookupError('Could not check matching People & Pets right now.')
        }
      })
    return () => {
      active = false
    }
  }, [search.hasActiveSearch, search.submittedQuery])

  // Move focus cleanly to first newly appended card if Show more button unmounts
  useEffect(() => {
    const prevCount = pendingPhotoAppendFocusRef.current
    if (prevCount === null || displayedPhotos.length <= prevCount) return
    pendingPhotoAppendFocusRef.current = null
    if (document.activeElement && document.activeElement !== document.body) return
    const firstNew = displayedPhotos[prevCount]
    if (!firstNew) return
    const el = photosGridRef.current?.querySelector<HTMLButtonElement>(
      `[data-testid="unified-photo-open-${firstNew.id}"]`
    )
    el?.focus()
  }, [displayedPhotos])

  useEffect(() => {
    const prevCount = pendingDocAppendFocusRef.current
    if (prevCount === null || displayedDocs.length <= prevCount) return
    pendingDocAppendFocusRef.current = null
    if (document.activeElement && document.activeElement !== document.body) return
    const firstNew = displayedDocs[prevCount]
    if (!firstNew) return
    const el = docsGridRef.current?.querySelector<HTMLButtonElement>(
      `[data-testid="unified-doc-open-${firstNew.fileLocationId}"]`
    )
    el?.focus()
  }, [displayedDocs])

  const openDocumentFile = async (doc: {
    readonly fileLocationId: number
    readonly fileName: string
  }) => {
    setOpeningDoc(true)
    setOpenDocError(null)
    try {
      const result = await window.api.openDocument({ fileLocationId: doc.fileLocationId })
      if (result.error) setOpenDocError(result.error)
    } catch {
      setOpenDocError(`Personal Vault couldn’t open ${doc.fileName}.`)
    } finally {
      setOpeningDoc(false)
    }
  }

  const handleShowMorePhotos = () => {
    pendingPhotoAppendFocusRef.current = displayedPhotos.length
    search.showMorePhotos()
  }

  const handleShowMoreDocs = () => {
    pendingDocAppendFocusRef.current = displayedDocs.length
    search.showMoreDocuments()
  }

  const displayedPhotoIdSet = useMemo(
    () => new Set(displayedPhotos.map((p) => p.id)),
    [displayedPhotos]
  )
  const displayedDocIdSet = useMemo(
    () => new Set(displayedDocs.map((d) => d.fileLocationId)),
    [displayedDocs]
  )
  const extraDocVisualDisplayedCount = useMemo(() => {
    if (!docsActive) return 0
    let count = 0
    for (const id of docVisualStatus.matchedIds) {
      if (!displayedDocIdSet.has(id)) count += 1
    }
    return count
  }, [displayedDocIdSet, docVisualStatus.matchedIds, docsActive])
  const extraVideoDisplayedCount = useMemo(() => {
    if (!photosActive) return 0
    let count = 0
    for (const id of videoSearchStatus.matchedIds) {
      if (!displayedPhotoIdSet.has(id)) count += 1
    }
    return count
  }, [displayedPhotoIdSet, photosActive, videoSearchStatus.matchedIds])
  const headingIsLoading =
    search.combined.isLoadingInitial ||
    (docsActive && docVisualStatus.searching) ||
    (photosActive && videoSearchStatus.searching)
  const headingDisplayedCount =
    search.combined.displayedCount + extraDocVisualDisplayedCount + extraVideoDisplayedCount
  // Only report an exact combined sum when no separate visual-doc / video sections have
  // additional matches beyond the already deduplicated photo+doc streams (prevents cross-page
  // overlap from falsely inflating or shrinking totals on Show more).
  const headingExactTotal =
    search.combined.exactTotal !== null &&
    extraDocVisualDisplayedCount === 0 &&
    extraVideoDisplayedCount === 0 &&
    (!docsActive || (docVisualStatus.totalCount ?? 0) <= docVisualStatus.matchedIds.size) &&
    (!photosActive || (videoSearchStatus.totalCount ?? 0) <= videoSearchStatus.matchedIds.size)
      ? search.combined.exactTotal
      : null

  const headingText = formatResultsHeading({
    query: search.submittedQuery,
    isLoading: headingIsLoading,
    exactTotal: headingExactTotal,
    displayedCount: headingDisplayedCount
  })

  const photoResult = search.photos.semanticResponse?.result ?? null
  const docResult = search.documents.semanticResponse?.result ?? null
  const selectedPhotoFormatValue = search.photoFilters.onlyUnknownDetectedFormat
    ? '__unknown__'
    : (search.photoFilters.fileTypeValue ?? '')
  const photoFacetHasSelected =
    !search.photoFilters.fileTypeValue ||
    search.photoFileTypeFacets.some((f) => f.normalizedValue === search.photoFilters.fileTypeValue)
  const docFacetHasSelected =
    !search.documentFilters.extensionFilter ||
    search.docExtensionFacets.some((f) => f.extension === search.documentFilters.extensionFilter)

  const hasDiagnostics = Boolean(
    photoResult ||
    docResult ||
    search.photos.semanticErrorMessage ||
    search.documents.semanticErrorMessage
  )

  const photosPendingCount = (photoResult?.unindexedCount ?? 0) + (photoResult?.staleCount ?? 0)
  const docsPendingCount =
    (docResult?.coverage.unindexedTracks ?? 0) + (docResult?.coverage.staleTracks ?? 0)
  const showPendingPreparationNotice =
    search.hasActiveSearch &&
    ((photosActive && photosPendingCount > 0) || (docsActive && docsPendingCount > 0))
  const showPartialResultsNotice =
    search.hasActiveSearch &&
    ((photosActive &&
      Boolean(
        photoResult &&
        (photoResult.truncated ||
          photoResult.corruptCount > 0 ||
          Boolean(search.photos.interpretedFilters?.visualFallback))
      )) ||
      (docsActive &&
        Boolean(docResult && (docResult.queryTruncated || docResult.corruptChunkCount > 0))))

  const showEmptyResults =
    !search.isSearchingAny &&
    !(docsActive && docVisualStatus.searching) &&
    !(photosActive && videoSearchStatus.searching) &&
    !(docsActive && docVisualStatus.error) &&
    !(docsActive && docVisualStatus.cancelled) &&
    !(photosActive && videoSearchStatus.error) &&
    !(photosActive && videoSearchStatus.cancelled) &&
    !search.photos.semanticErrorMessage &&
    !search.documents.semanticErrorMessage &&
    !search.photos.nameErrorMessage &&
    !search.documents.nameErrorMessage &&
    displayedPhotos.length === 0 &&
    displayedDocs.length === 0 &&
    (!docsActive || docVisualStatus.count === 0) &&
    (!photosActive || videoSearchStatus.count === 0)

  const detailDocText = selectedDocItem
    ? (selectedDocItem.excerpt ??
      (loadedDocPreviewText?.fileLocationId === selectedDocItem.fileLocationId
        ? loadedDocPreviewText.text
        : null))
    : null
  const opensInDraw =
    selectedDocItem?.extension.toLowerCase() === '.pdf' && navigator.userAgent.includes('Windows')

  const renderPhotosCollection = () => (
    <>
      <ul
        ref={photosGridRef}
        data-testid="unified-photos-grid"
        data-view={search.viewMode}
        className={
          search.viewMode === 'gallery'
            ? 'unified-photos-gallery-grid'
            : 'unified-results-list-view'
        }
        aria-label="Matching photos"
      >
        {displayedPhotos.map((item) => (
          <LibraryPhotoCard
            key={item.id}
            photo={item.photo}
            viewMode={search.viewMode}
            isSelected={selectedPhotoItem?.id === item.id}
            onFindSimilar={
              item.photo.mediaKind !== 'video' && onFindSimilarPhoto
                ? () => onFindSimilarPhoto(item.photo)
                : undefined
            }
            onOpenViewer={() => {
              if (document.activeElement instanceof HTMLElement) {
                lastViewerTriggerRef.current = document.activeElement
              }
              setViewerPhotoId(item.id)
            }}
            onOpenDetails={(btn) => {
              lastDetailTriggerRef.current = btn
              setSelectedDetail({ kind: 'photo', id: item.id })
            }}
          />
        ))}
      </ul>
      {search.photos.hasMore && (
        <div className="unified-show-more-row">
          <button
            type="button"
            className="btn btn-secondary"
            data-testid="unified-show-more-photos-btn"
            disabled={search.photos.isLoadingMore}
            onClick={handleShowMorePhotos}
          >
            {search.photos.isLoadingMore
              ? 'Loading more…'
              : showBothSections
                ? 'Show more photos'
                : 'Show more'}
          </button>
        </div>
      )}
    </>
  )

  const renderDocsCollection = () => (
    <>
      <ul
        ref={docsGridRef}
        data-testid="unified-docs-grid"
        data-view={search.viewMode}
        className={
          search.viewMode === 'gallery'
            ? 'documents-list documents-list--gallery'
            : 'unified-results-list-view'
        }
        aria-label="Matching documents"
      >
        {displayedDocs.map((item) => (
          <LibraryDocumentCard
            key={item.fileLocationId}
            item={item}
            query={search.submittedQuery}
            viewMode={search.viewMode}
            isSelected={selectedDocItem?.fileLocationId === item.fileLocationId}
            disabled={openingDoc}
            onOpenDocument={() => void openDocumentFile(item)}
            onOpenDetails={(btn) => {
              lastDetailTriggerRef.current = btn
              setOpenDocError(null)
              setSelectedDetail({ kind: 'document', id: item.fileLocationId })
            }}
          />
        ))}
      </ul>
      {search.documents.hasMore && (
        <div className="unified-show-more-row">
          <button
            type="button"
            className="btn btn-secondary"
            data-testid="unified-show-more-documents-btn"
            disabled={search.documents.isLoadingMore}
            onClick={handleShowMoreDocs}
          >
            {search.documents.isLoadingMore
              ? 'Loading more…'
              : showBothSections
                ? 'Show more documents'
                : 'Show more'}
          </button>
        </div>
      )}
    </>
  )

  return (
    <section
      className="unified-search-panel"
      data-testid="unified-search-panel"
      aria-label="Library search results"
    >
      {search.photos.interpretedFilters?.unsupportedNotice && search.modality !== 'documents' && (
        <p
          role="status"
          className="search-unsupported-notice"
          data-testid="unified-unsupported-notice"
        >
          {search.photos.interpretedFilters.unsupportedNotice}
        </p>
      )}
      {search.photos.subjectNotice &&
        !search.photos.clarification &&
        search.modality !== 'documents' && <p role="status">{search.photos.subjectNotice}</p>}
      {search.modality !== 'documents' &&
        hasAnyVisibleInterpretedChip(search.photos.interpretedFilters) &&
        search.photos.interpretedFilters && (
          <SearchFilterChips
            filters={search.photos.interpretedFilters}
            onRemoveField={search.clearInterpretedFilter}
            onRemoveSubject={search.removeSubjectFilter}
            onUpdateFilters={search.updateInterpretedFilters}
            onClearAll={search.clearSearch}
            testIdPrefix="unified-filter-chip"
          />
        )}
      {search.modality !== 'documents' && search.photos.interpretedFilters?.visualFallback && (
        <div
          className="search-clarification-card"
          role="status"
          data-testid="unified-visual-fallback-notice"
        >
          <p className="search-clarification-message">
            {search.photos.interpretedFilters.visualFallback.reason === 'model_unavailable' ? (
              <>
                Showing matching photos by name and saved details. The description{' '}
                <strong>
                  &ldquo;{search.photos.interpretedFilters.visualFallback.unevaluatedTerms}&rdquo;
                </strong>{' '}
                could not be checked yet because photo description search is not turned on.
              </>
            ) : search.photos.interpretedFilters.visualFallback.reason === 'not_indexed' ? (
              <>
                Showing matching photos by name and saved details. The description{' '}
                <strong>
                  &ldquo;{search.photos.interpretedFilters.visualFallback.unevaluatedTerms}&rdquo;
                </strong>{' '}
                could not be checked yet because these photos have not been prepared for description
                search.
              </>
            ) : (
              <>
                Checked {search.photos.interpretedFilters.visualFallback.indexedCount} of{' '}
                {search.photos.interpretedFilters.visualFallback.totalCandidateCount} matching
                photos for{' '}
                <strong>
                  &ldquo;{search.photos.interpretedFilters.visualFallback.unevaluatedTerms}&rdquo;
                </strong>
                . Remaining photos are still waiting to be prepared for description search.
              </>
            )}
          </p>
          {search.photos.interpretedFilters.visualFallback.reason === 'model_unavailable' &&
            onEnablePhotoSearch && (
              <div className="search-clarification-options">
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => void onEnablePhotoSearch()}
                >
                  Turn on description search
                </button>
              </div>
            )}
        </div>
      )}
      {search.modality !== 'documents' &&
        search.photos.clarification?.kind === 'disambiguate_subjects' &&
        search.photos.clarification.subjectGroups && (
          <IdentityDisambiguationCard
            groups={search.photos.clarification.subjectGroups}
            onSelectResolved={search.selectDisambiguatedSubjects}
            onCancel={search.clearSearch}
          />
        )}
      <div className="unified-search-header">
        <div className="unified-search-title-row">
          <h2 className="unified-search-heading" data-testid="unified-search-heading">
            {headingText}
          </h2>
          <div className="documents-view-toggle" role="group" aria-label="Results view">
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              aria-pressed={search.viewMode === 'gallery'}
              onClick={() => search.setViewMode('gallery')}
            >
              <LayoutGrid size={15} aria-hidden="true" /> Gallery
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              aria-pressed={search.viewMode === 'list'}
              onClick={() => search.setViewMode('list')}
            >
              <List size={15} aria-hidden="true" />
              List
            </button>
          </div>
        </div>

        <div className="unified-controls-row">
          <details
            className="unified-options unified-filters-disclosure"
            data-testid="unified-filters-disclosure"
          >
            <summary>{search.hasAnyQuickFilter ? 'Filters (active)' : 'Filters'}</summary>
            <div className="unified-quick-filters" aria-label="Search filters">
              <div className="unified-filter-group">
                <span className="unified-filter-legend">
                  <SlidersHorizontal size={12} aria-hidden="true" />
                  <span>Scope</span>
                </span>
                <div className="unified-filter-controls">
                  <select
                    className="unified-filter-select"
                    aria-label="File type"
                    data-testid="unified-scope-select"
                    value={search.modality}
                    onChange={(e) => search.setModality(e.target.value as UnifiedSearchModality)}
                  >
                    <option value="all">All items</option>
                    <option value="photos">Photos only</option>
                    <option value="documents">Documents only</option>
                  </select>
                </div>
              </div>

              {photosActive && (
                <fieldset className="unified-filter-group" aria-label="Photo filters">
                  <legend className="unified-filter-legend">Photos</legend>
                  <div className="unified-filter-controls">
                    <select
                      className="unified-filter-select"
                      aria-label="Photo format basis"
                      data-testid="unified-photo-format-basis"
                      value={search.photoFilters.fileTypeBasis}
                      onChange={(e) =>
                        search.updatePhotoFilters({
                          fileTypeBasis: e.target.value as PhotoFileTypeBasis,
                          fileTypeValue: null,
                          onlyUnknownDetectedFormat: false
                        })
                      }
                    >
                      <option value="detected_format">Detected format</option>
                      <option value="filename_extension">Filename extension</option>
                    </select>

                    <select
                      className="unified-filter-select"
                      aria-label="Photo format filter"
                      data-testid="unified-photo-format-value"
                      value={selectedPhotoFormatValue}
                      onChange={(e) => {
                        const val = e.target.value
                        if (val === '__unknown__') {
                          search.updatePhotoFilters({
                            fileTypeValue: null,
                            onlyUnknownDetectedFormat: true
                          })
                        } else {
                          search.updatePhotoFilters({
                            fileTypeValue: val || null,
                            onlyUnknownDetectedFormat: false
                          })
                        }
                      }}
                    >
                      <option value="">
                        {search.photoFilters.fileTypeBasis === 'detected_format'
                          ? 'All photo formats'
                          : 'All photo extensions'}
                      </option>
                      {search.photoFilters.fileTypeBasis === 'detected_format' && (
                        <option value="__unknown__">Unknown detected format</option>
                      )}
                      {!photoFacetHasSelected && search.photoFilters.fileTypeValue && (
                        <option value={search.photoFilters.fileTypeValue}>
                          {search.photoFilters.fileTypeValue}
                        </option>
                      )}
                      {search.photoFileTypeFacets.map((f) => (
                        <option key={f.normalizedValue} value={f.normalizedValue}>
                          {f.displayLabel} ({f.count})
                        </option>
                      ))}
                    </select>
                  </div>
                </fieldset>
              )}

              {docsActive && (
                <fieldset className="unified-filter-group" aria-label="Document filters">
                  <legend className="unified-filter-legend">Documents</legend>
                  <div className="unified-filter-controls">
                    <label className="unified-filter-checkbox">
                      <input
                        type="checkbox"
                        data-testid="unified-doc-hide-clutter"
                        aria-label="Hide clutter"
                        checked={search.documentFilters.clutterFilter === 'hide_clutter'}
                        onChange={(e) =>
                          search.updateDocumentFilters({
                            clutterFilter: e.target.checked ? 'hide_clutter' : 'show_all'
                          })
                        }
                      />
                      <span>Hide clutter</span>
                    </label>

                    <select
                      className="unified-filter-select"
                      aria-label="Document text source"
                      data-testid="unified-doc-text-source"
                      value={search.documentFilters.textSourceKindFilter ?? ''}
                      onChange={(e) => {
                        const val = e.target.value
                        search.updateDocumentFilters({
                          textSourceKindFilter: val === 'native' || val === 'ocr' ? val : null
                        })
                      }}
                    >
                      <option value="">All text sources</option>
                      <option value="native">Document text only</option>
                      <option value="ocr">Scanned pages only</option>
                    </select>

                    <select
                      className="unified-filter-select"
                      aria-label="Document extension"
                      data-testid="unified-doc-extension"
                      value={search.documentFilters.extensionFilter ?? ''}
                      onChange={(e) =>
                        search.updateDocumentFilters({
                          extensionFilter: e.target.value || null
                        })
                      }
                    >
                      <option value="">All doc extensions</option>
                      {!docFacetHasSelected && search.documentFilters.extensionFilter && (
                        <option value={search.documentFilters.extensionFilter}>
                          {search.documentFilters.extensionFilter}
                        </option>
                      )}
                      {search.docExtensionFacets.map((f) => (
                        <option key={f.extension || '__none__'} value={f.extension}>
                          {f.extension || '(no extension)'} ({f.count})
                        </option>
                      ))}
                    </select>
                  </div>
                </fieldset>
              )}

              <div className="unified-filter-links">
                {search.hasAnyQuickFilter && (
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    data-testid="unified-reset-filters-btn"
                    onClick={search.resetQuickFilters}
                  >
                    <RotateCcw size={13} aria-hidden="true" />
                    <span>Reset filters</span>
                  </button>
                )}
              </div>
            </div>
          </details>

          {hasDiagnostics && (
            <details
              className="unified-options unified-diagnostics"
              data-testid="unified-search-details"
            >
              <summary>Details</summary>
              <div className="unified-diagnostics-body">
                {photoResult && (
                  <p>
                    Photos search ({search.photos.semanticResponse?.modelId}):{' '}
                    {photoResult.totalMatched} content matches in{' '}
                    {formatLatency(photoResult.queryLatencyMs)}.
                    {photoResult.truncated &&
                      ` Query truncated to ${photoResult.tokenCount} CLIP tokens.`}
                    {photoResult.unindexedCount > 0 &&
                      ` ${photoResult.unindexedCount} unindexed photos.`}
                    {photoResult.staleCount > 0 &&
                      ` ${photoResult.staleCount} stale photo embeddings.`}
                    {photoResult.corruptCount > 0 &&
                      ` ${photoResult.corruptCount} corrupt embeddings excluded.`}
                  </p>
                )}
                {docResult && (
                  <p>
                    Document content search ({search.documents.semanticResponse?.modelId}):{' '}
                    {docResult.totalMatched} content matches in{' '}
                    {formatLatency(docResult.queryLatencyMs)}.
                    {docResult.queryTruncated &&
                      ` Query truncated at ${docResult.queryTokenCount} BGE tokens.`}
                    {docResult.coverage.unindexedTracks > 0 &&
                      ` ${docResult.coverage.unindexedTracks} unindexed document tracks.`}
                    {docResult.coverage.staleTracks > 0 &&
                      ` ${docResult.coverage.staleTracks} stale document tracks.`}
                    {docResult.corruptChunkCount > 0 &&
                      ` ${docResult.corruptChunkCount} corrupt chunks excluded.`}
                  </p>
                )}
                {(search.photos.semanticErrorMessage || search.documents.semanticErrorMessage) && (
                  <p>
                    {[search.photos.semanticErrorMessage, search.documents.semanticErrorMessage]
                      .filter(Boolean)
                      .join(' · ')}
                  </p>
                )}
              </div>
            </details>
          )}
        </div>

        <div
          className="visually-hidden"
          role="status"
          aria-live="polite"
          data-testid="unified-live-status"
        >
          {search.statusAnnouncement}
        </div>
      </div>

      {openDocError && (
        <div className="notice notice-error" role="alert">
          {openDocError}
        </div>
      )}

      <div className={`unified-workspace${isDetailVisible ? ' has-drawer' : ''}`}>
        <div className="unified-results-main">
          {photosActive && matchedPeople.length > 0 && onSelectIdentity && (
            <div className="unified-people-strip" data-testid="unified-people-strip">
              <span className="unified-people-strip-label">People &amp; Pets:</span>
              {matchedPeople.map((person) => {
                const label = person.displayName || 'Named profile'
                const subtitle = person.matchedAlias
                  ? `aka ${person.matchedAlias}`
                  : `${person.photoCount}`
                return (
                  <button
                    key={person.id}
                    type="button"
                    className="unified-people-pill"
                    data-testid={`unified-person-pill-${person.id}`}
                    onClick={() => onSelectIdentity(person.id)}
                  >
                    <span className="unified-people-pill-avatar">
                      <PortraitCropImage
                        fileLocationId={person.preferredFileLocationId}
                        bbox={person.preferredBbox}
                        alt={label}
                        fallbackLabel={label}
                        kind={person.kind}
                        sizePx={56}
                      />
                    </span>
                    <span>
                      <strong>{label}</strong> <small>({subtitle})</small>
                    </span>
                  </button>
                )
              })}
            </div>
          )}
          {photosActive && peopleLookupError && (
            <div className="notice" role="status" data-testid="unified-people-lookup-error">
              <p>{peopleLookupError}</p>
            </div>
          )}
          {photosActive && search.photos.nameErrorMessage && (
            <div
              className="notice notice-error"
              role="alert"
              data-testid="unified-photos-name-error"
            >
              <p>{search.photos.nameErrorMessage}</p>
            </div>
          )}
          {docsActive && search.documents.nameErrorMessage && (
            <div className="notice notice-error" role="alert" data-testid="unified-docs-name-error">
              <p>{search.documents.nameErrorMessage}</p>
            </div>
          )}
          {actionError && (
            <div className="empty-state-card" role="alert" data-testid="unified-action-error">
              <p>{actionError}</p>
            </div>
          )}
          {search.hasActiveSearch && (
            <>
              {docsActive && (
                <DocVisualSearchSection
                  query={search.submittedQuery}
                  hideWhenIdleNoMatches
                  onSelectDocument={(fileLocationId) => {
                    setActionError(null)
                    void window.api?.openDocument({ fileLocationId }).catch(() => {
                      setActionError(
                        'Could not open that document. It may have been moved or removed.'
                      )
                    })
                  }}
                  onStatusChange={setDocVisualStatus}
                />
              )}
              {photosActive && (
                <VideoSearchSection
                  query={search.submittedQuery}
                  onStatusChange={setVideoSearchStatus}
                  onPlayVideoAt={(match, triggerEl) => {
                    setActionError(null)
                    lastViewerTriggerRef.current =
                      triggerEl ??
                      (document.activeElement instanceof HTMLElement
                        ? document.activeElement
                        : null)
                    const existing = displayedPhotos.find((p) => p.id === match.fileLocationId)
                    const realItem = match.mediaItem ?? existing?.photo
                    if (!realItem) {
                      setActionError(
                        'Could not load video details from your catalog. Please refresh search.'
                      )
                      return
                    }
                    setStandaloneVideo({ item: realItem, seekMs: match.bestTimestampMs })
                  }}
                />
              )}
            </>
          )}
          {showPendingPreparationNotice && (
            <div
              className="unified-inline-status"
              role="status"
              data-testid="unified-preparing-files-notice"
            >
              <span>
                Some files are still being prepared for search
                {photosActive && photosPendingCount > 0
                  ? ` (${photosPendingCount.toLocaleString()} photo${photosPendingCount === 1 ? '' : 's'})`
                  : ''}
                {photosActive && photosPendingCount > 0 && docsActive && docsPendingCount > 0
                  ? ' and'
                  : ''}
                {docsActive && docsPendingCount > 0
                  ? ` (${docsPendingCount.toLocaleString()} document text source${docsPendingCount === 1 ? '' : 's'})`
                  : ''}
                . More results may appear once preparation finishes.
              </span>
            </div>
          )}
          {showPartialResultsNotice && (
            <div
              className="unified-inline-status"
              role="status"
              data-testid="unified-partial-results-notice"
            >
              <span>
                Showing partial results. Some items or query text could not be fully checked.
              </span>
            </div>
          )}
          {showEmptyResults && (!photosActive || matchedPeople.length === 0) ? (
            <>
              <div className="empty-state-card" data-testid="unified-empty-results">
                <h3 className="empty-title">No matching items</h3>
                <p className="empty-description">
                  Try another search term, clear your filters, or set up content search to match
                  inside photos and documents.
                </p>
                <div className="unified-empty-actions">
                  {search.hasAnyQuickFilter && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={search.resetQuickFilters}
                    >
                      Reset filters
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={search.clearSearch}
                  >
                    Clear search
                  </button>
                </div>
              </div>
              {photosActive && (
                <ModalitySetupOrErrorNotice
                  kind="photos"
                  phase={search.photos.semanticPhase}
                  errorMessage={search.photos.semanticErrorMessage}
                  onNavigateTab={onNavigateTab}
                  onEnableDirect={onEnablePhotoSearch}
                  onRetry={search.retryPhotos}
                />
              )}
              {docsActive && (
                <ModalitySetupOrErrorNotice
                  kind="documents"
                  phase={search.documents.semanticPhase}
                  errorMessage={search.documents.semanticErrorMessage}
                  onNavigateTab={onNavigateTab}
                  onEnableDirect={onEnableDocumentSearch}
                  onRetry={search.retryDocuments}
                />
              )}
            </>
          ) : showBothSections ? (
            <div className="unified-stacked-sections">
              <section
                id="unified-photos-section"
                className="unified-modality-section"
                data-testid="unified-photos-section"
                aria-labelledby="unified-photos-heading"
              >
                <div className="unified-section-header">
                  <h3 id="unified-photos-heading" className="unified-section-title">
                    <FileImage size={16} aria-hidden="true" />
                    <span>Photos</span>
                  </h3>
                  <span className="unified-section-count">
                    {search.photos.exactTotal !== null
                      ? `${search.photos.exactTotal} ${search.photos.exactTotal === 1 ? 'photo' : 'photos'}`
                      : `Showing ${displayedPhotos.length}`}
                  </span>
                </div>
                <ModalitySetupOrErrorNotice
                  kind="photos"
                  phase={search.photos.semanticPhase}
                  errorMessage={search.photos.semanticErrorMessage}
                  onNavigateTab={onNavigateTab}
                  onEnableDirect={onEnablePhotoSearch}
                  onRetry={search.retryPhotos}
                />
                {renderPhotosCollection()}
              </section>

              <section
                id="unified-documents-section"
                className="unified-modality-section"
                data-testid="unified-documents-section"
                aria-labelledby="unified-documents-heading"
              >
                <div className="unified-section-header">
                  <h3 id="unified-documents-heading" className="unified-section-title">
                    <FileText size={16} aria-hidden="true" />
                    <span>Documents</span>
                  </h3>
                  <span className="unified-section-count">
                    {search.documents.exactTotal !== null
                      ? `${search.documents.exactTotal} ${search.documents.exactTotal === 1 ? 'document' : 'documents'}`
                      : `Showing ${displayedDocs.length}`}
                  </span>
                </div>
                <ModalitySetupOrErrorNotice
                  kind="documents"
                  phase={search.documents.semanticPhase}
                  errorMessage={search.documents.semanticErrorMessage}
                  onNavigateTab={onNavigateTab}
                  onEnableDirect={onEnableDocumentSearch}
                  onRetry={search.retryDocuments}
                />
                {renderDocsCollection()}
              </section>
            </div>
          ) : (
            <div className="unified-direct-results">
              {photosActive && (
                <ModalitySetupOrErrorNotice
                  kind="photos"
                  phase={search.photos.semanticPhase}
                  errorMessage={search.photos.semanticErrorMessage}
                  onNavigateTab={onNavigateTab}
                  onEnableDirect={onEnablePhotoSearch}
                  onRetry={search.retryPhotos}
                />
              )}
              {displayedPhotos.length > 0 && renderPhotosCollection()}
              {docsActive && (
                <ModalitySetupOrErrorNotice
                  kind="documents"
                  phase={search.documents.semanticPhase}
                  errorMessage={search.documents.semanticErrorMessage}
                  onNavigateTab={onNavigateTab}
                  onEnableDirect={onEnableDocumentSearch}
                  onRetry={search.retryDocuments}
                />
              )}
              {displayedDocs.length > 0 && renderDocsCollection()}
            </div>
          )}
        </div>

        {isDetailVisible && (
          <>
            {isNarrowViewport && (
              <div className="photos-drawer-backdrop" aria-hidden="true" onClick={closeDetails} />
            )}
            <aside
              ref={detailsDrawerRef}
              className={`documents-detail-drawer${isNarrowViewport ? ' is-modal-drawer' : ''}`}
              data-testid="unified-result-details-drawer"
              aria-label="Result details"
              role={isNarrowViewport ? 'dialog' : 'region'}
              aria-modal={isNarrowViewport ? 'true' : undefined}
              tabIndex={-1}
            >
              <div className="documents-detail-toolbar">
                <div className="documents-detail-header">
                  <h3>
                    {selectedPhotoItem
                      ? selectedPhotoItem.photo.fileName
                      : selectedDocItem?.fileName}
                  </h3>
                  <button
                    type="button"
                    className="documents-close-btn"
                    onClick={closeDetails}
                    aria-label="Close details"
                  >
                    <X size={16} aria-hidden="true" />
                  </button>
                </div>

                {selectedPhotoItem && (
                  <>
                    <div className="documents-detail-actions">
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        onClick={(e) => {
                          lastViewerTriggerRef.current = e.currentTarget
                          setViewerPhotoId(selectedPhotoItem.id)
                        }}
                      >
                        Open viewer
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => onNavigateTab('photos')}
                      >
                        Open Photos
                      </button>
                    </div>
                    <dl className="unified-detail-facts">
                      <dt>Type</dt>
                      <dd>{getPhotoTypeLabel(selectedPhotoItem.photo)}</dd>
                      <dt>Size</dt>
                      <dd>{formatFileSize(selectedPhotoItem.photo.byteSize) ?? 'Unknown'}</dd>
                      <dt>Path</dt>
                      <dd className="unified-result-path">
                        {selectedPhotoItem.photo.originalPath}
                      </dd>
                    </dl>
                    <details className="unified-options">
                      <summary>Search diagnostics</summary>
                      <div className="unified-diagnostics-body">
                        <p>
                          Matched by:{' '}
                          {search.photos.matchedSubjects
                            ? 'recognized people or pets'
                            : selectedPhotoItem.matchedBy === 'both'
                              ? 'filename and photo content'
                              : selectedPhotoItem.matchedBy}
                        </p>
                        {typeof selectedPhotoItem.score === 'number' && (
                          <p>
                            CLIP similarity: {selectedPhotoItem.score.toFixed(3)} (
                            {Math.round(Math.max(0, selectedPhotoItem.score) * 100)}%)
                          </p>
                        )}
                      </div>
                    </details>
                  </>
                )}

                {selectedDocItem && (
                  <>
                    <div className="documents-detail-actions">
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        disabled={openingDoc}
                        onClick={() => void openDocumentFile(selectedDocItem)}
                      >
                        <ExternalLink size={15} aria-hidden="true" />
                        {openingDoc
                          ? 'Opening…'
                          : opensInDraw
                            ? 'Open in LibreOffice Draw'
                            : 'Open document'}
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => onNavigateTab('documents')}
                      >
                        Open Documents
                      </button>
                    </div>
                    <dl className="unified-detail-facts">
                      <dt>Type</dt>
                      <dd>{getDocumentFileType(selectedDocItem.extension)}</dd>
                      {formatFileSize(selectedDocItem.byteSize) && (
                        <>
                          <dt>Size</dt>
                          <dd>{formatFileSize(selectedDocItem.byteSize)}</dd>
                        </>
                      )}
                      <dt>Path</dt>
                      <dd className="unified-result-path">{selectedDocItem.originalPath}</dd>
                    </dl>
                    {detailDocText && (
                      <div className="unified-detail-excerpt-box">
                        <h4>Excerpt</h4>
                        <p className="unified-detail-excerpt">
                          <HighlightedPlainText
                            text={detailDocText}
                            query={search.submittedQuery}
                          />
                        </p>
                      </div>
                    )}
                    <details className="unified-options">
                      <summary>Search diagnostics</summary>
                      <div className="unified-diagnostics-body">
                        <p>
                          Matched by:{' '}
                          {selectedDocItem.matchedBy === 'both'
                            ? 'filename and document content'
                            : selectedDocItem.matchedBy}
                        </p>
                        {selectedDocItem.textSourceKind && (
                          <p>
                            Text source:{' '}
                            {selectedDocItem.textSourceKind === 'ocr'
                              ? 'OCR text (machine-recognized)'
                              : 'Native text'}
                          </p>
                        )}
                        {typeof selectedDocItem.winningChunkIndex === 'number' && (
                          <p>
                            Chunk {selectedDocItem.winningChunkIndex + 1} (chars{' '}
                            {selectedDocItem.charOffsetStart}–{selectedDocItem.charOffsetEnd})
                          </p>
                        )}
                        {selectedDocItem.truncated && (
                          <p>
                            Partially indexed: first{' '}
                            {selectedDocItem.indexedCharCount?.toLocaleString()} of{' '}
                            {selectedDocItem.normalizedCharCount?.toLocaleString()} chars (
                            {Math.round((selectedDocItem.coverageRatio ?? 0) * 100)}%)
                          </p>
                        )}
                        {typeof selectedDocItem.score === 'number' && (
                          <p>
                            BGE similarity: {selectedDocItem.score.toFixed(3)} (
                            {Math.round(Math.max(0, selectedDocItem.score) * 100)}%)
                          </p>
                        )}
                      </div>
                    </details>
                  </>
                )}
              </div>
            </aside>
          </>
        )}
      </div>

      <MediaViewerModal
        open={
          standaloneVideo !== null ||
          (resolvedViewerIndex !== null && photoItemsForViewer.length > 0)
        }
        items={standaloneVideo ? [standaloneVideo.item] : photoItemsForViewer}
        getItemAtIndex={(idx) =>
          standaloneVideo ? standaloneVideo.item : photoItemsForViewer[idx]
        }
        totalCount={standaloneVideo ? 1 : photoItemsForViewer.length}
        currentIndex={standaloneVideo ? 0 : resolvedViewerIndex}
        initialSeekMs={standaloneVideo ? standaloneVideo.seekMs : null}
        onNavigate={(nextIdx) => {
          if (standaloneVideo) return
          const next = displayedPhotos[nextIdx]
          if (next) setViewerPhotoId(next.id)
        }}
        onClose={() => {
          setStandaloneVideo(null)
          setViewerPhotoId(null)
          const trigger = lastViewerTriggerRef.current
          if (trigger && trigger.isConnected) {
            requestAnimationFrame(() => trigger.focus())
          }
        }}
        restoreFocusTo={() => lastViewerTriggerRef.current}
        onOpenDetails={(photo) => {
          setViewerPhotoId(null)
          setSelectedDetail({ kind: 'photo', id: photo.id })
        }}
        onFindSimilar={onFindSimilarPhoto}
        onSelectIdentity={onSelectIdentity}
        onPeopleUpdated={onPeopleUpdated}
        onFavoriteUpdated={onFavoriteUpdated ? () => onFavoriteUpdated() : undefined}
      />
    </section>
  )
}
