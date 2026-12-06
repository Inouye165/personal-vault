import { useEffect, useRef, useState } from 'react'
import { FileSpreadsheet, FileText, Image } from 'lucide-react'
import { supportsDocumentTile } from '../../../shared/types/document-tile-formats'
import type { DocumentSummaryItem } from '../../../shared/validation/document-schemas'

let nextTileRequestId = 0

export function getDocumentFileType(extension: string): string {
  const suffix = extension.replace(/^\./, '').toUpperCase()
  return suffix || 'Document'
}

interface TilePreviewState {
  readonly key: string
  readonly image: string | null
  readonly excerpt: string
}

type ThumbnailDocument = Pick<DocumentSummaryItem, 'fileLocationId' | 'extension'> &
  Partial<
    Pick<
      DocumentSummaryItem,
      | 'discoveryObservationId'
      | 'activeHash'
      | 'filesystemMtimeMs'
      | 'byteSize'
      | 'extractionStatus'
    >
  >

export function DocumentThumbnail({
  document,
  fallbackExcerpt = ''
}: {
  readonly document: ThumbnailDocument
  readonly fallbackExcerpt?: string
}) {
  const ref = useRef<HTMLSpanElement>(null)
  const {
    fileLocationId,
    extractionStatus,
    extension,
    discoveryObservationId,
    byteSize,
    filesystemMtimeMs,
    activeHash
  } = document
  const fileType = getDocumentFileType(extension)
  const revisionKey = `${fileLocationId}:${discoveryObservationId}:${byteSize}:${filesystemMtimeMs}:${activeHash}:${extractionStatus}:${fileType}`
  const [preview, setPreview] = useState<TilePreviewState | null>(null)
  const image = preview?.key === revisionKey ? preview.image : null
  const excerpt = (preview?.key === revisionKey ? preview.excerpt : '') || fallbackExcerpt
  const isSheet = ['CSV', 'TSV', 'XLS', 'XLSX', 'ODS'].includes(fileType)
  const isImage = ['PNG', 'JPG', 'JPEG', 'TIFF', 'TIF', 'WEBP', 'BMP'].includes(fileType)
  const Icon = isSheet ? FileSpreadsheet : isImage ? Image : FileText

  useEffect(() => {
    const element = ref.current
    if (!element || typeof IntersectionObserver !== 'function') return
    const api = window.api
    const canReadExtractedText =
      typeof api?.getDocumentPreview === 'function' &&
      (extractionStatus === 'extracted' || extractionStatus === 'truncated')
    const canReadSourceTile =
      typeof api?.getDocumentTile === 'function' && supportsDocumentTile(extension.toLowerCase())
    if (!canReadSourceTile && !canReadExtractedText) return

    let active = true
    let inFlightRequestId: string | null = null

    const load = async () => {
      if (canReadSourceTile) {
        const requestId = `doc-tile-${++nextTileRequestId}`
        inFlightRequestId = requestId
        const tile = await api
          .getDocumentTile({ fileLocationId, requestId })
          .catch(() => null)
          .finally(() => {
            if (inFlightRequestId === requestId) {
              inFlightRequestId = null
            }
          })
        if (!active) return
        if (tile?.image || tile?.text) {
          setPreview({
            key: revisionKey,
            image: tile.image,
            excerpt: tile.text ?? ''
          })
          return
        }
      }
      if (canReadExtractedText) {
        const { preview: stored } = await api.getDocumentPreview({ fileLocationId })
        if (active && stored?.fileLocationId === fileLocationId) {
          setPreview({
            key: revisionKey,
            image: null,
            excerpt: stored.extractedText?.slice(0, 220).trim() ?? ''
          })
        }
      }
    }

    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return
        observer.disconnect()
        void load().catch(() => {}) // The file-type icon remains available.
      },
      { rootMargin: '100px' }
    )
    observer.observe(element)
    return () => {
      active = false
      observer.disconnect()
      if (inFlightRequestId && typeof api?.cancelDocumentTile === 'function') {
        const requestIdToCancel = inFlightRequestId
        inFlightRequestId = null
        void api.cancelDocumentTile({ requestId: requestIdToCancel }).catch(() => {})
      }
    }
  }, [extractionStatus, extension, fileLocationId, revisionKey])

  return (
    <span
      className="document-thumbnail"
      data-file-kind={fileType === 'PDF' ? 'pdf' : isSheet ? 'sheet' : undefined}
      ref={ref}
      aria-hidden="true"
    >
      {image ? (
        <img
          className="document-thumbnail-image"
          src={image}
          alt=""
          onError={() => setPreview({ key: revisionKey, image: null, excerpt: '' })}
        />
      ) : (
        <span className={`document-thumbnail-page${excerpt ? ' has-excerpt' : ' is-placeholder'}`}>
          {excerpt ? (
            <span className="document-thumbnail-excerpt">{excerpt}</span>
          ) : (
            <Icon size={29} />
          )}
          <span className="document-thumbnail-type">{fileType}</span>
        </span>
      )}
    </span>
  )
}
