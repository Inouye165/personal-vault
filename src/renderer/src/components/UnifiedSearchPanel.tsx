import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import {
  AlertCircle,
  ExternalLink,
  FileImage,
  FileSpreadsheet,
  FileText,
  Image as ImageIcon,
  LayoutGrid,
  List,
  Loader2,
  Play,
  RotateCcw,
  SlidersHorizontal,
  X
} from 'lucide-react'
import type {
  NavigationTab,
  PhotoFileTypeBasis,
  PhotoItem,
  ThumbnailResult,
  UnifiedSearchModality
} from '../../../shared/validation/ipc-schemas'
import type {
  UnifiedModalityPhase,
  UnifiedViewMode,
  UseUnifiedSearchResult
} from '../hooks/useUnifiedSearch'
import { useFocusTrap } from '../hooks/useFocusTrap'
import { useMediaQuery } from '../hooks/useMediaQuery'
import {
  buildExcerptPreviewSegments,
  formatFileSize,
  formatResultsHeading,
  splitHighlightedText,
  type UnifiedDocumentMatch,
  type UnifiedPhotoMatch
} from '../utils/search-results'
import { DocumentThumbnail, getDocumentFileType } from './DocumentThumbnail'
import { MediaViewerModal, formatContainerLabel, formatMediaDuration } from './MediaViewerModal'
import { PhotoCardActionsMenu } from './PhotoCardActionsMenu'

export interface UnifiedSearchPanelProps {
  readonly search: UseUnifiedSearchResult
  readonly isMobileViewport: boolean
  readonly isBackgroundHidden?: boolean
  readonly onNavigateTab: (tab: NavigationTab) => void
  readonly onFindSimilarPhoto?: (photo: PhotoItem) => void
}

type SelectedResultDetail =
  | { readonly kind: 'photo'; readonly id: number }
  | { readonly kind: 'document'; readonly id: number }

function formatLatency(ms: number): string {
  if (!Number.isFinite(ms)) return '0 ms'
  return `${Math.round(ms)} ms`
}

function getPhotoTypeLabel(photo: PhotoItem): string {
  if (photo.mediaKind === 'video') {
    if (photo.videoContainer === 'quicktime') return 'Video (MOV)'
    if (photo.videoContainer === 'webm') return 'Video (WEBM)'
    return 'Video'
  }
  const suffix = photo.extension.replace(/^\./, '').toUpperCase()
  return suffix || 'Photo'
}

function HighlightedPlainText({
  text,
  query,
  preview
}: {
  readonly text: string
  readonly query: string
  readonly preview?: boolean
}): ReactElement {
  const segments = preview
    ? buildExcerptPreviewSegments(text, query)
    : splitHighlightedText(text, query)
  return (
    <>
      {segments.map((seg, idx) =>
        seg.highlight ? (
          <mark key={idx} className="search-excerpt-highlight">
            {seg.text}
          </mark>
        ) : (
          <span key={idx}>{seg.text}</span>
        )
      )}
    </>
  )
}

interface UnifiedPhotoItemCardProps {
  readonly item: UnifiedPhotoMatch
  readonly viewMode: UnifiedViewMode
  readonly isSelected: boolean
  readonly onOpenViewer: () => void
  readonly onOpenDetails: (triggerEl: HTMLButtonElement) => void
  readonly onFindSimilar?: () => void
}

