import { useEffect, useState, type ReactElement } from 'react'
import { ArrowRight, Heart, Image as ImageIcon } from 'lucide-react'
import type { PhotoItem, ThumbnailResult } from '../../../../shared/validation/ipc-schemas'
import type {
  HomeMediaSort,
  HomeRecentMediaSummaryDto
} from '../../../../shared/validation/home-ipc-schemas'
import { VideoThumbnail } from '../VideoThumbnail'

export interface HomeRecentMediaGridProps {
  readonly recentMedia: HomeRecentMediaSummaryDto
  readonly mediaSort?: HomeMediaSort
  readonly onChangeSort?: (sort: HomeMediaSort) => void
  readonly onOpenPhotoViewer: (items: readonly PhotoItem[], index: number) => void
  readonly onToggleFavorite?: (item: PhotoItem) => void
  readonly onSeeAllPhotos: () => void
}

function HomeMediaTile({
  item,
  onOpen,
  onToggleFavorite
}: {
  readonly item: PhotoItem
  readonly onOpen: () => void
  readonly onToggleFavorite?: () => void
}): ReactElement {
  const isVideo = item.mediaKind === 'video'
  const [thumb, setThumb] = useState<ThumbnailResult | null>(null)
  const [failedLocationId, setFailedLocationId] = useState<number | null>(null)
  const [imgErrorUrl, setImgErrorUrl] = useState<string | null>(null)

  useEffect(() => {
    if (isVideo) return
    let cancelled = false
    const getThumb = window.api?.getThumbnail
    if (typeof getThumb !== 'function') return
    void getThumb({
      locationId: item.id,
      expectedByteSize: item.byteSize,
      expectedMtimeMs: item.filesystemMtimeMs,
      priority: 'high'
    })
      .then((res) => {
        if (!cancelled) {
          setThumb(res)
          setFailedLocationId(null)
        }
      })
      .catch(() => {
        if (!cancelled) {
          setThumb(null)
          setFailedLocationId(item.id)
        }
      })
    return () => {
      cancelled = true
    }
  }, [isVideo, item.id, item.byteSize, item.filesystemMtimeMs])

  const thumbFailed = failedLocationId === item.id
  const readyDataUrl = thumb?.status === 'ready' ? thumb.dataUrl : null
  const imgError = Boolean(readyDataUrl && imgErrorUrl === readyDataUrl)
  const isUnavailable =
    thumbFailed ||
    imgError ||
    thumb?.status === 'missing' ||
    thumb?.status === 'error' ||
    thumb?.status === 'unsupported'
  const thumbReason =
    thumb?.status === 'missing' || thumb?.status === 'unsupported'
      ? thumb.reason
      : thumb?.status === 'error'
        ? thumb.message
        : ''
  const fallbackLabel =
    thumb?.status === 'missing' || /not found|missing|offline|enoent/i.test(thumbReason)
      ? 'File unavailable'
      : 'Preview unavailable'

  return (
    <div className="home-media-tile" data-testid={`home-media-card-${item.id}`}>
      <button
        type="button"
        className="home-media-open-btn"
        data-testid={`home-media-open-${item.id}`}
        onClick={onOpen}
        aria-label={
          isVideo
            ? `Play video ${item.fileName}${item.videoDurationSource === 'partial_recovery' ? ' (partial recovered copy)' : ''}`
            : `Open ${item.fileName}`
        }
      >
        {isVideo ? (
          <>
            <VideoThumbnail
              locationId={item.id}
              fileName={item.fileName}
              durationMs={item.videoDurationMs}
              contentRevision={item.activeHash ?? String(item.discoveryObservationId)}
            />
            {item.videoDurationSource === 'partial_recovery' && (
              <span
                className="home-media-partial-badge"
                data-testid={`home-media-partial-${item.id}`}
                style={{
                  position: 'absolute',
                  left: 6,
                  bottom: 6,
                  padding: '2px 6px',
                  borderRadius: 4,
                  fontSize: 10,
                  fontWeight: 600,
                  background: 'rgba(15, 23, 42, 0.85)',
                  color: '#fef3c7',
                  pointerEvents: 'none'
                }}
              >
                Partial recovered copy
              </span>
            )}
          </>
        ) : readyDataUrl ? (
          <img
            src={readyDataUrl}
            alt={item.fileName}
            className="home-media-img"
            loading="lazy"
            draggable={false}
            onError={() => setImgErrorUrl(readyDataUrl)}
          />
        ) : isUnavailable ? (
          <div
            className="home-media-placeholder"
            data-testid={`home-media-fallback-${item.id}`}
            style={{ flexDirection: 'column', gap: '4px', fontSize: '12px', padding: '8px' }}
          >
            <ImageIcon size={20} aria-hidden="true" />
            <span>{fallbackLabel}</span>
          </div>
        ) : (
          <div className="home-media-placeholder" aria-hidden="true">
            <ImageIcon size={24} />
          </div>
        )}
      </button>
      {onToggleFavorite && (
        <button
          type="button"
          className={`home-media-fav-btn${item.isFavorite ? ' is-favorite' : ''}`}
          data-testid={`home-media-fav-${item.id}`}
          aria-pressed={Boolean(item.isFavorite)}
          aria-label={
            item.isFavorite
              ? `Remove ${item.fileName} from Favorites`
              : `Add ${item.fileName} to Favorites`
          }
          onClick={(e) => {
            e.stopPropagation()
            onToggleFavorite()
          }}
        >
          <Heart size={15} fill={item.isFavorite ? 'currentColor' : 'none'} aria-hidden="true" />
        </button>
      )}
    </div>
  )
}

