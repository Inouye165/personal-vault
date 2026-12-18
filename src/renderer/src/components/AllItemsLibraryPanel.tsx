import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import { ArrowLeft, ExternalLink, FolderPlus, LayoutGrid, List, X } from 'lucide-react'
import type { PhotoItem, VaultStatus } from '../../../shared/validation/ipc-schemas'
import type { DocumentSummaryItem } from '../../../shared/validation/document-schemas'
import { useFocusTrap } from '../hooks/useFocusTrap'
import { useMediaQuery } from '../hooks/useMediaQuery'
import type { ScanSearchPreparationState } from '../hooks/useScanSearchPreparation'
import type { UnifiedViewMode } from '../hooks/useUnifiedSearch'
import { formatFileSize } from '../utils/search-results'
import { getDocumentFileType } from './DocumentThumbnail'
import { LibraryDocumentCard, LibraryPhotoCard, getPhotoTypeLabel } from './LibraryItemCards'
import { MediaViewerModal, formatContainerLabel, formatMediaDuration } from './MediaViewerModal'
import { ScanJobsPanel, type ScanJobsPanelProps } from './ScanJobsPanel'
import { CompactSearchPrepBanner } from './ScanSearchPreparation'

const PAGE_SIZE = 20

export interface AllItemsLibraryPanelProps {
  readonly vaultStatus: VaultStatus
  readonly scanJobs: ScanJobsPanelProps
  readonly queuedSearchMessage?: string | null
  readonly searchPrep: ScanSearchPreparationState
  readonly viewMode: UnifiedViewMode
  readonly onSetViewMode: (mode: UnifiedViewMode) => void
  readonly isBackgroundHidden?: boolean
  readonly onFindSimilarPhoto?: (photo: PhotoItem) => void
  readonly onDismissPrepBanner?: () => void
  readonly onBack?: () => void
  readonly backLabel?: string
  readonly onPeopleUpdated?: () => void
  readonly onFavoriteUpdated?: () => void
}

type SelectedLibraryDetail =
  | { readonly kind: 'photo'; readonly item: PhotoItem }
  | { readonly kind: 'document'; readonly item: DocumentSummaryItem }

function formatLibraryCountLine(vaultStatus: VaultStatus): string {
  const itemsLabel = vaultStatus.itemCount === 1 ? 'item' : 'items'
  const foldersLabel = vaultStatus.sourceCount === 1 ? 'folder' : 'folders'
  return `${vaultStatus.itemCount.toLocaleString()} ${itemsLabel} across ${vaultStatus.sourceCount.toLocaleString()} ${foldersLabel}`
}

async function fetchInitialLibraryPages() {
  const api = window.api
  if (!api) return null
  return await Promise.all([
    typeof api.getPhotosPage === 'function'
      ? api.getPhotosPage({ offset: 0, limit: PAGE_SIZE, mediaKindFilter: 'all' })
      : Promise.resolve({
          items: [],
          totalCount: 0,
          offset: 0,
          limit: PAGE_SIZE,
          hasMore: false
        }),
    typeof api.getDocumentsPage === 'function'
      ? api.getDocumentsPage({ offset: 0, limit: PAGE_SIZE })
      : Promise.resolve({
          items: [],
          totalCount: 0,
          offset: 0,
          limit: PAGE_SIZE
        })
  ])
}

