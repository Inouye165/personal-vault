import React, { useCallback, useEffect, useRef, useState } from 'react'
import type {
  DocVisualCoverageDto,
  DocVisualSearchMatchDto
} from '../../../shared/validation/video-doc-visual-schemas'

const BATCH_SIZE = 10

export interface DocVisualSearchStatus {
  readonly count: number
  readonly searching: boolean
  readonly error: string | null
}

export interface DocVisualSearchSectionProps {
  readonly query: string
  readonly onSelectDocument?: (fileLocationId: number) => void
  readonly onStatusChange?: (status: DocVisualSearchStatus) => void
  readonly hideWhenIdleNoMatches?: boolean
}

export function DocVisualSearchSection({
  query,
  onSelectDocument,
  onStatusChange,
  hideWhenIdleNoMatches = false
}: DocVisualSearchSectionProps): React.JSX.Element | null {
  const [coverage, setCoverage] = useState<DocVisualCoverageDto | null>(null)
  const [matches, setMatches] = useState<DocVisualSearchMatchDto[]>([])
  const [modelReady, setModelReady] = useState(true)
  const [indexing, setIndexing] = useState(false)
  const [indexStatus, setIndexStatus] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)

  const requestSeqRef = useRef(0)
  const cancelIndexRef = useRef(false)
  const trimmedQuery = query.trim()
  const latestQueryRef = useRef(trimmedQuery)
  const onStatusRef = useRef(onStatusChange)

  useEffect(() => {
    onStatusRef.current = onStatusChange
  }, [onStatusChange])

  useEffect(() => {
    latestQueryRef.current = trimmedQuery
  }, [trimmedQuery])

  useEffect(() => {
    return () => {
      cancelIndexRef.current = true
    }
  }, [])

  const hasApi =
    typeof (window.api as { getDocVisualCoverage?: unknown } | undefined)?.getDocVisualCoverage ===
      'function' &&
    typeof (window.api as { searchDocumentsVisual?: unknown } | undefined)
      ?.searchDocumentsVisual === 'function'

  useEffect(() => {
    if (!hasApi) return
    let cancelled = false
    void window.api
      .getDocVisualCoverage()
      .then((cov) => {
        if (!cancelled) setCoverage(cov)
      })
      .catch(() => {
        if (!cancelled) {
          setError('Could not load document picture search status. Please try again.')
        }
      })
    return () => {
      cancelled = true
    }
  }, [hasApi])

  useEffect(() => {
    if (!hasApi || !trimmedQuery) {
      onStatusRef.current?.({ count: 0, searching: false, error: null })
      return
    }
    const seq = ++requestSeqRef.current
    onStatusRef.current?.({ count: 0, searching: true, error: null })
    const timer = setTimeout(() => {
      setLoading(true)
      setError(null)
      void window.api
        .searchDocumentsVisual(trimmedQuery, { limit: 20 })
        .then((res) => {
          if (requestSeqRef.current !== seq) return
          setModelReady(res.modelReady)
          setCoverage(res.coverage)
          setMatches(res.matches)
          onStatusRef.current?.({ count: res.matches.length, searching: false, error: null })
        })
        .catch(() => {
          if (requestSeqRef.current !== seq) return
          setMatches([])
          const msg = 'Could not search pictures inside documents right now. Please try again.'
          setError(msg)
          onStatusRef.current?.({ count: 0, searching: false, error: msg })
        })
        .finally(() => {
          if (requestSeqRef.current === seq) setLoading(false)
        })
    }, 150)
    return () => {
      clearTimeout(timer)
    }
  }, [hasApi, trimmedQuery])

  const visibleMatches = trimmedQuery ? matches : []

  const handleIndexAllPending = useCallback(async () => {
    if (!window.api?.indexDocVisualPending) return
    cancelIndexRef.current = false
    setIndexing(true)
    setError(null)
    let totalProcessed = 0
    try {
      while (!cancelIndexRef.current) {
        const res = await window.api.indexDocVisualPending(BATCH_SIZE)
        setModelReady(res.modelReady)
        setCoverage(res.coverage)
        totalProcessed += res.processedDocuments
        if (!res.modelReady) {
          setIndexStatus(null)
          break
        }
        setIndexStatus(
          res.coverage.pendingDocuments > 0
            ? `Scanned ${totalProcessed} document${totalProcessed === 1 ? '' : 's'} · ${res.coverage.pendingDocuments} remaining…`
            : `All ${res.coverage.indexedDocuments} document${res.coverage.indexedDocuments === 1 ? '' : 's'} scanned.`
        )
        const stoppedWithoutProgress = res.processedDocuments === 0 || res.indexedDocuments === 0
        if (stoppedWithoutProgress || res.coverage.pendingDocuments === 0) {
          if (stoppedWithoutProgress && res.coverage.pendingDocuments > 0) {
            setIndexStatus(
              `Paused after checking ${totalProcessed} document${totalProcessed === 1 ? '' : 's'}. ${res.coverage.pendingDocuments} remaining could not be scanned automatically (for example, text-only or unreadable files).`
            )
          }
          break
        }
      }
      if (cancelIndexRef.current) {
        setIndexStatus('Picture scanning stopped. Already scanned documents were saved.')
      }
      if (trimmedQuery && !cancelIndexRef.current && latestQueryRef.current === trimmedQuery) {
        const seq = ++requestSeqRef.current
        const searchRes = await window.api.searchDocumentsVisual(trimmedQuery, { limit: 20 })
        if (requestSeqRef.current === seq && latestQueryRef.current === trimmedQuery) {
          setMatches(searchRes.matches)
        }
      }
    } catch {
      setError('Picture scanning encountered a problem and paused. You can retry safely.')
    } finally {
      setIndexing(false)
    }
  }, [trimmedQuery])

  const handleStopIndexing = useCallback(() => {
    cancelIndexRef.current = true
  }, [])

  if (!hasApi) return null
  if (!trimmedQuery && (!coverage || coverage.pendingDocuments === 0) && !indexStatus && !error) {
    return null
  }
  if (
    hideWhenIdleNoMatches &&
    !indexing &&
    !loading &&
    !indexStatus &&
    !error &&
    visibleMatches.length === 0 &&
    (!coverage || coverage.pendingDocuments === 0 || !modelReady)
  ) {
    return null
  }

  return (
    <section
      aria-label="Matches inside document pictures"
      data-testid="doc-visual-search-section"
      style={{
        margin: '8px 0 12px',
        padding: 12,
        borderRadius: 8,
        border: '1px solid var(--border-subtle, rgba(255,255,255,0.12))',
        background: 'var(--surface-elevated, rgba(255,255,255,0.03))'
      }}
    >
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          gap: 8,
          flexWrap: 'wrap'
        }}
      >
        <strong style={{ fontSize: 13 }}>Pictures inside documents</strong>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          {indexing ? (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={handleStopIndexing}
              data-testid="doc-visual-stop-btn"
            >
              Stop
            </button>
          ) : (
            coverage &&
            coverage.pendingDocuments > 0 &&
            modelReady && (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => void handleIndexAllPending()}
                data-testid="doc-visual-index-btn"
              >
                {`Scan all pictures (${coverage.pendingDocuments} remaining)`}
              </button>
            )
          )}
        </div>
      </div>

      {indexStatus && (
        <p
          role="status"
          style={{ margin: '6px 0 0', fontSize: 13, opacity: 0.85 }}
          data-testid="doc-visual-index-status"
        >
          {indexStatus}
        </p>
      )}

      {error && (
        <p
          role="alert"
          style={{ margin: '6px 0 0', fontSize: 13, color: 'var(--color-danger, #f87171)' }}
          data-testid="doc-visual-error"
        >
          {error}
        </p>
      )}

      {!modelReady && (
        <p style={{ margin: '6px 0 0', fontSize: 13, opacity: 0.8 }}>
          Picture search inside documents turns on automatically once photo search is enabled.
        </p>
      )}

      {loading && Boolean(trimmedQuery) && (
        <p style={{ margin: '6px 0 0', fontSize: 13 }}>Searching document pictures…</p>
      )}

      {!(loading && Boolean(trimmedQuery)) &&
        modelReady &&
        trimmedQuery &&
        visibleMatches.length > 0 && (
          <ul
            style={{ listStyle: 'none', margin: '8px 0 0', padding: 0, display: 'grid', gap: 6 }}
            data-testid="doc-visual-matches-list"
          >
            {visibleMatches.map((m) => (
              <li key={m.fileLocationId}>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  style={{ width: '100%', justifyContent: 'space-between', textAlign: 'left' }}
                  onClick={() => onSelectDocument?.(m.fileLocationId)}
                  data-testid={`doc-visual-match-${m.fileLocationId}`}
                >
                  <span>{m.originalFilename}</span>
                  <span style={{ opacity: 0.78 }}>{m.provenanceLabel}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
    </section>
  )
}
