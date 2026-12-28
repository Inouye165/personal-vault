import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  DocVisualCoverageDto,
  DocVisualSearchMatchDto
} from '../../../shared/validation/video-doc-visual-schemas'

const BATCH_SIZE = 10
const SEARCH_PAGE_SIZE = 20

export interface DocVisualSearchStatus {
  readonly count: number
  readonly totalCount: number | null
  readonly matchedIds: ReadonlySet<number>
  readonly searching: boolean
  readonly error: string | null
  readonly cancelled?: boolean
}

export interface DocVisualSearchSectionProps {
  readonly query: string
  readonly onSelectDocument?: (fileLocationId: number) => void
  readonly onStatusChange?: (status: DocVisualSearchStatus) => void
  readonly hideWhenIdleNoMatches?: boolean
}

function deduplicateDocVisualMatches(
  existing: readonly DocVisualSearchMatchDto[],
  incoming: readonly DocVisualSearchMatchDto[]
): DocVisualSearchMatchDto[] {
  const seen = new Set<number>()
  const merged: DocVisualSearchMatchDto[] = []
  for (const item of existing) {
    if (!seen.has(item.fileLocationId)) {
      seen.add(item.fileLocationId)
      merged.push(item)
    }
  }
  for (const item of incoming) {
    if (!seen.has(item.fileLocationId)) {
      seen.add(item.fileLocationId)
      merged.push(item)
    }
  }
  return merged
}