function UnifiedPhotoItemCard({
  item,
  viewMode,
  isSelected,
  onOpenViewer,
  onOpenDetails,
  onFindSimilar
}: UnifiedPhotoItemCardProps): ReactElement {
  const { photo } = item
  const [thumb, setThumb] = useState<ThumbnailResult | null>(null)
  const isVideo = photo.mediaKind === 'video'

  useEffect(() => {
    if (isVideo) return
    let cancelled = false
    const getThumb = window.api?.getThumbnail
    if (typeof getThumb === 'function') {
      void getThumb({ locationId: photo.id, priority: 'high' })
        .then((result) => {
          if (!cancelled) setThumb(result)
        })
        .catch(() => {})
    }
    return () => {
      cancelled = true
      try {
        void window.api?.cancelThumbnail?.({ locationId: photo.id })?.catch?.(() => {})
      } catch {
        // Ignore cleanup errors
      }
    }
  }, [isVideo, photo.id])

  const typeLabel = getPhotoTypeLabel(photo)
  const sizeLabel = formatFileSize(photo.byteSize)
  const durationLabel = isVideo ? formatMediaDuration(photo.videoDurationMs) : null
  const metaLine = [typeLabel, durationLabel, sizeLabel].filter(Boolean).join(' · ')
  const actionAriaLabel = `${isVideo ? 'Play video' : 'Open photo'} ${photo.fileName}`

  if (viewMode === 'list') {
    return (
      <li
        className={`unified-list-item${isSelected ? ' selected' : ''}`}
        data-testid={`unified-photo-result-${photo.id}`}
      >
        <button
          type="button"
          className="unified-list-open-btn"
          data-testid={`unified-photo-open-${photo.id}`}
          aria-label={actionAriaLabel}
          onClick={onOpenViewer}
        >
          <span className="unified-list-thumb" aria-hidden="true">
            {isVideo ? (
              <Play size={18} />
            ) : thumb?.status === 'ready' ? (
              <img src={thumb.dataUrl} alt="" className="unified-list-thumb-img" loading="lazy" />
            ) : (
              <FileImage size={18} />
            )}
          </span>
          <span className="unified-list-main">
            <span className="unified-card-filename" title={photo.fileName}>
              {photo.fileName}
            </span>
            <span className="unified-card-meta">{metaLine}</span>
          </span>
        </button>
        <PhotoCardActionsMenu
          fileName={photo.fileName}
          isVideo={isVideo}
          isDetailsSelected={isSelected}
          onFindSimilar={onFindSimilar}
          onOpenDetails={(btn) =>
            onOpenDetails(btn ?? (document.activeElement as HTMLButtonElement))
          }
          detailsTestId={`unified-photo-details-btn-${photo.id}`}
          menuTestId={`unified-photo-menu-btn-${photo.id}`}
          findSimilarTestId={`unified-photo-find-similar-${photo.id}`}
        />
      </li>
    )
  }

  return (
    <li
      className={`photo-card unified-gallery-card${isSelected ? ' selected' : ''}`}
      data-testid={`unified-photo-result-${photo.id}`}
    >
      <button
        type="button"
        className="photo-thumbnail-container photo-card-open-btn"
        data-testid={`unified-photo-open-${photo.id}`}
        aria-label={actionAriaLabel}
        onClick={onOpenViewer}
      >
        {isVideo ? (
          <div className="video-card-tile">
            <span className="video-play-circle" aria-hidden="true">
              <Play size={22} />
            </span>
            <span className="placeholder-tag">{formatContainerLabel(photo.videoContainer)}</span>
          </div>
        ) : thumb?.status === 'ready' ? (
          <img
            src={thumb.dataUrl}
            alt={photo.fileName}
            className="photo-thumbnail-img"
            loading="lazy"
          />
        ) : (
          <div className="thumbnail-placeholder loading" aria-hidden="true">
            <FileImage size={28} />
          </div>
        )}
      </button>
      <div className="photo-card-info unified-card-footer">
        <div className="photo-card-meta-text">
          <span className="photo-filename unified-card-filename" title={photo.fileName}>
            {photo.fileName}
          </span>
          <span className="photo-size unified-card-meta">{metaLine}</span>
        </div>
        <PhotoCardActionsMenu
          fileName={photo.fileName}
          isVideo={isVideo}
          isDetailsSelected={isSelected}
          onFindSimilar={onFindSimilar}
          onOpenDetails={(btn) =>
            onOpenDetails(btn ?? (document.activeElement as HTMLButtonElement))
          }
          detailsTestId={`unified-photo-details-btn-${photo.id}`}
          menuTestId={`unified-photo-menu-btn-${photo.id}`}
          findSimilarTestId={`unified-photo-find-similar-${photo.id}`}
        />
      </div>
    </li>
  )
}

interface UnifiedDocumentItemCardProps {
  readonly item: UnifiedDocumentMatch
  readonly query: string
  readonly viewMode: UnifiedViewMode
  readonly isSelected: boolean
  readonly disabled: boolean
  readonly onOpenDocument: () => void
  readonly onOpenDetails: (triggerEl: HTMLButtonElement) => void
}

