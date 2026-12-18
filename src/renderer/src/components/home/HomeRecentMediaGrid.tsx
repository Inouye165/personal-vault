import { useEffect, useState, type ReactElement } from 'react'
import { ArrowRight, Film, Heart, Image as ImageIcon, Play } from 'lucide-react'
import type { PhotoItem, ThumbnailResult } from '../../../../shared/validation/ipc-schemas'
import type { HomeRecentMediaSummaryDto } from '../../../../shared/validation/home-ipc-schemas'
import { formatMediaDuration } from '../MediaViewerModal'

export interface HomeRecentMediaGridProps {
  readonly recentMedia: HomeRecentMediaSummaryDto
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
  const durationLabel = isVideo ? formatMediaDuration(item.videoDurationMs) : null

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
        if (!cancelled) setThumb(res)
      })
      .catch(() => {
        if (!cancelled) setThumb(null)
      })
    return () => {
      cancelled = true
    }
  }, [isVideo, item.id, item.byteSize, item.filesystemMtimeMs])

  return (
    <div className="home-media-tile" data-testid={`home-media-card-${item.id}`}>
      <button
        type="button"
        className="home-media-open-btn"
        data-testid={`home-media-open-${item.id}`}
        onClick={onOpen}
        aria-label={`Open ${item.fileName}`}
      >
        {thumb?.status === 'ready' && thumb.dataUrl ? (
          <img
            src={thumb.dataUrl}
            alt={item.fileName}
            className="home-media-img"
            loading="lazy"
            draggable={false}
          />
        ) : (
          <div className="home-media-placeholder">
            {isVideo ? (
              <Film size={24} aria-hidden="true" />
            ) : (
              <ImageIcon size={24} aria-hidden="true" />
            )}
            <span>{isVideo ? 'Video' : item.fileName}</span>
          </div>
        )}
        {isVideo && (
          <span className="home-video-badge">
            <Play size={11} aria-hidden="true" />
            <span>{durationLabel ?? 'Video'}</span>
          </span>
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
          <Heart size={14} fill={item.isFavorite ? 'currentColor' : 'none'} aria-hidden="true" />
        </button>
      )}
    </div>
  )
}

export function HomeRecentMediaGrid({
  recentMedia,
  onOpenPhotoViewer,
  onToggleFavorite,
  onSeeAllPhotos
}: HomeRecentMediaGridProps): ReactElement | null {
  const { datedItems, recentlyAddedItems, totalMediaCount, unknownCaptureDateCount } = recentMedia

  if (totalMediaCount === 0) return null

  const datedIds = new Set(datedItems.map((i) => i.id))
  const distinctAdded =
    datedItems.length > 0
      ? recentlyAddedItems.filter((i) => !datedIds.has(i.id)).slice(0, 8)
      : recentlyAddedItems

  const primaryItems = datedItems.length > 0 ? datedItems : recentlyAddedItems
  const primaryHeading = datedItems.length > 0 ? 'Recent Photos & Videos' : 'Recently added'

  return (
    <>
      <section
        className="home-section"
        aria-labelledby="home-recent-media-heading"
        data-testid="home-recent-media-section"
      >
        <div className="home-section-header">
          <div className="home-section-title-group">
            <h2 className="home-section-heading" id="home-recent-media-heading">
              {primaryHeading}
            </h2>
            {datedItems.length === 0 && unknownCaptureDateCount > 0 && (
              <span className="home-section-meta">
                Sorted by date added (capture dates unknown)
              </span>
            )}
          </div>
          <button
            type="button"
            className="home-text-link-btn"
            data-testid="home-see-all-photos-btn"
            onClick={onSeeAllPhotos}
          >
            <span>See all photos</span>
            <ArrowRight size={14} aria-hidden="true" />
          </button>
        </div>

        <div className="home-media-grid">
          {primaryItems.map((item, idx) => (
            <HomeMediaTile
              key={item.id}
              item={item}
              onOpen={() => onOpenPhotoViewer(primaryItems, idx)}
              onToggleFavorite={onToggleFavorite ? () => onToggleFavorite(item) : undefined}
            />
          ))}
        </div>
      </section>

      {datedItems.length > 0 && distinctAdded.length > 0 && (
        <section
          className="home-section home-section--compact"
          aria-labelledby="home-recently-added-heading"
          data-testid="home-recently-added-section"
        >
          <div className="home-section-header">
            <div className="home-section-title-group">
              <h2
                className="home-section-heading home-section-heading--sm"
                id="home-recently-added-heading"
              >
                Recently added
              </h2>
              {unknownCaptureDateCount > 0 && (
                <span className="home-section-meta">
                  {unknownCaptureDateCount} with unknown capture date
                </span>
              )}
            </div>
          </div>

          <div className="home-media-grid home-media-grid--compact">
            {distinctAdded.map((item, idx) => (
              <HomeMediaTile
                key={item.id}
                item={item}
                onOpen={() => onOpenPhotoViewer(distinctAdded, idx)}
                onToggleFavorite={onToggleFavorite ? () => onToggleFavorite(item) : undefined}
              />
            ))}
          </div>
        </section>
      )}
    </>
  )
}
