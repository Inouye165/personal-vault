import React, { useCallback, useEffect, useRef, useState } from 'react'
import type {
  VideoSearchMatchDto,
  VideoVisualCoverageDto
} from '../../../shared/validation/video-doc-visual-schemas'

export interface VideoSearchSectionProps {
  readonly query: string
  readonly onPlayVideoAt?: (fileLocationId: number, timestampMs: number | null) => void
}

export function VideoSearchSection({
  query,
  onPlayVideoAt
}: VideoSearchSectionProps): React.JSX.Element | null {
  const [coverage, setCoverage] = useState<VideoVisualCoverageDto | null>(null)
  const [matches, setMatches] = useState<VideoSearchMatchDto[]>([])
  const [modelReady, setModelReady] = useState(true)
  const [indexing, setIndexing] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const requestSeqRef = useRef(0)
  const cancelRef = useRef(false)

  const hasApi =
    typeof (window.api as { getVideoVisualCoverage?: unknown } | undefined)
      ?.getVideoVisualCoverage === 'function' &&
    typeof (window.api as { searchVideos?: unknown } | undefined)?.searchVideos === 'function'

  useEffect(() => {
    return () => {
      cancelRef.current = true
    }
  }, [])

  useEffect(() => {
    if (!hasApi) return
    let cancelled = false
    void window.api
      .getVideoVisualCoverage()
      .then((cov) => {
        if (!cancelled) setCoverage(cov)
      })
      .catch(() => {
        if (!cancelled) setError('Could not load video search status.')
      })
    return () => {
      cancelled = true
    }
  }, [hasApi])

  const trimmedQuery = query.trim()

  useEffect(() => {
    if (!hasApi || !trimmedQuery) return
    const seq = ++requestSeqRef.current
    const timer = setTimeout(() => {
      setLoading(true)
      setError(null)
      void window.api
        .searchVideos(trimmedQuery, { limit: 12 })
        .then((res) => {
          if (requestSeqRef.current !== seq) return
          setModelReady(res.modelReady)
          setMatches(res.matches)
        })
        .catch(() => {
          if (requestSeqRef.current !== seq) return
          setMatches([])
          setError('Could not search videos right now.')
        })
        .finally(() => {
          if (requestSeqRef.current === seq) setLoading(false)
        })
    }, 150)
    return () => {
      clearTimeout(timer)
    }
  }, [hasApi, trimmedQuery])

  const handleScanAll = useCallback(async () => {
    if (!window.api?.indexVideoPending) return
    cancelRef.current = false
    setIndexing(true)
    setError(null)
    try {
      while (!cancelRef.current) {
        const res = await window.api.indexVideoPending({ limit: 5, maxFramesPerVideo: 6 })
        setCoverage(res.coverage)
        setModelReady(res.modelReady)
        if (!res.toolsAvailable || !res.modelReady || res.processedVideos === 0) break
        if (res.coverage.pendingVideos === 0) break
      }
    } catch {
      setError('Video scanning paused unexpectedly. You can retry safely.')
    } finally {
      setIndexing(false)
    }
  }, [])

  if (!hasApi) return null
  if (!trimmedQuery && (!coverage || coverage.pendingVideos === 0) && !error) return null
  if (coverage && coverage.totalVideos === 0 && !error) return null

  const visibleMatches = trimmedQuery ? matches : []

  return (
    <section
      aria-label="Matching video scenes"
      data-testid="video-search-section"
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
        <strong style={{ fontSize: 13 }}>Videos</strong>
        {indexing ? (
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => {
              cancelRef.current = true
            }}
            data-testid="video-search-stop-btn"
          >
            Stop
          </button>
        ) : (
          coverage &&
          coverage.pendingVideos > 0 &&
          modelReady && (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => void handleScanAll()}
              data-testid="video-search-index-btn"
            >
              {`Scan videos (${coverage.pendingVideos} remaining)`}
            </button>
          )
        )}
      </div>

      {error && (
        <p
          role="alert"
          style={{ margin: '6px 0 0', fontSize: 13, color: 'var(--color-danger, #f87171)' }}
        >
          {error}
        </p>
      )}

      {loading && Boolean(trimmedQuery) && (
        <p style={{ margin: '6px 0 0', fontSize: 13 }}>Searching video scenes…</p>
      )}

      {!(loading && Boolean(trimmedQuery)) && visibleMatches.length > 0 && (
        <ul
          style={{ listStyle: 'none', margin: '8px 0 0', padding: 0, display: 'grid', gap: 6 }}
          data-testid="video-search-matches-list"
        >
          {visibleMatches.map((m) => (
            <li key={m.fileLocationId}>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                style={{ width: '100%', justifyContent: 'space-between', textAlign: 'left' }}
                onClick={() => onPlayVideoAt?.(m.fileLocationId, m.bestTimestampMs)}
                data-testid={`video-search-match-${m.fileLocationId}`}
              >
                <span>{m.originalFilename}</span>
                <span style={{ opacity: 0.78 }}>{m.matchReason}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
