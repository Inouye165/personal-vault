import { useEffect, useState } from 'react'
import type { GetDocumentsPageResponse } from '../../../shared/validation/document-schemas'
import {
  UNIFIED_SEARCH_PAGE_SIZE,
  type UnifiedDocumentQuickFilters
} from '../hooks/useUnifiedSearch'
import { DocumentThumbnail, getDocumentFileType } from './DocumentThumbnail'

interface DocumentNameMatchesProps {
  readonly query: string
  readonly extensionFilter: UnifiedDocumentQuickFilters['extensionFilter']
  readonly clutterFilter: UnifiedDocumentQuickFilters['clutterFilter']
}

export function DocumentNameMatches({
  query,
  extensionFilter,
  clutterFilter
}: DocumentNameMatchesProps) {
  const [offset, setOffset] = useState(0)
  const [attempt, setAttempt] = useState(0)
  const [page, setPage] = useState<GetDocumentsPageResponse | null>(null)
  const [searchFailed, setSearchFailed] = useState(false)
  const [opening, setOpening] = useState(false)
  const [openError, setOpenError] = useState<string | null>(null)

  useEffect(() => {
    let active = true
    const fetchPage = async () => {
      try {
        const result = await window.api.getDocumentsPage({
          offset,
          limit: UNIFIED_SEARCH_PAGE_SIZE,
          filenameQuery: query,
          extensionFilter,
          clutterFilter
        })
        if (active) setPage(result)
      } catch {
        if (active) setSearchFailed(true)
      }
    }
    void fetchPage()
    return () => {
      active = false
    }
  }, [query, offset, extensionFilter, clutterFilter, attempt])

  const changePage = (nextOffset: number) => {
    setPage(null)
    setOpenError(null)
    setOffset(nextOffset)
  }

  const open = async (fileLocationId: number, fileName: string) => {
    setOpening(true)
    setOpenError(null)
    try {
      const result = await window.api.openDocument({ fileLocationId })
      if (result.error) setOpenError(result.error)
    } catch {
      setOpenError(`Personal Vault couldn't open ${fileName}.`)
    } finally {
      setOpening(false)
    }
  }

  if (searchFailed)
    return (
      <div>
        <p role="status">Couldn't search document names.</p>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={() => {
            setSearchFailed(false)
            setAttempt((current) => current + 1)
          }}
        >
          Retry name search
        </button>
      </div>
    )
  if (!page) return <p role="status">Searching document names…</p>
  if (page.totalCount === 0) return <p className="unified-empty-hint">No document names match.</p>

  return (
    <div>
      <h4>
        {page.totalCount} {page.totalCount === 1 ? 'name match' : 'name matches'}
      </h4>
      {openError && <p role="alert">{openError}</p>}
      <ul className="documents-list documents-list--gallery">
        {page.items.map((item) => (
          <li key={item.fileLocationId} className="documents-list-item">
            <button
              type="button"
              className="documents-row-btn"
              aria-label={`Open ${item.fileName}`}
              disabled={opening}
              onClick={() => void open(item.fileLocationId, item.fileName)}
            >
              <DocumentThumbnail document={item} />
              <span className="documents-row-main">
                <span className="documents-row-title" title={item.fileName}>
                  {item.fileName}
                </span>
                <span className="documents-row-caption">{getDocumentFileType(item.extension)}</span>
              </span>
            </button>
          </li>
        ))}
      </ul>
      {(offset > 0 || offset + page.limit < page.totalCount) && (
        <div className="unified-pagination" aria-label="Document name matches pagination">
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={offset === 0}
            onClick={() => changePage(Math.max(0, offset - page.limit))}
          >
            Previous
          </button>
          <span className="unified-pagination-info">
            Page {Math.floor(offset / page.limit) + 1}
          </span>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={offset + page.limit >= page.totalCount}
            onClick={() => changePage(offset + page.limit)}
          >
            Next
          </button>
        </div>
      )}
    </div>
  )
}
