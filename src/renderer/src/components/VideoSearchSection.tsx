import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  VideoAmbiguousIdentityGroup,
  VideoSearchMatchDto,
  VideoVisualCoverageDto
} from '../../../shared/validation/video-doc-visual-schemas'

const PAGE_SIZE = 12
const EMPTY_IDENTITY_IDS: readonly string[] = []

export interface VideoSearchStatus {
  readonly count: number
  readonly totalCount: number | null
  readonly matchedIds: ReadonlySet<number>
  readonly searching: boolean
  readonly error: string | null
  readonly cancelled: boolean
}

export interface VideoSearchSectionProps {
  readonly query: string
  readonly onPlayVideoAt: (match: VideoSearchMatchDto, triggerEl?: HTMLButtonElement | null) => void
  readonly onStatusChange?: (status: VideoSearchStatus) => void
}

function deduplicateMatches(
  existing: readonly VideoSearchMatchDto[],
  incoming: readonly VideoSearchMatchDto[]
): VideoSearchMatchDto[] {
  const seen = new Set<number>()
  const merged: VideoSearchMatchDto[] = []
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

export function VideoSearchSection({
  query,
  onPlayVideoAt,
  onStatusChange
}: VideoSearchSectionProps): React.JSX.Element | null {
  const [coverage, setCoverage] = useState<VideoVisualCoverageDto | null>(null)
  const [matchesState, setMatchesState] = useState<{
    readonly query: string
    readonly items: VideoSearchMatchDto[]
    readonly totalCount: number | null
    readonly hasMore: boolean
    readonly dateBasisNotice: string | null
    readonly pendingHashNotice: string | null
    readonly ambiguousIdentities: readonly VideoAmbiguousIdentityGroup[]
  }>({
    query: '',
    items: [],
    totalCount: null,
    hasMore: false,
    dateBasisNotice: null,
    pendingHashNotice: null,
    ambiguousIdentities: []
  })
  const [selectedIdentityState, setSelectedIdentityState] = useState<{
    readonly query: string
    readonly ids: readonly string[]
  }>({ query: '', ids: [] })
  const [modelReady, setModelReady] = useState(true)
  const [indexing, setIndexing] = useState(false)
  const [loadingQuery, setLoadingQuery] = useState<string | null>(null)
  const [loadingMoreQuery, setLoadingMoreQuery] = useState<string | null>(null)
  const [cancelledQuery, setCancelledQuery] = useState<string | null>(null)
  const [errorState, setErrorState] = useState<{
    readonly query: string
    readonly message: string
  } | null>(null)
  const [libraryRefreshTick, setLibraryRefreshTick] = useState(0)
  const [retryTick, setRetryTick] = useState(0)
  const requestSeqRef = useRef(0)
  const activeRequestIdRef = useRef<string | null>(null)
  const latestQueryRef = useRef('')
  const cancelRef = useRef(false)
  const indexingRef = useRef(false)
  const onStatusRef = useRef(onStatusChange)
  const listRef = useRef<HTMLUListElement | null>(null)
  const pendingFocusIndexRef = useRef<number | null>(null)
  const showMoreBtnRef = useRef<HTMLButtonElement | null>(null)

  useEffect(() => {
    onStatusRef.current = onStatusChange
  }, [onStatusChange])

  const hasApi =
    typeof (window.api as { getVideoVisualCoverage?: unknown } | undefined)
      ?.getVideoVisualCoverage === 'function' &&
    typeof (window.api as { searchVideos?: unknown } | undefined)?.searchVideos === 'function'

  const cancelActiveSearch = useCallback(() => {
    const reqId = activeRequestIdRef.current
    activeRequestIdRef.current = null
    const cancelFn = (window.api as { cancelVideoOperation?: (jobId: string) => Promise<boolean> })
      ?.cancelVideoOperation
    if (typeof cancelFn === 'function') {
      void cancelFn(reqId ?? 'video-search').catch(() => {})
    }
  }, [])

  useEffect(() => {
    return () => {
      cancelRef.current = true
      cancelActiveSearch()
    }
  }, [cancelActiveSearch])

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
    let cancelledCov = false
    void window.api
      .getVideoVisualCoverage()
      .then((cov) => {
        if (!cancelledCov) setCoverage(cov)
      })
      .catch(() => {
        if (!cancelledCov) {
          setErrorState({
            query: latestQueryRef.current,
            message: 'Could not load video search status.'
          })
        }
      })
    return () => {
      cancelledCov = true
    }
  }, [hasApi, libraryRefreshTick])

  const trimmedQuery = query.trim()
  const activeSelectedIds = useMemo(
    () =>
      selectedIdentityState.query === trimmedQuery ? selectedIdentityState.ids : EMPTY_IDENTITY_IDS,
    [selectedIdentityState, trimmedQuery]
  )

  useEffect(() => {
    latestQueryRef.current = trimmedQuery
  }, [trimmedQuery])

  const emitStatus = useCallback(
    (
      items: readonly VideoSearchMatchDto[],
      totalCount: number | null,
      searching: boolean,
      errMsg: string | null,
      isCancelled: boolean
    ) => {
      const matchedIds = new Set<number>(items.map((m) => m.fileLocationId))
      onStatusRef.current?.({
        count: items.length,
        totalCount,
        matchedIds,
        searching,
        error: errMsg,
        cancelled: isCancelled
      })
    },
    []
  )

  useEffect(() => {
    if (!hasApi || !trimmedQuery) {
      requestSeqRef.current += 1
      cancelActiveSearch()
      emitStatus([], null, false, null, false)
      return
    }
    const seq = ++requestSeqRef.current
    const requestId = `video-search-${seq}`
    cancelActiveSearch()
    activeRequestIdRef.current = requestId
    emitStatus([], null, true, null, false)
    const timer = setTimeout(() => {
      if (requestSeqRef.current !== seq) return
      setLoadingQuery(trimmedQuery)
      setLoadingMoreQuery(null)
      setErrorState(null)
      setCancelledQuery(null)
      void window.api
        .searchVideos(trimmedQuery, {
          limit: PAGE_SIZE,
          offset: 0,
          requestId,
          ...(activeSelectedIds.length > 0 ? { selectedIdentityIds: activeSelectedIds } : {})
        })
        .then((res) => {
          if (requestSeqRef.current !== seq) return
          activeRequestIdRef.current = null
          setModelReady(res.modelReady)
          if (res.coverage) setCoverage(res.coverage)
          if (res.cancelled) {
            setCancelledQuery(trimmedQuery)
            setMatchesState({
              query: trimmedQuery,
              items: [],
              totalCount: null,
              hasMore: false,
              dateBasisNotice: null,
              pendingHashNotice: null,
              ambiguousIdentities: []
            })
            emitStatus([], null, false, null, true)
            return
          }
          const deduped = deduplicateMatches([], res.matches)
          const total = typeof res.totalCount === 'number' ? res.totalCount : deduped.length
          const hasMore = typeof res.hasMore === 'boolean' ? res.hasMore : deduped.length < total
          setMatchesState({
            query: trimmedQuery,
            items: deduped,
            totalCount: total,
            hasMore,
            dateBasisNotice: res.dateBasisNotice ?? null,
            pendingHashNotice: res.pendingHashNotice ?? null,
            ambiguousIdentities: res.ambiguousIdentities ?? []
          })
          emitStatus(deduped, total, false, null, false)
        })
        .catch(() => {
          if (requestSeqRef.current !== seq) return
          activeRequestIdRef.current = null
          setMatchesState({
            query: trimmedQuery,
            items: [],
            totalCount: null,
            hasMore: false,
            dateBasisNotice: null,
            pendingHashNotice: null,
            ambiguousIdentities: []
          })
          const msg = 'Could not search videos right now.'
          setErrorState({ query: trimmedQuery, message: msg })
          emitStatus([], null, false, msg, false)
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
  }, [
    hasApi,
    trimmedQuery,
    activeSelectedIds,
    libraryRefreshTick,
    retryTick,
    cancelActiveSearch,
    emitStatus
  ])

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
    emitStatus(
      matchesState.query === trimmedQuery ? matchesState.items : [],
      matchesState.query === trimmedQuery ? matchesState.totalCount : null,
      false,
      null,
      true
    )
  }, [cancelActiveSearch, emitStatus, matchesState, trimmedQuery])

  const handleRetrySearch = useCallback(() => {
    setErrorState(null)
    setCancelledQuery(null)
    setRetryTick((t) => t + 1)
  }, [])

  const handleShowMore = useCallback(() => {
    if (!hasApi || !trimmedQuery || loadingMore || loading) return
    const currentItems = matchesState.query === trimmedQuery ? matchesState.items : []
    if (!matchesState.hasMore) return
    const nextOffset = currentItems.length
    const seq = ++requestSeqRef.current
    const requestId = `video-search-more-${seq}`
    activeRequestIdRef.current = requestId
    pendingFocusIndexRef.current = currentItems.length
    setLoadingMoreQuery(trimmedQuery)
    setErrorState(null)
    setCancelledQuery(null)

    void window.api
      .searchVideos(trimmedQuery, {
        limit: PAGE_SIZE,
        offset: nextOffset,
        requestId,
        ...(activeSelectedIds.length > 0 ? { selectedIdentityIds: activeSelectedIds } : {})
      })
      .then((res) => {
        if (requestSeqRef.current !== seq || latestQueryRef.current !== trimmedQuery) return
        activeRequestIdRef.current = null
        setModelReady(res.modelReady)
        if (res.coverage) setCoverage(res.coverage)
        if (res.cancelled) {
          setCancelledQuery(trimmedQuery)
          emitStatus(currentItems, matchesState.totalCount, false, null, true)
          return
        }
        const merged = deduplicateMatches(currentItems, res.matches)
        const total = typeof res.totalCount === 'number' ? res.totalCount : merged.length
        const more =
          typeof res.hasMore === 'boolean'
            ? res.hasMore && res.matches.length > 0
            : merged.length < total && res.matches.length > 0
        setMatchesState({
          query: trimmedQuery,
          items: merged,
          totalCount: total,
          hasMore: more,
          dateBasisNotice: res.dateBasisNotice ?? matchesState.dateBasisNotice,
          pendingHashNotice:
            res.pendingHashNotice !== undefined
              ? res.pendingHashNotice
              : matchesState.pendingHashNotice,
          ambiguousIdentities: res.ambiguousIdentities ?? matchesState.ambiguousIdentities
        })
        emitStatus(merged, total, false, null, false)
      })
      .catch(() => {
        if (requestSeqRef.current !== seq || latestQueryRef.current !== trimmedQuery) return
        activeRequestIdRef.current = null
        pendingFocusIndexRef.current = null
        const msg = 'Could not load more videos right now. Your shown results are still available.'
        setErrorState({ query: trimmedQuery, message: msg })
        emitStatus(currentItems, matchesState.totalCount, false, msg, false)
      })
      .finally(() => {
        if (requestSeqRef.current === seq) {
          setLoadingMoreQuery((prev) => (prev === trimmedQuery ? null : prev))
        }
      })
  }, [hasApi, trimmedQuery, activeSelectedIds, loadingMore, loading, matchesState, emitStatus])

  const visibleMatches = useMemo(
    () => (trimmedQuery && matchesState.query === trimmedQuery ? matchesState.items : []),
    [trimmedQuery, matchesState]
  )
  const totalCount =
    trimmedQuery && matchesState.query === trimmedQuery ? matchesState.totalCount : null
  const hasMore = trimmedQuery && matchesState.query === trimmedQuery && matchesState.hasMore
  const dateBasisNotice =
    trimmedQuery && matchesState.query === trimmedQuery ? matchesState.dateBasisNotice : null
  const pendingHashNotice =
    trimmedQuery && matchesState.query === trimmedQuery ? matchesState.pendingHashNotice : null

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
      `[data-testid="video-search-match-${target.fileLocationId}"]`
    )
    btn?.focus()
  }, [visibleMatches])

  const handleScanAll = useCallback(async () => {
    if (!window.api?.indexVideoPending) return
    cancelRef.current = false
    indexingRef.current = true
    setIndexing(true)
    setErrorState(null)
    try {
      while (!cancelRef.current) {
        const res = await window.api.indexVideoPending({ limit: 5 })
        setCoverage(res.coverage)
        setModelReady(res.modelReady)
        if (!res.toolsAvailable || !res.modelReady || res.processedVideos === 0) break
        const pendingIdentity = res.coverage.pendingIdentityVideos ?? 0
        if (res.coverage.pendingVideos === 0 && pendingIdentity === 0) break
      }
      // Refresh partial or completed results for the active query even after Stop
      if (trimmedQuery && latestQueryRef.current === trimmedQuery) {
        const seq = ++requestSeqRef.current
        const requestId = `video-search-refresh-${seq}`
        activeRequestIdRef.current = requestId
        const searchRes = await window.api.searchVideos(trimmedQuery, {
          limit: PAGE_SIZE,
          offset: 0,
          requestId
        })
        if (requestSeqRef.current === seq && latestQueryRef.current === trimmedQuery) {
          activeRequestIdRef.current = null
          setModelReady(searchRes.modelReady)
          if (searchRes.coverage) setCoverage(searchRes.coverage)
          if (searchRes.cancelled) {
            setCancelledQuery(trimmedQuery)
            setMatchesState({
              query: trimmedQuery,
              items: [],
              totalCount: null,
              hasMore: false,
              dateBasisNotice: null,
              pendingHashNotice: null,
              ambiguousIdentities: []
            })
            emitStatus([], null, false, null, true)
            return
          }
          const deduped = deduplicateMatches([], searchRes.matches)
          const total =
            typeof searchRes.totalCount === 'number' ? searchRes.totalCount : deduped.length
          const more =
            typeof searchRes.hasMore === 'boolean' ? searchRes.hasMore : deduped.length < total
          setMatchesState({
            query: trimmedQuery,
            items: deduped,
            totalCount: total,
            hasMore: more,
            dateBasisNotice: searchRes.dateBasisNotice ?? null,
            pendingHashNotice: searchRes.pendingHashNotice ?? null,
            ambiguousIdentities: searchRes.ambiguousIdentities ?? []
          })
          emitStatus(deduped, total, false, null, false)
        }
      }
    } catch {
      setErrorState({
        query: trimmedQuery,
        message: 'Video scanning paused unexpectedly. You can retry safely.'
      })
    } finally {
      indexingRef.current = false
      setIndexing(false)
    }
  }, [trimmedQuery, emitStatus])

  if (!hasApi) return null
  const pendingVisualCount = coverage?.pendingVideos ?? 0
  const pendingIdentityCount = coverage?.pendingIdentityVideos ?? 0
  const failedIdentityCount = coverage?.failedIdentityVideos ?? 0
  const hasPendingWork = pendingVisualCount > 0 || pendingIdentityCount > 0
  if (
    visibleMatches.length === 0 &&
    !loading &&
    !error &&
    !cancelled &&
    !hasPendingWork &&
    failedIdentityCount === 0 &&
    modelReady
  ) {
    return null
  }
  if (
    coverage &&
    coverage.totalVideos === 0 &&
    visibleMatches.length === 0 &&
    !error &&
    !cancelled
  ) {
    return null
  }

  const headerCountLabel =
    totalCount !== null && totalCount > 0
      ? ` (${totalCount})`
      : visibleMatches.length > 0
        ? ` (${visibleMatches.length})`
        : ''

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
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <strong style={{ fontSize: 13 }}>Videos{headerCountLabel}</strong>
          {totalCount !== null && visibleMatches.length > 0 && (
            <span style={{ fontSize: 12, opacity: 0.78 }} data-testid="video-search-showing-count">
              Showing {visibleMatches.length} of {totalCount}
            </span>
          )}
        </div>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          {loading && (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={handleCancelSearch}
              data-testid="video-search-cancel-btn"
            >
              Cancel search
            </button>
          )}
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
      </div>

      {indexing && (
        <p role="status" style={{ margin: '6px 0 0', fontSize: 12, opacity: 0.85 }}>
          {pendingVisualCount > 0
            ? `Preparing video scenes… ${pendingVisualCount} remaining.`
            : pendingIdentityCount > 0
              ? `Checking videos for people & pets… ${pendingIdentityCount} remaining.`
              : 'Finishing video checks…'}
        </p>
      )}

      {!modelReady && (
        <p
          role="status"
          style={{ margin: '6px 0 0', fontSize: 12, opacity: 0.85 }}
          data-testid="video-search-model-unavailable"
        >
          Optional visual scene search is not turned on yet. Duration, date, and people &amp; pet
          filters still work for prepared videos.
        </p>
      )}

      {!indexing && pendingVisualCount > 0 && trimmedQuery && !loading && (
        <p
          role="status"
          style={{ margin: '6px 0 0', fontSize: 12, opacity: 0.85 }}
          data-testid="video-search-unindexed-notice"
        >
          {pendingVisualCount === 1
            ? '1 video is still waiting to be prepared for scene search.'
            : `${pendingVisualCount} videos are still waiting to be prepared for scene search.`}
        </p>
      )}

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

      {dateBasisNotice && (
        <p
          role="status"
          style={{ margin: '6px 0 0', fontSize: 12, opacity: 0.85 }}
          data-testid="video-search-date-basis-notice"
        >
          {dateBasisNotice}
        </p>
      )}

      {pendingHashNotice && (
        <p
          role="status"
          style={{ margin: '6px 0 0', fontSize: 12, opacity: 0.85 }}
          data-testid="video-search-pending-hash-notice"
        >
          {pendingHashNotice}
        </p>
      )}

      {matchesState.query === trimmedQuery &&
        (matchesState.ambiguousIdentities.length > 0 || activeSelectedIds.length > 0) && (
          <div
            role="region"
            aria-label="Choose who you meant"
            data-testid="video-search-disambiguation"
            style={{
              margin: '6px 0 0',
              display: 'flex',
              flexDirection: 'column',
              gap: 6,
              fontSize: 12
            }}
          >
            {activeSelectedIds.length > 0 && (
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <span style={{ opacity: 0.85 }}>Filtered to your selected person or pet.</span>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => setSelectedIdentityState({ query: trimmedQuery, ids: [] })}
                  data-testid="video-search-disambiguation-reset"
                >
                  Show all matching
                </button>
              </div>
            )}
            {matchesState.ambiguousIdentities.map((group) => (
              <div
                key={group.term}
                style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}
              >
                <span style={{ opacity: 0.85 }}>
                  More than one profile is named &ldquo;{group.term}&rdquo; — choose who you meant:
                </span>
                {group.candidates.map((cand) => {
                  const isSelected = activeSelectedIds.includes(cand.identityId)
                  return (
                    <button
                      key={cand.identityId}
                      type="button"
                      className={`btn btn-sm ${isSelected ? 'btn-primary' : 'btn-secondary'}`}
                      aria-pressed={isSelected}
                      onClick={() =>
                        setSelectedIdentityState({
                          query: trimmedQuery,
                          ids: isSelected
                            ? activeSelectedIds.filter((id) => id !== cand.identityId)
                            : [
                                ...activeSelectedIds.filter(
                                  (id) => !group.candidates.some((c) => c.identityId === id)
                                ),
                                cand.identityId
                              ]
                        })
                      }
                      data-testid={`video-search-disambiguation-${cand.identityId}`}
                    >
                      {cand.displayName} ({cand.distinguishingHint})
                    </button>
                  )
                })}
              </div>
            ))}
          </div>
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
          data-testid="video-search-cancelled"
        >
          <span>Video search cancelled. You can run it again anytime.</span>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={handleRetrySearch}
            data-testid="video-search-rerun-btn"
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
          data-testid="video-search-error"
        >
          <span>{error}</span>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={handleRetrySearch}
            data-testid="video-search-retry-btn"
          >
            Retry
          </button>
        </div>
      )}

      {loading && Boolean(trimmedQuery) && (
        <p role="status" style={{ margin: '6px 0 0', fontSize: 13 }}>
          Searching video scenes…
        </p>
      )}

      {!(loading && Boolean(trimmedQuery)) && visibleMatches.length > 0 && (
        <>
          <ul
            ref={listRef}
            style={{ listStyle: 'none', margin: '8px 0 0', padding: 0, display: 'grid', gap: 6 }}
            data-testid="video-search-matches-list"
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
                  onClick={(e) => onPlayVideoAt(m, e.currentTarget)}
                  data-testid={`video-search-match-${m.fileLocationId}`}
                >
                  <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
                    {m.originalFilename}
                  </span>
                  <span style={{ opacity: 0.78 }}>
                    {m.matchReason}
                    {m.durationSource === 'partial_recovery' ? ' · Partial recovered copy' : ''}
                  </span>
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
                data-testid="video-search-show-more-btn"
              >
                {loadingMore
                  ? 'Loading more videos…'
                  : totalCount !== null
                    ? `Show more videos (${totalCount - visibleMatches.length} more)`
                    : 'Show more videos'}
              </button>
            </div>
          )}
        </>
      )}
    </section>
  )
}
