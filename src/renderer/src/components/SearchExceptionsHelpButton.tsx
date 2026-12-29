import { useCallback, useEffect, useId, useRef, useState, type ReactElement } from 'react'
import { AlertTriangle, HelpCircle, RefreshCw, X } from 'lucide-react'
import type { DocumentSearchExceptionItemDto } from '../../../shared/validation/document-schemas'
import type { SemanticIndexJobItem } from '../../../shared/validation/ipc-schemas'
import { mapSearchErrorToUserMessage } from '../utils/processing-errors'

export interface SearchExceptionsHelpProps {
  readonly includeDocuments: boolean
  readonly includePhotos: boolean
  readonly docFallbackDetail?: string | null
  readonly photoFallbackDetail?: string | null
  readonly canRetryDocuments?: boolean
  readonly canRetryPhotos?: boolean
  readonly onRetryDocuments?: () => void
  readonly onRetryPhotos?: () => void
  readonly testIdPrefix?: string
}

interface LoadedExceptionsState {
  readonly loading: boolean
  readonly docItems: readonly DocumentSearchExceptionItemDto[]
  readonly docTotalCount: number
  readonly docTruncated: boolean
  readonly photoItems: readonly SemanticIndexJobItem[]
  readonly loadError: string | null
}

export function SearchExceptionsHelp({
  includeDocuments,
  includePhotos,
  docFallbackDetail = null,
  photoFallbackDetail = null,
  canRetryDocuments = false,
  canRetryPhotos = false,
  onRetryDocuments,
  onRetryPhotos,
  testIdPrefix = 'search-exceptions'
}: SearchExceptionsHelpProps): ReactElement {
  const [isOpen, setIsOpen] = useState(false)
  const [loaded, setLoaded] = useState<LoadedExceptionsState>({
    loading: false,
    docItems: [],
    docTotalCount: 0,
    docTruncated: false,
    photoItems: [],
    loadError: null
  })
  const triggerRef = useRef<HTMLButtonElement>(null)
  const loadSeqRef = useRef(0)
  const panelId = useId()
  const headingId = useId()

  const loadDetails = useCallback(
    async (append = false, docOffset = 0) => {
      const seq = ++loadSeqRef.current
      const api = window.api
      setLoaded((prev) => ({ ...prev, loading: !append, loadError: null }))
      try {
        const [docRes, photoFailedRes, photoUnsupportedRes] = await Promise.all([
          includeDocuments && typeof api?.getDocumentSearchExceptions === 'function'
            ? api.getDocumentSearchExceptions({ limit: 100, offset: docOffset })
            : Promise.resolve(null),
          !append && includePhotos && typeof api?.getSemanticIndexJobItems === 'function'
            ? api.getSemanticIndexJobItems({ status: 'failed', page: 1, pageSize: 100 })
            : Promise.resolve(null),
          !append && includePhotos && typeof api?.getSemanticIndexJobItems === 'function'
            ? api.getSemanticIndexJobItems({ status: 'unsupported', page: 1, pageSize: 100 })
            : Promise.resolve(null)
        ])
        if (seq !== loadSeqRef.current) return
        setLoaded((prev) => {
          const nextDocItems = append
            ? [
                ...prev.docItems,
                ...(docRes?.items ?? []).filter(
                  (item) => !prev.docItems.some((e) => e.fileLocationId === item.fileLocationId)
                )
              ]
            : (docRes?.items ?? [])
          let nextPhotoItems = prev.photoItems
          if (!append) {
            const photoById = new Map<number, SemanticIndexJobItem>()
            for (const item of photoFailedRes?.items ?? []) {
              photoById.set(item.fileLocationId, item)
            }
            for (const item of photoUnsupportedRes?.items ?? []) {
              if (!photoById.has(item.fileLocationId)) {
                photoById.set(item.fileLocationId, item)
              }
            }
            nextPhotoItems = Array.from(photoById.values())
          }
          return {
            loading: false,
            docItems: nextDocItems,
            docTotalCount: docRes?.totalCount ?? prev.docTotalCount,
            docTruncated: docRes?.truncated ?? false,
            photoItems: nextPhotoItems,
            loadError: null
          }
        })
      } catch (err) {
        if (seq !== loadSeqRef.current) return
        setLoaded((prev) => ({
          ...prev,
          loading: false,
          loadError: mapSearchErrorToUserMessage(err, 'skipped files details').userMessage
        }))
      }
    },
    [includeDocuments, includePhotos]
  )

  const handleToggle = () => {
    const next = !isOpen
    setIsOpen(next)
    if (next) {
      void loadDetails()
    }
  }

  const closePanel = useCallback(() => {
    setIsOpen(false)
    queueMicrotask(() => {
      triggerRef.current?.focus()
    })
  }, [])

  useEffect(() => {
    if (!isOpen) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        closePanel()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [closePanel, isOpen])

  const hasRecoverableDocs = canRetryDocuments || loaded.docItems.some((item) => item.recoverable)
  const hasRecoverablePhotos = canRetryPhotos || loaded.photoItems.length > 0

  return (
    <div className="search-exceptions-help-wrap">
      <button
        ref={triggerRef}
        type="button"
        className="search-exceptions-help-btn"
        data-testid={`${testIdPrefix}-help-btn`}
        aria-label="Explain why some files couldn’t be searched"
        aria-expanded={isOpen}
        aria-controls={panelId}
        title="Explain why some files couldn’t be searched"
        onClick={handleToggle}
      >
        <HelpCircle size={14} aria-hidden="true" />
        <span aria-hidden="true">?</span>
      </button>

      {isOpen && (
        <section
          id={panelId}
          className="search-exceptions-panel"
          data-testid={`${testIdPrefix}-help-panel`}
          aria-labelledby={headingId}
          role="region"
        >
          <div className="search-exceptions-panel-header">
            <h3 id={headingId} className="search-exceptions-panel-title">
              Why some files couldn’t be searched
            </h3>
            <button
              type="button"
              className="btn btn-secondary btn-xs"
              data-testid={`${testIdPrefix}-help-close-btn`}
              aria-label="Close explanation"
              onClick={closePanel}
            >
              <X size={13} aria-hidden="true" />
              <span>Close</span>
            </button>
          </div>

          <p className="search-exceptions-panel-note">
            These files were added to your library and can still be found by filename. (Files
            skipped during folder scanning are shown separately under Details.)
          </p>

          {loaded.loading ? (
            <p className="search-exceptions-panel-note" role="status">
              Checking affected files…
            </p>
          ) : (
            <>
              {loaded.docItems.length > 0 && (
                <ul className="search-exceptions-list" data-testid={`${testIdPrefix}-doc-list`}>
                  {loaded.docItems.map((item) => (
                    <li key={item.fileLocationId} className="search-exceptions-item">
                      <div className="search-exceptions-item-head">
                        <strong className="search-exceptions-filename">{item.fileName}</strong>
                        <span className="search-exceptions-tag">
                          {item.reasonCode === 'password_protected'
                            ? 'Password protected'
                            : item.reasonCode === 'unsupported'
                              ? 'Unsupported format'
                              : item.reasonCode === 'no_readable_text'
                                ? 'No readable text'
                                : item.reasonCode === 'unknown'
                                  ? 'Reason unknown'
                                  : 'Needs attention'}
                        </span>
                      </div>
                      <p className="search-exceptions-reason">{item.plainReason}</p>
                      <p className="search-exceptions-guidance">{item.guidance}</p>
                      {item.technicalDetail && (
                        <details className="search-exceptions-details">
                          <summary>Details</summary>
                          <code>{item.technicalDetail}</code>
                        </details>
                      )}
                    </li>
                  ))}
                </ul>
              )}

              {loaded.docTruncated && (
                <div className="search-exceptions-panel-note">
                  <span>
                    Showing {loaded.docItems.length} of {loaded.docTotalCount} affected documents.
                  </span>{' '}
                  <button
                    type="button"
                    className="btn btn-secondary btn-xs"
                    data-testid={`${testIdPrefix}-doc-load-more-btn`}
                    onClick={() => void loadDetails(true, loaded.docItems.length)}
                  >
                    Show more
                  </button>
                </div>
              )}

              {loaded.photoItems.length > 0 && (
                <ul className="search-exceptions-list" data-testid={`${testIdPrefix}-photo-list`}>
                  {loaded.photoItems.map((item) => {
                    const name =
                      item.originalPath.split(/[\\/]/).filter(Boolean).pop() ?? item.originalPath
                    return (
                      <li key={item.fileLocationId} className="search-exceptions-item">
                        <div className="search-exceptions-item-head">
                          <strong className="search-exceptions-filename">{name}</strong>
                          <span className="search-exceptions-tag">
                            {item.status === 'unsupported'
                              ? 'Unsupported photo format'
                              : 'Photo couldn’t be indexed'}
                          </span>
                        </div>
                        <p className="search-exceptions-reason">
                          {item.status === 'unsupported'
                            ? 'This file format isn’t supported for Smart Search yet.'
                            : item.errorMessage
                              ? 'Personal Vault couldn’t finish preparing this photo for Smart Search.'
                              : 'The exact reason this photo couldn’t be prepared isn’t known.'}
                        </p>
                        <p className="search-exceptions-guidance">
                          {item.status === 'unsupported'
                            ? 'You can still find this file by filename or open it in its regular app.'
                            : 'You can try Retry or continue to your library and filter photos by date or filename.'}
                        </p>
                        {item.errorMessage && (
                          <details className="search-exceptions-details">
                            <summary>Details</summary>
                            <code>{item.errorMessage}</code>
                          </details>
                        )}
                      </li>
                    )
                  })}
                </ul>
              )}

              {loaded.docItems.length === 0 && loaded.photoItems.length === 0 && (
                <div className="search-exceptions-item">
                  <div className="search-exceptions-item-head">
                    <AlertTriangle size={14} aria-hidden="true" />
                    <span>
                      {loaded.loadError
                        ? 'Couldn’t load the list of affected files.'
                        : 'No specific file details were reported for this setup run.'}
                    </span>
                  </div>
                  <p className="search-exceptions-guidance">
                    {hasRecoverableDocs || hasRecoverablePhotos
                      ? 'You can try again below, or continue to your library and search by filename.'
                      : 'You can continue to your library and find files by filename.'}
                  </p>
                  {(loaded.loadError || docFallbackDetail || photoFallbackDetail) && (
                    <details className="search-exceptions-details">
                      <summary>Details</summary>
                      <code>
                        {[loaded.loadError, docFallbackDetail, photoFallbackDetail]
                          .filter(Boolean)
                          .join(' · ')}
                      </code>
                    </details>
                  )}
                </div>
              )}

              <div className="search-exceptions-actions">
                {includeDocuments && hasRecoverableDocs && onRetryDocuments && (
                  <button
                    type="button"
                    className="btn btn-secondary btn-xs"
                    data-testid={`${testIdPrefix}-help-retry-docs-btn`}
                    onClick={onRetryDocuments}
                  >
                    <RefreshCw size={12} aria-hidden="true" />
                    <span>Retry document search</span>
                  </button>
                )}
                {includePhotos && hasRecoverablePhotos && onRetryPhotos && (
                  <button
                    type="button"
                    className="btn btn-secondary btn-xs"
                    data-testid={`${testIdPrefix}-help-retry-photos-btn`}
                    onClick={onRetryPhotos}
                  >
                    <RefreshCw size={12} aria-hidden="true" />
                    <span>Retry photo search</span>
                  </button>
                )}
              </div>
            </>
          )}
        </section>
      )}
    </div>
  )
}
