import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactElement } from 'react'
import {
  ArrowLeft,
  FolderPlus,
  Heart,
  Image as ImageIcon,
  Pencil,
  Plus,
  Trash2,
  X
} from 'lucide-react'
import type { CollectionItem, PhotoItem } from '../../../shared/validation/ipc-schemas'
import { computePhotoRevision } from '../hooks/usePhotoReview'
import { LibraryPhotoPickerModal } from './LibraryPhotoPickerModal'
import { MediaViewerModal } from './MediaViewerModal'
import { VideoThumbnail } from './VideoThumbnail'

export interface CollectionsPanelProps {
  readonly collectionsDataVersion?: number
  readonly onCollectionsUpdated?: () => void
  readonly onPeopleUpdated?: () => void
  readonly onFavoriteUpdated?: () => void
  readonly onFindSimilarPhoto?: (photo: PhotoItem) => void
}

function CollectionCoverThumb({
  photoId
}: {
  readonly photoId: number | null | undefined
}): ReactElement {
  const [src, setSrc] = useState<string | null>(null)

  useEffect(() => {
    if (!photoId || typeof window.api?.getThumbnail !== 'function') return
    let cancelled = false
    void window.api
      .getThumbnail({ locationId: photoId, priority: 'normal' })
      .then((res) => {
        if (!cancelled && res.status === 'ready' && res.dataUrl) {
          setSrc(res.dataUrl)
        }
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [photoId])

  if (src) {
    return (
      <img src={src} alt="" className="collection-cover-img" loading="lazy" draggable={false} />
    )
  }
  return (
    <div className="collection-cover-placeholder" aria-hidden="true">
      <ImageIcon size={24} />
    </div>
  )
}

function CollectionPhotoCard({
  item,
  onOpenViewer,
  onRemove,
  onToggleFavorite
}: {
  readonly item: PhotoItem
  readonly onOpenViewer: () => void
  readonly onRemove: () => void
  readonly onToggleFavorite: () => void
}): ReactElement {
  const [src, setSrc] = useState<string | null>(null)

  useEffect(() => {
    if (item.mediaKind === 'video' || typeof window.api?.getThumbnail !== 'function') return
    let cancelled = false
    void window.api
      .getThumbnail({
        locationId: item.id,
        expectedByteSize: item.byteSize,
        expectedMtimeMs: item.filesystemMtimeMs,
        priority: 'high'
      })
      .then((res) => {
        if (!cancelled && res.status === 'ready' && res.dataUrl) {
          setSrc(res.dataUrl)
        }
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [item.id, item.byteSize, item.filesystemMtimeMs, item.mediaKind])

  return (
    <div className="home-media-tile" data-testid={`collection-photo-${item.id}`}>
      <button
        type="button"
        className="home-media-open-btn"
        onClick={onOpenViewer}
        aria-label={`Open ${item.fileName}`}
      >
        {item.mediaKind === 'video' ? (
          <VideoThumbnail
            locationId={item.id}
            fileName={item.fileName}
            durationMs={item.videoDurationMs}
            contentRevision={item.activeHash ?? String(item.discoveryObservationId)}
          />
        ) : src ? (
          <img
            src={src}
            alt={item.fileName}
            className="home-media-img"
            loading="lazy"
            draggable={false}
          />
        ) : (
          <div className="home-media-placeholder">
            <ImageIcon size={22} aria-hidden="true" />
            <span>{item.fileName}</span>
          </div>
        )}
      </button>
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
      <button
        type="button"
        className="collection-member-remove-btn"
        data-testid={`collection-remove-member-${item.id}`}
        aria-label={`Remove ${item.fileName} from album`}
        onClick={(e) => {
          e.stopPropagation()
          onRemove()
        }}
      >
        <X size={13} aria-hidden="true" />
      </button>
    </div>
  )
}

export function CollectionsPanel({
  collectionsDataVersion = 0,
  onCollectionsUpdated,
  onPeopleUpdated,
  onFavoriteUpdated,
  onFindSimilarPhoto
}: CollectionsPanelProps): ReactElement {
  const [collections, setCollections] = useState<readonly CollectionItem[]>([])
  const [loadingList, setLoadingList] = useState(true)
  const [selectedId, setSelectedId] = useState<number | null>(null)
  const [collectionPhotos, setCollectionPhotos] = useState<readonly PhotoItem[]>([])
  const [loadingPhotos, setLoadingPhotos] = useState(false)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)

  const [showCreateForm, setShowCreateForm] = useState(false)
  const [newName, setNewName] = useState('')
  const [renaming, setRenaming] = useState(false)
  const [renameText, setRenameText] = useState('')
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [viewerIndex, setViewerIndex] = useState<number | null>(null)

  const selectedCollection =
    selectedId !== null ? (collections.find((c) => c.id === selectedId) ?? null) : null
  const photosReqIdRef = useRef(0)

  const reloadCollections = useCallback(async () => {
    if (typeof window.api?.listCollections !== 'function') {
      setLoadingList(false)
      return
    }
    try {
      const res = await window.api.listCollections({ offset: 0, limit: 100 })
      setCollections(res.items)
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to load collections.')
    } finally {
      setLoadingList(false)
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    if (typeof window.api?.listCollections !== 'function') {
      void Promise.resolve().then(() => {
        if (!cancelled) setLoadingList(false)
      })
      return () => {
        cancelled = true
      }
    }
    void window.api
      .listCollections({ offset: 0, limit: 100 })
      .then((res) => {
        if (cancelled) return
        setCollections(res.items)
        setLoadingList(false)
      })
      .catch((err) => {
        if (cancelled) return
        setErrorMsg(err instanceof Error ? err.message : 'Unable to load albums.')
        setLoadingList(false)
      })
    return () => {
      cancelled = true
    }
  }, [collectionsDataVersion])

  const loadCollectionPhotos = useCallback(async (collectionId: number) => {
    if (typeof window.api?.getPhotosPage !== 'function') return
    const reqId = ++photosReqIdRef.current
    setLoadingPhotos(true)
    setErrorMsg(null)
    try {
      const res = await window.api.getPhotosPage({
        offset: 0,
        limit: 100,
        collectionId
      })
      if (reqId !== photosReqIdRef.current) return
      setCollectionPhotos(res.items)
    } catch (err) {
      if (reqId !== photosReqIdRef.current) return
      setErrorMsg(err instanceof Error ? err.message : 'Unable to load photos for album.')
    } finally {
      if (reqId === photosReqIdRef.current) {
        setLoadingPhotos(false)
      }
    }
  }, [])

  const openCollection = (col: CollectionItem) => {
    setSelectedId(col.id)
    setRenaming(false)
    setConfirmingDelete(false)
    void loadCollectionPhotos(col.id)
  }

  const handleCreate = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    const trimmed = newName.trim()
    if (!trimmed || typeof window.api?.createCollection !== 'function') return
    setErrorMsg(null)
    try {
      const res = await window.api.createCollection({ name: trimmed })
      setNewName('')
      setShowCreateForm(false)
      setCollections((prev) => [...prev, res.collection])
      onCollectionsUpdated?.()
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Could not create album.')
    }
  }

  const handleRename = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    if (!selectedCollection || typeof window.api?.renameCollection !== 'function') return
    const trimmed = renameText.trim()
    if (!trimmed) return
    setErrorMsg(null)
    try {
      const res = await window.api.renameCollection({
        collectionId: selectedCollection.id,
        name: trimmed
      })
      setCollections((prev) =>
        prev.map((c) => (c.id === selectedCollection.id ? { ...c, ...res.collection } : c))
      )
      setRenaming(false)
      onCollectionsUpdated?.()
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Could not rename album.')
    }
  }

  const handleDelete = async () => {
    if (!selectedCollection || typeof window.api?.deleteCollection !== 'function') return
    setErrorMsg(null)
    try {
      await window.api.deleteCollection({ collectionId: selectedCollection.id })
      setCollections((prev) => prev.filter((c) => c.id !== selectedCollection.id))
      setSelectedId(null)
      setCollectionPhotos([])
      setConfirmingDelete(false)
      onCollectionsUpdated?.()
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Could not delete album.')
    }
  }

  const handleAddMember = async (photo: PhotoItem) => {
    if (!selectedCollection || typeof window.api?.addCollectionMember !== 'function') return
    setPickerOpen(false)
    setErrorMsg(null)
    try {
      await window.api.addCollectionMember({
        collectionId: selectedCollection.id,
        fileLocationId: photo.id,
        expectedRevision: computePhotoRevision(photo)
      })
      await Promise.all([reloadCollections(), loadCollectionPhotos(selectedCollection.id)])
      onCollectionsUpdated?.()
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Could not add photograph to album.')
    }
  }

  const handleRemoveMember = async (photo: PhotoItem) => {
    if (!selectedCollection || typeof window.api?.removeCollectionMember !== 'function') return
    setErrorMsg(null)
    try {
      await window.api.removeCollectionMember({
        collectionId: selectedCollection.id,
        fileLocationId: photo.id,
        expectedRevision: computePhotoRevision(photo)
      })
      setCollectionPhotos((prev) => prev.filter((p) => p.id !== photo.id))
      await reloadCollections()
      onCollectionsUpdated?.()
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Could not remove photograph.')
    }
  }

  const handleToggleFavorite = async (photo: PhotoItem) => {
    if (typeof window.api?.setPhotoFavorite !== 'function') return
    const next = !photo.isFavorite
    await window.api.setPhotoFavorite({ fileLocationId: photo.id, isFavorite: next })
    setCollectionPhotos((prev) =>
      prev.map((p) => (p.id === photo.id ? { ...p, isFavorite: next } : p))
    )
    onFavoriteUpdated?.()
  }

  if (selectedCollection) {
    return (
      <section
        className="collections-panel"
        data-testid="collections-panel"
        aria-label={`Album: ${selectedCollection.name}`}
      >
        <div className="subview-back-bar">
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            data-testid="collections-back-btn"
            onClick={() => {
              photosReqIdRef.current += 1
              setSelectedId(null)
            }}
          >
            <ArrowLeft size={14} aria-hidden="true" />
            <span>All albums</span>
          </button>
        </div>

        <header className="collections-detail-header">
          <div>
            {renaming ? (
              <form className="collections-inline-form" onSubmit={(e) => void handleRename(e)}>
                <input
                  type="text"
                  data-testid="collection-rename-input"
                  value={renameText}
                  maxLength={80}
                  aria-label="Album name"
                  onChange={(e) => setRenameText(e.target.value)}
                />
                <button
                  type="submit"
                  className="btn btn-primary btn-sm"
                  data-testid="collection-rename-save-btn"
                  disabled={!renameText.trim()}
                >
                  Save
                </button>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => setRenaming(false)}
                >
                  Cancel
                </button>
              </form>
            ) : (
              <h2 className="favorites-title">{selectedCollection.name}</h2>
            )}
            <p className="favorites-subtitle">
              {selectedCollection.photoCount ?? collectionPhotos.length}{' '}
              {(selectedCollection.photoCount ?? collectionPhotos.length) === 1 ? 'item' : 'items'}
            </p>
          </div>

          <div className="collections-detail-actions">
            <button
              type="button"
              className="btn btn-primary btn-sm"
              data-testid="collection-add-photos-btn"
              onClick={() => setPickerOpen(true)}
            >
              <Plus size={14} aria-hidden="true" />
              <span>Add photos</span>
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              data-testid="collection-rename-toggle-btn"
              onClick={() => {
                setRenameText(selectedCollection.name)
                setRenaming((v) => !v)
              }}
            >
              <Pencil size={14} aria-hidden="true" />
              <span>Rename</span>
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              data-testid="collection-delete-btn"
              onClick={() => setConfirmingDelete(true)}
            >
              <Trash2 size={14} aria-hidden="true" />
              <span>Delete album</span>
            </button>
          </div>
        </header>

        {confirmingDelete && (
          <div className="notice home-suggestion-row" role="alert">
            <div>
              <strong>Delete &ldquo;{selectedCollection.name}&rdquo;?</strong>
              <p>Only the album is removed. Your photographs and original files stay untouched.</p>
            </div>
            <div className="home-suggestion-actions">
              <button
                type="button"
                className="btn btn-primary btn-sm"
                data-testid="collection-delete-confirm-btn"
                onClick={() => void handleDelete()}
              >
                Delete album
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => setConfirmingDelete(false)}
              >
                Cancel
              </button>
            </div>
          </div>
        )}

        {errorMsg && (
          <div className="notice notice-error" role="alert">
            <span>{errorMsg}</span>
          </div>
        )}

        {loadingPhotos ? (
          <p className="home-section-meta">Loading items…</p>
        ) : collectionPhotos.length === 0 ? (
          <div className="empty-state-card" data-testid="collection-empty-detail">
            <h3 className="empty-title">No photographs in this album yet</h3>
            <p className="empty-description">
              Add photographs from your library without duplicating original files.
            </p>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => setPickerOpen(true)}
            >
              Add photos
            </button>
          </div>
        ) : (
          <div className="home-media-grid">
            {collectionPhotos.map((item, idx) => (
              <CollectionPhotoCard
                key={item.id}
                item={item}
                onOpenViewer={() => setViewerIndex(idx)}
                onRemove={() => void handleRemoveMember(item)}
                onToggleFavorite={() => void handleToggleFavorite(item)}
              />
            ))}
          </div>
        )}

        <LibraryPhotoPickerModal
          open={pickerOpen}
          title={`Add to "${selectedCollection.name}"`}
          mediaKindFilter="all"
          onClose={() => setPickerOpen(false)}
          onSelectPhoto={(photo) => void handleAddMember(photo)}
        />

        <MediaViewerModal
          open={viewerIndex !== null && collectionPhotos.length > 0}
          items={collectionPhotos}
          getItemAtIndex={(idx) => collectionPhotos[idx]}
          totalCount={collectionPhotos.length}
          currentIndex={viewerIndex}
          onNavigate={(nextIdx) => setViewerIndex(nextIdx)}
          onClose={() => setViewerIndex(null)}
          onOpenDetails={() => setViewerIndex(null)}
          onFindSimilar={onFindSimilarPhoto}
          onPeopleUpdated={onPeopleUpdated}
          onFavoriteUpdated={(id, next) => {
            setCollectionPhotos((prev) =>
              prev.map((p) => (p.id === id ? { ...p, isFavorite: next } : p))
            )
            onFavoriteUpdated?.()
          }}
        />
      </section>
    )
  }

  return (
    <section className="collections-panel" data-testid="collections-panel" aria-label="Albums">
      <header className="collections-header">
        <div>
          <h2 className="favorites-title">Albums</h2>
          <p className="favorites-subtitle">
            Group photos and videos into albums without duplicating or moving your original files.
          </p>
        </div>

        <button
          type="button"
          className="btn btn-primary btn-sm"
          data-testid="collections-create-toggle-btn"
          onClick={() => setShowCreateForm((v) => !v)}
        >
          <FolderPlus size={15} aria-hidden="true" />
          <span>New album</span>
        </button>
      </header>

      {showCreateForm && (
        <form className="collections-create-bar" onSubmit={(e) => void handleCreate(e)}>
          <input
            type="text"
            data-testid="collections-create-name-input"
            placeholder="Album name (e.g., Summer 2025)"
            aria-label="New album name"
            maxLength={80}
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
          />
          <button
            type="submit"
            className="btn btn-primary btn-sm"
            data-testid="collections-create-submit-btn"
            disabled={!newName.trim()}
          >
            Create
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => {
              setShowCreateForm(false)
              setNewName('')
            }}
          >
            Cancel
          </button>
        </form>
      )}

      {errorMsg && (
        <div className="notice notice-error" role="alert">
          <span>{errorMsg}</span>
        </div>
      )}

      {loadingList ? (
        <p className="home-section-meta">Loading albums…</p>
      ) : collections.length === 0 ? (
        <div className="empty-state-card" data-testid="collections-empty-state">
          <div className="empty-icon-wrap" aria-hidden="true">
            <FolderPlus size={26} />
          </div>
          <h3 className="empty-title">No albums yet</h3>
          <p className="empty-description">
            Create an album to organize photos by event, trip, or theme while keeping every
            photograph in its original folder.
          </p>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() => setShowCreateForm(true)}
          >
            Create an album
          </button>
        </div>
      ) : (
        <div className="collection-grid">
          {collections.map((col) => (
            <button
              key={col.id}
              type="button"
              className="collection-card"
              data-testid={`collection-card-open-${col.id}`}
              onClick={() => openCollection(col)}
            >
              <div className="collection-card-cover">
                <CollectionCoverThumb photoId={col.coverPhotoId} />
              </div>
              <div className="collection-card-meta">
                <strong>{col.name}</strong>
                <span>
                  {col.photoCount} {col.photoCount === 1 ? 'item' : 'items'}
                </span>
              </div>
            </button>
          ))}
        </div>
      )}
    </section>
  )
}
