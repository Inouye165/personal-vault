import { useCallback, useEffect, useRef, useState, type ReactElement } from 'react'
import { Film, Heart, Image as ImageIcon, Play } from 'lucide-react'
import type { PhotoItem, ThumbnailResult } from '../../../shared/validation/ipc-schemas'
import { MediaViewerModal, formatMediaDuration } from './MediaViewerModal'

export interface FavoritesPanelProps {
  readonly favoritesDataVersion?: number
  readonly onNavigatePhotos?: () => void
  readonly onFindSimilarPhoto?: (photo: PhotoItem) => void
  readonly onPeopleUpdated?: () => void
  readonly onFavoriteUpdated?: () => void
}

function FavoriteGridCard({
  item,
  onOpenViewer,
  onToggleFavorite
}: {
  readonly item: PhotoItem
  readonly onOpenViewer: () => void
  readonly onToggleFavorite: () => void
}): ReactElement {
  const isVideo = item.mediaKind === 'video'
  const [thumb, setThumb] = useState<ThumbnailResult | null>(null)
  const durationText = isVideo ? formatMediaDuration(item.videoDurationMs) : null

  useEffect(() => {
    if (isVideo) return
    let cancelled = false
    if (typeof window.api?.getThumbnail !== 'function') return
    void window.api
      .getThumbnail({
        locationId: item.id,
        expectedByteSize: item.byteSize,
        expectedMtimeMs: item.filesystemMtimeMs,
        priority: 'high'
      })
      .then((res) => {
        if (!cancelled) setThumb(res)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [isVideo, item.id, item.byteSize, item.filesystemMtimeMs])

  return (
    <div className="home-media-tile" data-testid={`favorite-card-${item.id}`}>
      <button
        type="button"
        className="home-media-open-btn"
        data-testid={`favorite-open-${item.id}`}
        onClick={onOpenViewer}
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
            <span>{item.fileName}</span>
          </div>
        )}
        {isVideo && (
          <span className="home-video-badge">
            <Play size={11} aria-hidden="true" />
            <span>{durationText ?? 'Video'}</span>
          </span>
        )}
      </button>
      <button
        type="button"
        className="home-media-fav-btn is-favorite"
        data-testid={`favorite-toggle-${item.id}`}
        aria-pressed="true"
        aria-label={`Remove ${item.fileName} from Favorites`}
        onClick={(e) => {
          e.stopPropagation()
          onToggleFavorite()
        }}
      >
        <Heart size={14} fill="currentColor" aria-hidden="true" />
      </button>
    </div>
  )
}

export function FavoritesPanel({
  favoritesDataVersion = 0,
  onNavigatePhotos,
  onFindSimilarPhoto,
  onPeopleUpdated,
  onFavoriteUpdated
}: FavoritesPanelProps): ReactElement {
  const [items, setItems] = useState<readonly PhotoItem[]>([])
  const [totalCount, setTotalCount] = useState(0)
  const [hasMore, setHasMore] = useState(false)
  const [loading, setLoading] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [viewerIndex, setViewerIndex] = useState<number | null>(null)
  const reqIdRef = useRef(0)

  useEffect(() => {
    let cancelled = false
    const reqId = ++reqIdRef.current
    if (typeof window.api?.getPhotosPage !== 'function') {
      Promise.resolve().then(() => {
        if (!cancelled) setLoading(false)
      })
      return
    }
    void window.api
      .getPhotosPage({
        offset: 0,
        limit: 60,
        onlyFavorites: true,
        orderBy: 'favorited_desc'
      })
      .then((res) => {
        if (cancelled || reqId !== reqIdRef.current) return
        setItems(res.items)
        setTotalCount(res.totalCount)
        setHasMore(res.hasMore)
        setLoading(false)
      })
      .catch(() => {
        if (cancelled || reqId !== reqIdRef.current) return
        setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [favoritesDataVersion])

  const handleLoadMore = async () => {
    if (loadingMore || !hasMore || typeof window.api?.getPhotosPage !== 'function') return
    const reqId = reqIdRef.current
    setLoadingMore(true)
    try {
      const res = await window.api.getPhotosPage({
        offset: items.length,
        limit: 60,
        onlyFavorites: true,
        orderBy: 'favorited_desc'
      })
      if (reqId !== reqIdRef.current) return
      setItems((prev) => [...prev, ...res.items])
      setTotalCount(res.totalCount)
      setHasMore(res.hasMore)
    } finally {
      if (reqId === reqIdRef.current) {
        setLoadingMore(false)
      }
    }
  }

  const handleRemoveFavorite = useCallback(
    async (item: PhotoItem) => {
      if (typeof window.api?.setPhotoFavorite !== 'function') return
      const res = await window.api.setPhotoFavorite({
        fileLocationId: item.id,
        isFavorite: false
      })
      if (res.success) {
        setItems((prev) => prev.filter((p) => p.id !== item.id))
        setTotalCount((n) => Math.max(0, n - 1))
        onFavoriteUpdated?.()
      }
    },
    [onFavoriteUpdated]
  )

  return (
    <section className="favorites-panel" data-testid="favorites-panel" aria-label="Favorites">
      <header className="favorites-header">
        <div>
          <h2 className="favorites-title">Favorites</h2>
          <p className="favorites-subtitle">
            {totalCount === 0
              ? 'Your favorite photographs and videos in one place'
              : `${totalCount} ${totalCount === 1 ? 'favorite item' : 'favorite items'}`}
          </p>
        </div>
      </header>

      {loading ? (
        <p className="home-section-meta">Loading favorites…</p>
      ) : items.length === 0 ? (
        <div className="empty-state-card" data-testid="favorites-empty-state">
          <div className="empty-icon-wrap" aria-hidden="true">
            <Heart size={26} />
          </div>
          <h3 className="empty-title">No favorites yet</h3>
          <p className="empty-description">
            Click the heart icon on any photograph or video to keep it handy here without changing
            the original file.
          </p>
          {onNavigatePhotos && (
            <button type="button" className="btn btn-primary btn-sm" onClick={onNavigatePhotos}>
              Browse Photos
            </button>
          )}
        </div>
      ) : (
        <>
          <div className="home-media-grid">
            {items.map((item, idx) => (
              <FavoriteGridCard
                key={item.id}
                item={item}
                onOpenViewer={() => setViewerIndex(idx)}
                onToggleFavorite={() => void handleRemoveFavorite(item)}
              />
            ))}
          </div>

          {hasMore && (
            <div className="unified-show-more-row">
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={loadingMore}
                onClick={() => void handleLoadMore()}
              >
                {loadingMore ? 'Loading more…' : 'Load more'}
              </button>
            </div>
          )}
        </>
      )}

      <MediaViewerModal
        open={viewerIndex !== null && items.length > 0}
        items={items}
        getItemAtIndex={(idx) => items[idx]}
        totalCount={items.length}
        currentIndex={viewerIndex}
        onNavigate={(nextIdx) => setViewerIndex(nextIdx)}
        onClose={() => setViewerIndex(null)}
        onOpenDetails={() => setViewerIndex(null)}
        onFindSimilar={onFindSimilarPhoto}
        onPeopleUpdated={onPeopleUpdated}
        onFavoriteUpdated={(itemId, nextFav) => {
          if (!nextFav) {
            setItems((prev) => prev.filter((p) => p.id !== itemId))
            setTotalCount((n) => Math.max(0, n - 1))
          }
          onFavoriteUpdated?.()
        }}
      />
    </section>
  )
}
