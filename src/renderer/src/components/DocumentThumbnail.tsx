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
  const { fileLocationId, extractionStatus, extension } = document
  const fileType = getDocumentFileType(extension)
  const isSheet = fileType === 'CSV' || fileType === 'TSV'
  const isImage = ['PNG', 'JPG', 'JPEG', 'TIFF', 'TIF', 'WEBP', 'BMP'].includes(fileType)
  const Icon = isSheet ? FileSpreadsheet : isImage ? Image : FileText

  useEffect(() => {
    const element = ref.current
    if (
      !element ||
      typeof IntersectionObserver !== 'function' ||
      typeof window.api?.getDocumentPreview !== 'function' ||
      (extractionStatus !== 'extracted' && extractionStatus !== 'truncated')
    ) {
      return
    }

    let active = true
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return
        observer.disconnect()
        void window.api
          .getDocumentPreview({ fileLocationId })
          .then(({ preview }) => {
            if (active && preview?.fileLocationId === fileLocationId) {
              setExcerpt(preview.extractedText?.slice(0, 220).trim() ?? '')
            }
          })
          .catch(() => {}) // The file-type tile remains available if a preview cannot be loaded.
      },
      { rootMargin: '100px' }
    )
    observer.observe(element)
    return () => {
      active = false
      observer.disconnect()
    }
  }, [extractionStatus, fileLocationId])

  return (
    <span
      className="document-thumbnail"
      data-file-kind={fileType === 'PDF' ? 'pdf' : isSheet ? 'sheet' : undefined}
      ref={ref}
      aria-hidden="true"
    >
      <span className={`document-thumbnail-page${excerpt ? ' has-excerpt' : ''}`}>
        {excerpt ? (
          <span className="document-thumbnail-excerpt">{excerpt}</span>
        ) : (
          <Icon size={29} />
        )}
        <span className="document-thumbnail-type">{fileType}</span>
      </span>
    </span>
  )
}
