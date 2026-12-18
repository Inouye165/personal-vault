import { useState, type ReactElement } from 'react'
import { ArrowRight, FileText } from 'lucide-react'
import type { DocumentSummaryItem } from '../../../../shared/validation/document-schemas'
import { DocumentThumbnail, getDocumentFileType } from '../DocumentThumbnail'

export interface HomeRecentDocumentsSectionProps {
  readonly documents: readonly DocumentSummaryItem[]
  readonly totalDocumentCount: number
  readonly showSection: boolean
  readonly showPreviews: boolean
  readonly onSeeAllDocuments: () => void
}

function formatDocDate(doc: DocumentSummaryItem): string | null {
  const ts = doc.filesystemMtimeMs ?? doc.firstDiscoveredAtMs
  if (!ts || !Number.isFinite(ts)) return null
  return new Date(ts).toLocaleDateString()
}

export function HomeRecentDocumentsSection({
  documents,
  totalDocumentCount,
  showSection,
  showPreviews,
  onSeeAllDocuments
}: HomeRecentDocumentsSectionProps): ReactElement | null {
  const [openError, setOpenError] = useState<string | null>(null)

  if (!showSection || totalDocumentCount === 0 || documents.length === 0) {
    return null
  }

  const handleOpenDoc = async (doc: DocumentSummaryItem) => {
    setOpenError(null)
    try {
      const res = await window.api.openDocument({ fileLocationId: doc.fileLocationId })
      if (res?.error) {
        setOpenError(res.error)
      }
    } catch {
      setOpenError(`Personal Vault could not open ${doc.fileName}.`)
    }
  }

  return (
    <section
      className="home-section home-section--compact"
      aria-labelledby="home-recent-docs-heading"
      data-testid="home-recent-documents-section"
    >
      <div className="home-section-header">
        <div className="home-section-title-group">
          <h2
            className="home-section-heading home-section-heading--sm"
            id="home-recent-docs-heading"
          >
            Recent Documents
          </h2>
          <span className="home-section-meta">{totalDocumentCount} total</span>
        </div>
        <button
          type="button"
          className="home-text-link-btn"
          data-testid="home-see-all-documents-btn"
          onClick={onSeeAllDocuments}
        >
          <span>See all documents</span>
          <ArrowRight size={14} aria-hidden="true" />
        </button>
      </div>

      {openError && (
        <div className="notice notice-error" role="alert">
          <span>{openError}</span>
        </div>
      )}

      <div className="home-documents-grid">
        {documents.map((doc) => {
          const typeLabel = getDocumentFileType(doc.extension)
          const dateStr = formatDocDate(doc)
          return (
            <button
              key={doc.fileLocationId}
              type="button"
              className="home-doc-card"
              data-testid={`home-doc-card-${doc.fileLocationId}`}
              onClick={() => void handleOpenDoc(doc)}
            >
              <div className="home-doc-thumb">
                {showPreviews ? (
                  <DocumentThumbnail document={doc} />
                ) : (
                  <div className="home-doc-icon-fallback" aria-hidden="true">
                    <FileText size={20} />
                  </div>
                )}
              </div>
              <div className="home-doc-meta">
                <strong className="home-doc-name">{doc.fileName}</strong>
                <span className="home-doc-detail">
                  <span className="home-doc-type-badge">{typeLabel}</span>
                  {dateStr && <span>{dateStr}</span>}
                </span>
              </div>
            </button>
          )
        })}
      </div>
    </section>
  )
}
