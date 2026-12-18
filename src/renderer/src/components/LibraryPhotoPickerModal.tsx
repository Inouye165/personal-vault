import { FileImage, Search, X } from 'lucide-react'
import { useEffect, useRef, useState, type ReactElement } from 'react'
import type { PhotoItem } from '../../../shared/validation/ipc-schemas'
import { useFocusTrap } from '../hooks/useFocusTrap'

export interface LibraryPhotoPickerModalProps {
  readonly open: boolean
  readonly onClose: () => void
  readonly onSelectPhoto: (photo: PhotoItem) => void
  readonly restoreFocusTo?: () => HTMLElement | null
  readonly title?: string
  readonly mediaKindFilter?: 'all' | 'photo' | 'video'
}

/**
 * Accessible modal letting the user pick an existing library photo.
 */
export function LibraryPhotoPickerModal({
  open,
  onClose,
  onSelectPhoto,
  restoreFocusTo,
  title = 'Choose a library photo',
  mediaKindFilter = 'photo'
}: LibraryPhotoPickerModalProps): ReactElement | null {
  const modalRef = useRef<HTMLDivElement>(null)
  const [filterText, setFilterText] = useState('')
  const [items, setItems] = useState<readonly PhotoItem[]>([])
  const [thumbnails, setThumbnails] = useState<Record<number, string>>({})
  const [isLoading, setIsLoading] = useState(false)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)

  useFocusTrap({
    isOpen: open,
    isModal: true,
    containerRef: modalRef,
    onClose,
    restoreFocusTo
  })

  useEffect(() => {
    if (!open) return
    let cancelled = false
    const trimmed = filterText.trim()

    const load = async () => {
      if (typeof window.api?.getPhotosPage !== 'function') return
      setIsLoading(true)
      setErrorMessage(null)
      try {
        const res = await window.api.getPhotosPage({
          offset: 0,
          limit: 40,
          mediaKindFilter,
          filenameQuery: trimmed.length > 0 ? trimmed : undefined
        })
        if (cancelled) return
        setItems(res.items)

        if (typeof window.api?.getThumbnail === 'function') {
          const thumbEntries = await Promise.all(
            res.items.slice(0, 24).map(async (photo) => {
              try {
                const t = await window.api.getThumbnail({
                  locationId: photo.id,
                  expectedByteSize: photo.byteSize,
                  expectedMtimeMs: photo.filesystemMtimeMs,
                  priority: 'high'
                })
                return t.status === 'ready' && t.dataUrl ? ([photo.id, t.dataUrl] as const) : null
              } catch {
                return null
              }
            })
          )
          if (!cancelled) {
            const nextThumbs: Record<number, string> = {}
            for (const entry of thumbEntries) {
              if (entry) nextThumbs[entry[0]] = entry[1]
            }
            setThumbnails((prev) => ({ ...prev, ...nextThumbs }))
          }
        }
      } catch (err) {
        if (!cancelled) {
          setErrorMessage(err instanceof Error ? err.message : 'Could not load photos.')
        }
      } finally {
        if (!cancelled) {
          setIsLoading(false)
        }
      }
    }

    const timer = window.setTimeout(
      () => {
        void load()
      },
      trimmed ? 120 : 0
    )

    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [open, filterText, mediaKindFilter])

  if (!open) return null

  return (
    <div
      className="media-viewer-backdrop library-photo-picker-backdrop"
      role="presentation"
      onClick={onClose}
    >
      <div
        ref={modalRef}
        className="library-photo-picker-modal"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        data-testid="library-photo-picker-modal"
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="library-photo-picker-header">
          <div>
            <h2>{title}</h2>
            <p className="text-sm text-muted">Choose a photo to find others that look like it.</p>
          </div>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={onClose}
            aria-label="Close photo picker"
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>

        <div className="library-photo-picker-search">
          <Search size={15} aria-hidden="true" />
          <input
            type="search"
            value={filterText}
            onChange={(e) => setFilterText(e.target.value)}
            placeholder="Filter photos by filename…"
            aria-label="Filter photos by filename"
            data-testid="library-photo-picker-filter"
          />
        </div>

        {errorMessage && (
          <div className="notice notice-error" role="alert">
            <span>{errorMessage}</span>
          </div>
        )}

        {isLoading && items.length === 0 ? (
          <div className="notice" role="status">
            Loading photos…
          </div>
        ) : items.length === 0 ? (
          <div className="notice" role="status">
            No matching photos found in your library.
          </div>
        ) : (
          <ul className="library-photo-picker-grid">
            {items.map((photo) => {
              const thumbUrl = thumbnails[photo.id]
              return (
                <li key={photo.id} className="library-photo-picker-item">
                  <button
                    type="button"
                    className="library-photo-picker-card"
                    data-testid={`library-photo-picker-item-${photo.id}`}
                    onClick={() => onSelectPhoto(photo)}
                  >
                    <span className="library-photo-picker-thumb" aria-hidden="true">
                      {thumbUrl ? (
                        <img src={thumbUrl} alt="" loading="lazy" />
                      ) : (
                        <FileImage size={26} />
                      )}
                    </span>
                    <span className="library-photo-picker-name" title={photo.fileName}>
                      {photo.fileName}
                    </span>
                  </button>
                </li>
              )
            })}
          </ul>
        )}
      </div>
    </div>
  )
}
