/**
 * Personal Vault — Similarity Review Hook (Stage 5C)
 *
 * Manages similarity analysis lifecycle (start, cancel, resume, progress polling),
 * paginated candidate pair browsing, optimistic decision updates with rollback,
 * two-phase persistence status propagation, and monotonic stale response guards.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  SimilarityAnalysisProgress,
  SimilarityCandidatePair,
  SimilarityCandidatePhoto,
  SimilarityDecisionType,
  SimilarityGetPairsFilter
} from '../../../shared/validation/ipc-schemas'
import type { ClusterReviewPlan } from '../utils/similarity-clusters'

export function computeSimilarityPhotoRevision(photo: {
  discoveryObservationId: number
  byteSize: number
  filesystemMtimeMs: number | null
  activeHash: string | null
}): string {
  const mtime = photo.filesystemMtimeMs !== null ? photo.filesystemMtimeMs : 'null'
  const hash = photo.activeHash ? photo.activeHash : 'unhashed'
  return `rev:${photo.discoveryObservationId}:${photo.byteSize}:${mtime}:${hash}`
}

export interface UseSimilarityReviewOptions {
  readonly completedScanJobId?: number | null
  readonly onFlagsUpdated?: () => void
}

export function useSimilarityReview(options: UseSimilarityReviewOptions = {}) {
  const { completedScanJobId = null, onFlagsUpdated } = options
  const [progress, setProgress] = useState<SimilarityAnalysisProgress>({
    jobId: null,
    status: 'idle',
    algorithmVersion: 'dhash64_v1',
    totalPhotos: 0,
    processedPhotos: 0,
    errorPhotos: 0,
    unsupportedPhotos: 0,
    candidatePairsFound: 0,
    startedAtMs: null,
    updatedAtMs: null,
    completedAtMs: null
  })

  const [pairs, setPairs] = useState<SimilarityCandidatePair[]>([])
  const [totalCount, setTotalCount] = useState(0)
  const [page, setPage] = useState(1)
  const [pageSize] = useState(100)
  const [totalPages, setTotalPages] = useState(0)
  const [filter, setFilter] = useState<SimilarityGetPairsFilter>('all')
  const [isLoadingPairs, setIsLoadingPairs] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const [persistencePending, setPersistencePending] = useState(false)
  const [persistenceError, setPersistenceError] = useState<string | null>(null)

  // Monotonic request tokens guarding against out-of-order responses
  const requestTokenRef = useRef(0)
  const filterPageEpochRef = useRef(0)
  const isApplyingRef = useRef(false)
  const isMountedRef = useRef(true)
  const pollTimerRef = useRef<NodeJS.Timeout | null>(null)
  const lastAutoRefreshedScanIdRef = useRef<number | null>(completedScanJobId)

  useEffect(() => {
    isMountedRef.current = true
    return () => {
      isMountedRef.current = false
    }
  }, [])

  // Load progress on mount
  const refreshProgress = useCallback(async () => {
    try {
      if (!window.api?.getSimilarityProgress) return
      const p = await window.api.getSimilarityProgress()
      setProgress(p)
      return p
    } catch (err: unknown) {
      console.error('Failed to get similarity progress:', err)
      return null
    }
  }, [])

  // Load candidate pairs for current page and filter
  const loadPairs = useCallback(
    async (targetPage = page, targetFilter = filter) => {
      if (!window.api?.getSimilarityPairs) return
      filterPageEpochRef.current += 1
      const token = ++requestTokenRef.current
      setIsLoadingPairs(true)
      try {
        const res = await window.api.getSimilarityPairs({
          page: targetPage,
          pageSize,
          filter: targetFilter
        })
        if (token === requestTokenRef.current) {
          setPairs(res.pairs)
          setTotalCount(res.totalCount)
          setPage(res.page)
          setTotalPages(res.totalPages)
          setIsLoadingPairs(false)
        }
      } catch (err: unknown) {
        if (token === requestTokenRef.current) {
          setActionError(err instanceof Error ? err.message : String(err))
          setIsLoadingPairs(false)
        }
      }
    },
    [page, filter, pageSize]
  )

  // Initial load
  useEffect(() => {
    let cancelled = false
    const api = window.api
    if (!api) return

    Promise.all([
      api.getSimilarityProgress?.(),
      api.getSimilarityPairs?.({ page: 1, pageSize, filter: 'all' })
    ])
      .then(([prog, res]) => {
        if (cancelled) return
        if (prog) setProgress(prog)
        if (res) {
          setPairs(res.pairs)
          setTotalCount(res.totalCount)
          setPage(res.page)
          setTotalPages(res.totalPages)
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          console.error('Failed initial similarity load:', err)
        }
      })

    return () => {
      cancelled = true
    }
  }, [pageSize])

  // Auto-refresh burst pairs & status when a scan finishes
  useEffect(() => {
    if (completedScanJobId !== null && completedScanJobId !== lastAutoRefreshedScanIdRef.current) {
      lastAutoRefreshedScanIdRef.current = completedScanJobId
      void Promise.resolve().then(() => {
        void refreshProgress()
        void loadPairs(page, filter)
      })
    }
  }, [completedScanJobId, refreshProgress, loadPairs, page, filter])

  useEffect(() => {
    if (typeof window.api?.onScanProgress !== 'function') return
    return window.api.onScanProgress((scanProgress) => {
      if (
        scanProgress.status === 'completed' &&
        scanProgress.jobId !== lastAutoRefreshedScanIdRef.current
      ) {
        lastAutoRefreshedScanIdRef.current = scanProgress.jobId
        void refreshProgress()
        void loadPairs(page, filter)
      }
    })
  }, [refreshProgress, loadPairs, page, filter])

  // Polling loop while analysis is running
  useEffect(() => {
    if (progress.status === 'running') {
      pollTimerRef.current = setInterval(async () => {
        const p = await refreshProgress()
        if (p && p.status !== 'running') {
          if (pollTimerRef.current) clearInterval(pollTimerRef.current)
          pollTimerRef.current = null
          void loadPairs(1, filter)
        }
      }, 500)
    } else {
      if (pollTimerRef.current) {
        clearInterval(pollTimerRef.current)
        pollTimerRef.current = null
      }
    }
    return () => {
      if (pollTimerRef.current) {
        clearInterval(pollTimerRef.current)
        pollTimerRef.current = null
      }
    }
  }, [progress.status, refreshProgress, loadPairs, filter])

  const startAnalysis = useCallback(async () => {
    setActionError(null)
    try {
      const p = await window.api.startSimilarityAnalysis()
      setProgress(p)
      void loadPairs(1, filter)
    } catch (err: unknown) {
      setActionError(err instanceof Error ? err.message : String(err))
    }
  }, [loadPairs, filter])

  const cancelAnalysis = useCallback(async () => {
    setActionError(null)
    try {
      const p = await window.api.cancelSimilarityAnalysis()
      setProgress(p)
      void loadPairs(page, filter)
    } catch (err: unknown) {
      setActionError(err instanceof Error ? err.message : String(err))
    }
  }, [page, filter, loadPairs])

  const resumeAnalysis = useCallback(async () => {
    setActionError(null)
    try {
      const p = await window.api.resumeSimilarityAnalysis()
      setProgress(p)
      void loadPairs(page, filter)
    } catch (err: unknown) {
      setActionError(err instanceof Error ? err.message : String(err))
    }
  }, [page, filter, loadPairs])

  const changeFilter = useCallback(
    (newFilter: SimilarityGetPairsFilter) => {
      setFilter(newFilter)
      setPage(1)
      void loadPairs(1, newFilter)
    },
    [loadPairs]
  )

  const goToPage = useCallback(
    (newPage: number) => {
      if (newPage < 1 || (totalPages > 0 && newPage > totalPages)) return
      setPage(newPage)
      void loadPairs(newPage, filter)
    },
    [totalPages, filter, loadPairs]
  )

  const setDecision = useCallback(
    async (
      pairId: number,
      locationIdA: number,
      locationIdB: number,
      revA: string,
      revB: string,
      decision: SimilarityDecisionType,
      expectedVersion?: number
    ) => {
      setActionError(null)

      // Optimistic update
      setPairs((prev) =>
        prev.map((p) => {
          if (p.id === pairId) {
            return {
              ...p,
              decision,
              decisionVersion: (p.decisionVersion ?? 0) + 1,
              decisionUpdatedAtMs: Date.now()
            }
          }
          return p
        })
      )

      try {
        const res = await window.api.setSimilarityDecision({
          locationIdA,
          locationIdB,
          expectedRevisionA: revA,
          expectedRevisionB: revB,
          decision,
          expectedVersion
        })

        if (res.persistencePending) {
          setPersistencePending(true)
          setPersistenceError(res.message ?? 'Journal persistence pending')
        } else {
          setPersistencePending(false)
          setPersistenceError(null)
        }

        // Update with verified version
        setPairs((prev) =>
          prev.map((p) => {
            if (p.id === pairId) {
              return {
                ...p,
                decision: res.decision,
                decisionVersion: res.version,
                decisionUpdatedAtMs: Date.now()
              }
            }
            return p
          })
        )
      } catch (err: unknown) {
        // Rollback on error
        setActionError(err instanceof Error ? err.message : String(err))
        void loadPairs(page, filter)
      }
    },
    [page, filter, loadPairs]
  )

  const retryReconciliation = useCallback(async () => {
    try {
      await window.api.reconcileSimilarity()
      setPersistencePending(false)
      setPersistenceError(null)
      void loadPairs(page, filter)
    } catch (err: unknown) {
      setPersistenceError(err instanceof Error ? err.message : String(err))
    }
  }, [page, filter, loadPairs])

  const applyClusterPlan = useCallback(
    async (plan: ClusterReviewPlan) => {
      if (isApplyingRef.current) return
      isApplyingRef.current = true
      const applyEpoch = filterPageEpochRef.current
      setActionError(null)

      const desiredFlagByPhotoId = new Map<number, SimilarityCandidatePhoto['flag']>()
      for (const item of plan.photoFlags) {
        desiredFlagByPhotoId.set(item.photo.id, item.flag)
      }
      const desiredDecisionByPairId = new Map<number, SimilarityDecisionType>()
      for (const item of plan.pairDecisions) {
        desiredDecisionByPairId.set(item.pair.id, item.decision)
      }

      setPairs((prev) =>
        prev.map((p) => {
          const nextDecision = desiredDecisionByPairId.get(p.id)
          const nextFlagA = desiredFlagByPhotoId.get(p.photoA.id)
          const nextFlagB = desiredFlagByPhotoId.get(p.photoB.id)
          if (!nextDecision && !nextFlagA && !nextFlagB) return p
          return {
            ...p,
            decision: nextDecision ?? p.decision,
            decisionVersion: nextDecision ? (p.decisionVersion ?? 0) + 1 : p.decisionVersion,
            decisionUpdatedAtMs: nextDecision ? Date.now() : p.decisionUpdatedAtMs,
            photoA: nextFlagA ? { ...p.photoA, flag: nextFlagA } : p.photoA,
            photoB: nextFlagB ? { ...p.photoB, flag: nextFlagB } : p.photoB
          }
        })
      )

      try {
        let anyPending = false
        let lastPendingMessage: string | null = null

        if (typeof window.api?.setPhotoAnnotation === 'function') {
          for (const item of plan.photoFlags) {
            if (item.photo.flag === item.flag) continue
            let expectedVersion = 0
            let currentRating = item.photo.rating ?? null
            if (typeof window.api?.getPhotoAnnotation === 'function') {
              try {
                const cur = await window.api.getPhotoAnnotation({
                  fileLocationId: item.photo.id
                })
                if (cur.annotation) {
                  expectedVersion = cur.annotation.version
                  currentRating = cur.annotation.rating
                }
              } catch {
                // fallback to version 0
              }
            }
            const annRes = await window.api.setPhotoAnnotation({
              fileLocationId: item.photo.id,
              expectedRevision: computeSimilarityPhotoRevision(item.photo),
              expectedVersion,
              rating: currentRating,
              flag: item.flag
            })
            if (annRes.persistencePending) {
              anyPending = true
              lastPendingMessage = annRes.persistenceError ?? 'Journal persistence pending'
            }
          }
        }

        const versionUpdates = new Map<
          number,
          { decision: SimilarityDecisionType; version: number }
        >()
        for (const item of plan.pairDecisions) {
          const { pair, decision } = item
          const res = await window.api.setSimilarityDecision({
            locationIdA: pair.locationIdA,
            locationIdB: pair.locationIdB,
            expectedRevisionA: computeSimilarityPhotoRevision(pair.photoA),
            expectedRevisionB: computeSimilarityPhotoRevision(pair.photoB),
            decision,
            expectedVersion: pair.decisionVersion ?? undefined
          })
          versionUpdates.set(pair.id, { decision: res.decision, version: res.version })
          if (res.persistencePending) {
            anyPending = true
            lastPendingMessage = res.message ?? 'Journal persistence pending'
          }
        }

        if (!isMountedRef.current || applyEpoch !== filterPageEpochRef.current) return

        if (anyPending) {
          setPersistencePending(true)
          setPersistenceError(lastPendingMessage ?? 'Journal persistence pending')
        } else {
          setPersistencePending(false)
          setPersistenceError(null)
        }

        if (versionUpdates.size > 0) {
          setPairs((prev) =>
            prev.map((p) => {
              const upd = versionUpdates.get(p.id)
              if (!upd) return p
              return {
                ...p,
                decision: upd.decision,
                decisionVersion: upd.version,
                decisionUpdatedAtMs: Date.now()
              }
            })
          )
        }
        if (plan.photoFlags.some((f) => f.photo.flag !== f.flag)) {
          onFlagsUpdated?.()
        }
      } catch (err: unknown) {
        if (!isMountedRef.current || applyEpoch !== filterPageEpochRef.current) return
        setActionError(err instanceof Error ? err.message : String(err))
        void loadPairs(page, filter)
      } finally {
        isApplyingRef.current = false
      }
    },
    [page, filter, loadPairs, onFlagsUpdated]
  )

  return {
    progress,
    pairs,
    totalCount,
    page,
    pageSize,
    totalPages,
    filter,
    isLoadingPairs,
    actionError,
    persistencePending,
    persistenceError,
    startAnalysis,
    cancelAnalysis,
    resumeAnalysis,
    refreshProgress,
    changeFilter,
    goToPage,
    setDecision,
    applyClusterPlan,
    retryReconciliation
  }
}