function UnifiedDocumentItemCard({
  item,
  query,
  viewMode,
  isSelected,
  disabled,
  onOpenDocument,
  onOpenDetails
}: UnifiedDocumentItemCardProps): ReactElement {
  const fileType = getDocumentFileType(item.extension)
  const sizeLabel = formatFileSize(item.byteSize)
  const metaLine = [fileType, sizeLabel].filter(Boolean).join(' · ')
  const isSheet = ['CSV', 'TSV', 'XLS', 'XLSX', 'ODS'].includes(fileType)
  const isImage = ['PNG', 'JPG', 'JPEG', 'TIFF', 'TIF', 'WEBP', 'BMP'].includes(fileType)
  const DocIcon = isSheet ? FileSpreadsheet : isImage ? ImageIcon : FileText

  if (viewMode === 'list') {
    return (
      <li
        className={`unified-list-item${isSelected ? ' selected' : ''}`}
        data-testid={`unified-doc-result-${item.fileLocationId}`}
      >
        <button
          type="button"
          className="unified-list-open-btn"
          data-testid={`unified-doc-open-${item.fileLocationId}`}
          aria-label={`Open ${item.fileName}`}
          disabled={disabled}
          onClick={onOpenDocument}
        >
          <span className="documents-row-icon" aria-hidden="true">
            <DocIcon size={18} />
          </span>
          <span className="unified-list-main">
            <span className="unified-card-filename" title={item.fileName}>
              {item.fileName}
            </span>
            <span className="unified-card-meta">{metaLine}</span>
            {item.excerpt && (
              <p className="unified-doc-excerpt">
                <HighlightedPlainText text={item.excerpt} query={query} preview />
              </p>
            )}
          </span>
        </button>
        <button
          type="button"
          className="btn btn-secondary btn-xs unified-card-details-btn"
          data-testid={`unified-doc-details-btn-${item.fileLocationId}`}
          aria-label={`Details for ${item.fileName}`}
          aria-pressed={isSelected}
          onClick={(e) => onOpenDetails(e.currentTarget)}
        >
          Details
        </button>
      </li>
    )
  }

  return (
    <li
      className={`documents-list-item unified-doc-gallery-card${isSelected ? ' is-selected' : ''}`}
      data-testid={`unified-doc-result-${item.fileLocationId}`}
    >
      <button
        type="button"
        className="documents-row-btn unified-doc-open-btn"
        data-testid={`unified-doc-open-${item.fileLocationId}`}
        aria-label={`Open ${item.fileName}`}
        disabled={disabled}
        onClick={onOpenDocument}
      >
        <DocumentThumbnail
          document={{
            fileLocationId: item.fileLocationId,
            extension: item.extension,
            discoveryObservationId: item.discoveryObservationId,
            activeHash: item.activeHash,
            filesystemMtimeMs: item.filesystemMtimeMs,
            byteSize: item.byteSize,
            extractionStatus: item.extractionStatus
          }}
          fallbackExcerpt={item.excerpt?.slice(0, 220)}
        />
        <span className="documents-row-main">
          <span className="documents-row-title unified-card-filename" title={item.fileName}>
            {item.fileName}
          </span>
          <span className="documents-row-caption">{metaLine}</span>
          {item.excerpt && (
            <p className="unified-doc-excerpt">
              <HighlightedPlainText text={item.excerpt} query={query} preview />
            </p>
          )}
        </span>
      </button>
      <div className="unified-doc-card-actions">
        <button
          type="button"
          className="btn btn-secondary btn-xs"
          data-testid={`unified-doc-details-btn-${item.fileLocationId}`}
          aria-label={`Details for ${item.fileName}`}
          aria-pressed={isSelected}
          onClick={(e) => onOpenDetails(e.currentTarget)}
        >
          Details
        </button>
      </div>
    </li>
  )
}

