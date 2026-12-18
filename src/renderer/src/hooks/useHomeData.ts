import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  HomeMediaSort,
  HomeOverviewResponse,
  HomeSecondaryResponse
} from '../../../shared/validation/home-ipc-schemas'

export interface UseHomeDataResult {
  readonly overview: HomeOverviewResponse | null
  readonly secondary: HomeSecondaryResponse | null
  readonly loadingOverview: boolean
  readonly loadingSecondary: boolean
  readonly error: string | null
  readonly refreshAll: () => void
  readonly dismissMemory: (memoryKey: string) => Promise<void>
}

export function useHomeData(deps: {
  readonly sourceCount: number
  readonly itemCount: number
  readonly mediaSort?: HomeMediaSort
  readonly peopleDataVersion?: number
  readonly favoritesDataVersion?: number
  readonly collectionsDataVersion?: number
}): UseHomeDataResult {
  const [overview, setOverview] = useState<HomeOverviewResponse | null>(null)
  const [secondary, setSecondary] = useState<HomeSecondaryResponse | null>(null)
  const [loadingOverview, setLoadingOverview] = useState(
    () => typeof window.api?.homeGetOverview === 'function'
  )
  const [loadingSecondary, setLoadingSecondary] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [refreshNonce, setRefreshNonce] = useState(0)

  const overviewReqIdRef = useRef(0)
  const secondaryReqIdRef = useRef(0)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    const ovReqId = ++overviewReqIdRef.current
    const secReqId = ++secondaryReqIdRef.current
    if (typeof window.api?.homeGetOverview !== 'function') {
      return
    }
    void window.api
      .homeGetOverview(deps.mediaSort ? { mediaSort: deps.mediaSort } : {})
      .then((ov) => {
        if (!mountedRef.current || ovReqId !== overviewReqIdRef.current) return
        setError(null)
        setOverview(ov)
        setLoadingOverview(false)

        if (typeof window.api?.homeGetSecondary === 'function' && ov.itemCount > 0) {
          setLoadingSecondary(true)
          void window.api
            .homeGetSecondary({})
            .then((sec) => {
              if (!mountedRef.current || secReqId !== secondaryReqIdRef.current) return
              setSecondary(sec)
              setLoadingSecondary(false)
            })
            .catch(() => {
              if (!mountedRef.current || secReqId !== secondaryReqIdRef.current) return
              setLoadingSecondary(false)
            })
        } else {
          setSecondary({ memories: [], recentDocuments: [], totalDocumentCount: 0 })
          setLoadingSecondary(false)
        }
      })
      .catch((err) => {
        if (!mountedRef.current || ovReqId !== overviewReqIdRef.current) return
        setError(err instanceof Error ? err.message : 'Could not load Home right now.')
        setLoadingOverview(false)
        setLoadingSecondary(false)
      })
  }, [
    deps.sourceCount,
    deps.itemCount,
    deps.mediaSort,
    deps.peopleDataVersion,
    deps.favoritesDataVersion,
    deps.collectionsDataVersion,
    refreshNonce
  ])

  const refreshAll = useCallback(() => {
    setRefreshNonce((n) => n + 1)
  }, [])

  useEffect(() => {
    if (typeof window.api?.onMediaLibraryUpdated !== 'function') return
    let timer: ReturnType<typeof setTimeout> | null = null
    const unsubscribe = window.api.onMediaLibraryUpdated(() => {
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => {
        refreshAll()
      }, 450)
    })
    return () => {
      if (timer) clearTimeout(timer)
      unsubscribe()
    }
  }, [refreshAll])

  const dismissMemory = useCallback(async (memoryKey: string) => {
    setSecondary((prev) =>
      prev
        ? {
            ...prev,
            memories: prev.memories.filter((m) => m.key !== memoryKey)
          }
        : prev
    )
    if (typeof window.api?.homeDismissMemory === 'function') {
      await window.api.homeDismissMemory({ memoryKey })
    }
  }, [])

  return {
    overview,
    secondary,
    loadingOverview,
    loadingSecondary,
    error,
    refreshAll,
    dismissMemory
  }
}
