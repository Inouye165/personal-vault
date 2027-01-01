import { useEffect, useState, type ReactElement } from 'react'
import { FileImage, FileSpreadsheet, FileText, Heart, Image as ImageIcon, Play } from 'lucide-react'
import type { PhotoItem, ThumbnailResult } from '../../../shared/validation/ipc-schemas'
import type { DocumentExtractionStatus } from '../../../shared/validation/document-schemas'
import {
  buildExcerptPreviewSegments,
  formatFileSize,
  splitHighlightedText
} from '../utils/search-results'
import { DocumentThumbnail, getDocumentFileType } from './DocumentThumbnail'
import { formatContainerLabel, formatMediaDuration } from './MediaViewerModal'
import { PhotoCardActionsMenu } from './PhotoCardActionsMenu'

export type LibraryCardViewMode = 'gallery' | 'list'

export interface LibraryDocumentCardItem {
  readonly fileLocationId: number
  readonly fileName: string
  readonly extension: string
  readonly byteSize?: number
  readonly discoveryObservationId?: number
  readonly activeHash?: string | null
  readonly filesystemMtimeMs?: number | null
  readonly extractionStatus?: DocumentExtractionStatus
  readonly excerpt?: string | null
}

export function getPhotoTypeLabel(photo: PhotoItem): string {
  if (photo.mediaKind === 'video') {
    if (photo.videoContainer === 'quicktime') return 'Video (MOV)'
    if (photo.videoContainer === 'webm') return 'Video (WEBM)'
    return 'Video'
  }
  const suffix = photo.extension.replace(/^\./, '').toUpperCase()
  return suffix || 'Photo'
}

export function HighlightedPlainText({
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

export interface LibraryPhotoCardProps {
  readonly photo: PhotoItem
  readonly viewMode: LibraryCardViewMode
  readonly isSelected: boolean
  readonly testIdPrefix?: string
  readonly onOpenViewer: () => void
  readonly onOpenDetails: (triggerEl: HTMLButtonElement) => void
  readonly onFindSimilar?: () => void
  readonly onToggleFavorite?: () => void
}

export function LibraryPhotoCard({
  photo,
  viewMode,
  isSelected,
  testIdPrefix = 'unified',
  onOpenViewer,
  onOpenDetails,
  onFindSimilar,
  onToggleFavorite
}: LibraryPhotoCardProps): ReactElement {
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
        void window.api
          ?.cancelThumbnail?.({ locationId: photo.id, queuedOnly: true })
          ?.catch?.(() => {})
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
        data-testid={`${testIdPrefix}-photo-result-${photo.id}`}
      >
        <button
          type="button"
          className="unified-list-open-btn"
          data-testid={`${testIdPrefix}-photo-open-${photo.id}`}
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
        {onToggleFavorite && (
          <button
            type="button"
            className={`photo-card-fav-btn${photo.isFavorite ? ' is-favorite' : ''}`}
            data-testid={`${testIdPrefix}-photo-fav-${photo.id}`}
            aria-pressed={Boolean(photo.isFavorite)}
            aria-label={photo.isFavorite ? 'Remove from Favorites' : 'Add to Favorites'}
            onClick={(e) => {
              e.stopPropagation()
              onToggleFavorite()
            }}
          >
            <Heart size={14} fill={photo.isFavorite ? 'currentColor' : 'none'} aria-hidden="true" />
          </button>
        )}
        <PhotoCardActionsMenu
          fileName={photo.fileName}
          isVideo={isVideo}
          isDetailsSelected={isSelected}
          onFindSimilar={onFindSimilar}
          onOpenDetails={(btn) =>
            onOpenDetails(btn ?? (document.activeElement as HTMLButtonElement))
          }
          detailsTestId={`${testIdPrefix}-photo-details-btn-${photo.id}`}
          menuTestId={`${testIdPrefix}-photo-menu-btn-${photo.id}`}
          findSimilarTestId={`${testIdPrefix}-photo-find-similar-${photo.id}`}
        />
      </li>
    )
  }

  return (
    <li
      className={`photo-card unified-gallery-card${isSelected ? ' selected' : ''}`}
      data-testid={`${testIdPrefix}-photo-result-${photo.id}`}
    >
      <button
        type="button"
        className="photo-thumbnail-container photo-card-open-btn"
        data-testid={`${testIdPrefix}-photo-open-${photo.id}`}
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
      {onToggleFavorite && (
        <button
          type="button"
          className={`photo-card-fav-btn photo-card-fav-btn--overlay${photo.isFavorite ? ' is-favorite' : ''}`}
          data-testid={`${testIdPrefix}-photo-fav-${photo.id}`}
          aria-pressed={Boolean(photo.isFavorite)}
          aria-label={photo.isFavorite ? 'Remove from Favorites' : 'Add to Favorites'}
          onClick={(e) => {
            e.stopPropagation()
            onToggleFavorite()
          }}
        >
          <Heart size={14} fill={photo.isFavorite ? 'currentColor' : 'none'} aria-hidden="true" />
        </button>
      )}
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
          detailsTestId={`${testIdPrefix}-photo-details-btn-${photo.id}`}
          menuTestId={`${testIdPrefix}-photo-menu-btn-${photo.id}`}
          findSimilarTestId={`${testIdPrefix}-photo-find-similar-${photo.id}`}
        />
      </div>
    </li>
  )
}

export interface LibraryDocumentCardProps {
  readonly item: LibraryDocumentCardItem
  readonly query?: string
  readonly viewMode: LibraryCardViewMode
  readonly isSelected: boolean
  readonly disabled: boolean
  readonly testIdPrefix?: string
  readonly onOpenDocument: () => void
  readonly onOpenDetails: (triggerEl: HTMLButtonElement) => void
}

export function LibraryDocumentCard({
  item,
  query = '',
  viewMode,
  isSelected,
  disabled,
  testIdPrefix = 'unified',
  onOpenDocument,
  onOpenDetails
}: LibraryDocumentCardProps): ReactElement {
  const fileType = getDocumentFileType(item.extension)
  const sizeLabel = item.byteSize !== undefined ? formatFileSize(item.byteSize) : null
  const metaLine = [fileType, sizeLabel].filter(Boolean).join(' · ')
  const isSheet = ['CSV', 'TSV', 'XLS', 'XLSX', 'ODS'].includes(fileType)
  const isImage = ['PNG', 'JPG', 'JPEG', 'TIFF', 'TIF', 'WEBP', 'BMP'].includes(fileType)
  const DocIcon = isSheet ? FileSpreadsheet : isImage ? ImageIcon : FileText

  if (viewMode === 'list') {
    return (
      <li
        className={`unified-list-item${isSelected ? ' selected' : ''}`}
        data-testid={`${testIdPrefix}-doc-result-${item.fileLocationId}`}
      >
        <button
          type="button"
          className="unified-list-open-btn"
          data-testid={`${testIdPrefix}-doc-open-${item.fileLocationId}`}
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
          data-testid={`${testIdPrefix}-doc-details-btn-${item.fileLocationId}`}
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
      data-testid={`${testIdPrefix}-doc-result-${item.fileLocationId}`}
    >
      <button
        type="button"
        className="documents-row-btn unified-doc-open-btn"
        data-testid={`${testIdPrefix}-doc-open-${item.fileLocationId}`}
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
          data-testid={`${testIdPrefix}-doc-details-btn-${item.fileLocationId}`}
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
