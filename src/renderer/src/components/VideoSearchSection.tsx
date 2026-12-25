import React, { useCallback, useEffect, useRef, useState } from 'react'
import type {
  VideoSearchMatchDto,
  VideoVisualCoverageDto
} from '../../../shared/validation/video-doc-visual-schemas'

export interface VideoSearchStatus {
  readonly count: number
  readonly searching: boolean
  readonly error: string | null
}

export interface VideoSearchSectionProps {
  readonly query: string
  readonly onPlayVideoAt: (match: VideoSearchMatchDto) => void
  readonly onStatusChange?: (status: VideoSearchStatus) => void
}

export function VideoSearchSection({
  query,
  onPlayVideoAt,
  onStatusChange
}: VideoSearchSectionProps): React.JSX.Element | null {
  const [coverage, setCoverage] = useState<VideoVisualCoverageDto | null>(null)
  const [matchesState, setMatchesState] = useState<{
    readonly query: string
    readonly items: VideoSearchMatchDto[]
  }>({ query: '', items: [] })
  const [modelReady, setModelReady] = useState(true)
  const [indexing, setIndexing] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [libraryRefreshTick, setLibraryRefreshTick] = useState(0)
  const requestSeqRef = useRef(0)
  const latestQueryRef = useRef('')
  const cancelRef = useRef(false)
  const indexingRef = useRef(false)
  const onStatusRef = useRef(onStatusChange)

  useEffect(() => {
    onStatusRef.current = onStatusChange
  }, [onStatusChange])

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
    const subscribe = (
      window.api as { onMediaLibraryUpdated?: (cb: () => void) => () => void } | undefined
    )?.onMediaLibraryUpdated
    if (typeof subscribe !== 'function') return
    return subscribe(() => {
      if (!indexingRef.current) {
        setLibraryRefreshTick((t) => t + 1)
      }
    })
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
  }, [hasApi, libraryRefreshTick])

  const trimmedQuery = query.trim()

  useEffect(() => {
    latestQueryRef.current = trimmedQuery
  }, [trimmedQuery])

  useEffect(() => {
    if (!hasApi || !trimmedQuery) {
      requestSeqRef.current += 1
      onStatusRef.current?.({ count: 0, searching: false, error: null })
      return
    }
    const seq = ++requestSeqRef.current
    onStatusRef.current?.({ count: 0, searching: true, error: null })
    const timer = setTimeout(() => {
      setLoading(true)
      setError(null)
      void window.api
        .searchVideos(trimmedQuery, { limit: 12 })
        .then((res) => {
          if (requestSeqRef.current !== seq) return
          setModelReady(res.modelReady)
          setMatchesState({ query: trimmedQuery, items: res.matches })
          onStatusRef.current?.({ count: res.matches.length, searching: false, error: null })
        })
        .catch(() => {
          if (requestSeqRef.current !== seq) return
          setMatchesState({ query: trimmedQuery, items: [] })
          const msg = 'Could not search videos right now.'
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
  }, [hasApi, trimmedQuery, libraryRefreshTick])

  const handleScanAll = useCallback(async () => {
    if (!window.api?.indexVideoPending) return
    cancelRef.current = false
    indexingRef.current = true
    setIndexing(true)
    setError(null)
    try {
      while (!cancelRef.current) {
        const res = await window.api.indexVideoPending({ limit: 5 })
        setCoverage(res.coverage)
        setModelReady(res.modelReady)
        if (!res.toolsAvailable || !res.modelReady || res.processedVideos === 0) break
        const pendingIdentity = res.coverage.pendingIdentityVideos ?? 0
        if (res.coverage.pendingVideos === 0 && pendingIdentity === 0) break
      }
      if (trimmedQuery && !cancelRef.current && latestQueryRef.current === trimmedQuery) {
        const seq = ++requestSeqRef.current
        const searchRes = await window.api.searchVideos(trimmedQuery, { limit: 12 })
        if (requestSeqRef.current === seq && latestQueryRef.current === trimmedQuery) {
          setModelReady(searchRes.modelReady)
          setMatchesState({ query: trimmedQuery, items: searchRes.matches })
          onStatusRef.current?.({
            count: searchRes.matches.length,
            searching: false,
            error: null
          })
        }
      }
    } catch {
      setError('Video scanning paused unexpectedly. You can retry safely.')
    } finally {
      indexingRef.current = false
      setIndexing(false)
    }
  }, [trimmedQuery])

  if (!hasApi) return null
  const visibleMatches =
    trimmedQuery && matchesState.query === trimmedQuery ? matchesState.items : []
  const pendingVisualCount = coverage?.pendingVideos ?? 0
  const pendingIdentityCount = coverage?.pendingIdentityVideos ?? 0
  const failedIdentityCount = coverage?.failedIdentityVideos ?? 0
  const hasPendingWork = pendingVisualCount > 0 || pendingIdentityCount > 0
  if (
    visibleMatches.length === 0 &&
    !loading &&
    !error &&
    !hasPendingWork &&
    failedIdentityCount === 0
  ) {
    return null
  }
  if (coverage && coverage.totalVideos === 0 && visibleMatches.length === 0 && !error) return null

  return (
    <section
      id="unified-videos-section"
      aria-label="Matching video scenes"
      data-testid="unified-videos-section"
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
        <strong style={{ fontSize: 13 }}>
          Videos{visibleMatches.length > 0 ? ` (${visibleMatches.length})` : ''}
        </strong>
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
          (hasPendingWork || failedIdentityCount > 0) &&
          modelReady && (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => void handleScanAll()}
              data-testid="video-search-index-btn"
            >
              {pendingVisualCount > 0
                ? `Scan videos (${pendingVisualCount} remaining)`
                : failedIdentityCount > 0
                  ? `Retry video checks (${failedIdentityCount})`
                  : `Check videos for people & pets (${pendingIdentityCount})`}
            </button>
          )
        )}
      </div>

      {!indexing && failedIdentityCount > 0 && (
        <p
          role="status"
          style={{ margin: '6px 0 0', fontSize: 12, opacity: 0.85 }}
          data-testid="video-search-identity-failed"
        >
          {failedIdentityCount === 1
            ? '1 video could not be checked for people or pets. Try again when ready.'
            : `${failedIdentityCount} videos could not be checked for people or pets. Try again when ready.`}
        </p>
      )}

      {error && (
        <p
          role="alert"
          style={{ margin: '6px 0 0', fontSize: 13, color: 'var(--color-danger, #f87171)' }}
          data-testid="video-search-error"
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
                onClick={() => onPlayVideoAt(m)}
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