export function DocVisualSearchSection({
  query,
  onSelectDocument,
  onStatusChange,
  hideWhenIdleNoMatches = false
}: DocVisualSearchSectionProps): React.JSX.Element | null {
  const [coverage, setCoverage] = useState<DocVisualCoverageDto | null>(null)
  const [matchesState, setMatchesState] = useState<{
    readonly query: string
    readonly items: DocVisualSearchMatchDto[]
    readonly totalCount: number | null
    readonly hasMore: boolean
  }>({ query: '', items: [], totalCount: null, hasMore: false })
  const [modelReady, setModelReady] = useState(true)
  const [indexing, setIndexing] = useState(false)
  const [indexStatus, setIndexStatus] = useState<string | null>(null)
  const [errorState, setErrorState] = useState<{
    readonly query: string
    readonly message: string
  } | null>(null)
  const [loadingQuery, setLoadingQuery] = useState<string | null>(null)
  const [loadingMoreQuery, setLoadingMoreQuery] = useState<string | null>(null)
  const [cancelledQuery, setCancelledQuery] = useState<string | null>(null)
  const [retryTick, setRetryTick] = useState(0)

  const requestSeqRef = useRef(0)
  const activeRequestIdRef = useRef<string | null>(null)
  const cancelIndexRef = useRef(false)
  const listRef = useRef<HTMLUListElement | null>(null)
  const showMoreBtnRef = useRef<HTMLButtonElement | null>(null)
  const pendingFocusIndexRef = useRef<number | null>(null)
  const trimmedQuery = query.trim()
  const latestQueryRef = useRef(trimmedQuery)
  const onStatusRef = useRef(onStatusChange)

  useEffect(() => {
    onStatusRef.current = onStatusChange
  }, [onStatusChange])

  useEffect(() => {
    latestQueryRef.current = trimmedQuery
  }, [trimmedQuery])

  const cancelActiveSearch = useCallback(() => {
    const reqId = activeRequestIdRef.current
    if (!reqId) return
    activeRequestIdRef.current = null
    const cancelFn = (
      window.api as { cancelDocVisualOperation?: (jobId: string) => Promise<boolean> } | undefined
    )?.cancelDocVisualOperation
    if (typeof cancelFn === 'function') {
      void cancelFn(reqId).catch(() => {})
    }
  }, [])

  useEffect(() => {
    return () => {
      cancelIndexRef.current = true
      cancelActiveSearch()
    }
  }, [cancelActiveSearch])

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
          setErrorState({
            query: latestQueryRef.current,
            message: 'Could not load document picture search status. Please try again.'
          })
        }
      })
    return () => {
      cancelled = true
    }
  }, [hasApi])

  useEffect(() => {
    if (!hasApi || !trimmedQuery) {
      requestSeqRef.current += 1
      cancelActiveSearch()
      onStatusRef.current?.({
        count: 0,
        totalCount: null,
        matchedIds: new Set<number>(),
        searching: false,
        error: null,
        cancelled: false
      })
      return
    }
    const seq = ++requestSeqRef.current
    const requestId = `doc-visual-search-${seq}`
    cancelActiveSearch()
    onStatusRef.current?.({
      count: 0,
      totalCount: null,
      matchedIds: new Set<number>(),
      searching: true,
      error: null,
      cancelled: false
    })
    const timer = setTimeout(() => {
      if (requestSeqRef.current !== seq) return
      activeRequestIdRef.current = requestId
      setLoadingQuery(trimmedQuery)
      setLoadingMoreQuery(null)
      setCancelledQuery(null)
      setErrorState(null)
      const hasCancelApi =
        typeof (window.api as { cancelDocVisualOperation?: unknown } | undefined)
          ?.cancelDocVisualOperation === 'function'
      const searchOpts = hasCancelApi
        ? { limit: SEARCH_PAGE_SIZE, offset: 0, requestId }
        : { limit: SEARCH_PAGE_SIZE, offset: 0 }
      void window.api
        .searchDocumentsVisual(trimmedQuery, searchOpts)
        .then((res) => {
          if (requestSeqRef.current !== seq) return
          activeRequestIdRef.current = null
          setModelReady(res.modelReady)
          setCoverage(res.coverage)
          if (res.cancelled) {
            setCancelledQuery(trimmedQuery)
            setMatchesState({ query: trimmedQuery, items: [], totalCount: null, hasMore: false })
            onStatusRef.current?.({
              count: 0,
              totalCount: null,
              matchedIds: new Set<number>(),
              searching: false,
              error: null,
              cancelled: true
            })
            return
          }
          const deduped = deduplicateDocVisualMatches([], res.matches)
          const total = typeof res.totalCount === 'number' ? res.totalCount : deduped.length
          const hasMore = typeof res.hasMore === 'boolean' ? res.hasMore : deduped.length < total
          setMatchesState({
            query: trimmedQuery,
            items: deduped,
            totalCount: total,
            hasMore
          })
          onStatusRef.current?.({
            count: deduped.length,
            totalCount: total,
            matchedIds: new Set<number>(deduped.map((m) => m.fileLocationId)),
            searching: false,
            error: null,
            cancelled: false
          })
        })
        .catch(() => {
          if (requestSeqRef.current !== seq) return
          activeRequestIdRef.current = null
          setMatchesState({ query: trimmedQuery, items: [], totalCount: null, hasMore: false })
          const msg = 'Could not search pictures inside documents right now. Please try again.'
          setErrorState({ query: trimmedQuery, message: msg })
          onStatusRef.current?.({
            count: 0,
            totalCount: null,
            matchedIds: new Set<number>(),
            searching: false,
            error: msg,
            cancelled: false
          })
        })
        .finally(() => {
          if (requestSeqRef.current === seq) {
            setLoadingQuery((prev) => (prev === trimmedQuery ? null : prev))
          }
        })
    }, 150)
    return () => {
      clearTimeout(timer)
    }
  }, [hasApi, trimmedQuery, retryTick, cancelActiveSearch])

  const loading = Boolean(trimmedQuery) && loadingQuery === trimmedQuery
  const loadingMore = Boolean(trimmedQuery) && loadingMoreQuery === trimmedQuery
  const cancelled = Boolean(trimmedQuery) && cancelledQuery === trimmedQuery
  const error =
    errorState && (!trimmedQuery || errorState.query === trimmedQuery) ? errorState.message : null

  const handleCancelSearch = useCallback(() => {
    requestSeqRef.current += 1
    cancelActiveSearch()
    setLoadingQuery(null)
    setLoadingMoreQuery(null)
    setCancelledQuery(trimmedQuery)
    setErrorState(null)
    const currentItems = matchesState.query === trimmedQuery ? matchesState.items : []
    const currentTotal = matchesState.query === trimmedQuery ? matchesState.totalCount : null
    onStatusRef.current?.({
      count: currentItems.length,
      totalCount: currentTotal,
      matchedIds: new Set<number>(currentItems.map((m) => m.fileLocationId)),
      searching: false,
      error: null,
      cancelled: true
    })
  }, [cancelActiveSearch, matchesState, trimmedQuery])

  const handleSearchAgain = useCallback(() => {
    setErrorState(null)
    setCancelledQuery(null)
    setRetryTick((t) => t + 1)
  }, [])

  const visibleMatches = useMemo(
    () => (trimmedQuery && matchesState.query === trimmedQuery ? matchesState.items : []),
    [trimmedQuery, matchesState]
  )
  const totalCount =
    trimmedQuery && matchesState.query === trimmedQuery ? matchesState.totalCount : null
  const hasMore = trimmedQuery && matchesState.query === trimmedQuery && matchesState.hasMore

  const handleShowMore = useCallback(() => {
    if (!hasApi || !trimmedQuery || loadingMore || loading || !hasMore) return
    const currentItems = matchesState.query === trimmedQuery ? matchesState.items : []
    const seq = ++requestSeqRef.current
    const requestId = `doc-visual-search-more-${seq}`
    activeRequestIdRef.current = requestId
    pendingFocusIndexRef.current = currentItems.length
    setLoadingMoreQuery(trimmedQuery)
    setCancelledQuery(null)
    setErrorState(null)
    const hasCancelApi =
      typeof (window.api as { cancelDocVisualOperation?: unknown } | undefined)
        ?.cancelDocVisualOperation === 'function'
    const searchOpts = hasCancelApi
      ? { limit: SEARCH_PAGE_SIZE, offset: currentItems.length, requestId }
      : { limit: SEARCH_PAGE_SIZE, offset: currentItems.length }
    void window.api
      .searchDocumentsVisual(trimmedQuery, searchOpts)
      .then((res) => {
        if (requestSeqRef.current !== seq || latestQueryRef.current !== trimmedQuery) return
        activeRequestIdRef.current = null
        setModelReady(res.modelReady)
        setCoverage(res.coverage)
        if (res.cancelled) {
          setCancelledQuery(trimmedQuery)
          onStatusRef.current?.({
            count: currentItems.length,
            totalCount: matchesState.totalCount,
            matchedIds: new Set<number>(currentItems.map((m) => m.fileLocationId)),
            searching: false,
            error: null,
            cancelled: true
          })
          return
        }
        const merged = deduplicateDocVisualMatches(currentItems, res.matches)
        const total = typeof res.totalCount === 'number' ? res.totalCount : merged.length
        const more =
          typeof res.hasMore === 'boolean'
            ? res.hasMore && res.matches.length > 0
            : merged.length < total && res.matches.length > 0
        setMatchesState({
          query: trimmedQuery,
          items: merged,
          totalCount: total,
          hasMore: more
        })
        onStatusRef.current?.({
          count: merged.length,
          totalCount: total,
          matchedIds: new Set<number>(merged.map((m) => m.fileLocationId)),
          searching: false,
          error: null,
          cancelled: false
        })
      })
      .catch(() => {
        if (requestSeqRef.current !== seq || latestQueryRef.current !== trimmedQuery) return
        activeRequestIdRef.current = null
        pendingFocusIndexRef.current = null
        const msg =
          'Could not load more document picture matches right now. Shown results are still available.'
        setErrorState({ query: trimmedQuery, message: msg })
        onStatusRef.current?.({
          count: currentItems.length,
          totalCount: matchesState.totalCount,
          matchedIds: new Set<number>(currentItems.map((m) => m.fileLocationId)),
          searching: false,
          error: msg,
          cancelled: false
        })
      })
      .finally(() => {
        if (requestSeqRef.current === seq) {
          setLoadingMoreQuery((prev) => (prev === trimmedQuery ? null : prev))
        }
      })
  }, [hasApi, trimmedQuery, loadingMore, loading, hasMore, matchesState])

  useEffect(() => {
    const idx = pendingFocusIndexRef.current
    if (idx === null || visibleMatches.length <= idx) return
    pendingFocusIndexRef.current = null
    if (
      document.activeElement &&
      document.activeElement !== document.body &&
      document.activeElement !== showMoreBtnRef.current
    ) {
      return
    }
    const target = visibleMatches[idx]
    if (!target) return
    const btn = listRef.current?.querySelector<HTMLButtonElement>(
      `[data-testid="doc-visual-match-${target.fileLocationId}"]`
    )
    btn?.focus()
  }, [visibleMatches])

  const handleIndexAllPending = useCallback(async () => {
    if (!window.api?.indexDocVisualPending) return
    cancelIndexRef.current = false
    setIndexing(true)
    setErrorState(null)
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
        const searchRes = await window.api.searchDocumentsVisual(trimmedQuery, {
          limit: SEARCH_PAGE_SIZE,
          offset: 0
        })
        if (requestSeqRef.current === seq && latestQueryRef.current === trimmedQuery) {
          const deduped = deduplicateDocVisualMatches([], searchRes.matches)
          const total =
            typeof searchRes.totalCount === 'number' ? searchRes.totalCount : deduped.length
          const more =
            typeof searchRes.hasMore === 'boolean' ? searchRes.hasMore : deduped.length < total
          setMatchesState({
            query: trimmedQuery,
            items: deduped,
            totalCount: total,
            hasMore: more
          })
          onStatusRef.current?.({
            count: deduped.length,
            totalCount: total,
            matchedIds: new Set<number>(deduped.map((m) => m.fileLocationId)),
            searching: false,
            error: null
          })
        }
      }
    } catch {
      setErrorState({
        query: trimmedQuery,
        message: 'Picture scanning encountered a problem and paused. You can retry safely.'
      })
    } finally {
      setIndexing(false)
    }
  }, [trimmedQuery])

  const handleStopIndexing = useCallback(() => {
    cancelIndexRef.current = true
  }, [])

  if (
    !hasApi ||
    (!trimmedQuery &&
      (!coverage || coverage.pendingDocuments === 0) &&
      !indexStatus &&
      !error &&
      !cancelled)
  ) {
    return null
  }
  if (
    hideWhenIdleNoMatches &&
    !indexing &&
    !loading &&
    !cancelled &&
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
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <strong style={{ fontSize: 13 }}>
            Pictures inside documents
            {totalCount !== null && totalCount > 0 ? ` (${totalCount})` : ''}
          </strong>
          {totalCount !== null && visibleMatches.length > 0 && (
            <span style={{ fontSize: 12, opacity: 0.78 }} data-testid="doc-visual-showing-count">
              Showing {visibleMatches.length} of {totalCount}
            </span>
          )}
        </div>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          {(loading || loadingMore) && (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={handleCancelSearch}
              data-testid="doc-visual-cancel-btn"
            >
              Cancel
            </button>
          )}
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

      {cancelled && (
        <div
          role="status"
          style={{
            margin: '6px 0 0',
            fontSize: 13,
            opacity: 0.9,
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            flexWrap: 'wrap'
          }}
          data-testid="doc-visual-cancelled"
        >
          <span>Document picture search stopped.</span>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={handleSearchAgain}
            data-testid="doc-visual-search-again-btn"
          >
            Search again
          </button>
        </div>
      )}

      {error && (
        <div
          role="alert"
          style={{
            margin: '6px 0 0',
            fontSize: 13,
            color: 'var(--color-danger, #f87171)',
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            flexWrap: 'wrap'
          }}
          data-testid="doc-visual-error"
        >
          <span>{error}</span>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => {
              setErrorState(null)
              setRetryTick((t) => t + 1)
            }}
            data-testid="doc-visual-retry-btn"
          >
            Retry
          </button>
        </div>
      )}

      {!modelReady && (
        <p role="status" style={{ margin: '6px 0 0', fontSize: 13, opacity: 0.8 }}>
          Picture search inside documents turns on automatically once photo search is enabled.
        </p>
      )}

      {loading && Boolean(trimmedQuery) && (
        <p role="status" style={{ margin: '6px 0 0', fontSize: 13 }}>
          Searching document pictures…
        </p>
      )}

      {!(loading && Boolean(trimmedQuery)) &&
        modelReady &&
        trimmedQuery &&
        visibleMatches.length > 0 && (
          <>
            <ul
              ref={listRef}
              style={{ listStyle: 'none', margin: '8px 0 0', padding: 0, display: 'grid', gap: 6 }}
              data-testid="doc-visual-matches-list"
            >
              {visibleMatches.map((m) => (
                <li key={m.fileLocationId}>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    style={{
                      width: '100%',
                      justifyContent: 'space-between',
                      textAlign: 'left',
                      flexWrap: 'wrap',
                      gap: 6,
                      minWidth: 0
                    }}
                    onClick={() => onSelectDocument?.(m.fileLocationId)}
                    data-testid={`doc-visual-match-${m.fileLocationId}`}
                  >
                    <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
                      {m.originalFilename}
                    </span>
                    <span style={{ opacity: 0.78 }}>{m.provenanceLabel}</span>
                  </button>
                </li>
              ))}
            </ul>
            {hasMore && (
              <div style={{ marginTop: 8 }}>
                <button
                  ref={showMoreBtnRef}
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={loadingMore}
                  onClick={handleShowMore}
                  data-testid="doc-visual-show-more-btn"
                >
                  {loadingMore
                    ? 'Loading more…'
                    : totalCount !== null
                      ? `Show more (${totalCount - visibleMatches.length} more)`
                      : 'Show more'}
                </button>
              </div>
            )}
          </>
        )}
    </section>
  )
}
