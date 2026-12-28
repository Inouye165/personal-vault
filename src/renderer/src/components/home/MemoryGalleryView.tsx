import { useEffect, useState, type ReactElement } from 'react'
import { ArrowLeft, Heart, Image as ImageIcon } from 'lucide-react'
import type { HomeMemoryCardDto } from '../../../../shared/validation/home-ipc-schemas'
import type { PhotoItem, ThumbnailResult } from '../../../../shared/validation/ipc-schemas'

export interface MemoryGalleryViewProps {
  readonly memory: HomeMemoryCardDto
  readonly onBack: () => void
  readonly onOpenPhotoViewer: (items: readonly PhotoItem[], index: number) => void
  readonly onToggleFavorite?: (item: PhotoItem) => void
}

function MemoryGalleryTile({
  item,
  onOpen,
  onToggleFavorite
}: {
  readonly item: PhotoItem
  readonly onOpen: () => void
  readonly onToggleFavorite?: () => void
}): ReactElement {
  const [thumb, setThumb] = useState<ThumbnailResult | null>(null)
  const [imgErrorUrl, setImgErrorUrl] = useState<string | null>(null)

  useEffect(() => {
    if (item.mediaKind === 'video') return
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
      .catch(() => {
        if (!cancelled) setThumb(null)
      })
    return () => {
      cancelled = true
    }
  }, [item.id, item.byteSize, item.filesystemMtimeMs, item.mediaKind])

  const readyDataUrl = thumb?.status === 'ready' ? thumb.dataUrl : null
  const imgError = Boolean(readyDataUrl && imgErrorUrl === readyDataUrl)

  return (
    <div className="home-media-tile" data-testid={`memory-photo-card-${item.id}`}>
      <button
        type="button"
        className="home-media-open-btn"
        onClick={onOpen}
        aria-label={`Open ${item.fileName}`}
      >
        {readyDataUrl && !imgError ? (
          <img
            src={readyDataUrl}
            alt={item.fileName}
            className="home-media-img"
            loading="lazy"
            draggable={false}
            onError={() => setImgErrorUrl(readyDataUrl)}
          />
        ) : (
          <div className="home-media-placeholder">
            <ImageIcon size={22} aria-hidden="true" />
            <span>{imgError ? 'Preview unavailable' : item.fileName}</span>
          </div>
        )}
      </button>
      {onToggleFavorite && (
        <button
          type="button"
          className={`home-media-fav-btn${item.isFavorite ? ' is-favorite' : ''}`}
          aria-pressed={Boolean(item.isFavorite)}
          aria-label={item.isFavorite ? 'Remove from Favorites' : 'Add to Favorites'}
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

export function MemoryGalleryView({
  memory,
  onBack,
  onOpenPhotoViewer,
  onToggleFavorite
}: MemoryGalleryViewProps): ReactElement {
  const [loaded, setLoaded] = useState<{
    readonly key: string
    readonly items: readonly PhotoItem[]
  } | null>(null)
  const canFetch = typeof window.api?.homeGetMemoryPhotos === 'function'
  const loading = canFetch && loaded?.key !== memory.key
  const items = loaded?.key === memory.key ? loaded.items : []

  useEffect(() => {
    let cancelled = false
    if (!canFetch) {
      return
    }
    void window.api
      .homeGetMemoryPhotos({
        filterSpec: memory.filterSpec,
        offset: 0,
        limit: 100
      })
      .then((res) => {
        if (!cancelled) {
          setLoaded({ key: memory.key, items: res.items })
        }
      })
      .catch(() => {
        if (!cancelled) {
          setLoaded({ key: memory.key, items: [] })
        }
      })
    return () => {
      cancelled = true
    }
  }, [canFetch, memory.key, memory.filterSpec])

  const updateLoadedItems = (updater: (prev: readonly PhotoItem[]) => readonly PhotoItem[]) => {
    setLoaded((prev) =>
      prev && prev.key === memory.key ? { key: prev.key, items: updater(prev.items) } : prev
    )
  }

  return (
    <section
      className="home-memory-gallery"
      data-testid="memory-gallery-view"
      aria-labelledby="memory-gallery-heading"
    >
      <div className="subview-back-bar">
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          data-testid="memory-gallery-back-btn"
          onClick={onBack}
        >
          <ArrowLeft size={14} aria-hidden="true" />
          <span>Back to Home</span>
        </button>
      </div>

      <div className="home-memory-gallery-header">
        <h2 id="memory-gallery-heading">{memory.title}</h2>
        <p>
          {memory.subtitle} · {memory.photoCount} {memory.photoCount === 1 ? 'photo' : 'photos'}
        </p>
      </div>

      {loading ? (
        <p className="home-section-meta">Loading photographs…</p>
      ) : (
        <div className="home-media-grid">
          {items.map((item, idx) => (
            <MemoryGalleryTile
              key={item.id}
              item={item}
              onOpen={() => onOpenPhotoViewer(items, idx)}
              onToggleFavorite={
                onToggleFavorite
                  ? () => {
                      const next = !item.isFavorite
                      updateLoadedItems((prev) =>
                        prev.map((p) => (p.id === item.id ? { ...p, isFavorite: next } : p))
                      )
                      onToggleFavorite(item)
                    }
                  : undefined
              }
            />
          ))}
        </div>
      )}
    </section>
  )
}