function ModalitySetupOrErrorNotice({
  kind,
  phase,
  errorMessage,
  onNavigateTab,
  onRetry
}: {
  readonly kind: 'photos' | 'documents'
  readonly phase: UnifiedModalityPhase
  readonly errorMessage: string | null
  readonly onNavigateTab: (tab: NavigationTab) => void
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
            {kind === 'photos' ? 'Search what’s in your photos' : 'Search inside documents'}
          </strong>
          <p>
            {kind === 'photos'
              ? 'Filename matches are shown. Set up photo search once to find pictures by what they show.'
              : 'Filename matches are shown. Set up content search once to search words inside documents.'}
          </p>
        </div>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={() => onNavigateTab(kind === 'photos' ? 'photos' : 'documents')}
        >
          {kind === 'photos' ? 'Set up photo search' : 'Set up content search'}
        </button>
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
  const heading =
    phase === 'timed_out'
      ? `${label} content search timed out`
      : phase === 'overloaded'
        ? `${label} search is busy`
        : phase === 'cancelled'
          ? `${label} search paused`
          : `${label} content search failed`

  return (
    <div className="notice notice-error unified-modality-notice" role="alert">
      <AlertCircle size={15} aria-hidden="true" />
      <div>
        <strong>{heading}</strong>
        <p>Filename matches remain available. You can retry content search.</p>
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
  onFindSimilarPhoto
}: UnifiedSearchPanelProps): ReactElement {
  const isNarrowMedia = useMediaQuery('(max-width: 900px)')
  const isNarrowViewport = isNarrowMedia || isMobileViewport
  const [selectedDetail, setSelectedDetail] = useState<SelectedResultDetail | null>(null)
  const [loadedDocPreviewText, setLoadedDocPreviewText] = useState<{
    readonly fileLocationId: number
    readonly text: string | null
  } | null>(null)
  const [viewerPhotoId, setViewerPhotoId] = useState<number | null>(null)
  const [openingDoc, setOpeningDoc] = useState(false)
  const [openDocError, setOpenDocError] = useState<string | null>(null)

  const detailsDrawerRef = useRef<HTMLElement>(null)
  const lastDetailTriggerRef = useRef<HTMLButtonElement | null>(null)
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

  const openDocumentFile = async (doc: UnifiedDocumentMatch) => {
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

  const headingText = formatResultsHeading({
    query: search.submittedQuery,
    isLoading: search.combined.isLoadingInitial,
    exactTotal: search.combined.exactTotal,
    displayedCount: search.combined.displayedCount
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

  const showEmptyResults =
    !search.isSearchingAny && displayedPhotos.length === 0 && displayedDocs.length === 0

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
          <UnifiedPhotoItemCard
            key={item.id}
            item={item}
            viewMode={search.viewMode}
            isSelected={selectedPhotoItem?.id === item.id}
            onFindSimilar={
              item.photo.mediaKind !== 'video' && onFindSimilarPhoto
                ? () => onFindSimilarPhoto(item.photo)
                : undefined
            }
            onOpenViewer={() => setViewerPhotoId(item.id)}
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
          <UnifiedDocumentItemCard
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
          {showEmptyResults ? (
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
                  onRetry={search.retryPhotos}
                />
              )}
              {docsActive && (
                <ModalitySetupOrErrorNotice
                  kind="documents"
                  phase={search.documents.semanticPhase}
                  errorMessage={search.documents.semanticErrorMessage}
                  onNavigateTab={onNavigateTab}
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
                        onClick={() => setViewerPhotoId(selectedPhotoItem.id)}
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
                          {selectedPhotoItem.matchedBy === 'both'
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
        open={resolvedViewerIndex !== null && photoItemsForViewer.length > 0}
        items={photoItemsForViewer}
        getItemAtIndex={(idx) => photoItemsForViewer[idx]}
        totalCount={photoItemsForViewer.length}
        currentIndex={resolvedViewerIndex}
        onNavigate={(nextIdx) => {
          const next = displayedPhotos[nextIdx]
          if (next) setViewerPhotoId(next.id)
        }}
        onClose={() => setViewerPhotoId(null)}
        onOpenDetails={(photo) => {
          setViewerPhotoId(null)
          setSelectedDetail({ kind: 'photo', id: photo.id })
        }}
        onFindSimilar={onFindSimilarPhoto}
      />
    </section>
  )
}
