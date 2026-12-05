import { useEffect, useRef, useState } from 'react'
import { FileSpreadsheet, FileText, Image } from 'lucide-react'
import type { DocumentSummaryItem } from '../../../shared/validation/document-schemas'

export function getDocumentFileType(extension: string): string {
  const suffix = extension.replace(/^\./, '').toUpperCase()
  return suffix || 'Document'
}

export function DocumentThumbnail({ document }: { readonly document: DocumentSummaryItem }) {
  const ref = useRef<HTMLSpanElement>(null)
  const [excerpt, setExcerpt] = useState('')
  const [image, setImage] = useState<string | null>(null)
  const { fileLocationId, extractionStatus, extension } = document
  const fileType = getDocumentFileType(extension)
  const isSheet = fileType === 'CSV' || fileType === 'TSV'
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
      typeof api?.getDocumentTile === 'function' &&
      ['PDF', 'TXT', 'MD', 'MARKDOWN', 'CSV', 'TSV'].includes(fileType)
    if (!canReadSourceTile && !canReadExtractedText) return

    const load = async () => {
      if (canReadSourceTile) {
        const tile = await api.getDocumentTile({ fileLocationId }).catch(() => null)
        if (!active) return
        if (tile?.image || tile?.text) {
          setImage(tile.image)
          setExcerpt(tile.text ?? '')
          return
        }
      }
      if (canReadExtractedText) {
        const { preview } = await api.getDocumentPreview({ fileLocationId })
        if (active && preview?.fileLocationId === fileLocationId) {
          setExcerpt(preview.extractedText?.slice(0, 220).trim() ?? '')
        }
      }
    }

    let active = true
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
    }
  }, [extractionStatus, fileLocationId, fileType])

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
          onError={() => setImage(null)}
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
