import { ArrowLeft, FileImage, RefreshCw } from 'lucide-react'
import { useCallback, useEffect, useRef, useState, type ReactElement } from 'react'
import type {
  PhotoItem,
  SearchByPhotoResponse,
  SemanticIndexJobStatus,
  SemanticModelProvisionState,
  SemanticSearchResultItem
} from '../../../shared/validation/ipc-schemas'
import type { PhotoSimilarityTarget } from '../types/photo-similarity'
import { MediaViewerModal } from './MediaViewerModal'
import { PhotoCardActionsMenu } from './PhotoCardActionsMenu'
import { mapSearchErrorToUserMessage } from '../utils/processing-errors'

export interface SimilarPhotosResultsViewProps {
  readonly target: PhotoSimilarityTarget
  readonly modelStatusState: SemanticModelProvisionState
  readonly indexStatus: SemanticIndexJobStatus
  readonly indexCompletedCount?: number
  readonly onBackToAllPhotos: () => void
  readonly onFindSimilarPhoto: (photo: PhotoItem) => void
  readonly onSelectDetails: (photoId: number, fallbackPhoto?: PhotoItem) => void
  readonly selectedDetailsId: number | null
  readonly onEnablePhotoSearch: () => void
}

const SIMILAR_PAGE_SIZE = 24

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export function SimilarPhotosResultsView({
  target,
  modelStatusState,
  indexStatus,
  onBackToAllPhotos,
  onFindSimilarPhoto,
  onSelectDetails,
  selectedDetailsId,
  onEnablePhotoSearch
}: SimilarPhotosResultsViewProps): ReactElement {
  const [itemsState, setItemsState] = useState<{
    targetKey: string
    list: SemanticSearchResultItem[]
  }>({ targetKey: '', list: [] })
  const [responseMeta, setResponseMeta] = useState<Pick<
    SearchByPhotoResponse,
    'modelStatus' | 'hasMore' | 'totalMatched' | 'unindexedCount'
  > | null>(null)
  const [thumbnails, setThumbnails] = useState<Record<number, string>>({})
  const [referenceThumbEntry, setReferenceThumbEntry] = useState<{
    targetKey: string
    dataUrl: string
  } | null>(null)
  const [isLoading, setIsLoading] = useState(false)
  const [isLoadingMore, setIsLoadingMore] = useState(false)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [viewerState, setViewerState] = useState<{ targetKey: string; index: number | null }>({
    targetKey: '',
    index: null
  })
  const generationRef = useRef(0)

  const targetKey =
    target.kind === 'library' ? `lib:${target.photo.id}` : `ext:${target.queryToken}`
  const referenceFileName = target.kind === 'library' ? target.photo.fileName : target.fileName
  const items = itemsState.targetKey === targetKey ? itemsState.list : []
  const referenceThumb =
    target.kind === 'external'
      ? target.previewDataUrl
      : referenceThumbEntry?.targetKey === targetKey
        ? referenceThumbEntry.dataUrl
        : null
  const viewerIndex = viewerState.targetKey === targetKey ? viewerState.index : null
  const setViewerIndex = useCallback(
    (index: number | null) => {
      setViewerState({ targetKey, index })
    },
    [targetKey]
  )

  const loadThumbnailsForPhotos = useCallback(async (photos: readonly PhotoItem[]) => {
    if (typeof window.api?.getThumbnail !== 'function') return
    const entries = await Promise.all(
      photos.map(async (photo) => {
        try {
          const res = await window.api.getThumbnail({
            locationId: photo.id,
            expectedByteSize: photo.byteSize,
            expectedMtimeMs: photo.filesystemMtimeMs,
            priority: 'high'
          })
          return res.status === 'ready' && res.dataUrl ? ([photo.id, res.dataUrl] as const) : null
        } catch {
          return null
        }
      })
    )
    const next: Record<number, string> = {}
    for (const entry of entries) {
      if (entry) next[entry[0]] = entry[1]
    }
    if (Object.keys(next).length > 0) {
      setThumbnails((prev) => ({ ...prev, ...next }))
    }
  }, [])

  // Load thumbnail for pinned library reference photo cleanly
  useEffect(() => {
    if (target.kind === 'external' || typeof window.api?.getThumbnail !== 'function') {
      return
    }
    let cancelled = false
    void window.api
      .getThumbnail({
        locationId: target.photo.id,
        expectedByteSize: target.photo.byteSize,
        expectedMtimeMs: target.photo.filesystemMtimeMs,
        priority: 'high'
      })
      .then((res) => {
        if (!cancelled && res.status === 'ready' && res.dataUrl) {
          setReferenceThumbEntry({ targetKey, dataUrl: res.dataUrl })
        }
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [target, targetKey])

  const fetchPage = useCallback(
    async (offset: number, append: boolean) => {
      if (typeof window.api?.searchByPhoto !== 'function') return
      const gen = ++generationRef.current
      if (append) {
        setIsLoadingMore(true)
      } else {
        setIsLoading(true)
        setErrorMessage(null)
      }

      try {
        const res = await window.api.searchByPhoto({
          source:
            target.kind === 'library'
              ? { kind: 'library', fileLocationId: target.photo.id }
              : { kind: 'external', queryToken: target.queryToken },
          offset,
          limit: SIMILAR_PAGE_SIZE
        })
        if (gen !== generationRef.current) return
        setResponseMeta({
          modelStatus: res.modelStatus,
          hasMore: res.hasMore,
          totalMatched: res.totalMatched,
          unindexedCount: res.unindexedCount
        })
        setItemsState((prev) => ({
          targetKey,
          list: append && prev.targetKey === targetKey ? [...prev.list, ...res.items] : res.items
        }))
        void loadThumbnailsForPhotos(res.items.map((item) => item.photo))
      } catch (err) {
        if (gen !== generationRef.current) return
        setErrorMessage(mapSearchErrorToUserMessage(err, 'similar photo search').userMessage)
      } finally {
        if (gen === generationRef.current) {
          setIsLoading(false)
          setIsLoadingMore(false)
        }
      }
    },
    [target, targetKey, loadThumbnailsForPhotos]
  )

  useEffect(() => {
    let cancelled = false
    void Promise.resolve().then(() => {
      if (!cancelled) {
        void fetchPage(0, false)
      }
    })
    return () => {
      cancelled = true
    }
  }, [targetKey, modelStatusState, indexStatus, fetchPage])

  const photoItems = items.map((entry) => entry.photo)

  return (
    <section
      className="similar-photos-view"
      data-testid="similar-photos-view"
      aria-labelledby="similar-photos-heading"
    >
      <div className="similar-photos-header-bar">
        <div className="similar-photos-title-row">
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            data-testid="back-to-all-photos-btn"
            onClick={onBackToAllPhotos}
          >
            <ArrowLeft size={14} aria-hidden="true" />
            <span>Back to all photos</span>
          </button>
          <h2 id="similar-photos-heading" data-testid="similar-photos-heading">
            Photos similar to {referenceFileName}
          </h2>
        </div>

        <div className="similar-reference-card" data-testid="similar-reference-photo">
          <div className="similar-reference-thumb">
            {referenceThumb ? (
              <img src={referenceThumb} alt={referenceFileName} />
            ) : (
              <FileImage size={24} aria-hidden="true" />
            )}
          </div>
          <div className="similar-reference-meta">
            <span className="similar-reference-label">Original photo</span>
            <strong className="photo-filename" title={referenceFileName}>
              {referenceFileName}
            </strong>
            {target.kind === 'library' && (
              <span className="text-sm text-muted">{formatBytes(target.photo.byteSize)}</span>
            )}
          </div>
        </div>
      </div>

      {isLoading && items.length === 0 && (
        <div className="notice" role="status">
          <RefreshCw size={16} className="spin" aria-hidden="true" />
          <span>Looking for similar photos…</span>
        </div>
      )}

      {errorMessage && (
        <div className="notice notice-error" role="alert">
          <span>{errorMessage}</span>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => void fetchPage(0, false)}
          >
            Retry
          </button>
        </div>
      )}

      {!isLoading && responseMeta && responseMeta.modelStatus !== 'ready' && (
        <div className="notice" role="status" data-testid="similar-model-setup-notice">
          <div>
            <strong>Set up photo search to find photos that look alike</strong>
            <p className="text-sm text-muted" style={{ marginTop: 4 }}>
              Your photos stay on this computer. Set up photo search once, and these results will
              appear automatically.
            </p>
          </div>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            data-testid="similar-setup-photo-search-btn"
            onClick={onEnablePhotoSearch}
          >
            Set up photo search
          </button>
        </div>
      )}

      {!isLoading &&
        !errorMessage &&
        responseMeta?.modelStatus === 'ready' &&
        items.length === 0 && (
          <div className="notice" role="status" data-testid="similar-empty-notice">
            <span>
              {responseMeta.unindexedCount > 0
                ? 'No indexed matching photos yet. Photo indexing may still be finishing in the background.'
                : 'No other matching photos were found in your library.'}
            </span>
          </div>
        )}

      {items.length > 0 && (
        <>
          <ul
            className="similar-photos-grid"
            data-testid="similar-photos-grid"
            aria-label="Similar photos"
          >
            {items.map((entry, idx) => {
              const photo = entry.photo
              const thumbUrl = thumbnails[photo.id]
              const isSelected = selectedDetailsId === photo.id
              return (
                <li
                  key={photo.id}
                  className={`photo-card similar-photo-card${isSelected ? ' selected' : ''}`}
                  data-testid={`similar-photo-card-${photo.id}`}
                >
                  <button
                    type="button"
                    className="photo-thumbnail-container photo-card-open-btn"
                    aria-label={`Open photo ${photo.fileName}`}
                    onClick={() => setViewerIndex(idx)}
                  >
                    {thumbUrl ? (
                      <img
                        src={thumbUrl}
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
                  <div className="photo-card-info">
                    <div className="photo-card-meta-text">
                      <span className="photo-filename" title={photo.fileName}>
                        {photo.fileName}
                      </span>
                      <span className="photo-size">{formatBytes(photo.byteSize)}</span>
                    </div>
                    <PhotoCardActionsMenu
                      fileName={photo.fileName}
                      isVideo={photo.mediaKind === 'video'}
                      isDetailsSelected={isSelected}
                      onFindSimilar={() => onFindSimilarPhoto(photo)}
                      onOpenDetails={() => onSelectDetails(photo.id, photo)}
                      detailsTestId={`photo-details-btn-${photo.id}`}
                      menuTestId={`photo-card-menu-btn-${photo.id}`}
                      findSimilarTestId={`photo-find-similar-btn-${photo.id}`}
                    />
                  </div>
                </li>
              )
            })}
          </ul>

          {responseMeta?.hasMore && (
            <div className="unified-show-more-row">
              <button
                type="button"
                className="btn btn-secondary"
                data-testid="similar-show-more-btn"
                disabled={isLoadingMore}
                onClick={() => void fetchPage(items.length, true)}
              >
                {isLoadingMore ? 'Loading more…' : 'Show more'}
              </button>
            </div>
          )}
        </>
      )}

      <MediaViewerModal
        open={viewerIndex !== null && photoItems.length > 0}
        items={photoItems}
        getItemAtIndex={(index) => photoItems[index]}
        totalCount={photoItems.length}
        currentIndex={viewerIndex}
        onNavigate={(nextIndex) => setViewerIndex(nextIndex)}
        onClose={() => setViewerIndex(null)}
        onOpenDetails={(photo) => {
          setViewerIndex(null)
          onSelectDetails(photo.id, photo)
        }}
        onFindSimilar={(photo) => {
          setViewerIndex(null)
          onFindSimilarPhoto(photo)
        }}
      />
    </section>
  )
}
