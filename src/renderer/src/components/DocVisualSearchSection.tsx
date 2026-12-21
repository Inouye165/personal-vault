import React, { useCallback, useEffect, useState } from 'react'
import type {
  DocVisualCoverageDto,
  DocVisualSearchMatchDto
} from '../../../shared/validation/video-doc-visual-schemas'

export interface DocVisualSearchSectionProps {
  readonly query: string
  readonly onSelectDocument?: (fileLocationId: number) => void
}

export function DocVisualSearchSection({
  query,
  onSelectDocument
}: DocVisualSearchSectionProps): React.JSX.Element | null {
  const [coverage, setCoverage] = useState<DocVisualCoverageDto | null>(null)
  const [matches, setMatches] = useState<DocVisualSearchMatchDto[]>([])
  const [modelReady, setModelReady] = useState(true)
  const [indexing, setIndexing] = useState(false)
  const [loading, setLoading] = useState(false)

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
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [hasApi])

  const trimmedQuery = query.trim()

  useEffect(() => {
    if (!hasApi || !trimmedQuery) return
    let cancelled = false
    const timer = setTimeout(() => {
      setLoading(true)
      void window.api
        .searchDocumentsVisual(trimmedQuery, { limit: 12 })
        .then((res) => {
          if (cancelled) return
          setModelReady(res.modelReady)
          setCoverage(res.coverage)
          setMatches(res.matches)
        })
        .catch(() => {
          if (!cancelled) setMatches([])
        })
        .finally(() => {
          if (!cancelled) setLoading(false)
        })
    }, 150)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [hasApi, trimmedQuery])

  const visibleMatches = trimmedQuery ? matches : []

  const handleIndexNow = useCallback(async () => {
    if (!window.api?.indexDocVisualPending) return
    const queryAtStart = trimmedQuery
    setIndexing(true)
    try {
      const res = await window.api.indexDocVisualPending(25)
      setModelReady(res.modelReady)
      setCoverage(res.coverage)
      if (queryAtStart && res.modelReady) {
        const searchRes = await window.api.searchDocumentsVisual(queryAtStart, { limit: 12 })
        setMatches(searchRes.matches)
      }
    } catch {
      // Keep existing UI state responsive if indexing fails
    } finally {
      setIndexing(false)
    }
  }, [trimmedQuery])

  if (!hasApi) return null
  if (!query.trim() && (!coverage || coverage.pendingDocuments === 0)) return null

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
        {coverage && coverage.pendingDocuments > 0 && modelReady && (
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={indexing}
            onClick={() => void handleIndexNow()}
            data-testid="doc-visual-index-btn"
          >
            {indexing
              ? 'Scanning pictures…'
              : `Scan pictures (${coverage.pendingDocuments} remaining)`}
          </button>
        )}
      </div>

      {!modelReady && (
        <p style={{ margin: '6px 0 0', fontSize: 13, opacity: 0.8 }}>
          Picture search inside documents turns on automatically once photo search is enabled.
        </p>
      )}

      {loading && <p style={{ margin: '6px 0 0', fontSize: 13 }}>Searching document pictures…</p>}

      {!loading && modelReady && trimmedQuery && visibleMatches.length > 0 && (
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