export function AllItemsLibraryPanel({
  vaultStatus,
  scanJobs,
  queuedSearchMessage,
  searchPrep,
  viewMode,
  onSetViewMode,
  isBackgroundHidden = false,
  onFindSimilarPhoto,
  onDismissPrepBanner,
  onBack,
  backLabel,
  onPeopleUpdated,
  onFavoriteUpdated
}: AllItemsLibraryPanelProps): ReactElement {
  const isNarrowViewport = useMediaQuery('(max-width: 900px)')
  const [photos, setPhotos] = useState<readonly PhotoItem[]>([])
  const [photosTotalCount, setPhotosTotalCount] = useState(0)
  const [photosHasMore, setPhotosHasMore] = useState(false)
  const [loadingPhotosMore, setLoadingPhotosMore] = useState(false)

  const [documents, setDocuments] = useState<readonly DocumentSummaryItem[]>([])
  const [docsTotalCount, setDocsTotalCount] = useState(0)
  const [docsHasMore, setDocsHasMore] = useState(false)
  const [loadingDocsMore, setLoadingDocsMore] = useState(false)

  const [isInitialLoading, setIsInitialLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [selectedDetail, setSelectedDetail] = useState<SelectedLibraryDetail | null>(null)
  const [viewerPhotoId, setViewerPhotoId] = useState<number | null>(null)
  const [openingDoc, setOpeningDoc] = useState(false)
  const [openDocError, setOpenDocError] = useState<string | null>(null)

  const detailsDrawerRef = useRef<HTMLElement>(null)
  const lastDetailTriggerRef = useRef<HTMLButtonElement | null>(null)
  const isMountedRef = useRef(true)
  const loadGenRef = useRef(0)

  useEffect(() => {
    isMountedRef.current = true
    return () => {
      isMountedRef.current = false
      loadGenRef.current += 1
    }
  }, [])

  const applyLoadedPages = useCallback(
    (gen: number, result: Awaited<ReturnType<typeof fetchInitialLibraryPages>>) => {
      if (!result || !isMountedRef.current || gen !== loadGenRef.current) return
      const [photoPage, docPage] = result
      setLoadError(null)
      setPhotos(photoPage.items)
      setPhotosTotalCount(photoPage.totalCount)
      setPhotosHasMore(photoPage.hasMore || photoPage.items.length < photoPage.totalCount)
      setDocuments(docPage.items)
      setDocsTotalCount(docPage.totalCount)
      setDocsHasMore(docPage.items.length < docPage.totalCount)
    },
    []
  )

  const handleRetryLoad = useCallback(() => {
    const gen = ++loadGenRef.current
    setIsInitialLoading(true)
    setLoadError(null)
    void fetchInitialLibraryPages()
      .then((res) => applyLoadedPages(gen, res))
      .catch((err) => {
        if (!isMountedRef.current || gen !== loadGenRef.current) return
        setLoadError(err instanceof Error ? err.message : 'Couldn’t load your library items.')
      })
      .finally(() => {
        if (isMountedRef.current && gen === loadGenRef.current) {
          setIsInitialLoading(false)
        }
      })
  }, [applyLoadedPages])

  useEffect(() => {
    const gen = ++loadGenRef.current
    void fetchInitialLibraryPages()
      .then((res) => applyLoadedPages(gen, res))
      .catch((err) => {
        if (!isMountedRef.current || gen !== loadGenRef.current) return
        setLoadError(err instanceof Error ? err.message : 'Couldn’t load your library items.')
      })
      .finally(() => {
        if (isMountedRef.current && gen === loadGenRef.current) {
          setIsInitialLoading(false)
        }
      })
  }, [applyLoadedPages, vaultStatus.itemCount, vaultStatus.sourceCount])

  const handleShowMorePhotos = useCallback(async () => {
    const api = window.api
    if (!api?.getPhotosPage || loadingPhotosMore) return
    setLoadingPhotosMore(true)
    try {
      const page = await api.getPhotosPage({
        offset: photos.length,
        limit: PAGE_SIZE,
        mediaKindFilter: 'all'
      })
      if (!isMountedRef.current) return
      const seen = new Set(photos.map((p) => p.id))
      const appended = page.items.filter((p) => !seen.has(p.id))
      const next = [...photos, ...appended]
      setPhotos(next)
      setPhotosTotalCount(page.totalCount)
      setPhotosHasMore(page.hasMore || next.length < page.totalCount)
    } finally {
      if (isMountedRef.current) setLoadingPhotosMore(false)
    }
  }, [loadingPhotosMore, photos])

  const handleShowMoreDocs = useCallback(async () => {
    const api = window.api
    if (!api?.getDocumentsPage || loadingDocsMore) return
    setLoadingDocsMore(true)
    try {
      const page = await api.getDocumentsPage({
        offset: documents.length,
        limit: PAGE_SIZE
      })
      if (!isMountedRef.current) return
      const seen = new Set(documents.map((d) => d.fileLocationId))
      const appended = page.items.filter((d) => !seen.has(d.fileLocationId))
      const next = [...documents, ...appended]
      setDocuments(next)
      setDocsTotalCount(page.totalCount)
      setDocsHasMore(next.length < page.totalCount)
    } finally {
      if (isMountedRef.current) setLoadingDocsMore(false)
    }
  }, [documents, loadingDocsMore])

  const openDocumentFile = useCallback(async (doc: DocumentSummaryItem) => {
    setOpeningDoc(true)
    setOpenDocError(null)
    try {
      const res = await window.api.openDocument({ fileLocationId: doc.fileLocationId })
      if (res.error) setOpenDocError(res.error)
    } catch {
      setOpenDocError(`Personal Vault couldn’t open ${doc.fileName}.`)
    } finally {
      setOpeningDoc(false)
    }
  }, [])

  const closeDetails = useCallback(() => {
    setSelectedDetail(null)
    setOpenDocError(null)
  }, [])

  const resolvedViewerIndex = useMemo(() => {
    if (viewerPhotoId === null) return null
    const idx = photos.findIndex((p) => p.id === viewerPhotoId)
    return idx >= 0 ? idx : null
  }, [photos, viewerPhotoId])

  const isDetailVisible = selectedDetail !== null
  useFocusTrap({
    isOpen: isDetailVisible,
    isModal: isNarrowViewport,
    isActive: isDetailVisible && resolvedViewerIndex === null && !isBackgroundHidden,
    containerRef: detailsDrawerRef,
    onClose: closeDetails,
    restoreFocusTo: () => lastDetailTriggerRef.current
  })

  const showScanControls =
    scanJobs.selectedRoots.length > 0 ||
    (scanJobs.job !== null && scanJobs.job.status !== 'completed')
  const showBothSections = photos.length > 0 && documents.length > 0

  const renderPhotosSection = () => (
    <>
      <ul
        data-testid="all-items-photos-grid"
        data-view={viewMode}
        className={
          viewMode === 'gallery' ? 'unified-photos-gallery-grid' : 'unified-results-list-view'
        }
        aria-label="Photos in your library"
      >
        {photos.map((photo) => (
          <LibraryPhotoCard
            key={photo.id}
            photo={photo}
            viewMode={viewMode}
            isSelected={selectedDetail?.kind === 'photo' && selectedDetail.item.id === photo.id}
            testIdPrefix="all-items"
            onFindSimilar={
              photo.mediaKind !== 'video' && onFindSimilarPhoto
                ? () => onFindSimilarPhoto(photo)
                : undefined
            }
            onOpenViewer={() => setViewerPhotoId(photo.id)}
            onOpenDetails={(btn) => {
              lastDetailTriggerRef.current = btn
              setSelectedDetail({ kind: 'photo', item: photo })
            }}
          />
        ))}
      </ul>
      {photosHasMore && (
        <div className="unified-show-more-row">
          <button
            type="button"
            className="btn btn-secondary"
            data-testid="all-items-show-more-photos-btn"
            disabled={loadingPhotosMore}
            onClick={() => void handleShowMorePhotos()}
          >
            {loadingPhotosMore
              ? 'Loading more…'
              : showBothSections
                ? 'Show more photos'
                : 'Show more'}
          </button>
        </div>
      )}
    </>
  )

  const renderDocumentsSection = () => (
    <>
      <ul
        data-testid="all-items-docs-grid"
        data-view={viewMode}
        className={
          viewMode === 'gallery'
            ? 'documents-list documents-list--gallery'
            : 'unified-results-list-view'
        }
        aria-label="Documents in your library"
      >
        {documents.map((doc) => (
          <LibraryDocumentCard
            key={doc.fileLocationId}
            item={doc}
            viewMode={viewMode}
            isSelected={
              selectedDetail?.kind === 'document' &&
              selectedDetail.item.fileLocationId === doc.fileLocationId
            }
            disabled={openingDoc}
            testIdPrefix="all-items"
            onOpenDocument={() => void openDocumentFile(doc)}
            onOpenDetails={(btn) => {
              lastDetailTriggerRef.current = btn
              setOpenDocError(null)
              setSelectedDetail({ kind: 'document', item: doc })
            }}
          />
        ))}
      </ul>
      {docsHasMore && (
        <div className="unified-show-more-row">
          <button
            type="button"
            className="btn btn-secondary"
            data-testid="all-items-show-more-docs-btn"
            disabled={loadingDocsMore}
            onClick={() => void handleShowMoreDocs()}
          >
            {loadingDocsMore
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
      className="all-items-library-view"
      data-testid="all-items-library-view"
      aria-labelledby="all-items-library-heading"
    >
      {onBack && (
        <div className="subview-back-bar">
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            data-testid="subview-back-btn"
            onClick={onBack}
          >
            <ArrowLeft size={15} aria-hidden="true" />
            <span>{backLabel ?? 'Back'}</span>
          </button>
        </div>
      )}
      {showScanControls && (
        <div className="all-items-scan-inline">
          <ScanJobsPanel {...scanJobs} queuedSearchMessage={queuedSearchMessage} />
        </div>
      )}

      {!showScanControls && (
        <CompactSearchPrepBanner searchPrep={searchPrep} onDismiss={onDismissPrepBanner} />
      )}

      <div className="all-items-library-header">
        <div>
          <h2 id="all-items-library-heading" className="all-items-library-heading">
            Your library
          </h2>
          <p className="all-items-library-subtitle" data-testid="all-items-library-counts">
            {formatLibraryCountLine(vaultStatus)}
          </p>
        </div>

        <div className="all-items-library-actions">
          {!showScanControls && (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              data-testid="all-items-add-folders-btn"
              onClick={scanJobs.onSelectRoots}
            >
              <FolderPlus size={15} aria-hidden="true" />
              <span>Add folders</span>
            </button>
          )}
          <div className="documents-view-toggle" role="group" aria-label="Library view">
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              aria-pressed={viewMode === 'gallery'}
              onClick={() => onSetViewMode('gallery')}
            >
              <LayoutGrid size={15} aria-hidden="true" /> Gallery
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              aria-pressed={viewMode === 'list'}
              onClick={() => onSetViewMode('list')}
            >
              <List size={15} aria-hidden="true" /> List
            </button>
          </div>
        </div>
      </div>

      {loadError && (
        <div className="notice notice-error" role="alert">
          <span>{loadError}</span>
          <button type="button" className="btn btn-secondary btn-sm" onClick={handleRetryLoad}>
            Retry
          </button>
        </div>
      )}

      {isInitialLoading && photos.length === 0 && documents.length === 0 && (
        <p className="unified-empty-text">Loading your library…</p>
      )}

      {!isInitialLoading && photos.length === 0 && documents.length === 0 && !loadError && (
        <div className="backup-restore-step">
          <p>No supported photos or documents were found in the connected folders.</p>
        </div>
      )}

      {(photos.length > 0 || documents.length > 0) && (
        <div
          className={`unified-results-workspace${isDetailVisible ? ' has-drawer' : ''}`}
          data-testid="all-items-library-workspace"
        >
          <div className="unified-results-primary">
            {showBothSections ? (
              <>
                <section
                  className="unified-modality-section"
                  aria-label={`Photos (${photosTotalCount})`}
                >
                  <h3 className="unified-section-heading">Photos ({photosTotalCount})</h3>
                  {renderPhotosSection()}
                </section>
                <section
                  className="unified-modality-section"
                  aria-label={`Documents (${docsTotalCount})`}
                >
                  <h3 className="unified-section-heading">Documents ({docsTotalCount})</h3>
                  {renderDocumentsSection()}
                </section>
              </>
            ) : photos.length > 0 ? (
              renderPhotosSection()
            ) : (
              renderDocumentsSection()
            )}
          </div>

          {isDetailVisible && (
            <aside
              ref={detailsDrawerRef}
              className={`detail-drawer unified-details-drawer${isNarrowViewport ? ' detail-drawer-modal' : ''}`}
              role={isNarrowViewport ? 'dialog' : 'complementary'}
              aria-modal={isNarrowViewport ? true : undefined}
              aria-label={
                selectedDetail.kind === 'photo'
                  ? `Details for ${selectedDetail.item.fileName}`
                  : `Details for ${selectedDetail.item.fileName}`
              }
              data-testid="all-items-details-drawer"
              tabIndex={-1}
            >
              <div className="drawer-header">
                <h3>Item Details</h3>
                <button
                  type="button"
                  className="btn btn-secondary btn-xs"
                  data-testid="all-items-details-close-btn"
                  aria-label="Close item details"
                  onClick={closeDetails}
                >
                  <X size={16} aria-hidden="true" />
                </button>
              </div>
              <div className="drawer-body">
                {selectedDetail.kind === 'photo' && (
                  <>
                    <div className="detail-meta-list">
                      <div className="detail-meta-row">
                        <span className="detail-label">Filename</span>
                        <span className="detail-value">{selectedDetail.item.fileName}</span>
                      </div>
                      <div className="detail-meta-row">
                        <span className="detail-label">File type</span>
                        <span className="detail-value">
                          {getPhotoTypeLabel(selectedDetail.item)}
                        </span>
                      </div>
                      <div className="detail-meta-row">
                        <span className="detail-label">File size</span>
                        <span className="detail-value">
                          {formatFileSize(selectedDetail.item.byteSize)}
                        </span>
                      </div>
                      {selectedDetail.item.mediaKind === 'video' && (
                        <>
                          <div className="detail-meta-row">
                            <span className="detail-label">Container</span>
                            <span className="detail-value">
                              {formatContainerLabel(selectedDetail.item.videoContainer)}
                            </span>
                          </div>
                          {selectedDetail.item.videoDurationMs != null && (
                            <div className="detail-meta-row">
                              <span className="detail-label">Duration</span>
                              <span className="detail-value">
                                {formatMediaDuration(selectedDetail.item.videoDurationMs)}
                              </span>
                            </div>
                          )}
                        </>
                      )}
                      <div className="detail-meta-row">
                        <span className="detail-label">Original path</span>
                        <span className="detail-value detail-path">
                          {selectedDetail.item.originalPath}
                        </span>
                      </div>
                    </div>
                    <div className="unified-drawer-actions">
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        onClick={() => setViewerPhotoId(selectedDetail.item.id)}
                      >
                        {selectedDetail.item.mediaKind === 'video' ? 'Play video' : 'Open viewer'}
                      </button>
                    </div>
                  </>
                )}

                {selectedDetail.kind === 'document' && (
                  <>
                    <div className="detail-meta-list">
                      <div className="detail-meta-row">
                        <span className="detail-label">Filename</span>
                        <span className="detail-value">{selectedDetail.item.fileName}</span>
                      </div>
                      <div className="detail-meta-row">
                        <span className="detail-label">File type</span>
                        <span className="detail-value">
                          {getDocumentFileType(selectedDetail.item.extension)}
                        </span>
                      </div>
                      <div className="detail-meta-row">
                        <span className="detail-label">File size</span>
                        <span className="detail-value">
                          {formatFileSize(selectedDetail.item.byteSize)}
                        </span>
                      </div>
                      <div className="detail-meta-row">
                        <span className="detail-label">Original path</span>
                        <span className="detail-value detail-path">
                          {selectedDetail.item.originalPath}
                        </span>
                      </div>
                    </div>

                    {openDocError && (
                      <div className="notice notice-error" role="alert">
                        <span>{openDocError}</span>
                      </div>
                    )}

                    <div className="unified-drawer-actions">
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        disabled={openingDoc}
                        onClick={() => void openDocumentFile(selectedDetail.item)}
                      >
                        <ExternalLink size={14} aria-hidden="true" />
                        <span>Open in system viewer</span>
                      </button>
                    </div>
                  </>
                )}
              </div>
            </aside>
          )}
        </div>
      )}

      <MediaViewerModal
        open={resolvedViewerIndex !== null && photos.length > 0}
        items={photos}
        getItemAtIndex={(idx) => photos[idx]}
        totalCount={photos.length}
        currentIndex={resolvedViewerIndex}
        onNavigate={(nextIdx) => {
          const target = photos[nextIdx]
          if (target) setViewerPhotoId(target.id)
        }}
        onClose={() => setViewerPhotoId(null)}
        onOpenDetails={(photo) => {
          setViewerPhotoId(null)
          setSelectedDetail({ kind: 'photo', item: photo })
        }}
        onFindSimilar={onFindSimilarPhoto}
        onPeopleUpdated={onPeopleUpdated}
        onFavoriteUpdated={onFavoriteUpdated ? () => onFavoriteUpdated() : undefined}
      />
    </section>
  )
}
