import { useCallback, useEffect, useRef, useState } from 'react'
import type { ScanJobProgress } from '../../../shared/validation/ipc-schemas'

export interface ScanSearchOptions {
  readonly photos: boolean
  readonly documents: boolean
}

export interface ScanSearchPreparationPlan {
  readonly jobId: number
  readonly options: ScanSearchOptions
  readonly phase: 'waiting' | 'ready' | 'stopped'
}

const BASIC_SEARCH: ScanSearchOptions = { photos: false, documents: false }

function preparationPhase(job: ScanJobProgress): 'waiting' | 'ready' | 'stopped' {
  if (job.status === 'completed') return 'ready'
  if (job.status === 'failed' || job.status === 'cancelled') return 'stopped'
  return 'waiting'
}

export function useScanJobs() {
  const [job, setJob] = useState<ScanJobProgress | null>(null)
  const [selectedRoots, setSelectedRoots] = useState<string[]>([])
  const [actionError, setActionError] = useState<string | null>(null)
  const [searchOptions, setSearchOptions] = useState(BASIC_SEARCH)
  const [searchPreparation, setSearchPreparation] = useState<ScanSearchPreparationPlan | null>(null)

  const latestProgress = useRef<ScanJobProgress | null>(null)

  const applyProgress = useCallback((progress: ScanJobProgress) => {
    latestProgress.current = progress
    setJob(progress)
    const phase = preparationPhase(progress)
    if (phase !== 'waiting') {
      setSearchPreparation((plan) =>
        plan?.jobId === progress.jobId && plan.phase === 'waiting' ? { ...plan, phase } : plan
      )
    }
  }, [])

  useEffect(() => {
    let active = true
    const api = window.api
    if (!api) return

    // Query active or interrupted job on startup; if none, query latest terminal job
    api
      .getActiveScanJob()
      .then((res) => {
        if (active && res.job) {
          setJob(res.job)
          return
        }
        return api.getLatestScanJob?.().then((latestRes) => {
          if (active && latestRes?.job) {
            setJob(latestRes.job)
          }
        })
      })
      .catch((err) => {
        if (active) {
          console.error('Failed to query active/latest scan job:', err)
        }
      })

    // Listen to real-time progress events
    const unsubscribe = api.onScanProgress((progress) => {
      if (active) {
        applyProgress(progress)
      }
    })

    return () => {
      active = false
      unsubscribe()
    }
  }, [applyProgress])

  const selectRoots = useCallback(async (): Promise<boolean> => {
    const api = window.api
    if (!api) return false
    setActionError(null)
    try {
      const res = await api.selectRoots()
      if (!res.cancelled && res.rootPaths.length > 0) {
        setSelectedRoots((roots) => [...new Set([...roots, ...res.rootPaths])])
        return true
      }
      return false
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err))
      return false
    }
  }, [])

  const runScanRoots = useCallback(
    async (rootsToScan: readonly string[], optionsForPrep?: ScanSearchOptions) => {
      const api = window.api
      if (!api || rootsToScan.length === 0) return
      setActionError(null)
      try {
        const res = await api.startScan({ roots: [...rootsToScan] })
        if (res.success && res.job) {
          const startedJob = res.job
          const current = latestProgress.current
          const progress =
            current?.jobId === startedJob.jobId && current.updatedAtMs >= startedJob.updatedAtMs
              ? current
              : startedJob
          applyProgress(progress)
          setSelectedRoots((roots) => roots.filter((root) => !rootsToScan.includes(root)))
          if (optionsForPrep) {
            if (optionsForPrep.photos || optionsForPrep.documents) {
              setSearchPreparation({
                jobId: startedJob.jobId,
                options: optionsForPrep,
                phase: preparationPhase(progress)
              })
            } else {
              setSearchPreparation(null)
            }
            setSearchOptions(BASIC_SEARCH)
          }
        } else if (res.error) {
          setActionError(res.error)
        }
      } catch (err) {
        setActionError(err instanceof Error ? err.message : String(err))
      }
    },
    [applyProgress]
  )

  const startScan = useCallback(async () => {
    await runScanRoots(selectedRoots, searchOptions)
  }, [runScanRoots, selectedRoots, searchOptions])

  const startScanForRoots = useCallback(
    async (roots: readonly string[]) => {
      if (roots.length > 0) {
        await runScanRoots(roots)
        return
      }
      const api = window.api
      if (!api) return
      setActionError(null)
      try {
        const res = await api.selectRoots()
        if (!res.cancelled && res.rootPaths.length > 0) {
          await runScanRoots(res.rootPaths)
        }
      } catch (err) {
        setActionError(err instanceof Error ? err.message : String(err))
      }
    },
    [runScanRoots]
  )

  const pauseScan = useCallback(async () => {
    const api = window.api
    if (!api || !job) return
    setActionError(null)
    try {
      const res = await api.pauseScan(job.jobId)
      if (res.job) setJob(res.job)
      if (res.error) setActionError(res.error)
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err))
    }
  }, [job])

  const resumeScan = useCallback(async () => {
    const api = window.api
    if (!api || !job) return
    setActionError(null)
    try {
      const res = await api.resumeScan(job.jobId)
      if (res.job) setJob(res.job)
      if (res.error) setActionError(res.error)
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err))
    }
  }, [job])

  const cancelScan = useCallback(async () => {
    const api = window.api
    if (!api || !job) return
    setActionError(null)
    try {
      const res = await api.cancelScan(job.jobId)
      if (res.job) applyProgress(res.job)
      if (res.error) setActionError(res.error)
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err))
    }
  }, [applyProgress, job])

  const dismissJob = useCallback(async (jobId: number) => {
    const api = window.api
    if (!api) return
    try {
      if (api.dismissScanJob) {
        await api.dismissScanJob(jobId)
      }
      setJob(null)
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err))
    }
  }, [])

  const clearRoots = useCallback(() => {
    setSelectedRoots([])
    setSearchOptions(BASIC_SEARCH)
    setActionError(null)
  }, [])

  const clearJob = useCallback(() => {
    setJob(null)
    setActionError(null)
  }, [])

  return {
    job,
    selectedRoots,
    searchOptions,
    setSearchOptions,
    searchPreparation,
    dismissSearchPreparation: () => setSearchPreparation(null),
    actionError,
    selectRoots,
    startScan,
    startScanForRoots,
    pauseScan,
    resumeScan,
    cancelScan,
    dismissJob,
    clearRoots,
    clearJob
  }
}