export function HomeRecentMediaGrid({
  recentMedia,
  mediaSort = 'recently_added',
  onChangeSort,
  onOpenPhotoViewer,
  onToggleFavorite,
  onSeeAllPhotos
}: HomeRecentMediaGridProps): ReactElement | null {
  const { items, datedItems, recentlyAddedItems, totalMediaCount, hasReliableDates } = recentMedia

  if (totalMediaCount === 0) return null

  const fallbackMerged = (() => {
    const seen = new Set<number>()
    const out: PhotoItem[] = []
    for (const candidate of [...recentlyAddedItems, ...datedItems]) {
      if (!seen.has(candidate.id)) {
        seen.add(candidate.id)
        out.push(candidate)
      }
    }
    return out
  })()

  const displayItems = items && items.length > 0 ? items : fallbackMerged
  const hasVideos = displayItems.some((it) => it.mediaKind === 'video')
  const showSortToggle = Boolean(onChangeSort && (hasReliableDates || datedItems.length > 0))

  return (
    <section
      className="home-section"
      aria-labelledby="home-recent-media-heading"
      data-testid="home-recent-media-section"
    >
      <div className="home-section-header">
        <div className="home-section-title-group">
          <h2 className="home-section-heading" id="home-recent-media-heading">
            {hasVideos ? 'Your photos & videos' : 'Your photos'}
          </h2>
        </div>

        <div className="home-section-header-actions">
          {showSortToggle && onChangeSort && (
            <div className="home-sort-switch" role="group" aria-label="Sort photos">
              <button
                type="button"
                className={`home-sort-pill${mediaSort === 'recently_added' ? ' is-active' : ''}`}
                aria-pressed={mediaSort === 'recently_added'}
                onClick={() => onChangeSort('recently_added')}
              >
                Recently added
              </button>
              <button
                type="button"
                className={`home-sort-pill${mediaSort === 'date_taken' ? ' is-active' : ''}`}
                aria-pressed={mediaSort === 'date_taken'}
                onClick={() => onChangeSort('date_taken')}
              >
                Date taken
              </button>
            </div>
          )}
          <button
            type="button"
            className="home-text-link-btn"
            data-testid="home-see-all-photos-btn"
            onClick={onSeeAllPhotos}
          >
            <span>See all</span>
            <ArrowRight size={15} aria-hidden="true" />
          </button>
        </div>
      </div>

      <div className="home-media-grid">
        {displayItems.map((item, idx) => (
          <HomeMediaTile
            key={item.id}
            item={item}
            onOpen={() => onOpenPhotoViewer(displayItems, idx)}
            onToggleFavorite={onToggleFavorite ? () => onToggleFavorite(item) : undefined}
          />
        ))}
      </div>
    </section>
  )
}
