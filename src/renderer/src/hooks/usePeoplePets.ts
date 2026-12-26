import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  IdentityDetailDto,
  IdentityFilter,
  IdentityPhotoItemDto,
  IdentitySortOrder,
  IdentitySummaryDto,
  PeopleActionResponse,
  PeopleAddRelationshipRequest,
  PeopleAssignObservationRequest,
  PeopleCreateIdentityRequest,
  PeopleMergeIdentitiesRequest,
  PeopleModelStatusDto,
  PeopleReclassifyIdentityRequest,
  PeopleRecognitionProgressDto,
  PeopleReviewQueueItem,
  PeopleSetExecutionPrefRequest,
  PeopleSetPhotoDateRequest,
  PeopleSplitObservationsRequest,
  PeopleUpdateIdentityRequest
} from '../../../shared/validation/people-ipc-schemas'

export interface UsePeoplePetsResult {
  readonly identities: readonly IdentitySummaryDto[]
  readonly counts: {
    readonly everyone: number
    readonly people: number
    readonly pets: number
    readonly unnamed: number
    readonly needsReview: number
  }
  readonly filter: IdentityFilter
  readonly searchQuery: string
  readonly includeHidden: boolean
  readonly loading: boolean
  readonly error: string | null
  readonly notice: string | null
  readonly canUndo: boolean
  readonly selectedIdentity: IdentityDetailDto | null
  readonly datedPhotos: readonly IdentityPhotoItemDto[]
  readonly unknownDatePhotos: readonly IdentityPhotoItemDto[]
  readonly totalDatedCount: number
  readonly totalUnknownDateCount: number
  readonly sortOrder: IdentitySortOrder
  readonly confirmedOnly: boolean
  readonly photosLoading: boolean
  readonly reviewItems: readonly PeopleReviewQueueItem[]
  readonly reviewTotalCount: number
  readonly modelStatus: PeopleModelStatusDto | null
  readonly recognitionProgress: PeopleRecognitionProgressDto | null
  readonly setFilter: (next: IdentityFilter) => void
  readonly setSearchQuery: (query: string) => void
  readonly setIncludeHidden: (next: boolean) => void
  readonly setSortOrder: (next: IdentitySortOrder) => void
  readonly setConfirmedOnly: (next: boolean) => void
  readonly refreshAll: () => Promise<void>
  readonly selectIdentity: (identityId: string | null) => Promise<void>
  readonly createIdentity: (
    req: PeopleCreateIdentityRequest
  ) => Promise<PeopleActionResponse | null>
  readonly updateIdentity: (
    req: PeopleUpdateIdentityRequest
  ) => Promise<PeopleActionResponse | null>
  readonly addRelationship: (
    req: PeopleAddRelationshipRequest
  ) => Promise<PeopleActionResponse | null>
  readonly removeRelationship: (relationshipId: number) => Promise<PeopleActionResponse | null>
  readonly assignObservation: (
    req: PeopleAssignObservationRequest
  ) => Promise<PeopleActionResponse | null>
  readonly bulkConfirmObservations: (
    observationIds: readonly string[],
    identityId: string
  ) => Promise<PeopleActionResponse | null>
  readonly mergeIdentities: (
    req: PeopleMergeIdentitiesRequest
  ) => Promise<PeopleActionResponse | null>
  readonly reclassifyIdentity: (
    req: PeopleReclassifyIdentityRequest
  ) => Promise<PeopleActionResponse | null>
  readonly splitObservations: (
    req: PeopleSplitObservationsRequest
  ) => Promise<PeopleActionResponse | null>
  readonly deleteIdentity: (identityId: string) => Promise<PeopleActionResponse | null>
  readonly setPhotoUserDate: (
    req: PeopleSetPhotoDateRequest
  ) => Promise<PeopleActionResponse | null>
  readonly undoLastAction: () => Promise<void>
  readonly downloadModels: () => Promise<PeopleModelStatusDto | null>
  readonly importModelsFromFolder: () => Promise<void>
  readonly cancelModelDownload: () => Promise<void>
  readonly setExecutionProvider: (
    provider: PeopleSetExecutionPrefRequest['executionProvider']
  ) => Promise<void>
  readonly startRecognition: (scopeMode?: 'all' | 'human' | 'pet' | 'incremental') => Promise<void>
  readonly pauseRecognition: () => Promise<void>
  readonly resumeRecognition: () => Promise<void>
  readonly cancelRecognition: () => Promise<void>
  readonly clearNotice: () => void
  readonly clearError: () => void
}

const DEFAULT_COUNTS = {
  everyone: 0,
  people: 0,
  pets: 0,
  unnamed: 0,
  needsReview: 0
}

export interface UsePeoplePetsOptions {
  readonly onDataChanged?: () => void
}

export function usePeoplePets(options: UsePeoplePetsOptions = {}): UsePeoplePetsResult {
  const { onDataChanged } = options
  const onDataChangedRef = useRef(onDataChanged)
  useEffect(() => {
    onDataChangedRef.current = onDataChanged
  }, [onDataChanged])

  const [identities, setIdentities] = useState<readonly IdentitySummaryDto[]>([])
  const [counts, setCounts] = useState(DEFAULT_COUNTS)
  const [filter, setFilter] = useState<IdentityFilter>('everyone')
  const [searchQuery, setSearchQuery] = useState('')
  const [includeHidden, setIncludeHidden] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [canUndo, setCanUndo] = useState(false)

  const [selectedIdentityId, setSelectedIdentityId] = useState<string | null>(null)
  const [selectedIdentity, setSelectedIdentity] = useState<IdentityDetailDto | null>(null)
  const [datedPhotos, setDatedPhotos] = useState<readonly IdentityPhotoItemDto[]>([])
  const [unknownDatePhotos, setUnknownDatePhotos] = useState<readonly IdentityPhotoItemDto[]>([])
  const [totalDatedCount, setTotalDatedCount] = useState(0)
  const [totalUnknownDateCount, setTotalUnknownDateCount] = useState(0)
  const [sortOrder, setSortOrder] = useState<IdentitySortOrder>('oldest_first')
  const [confirmedOnly, setConfirmedOnly] = useState(false)
  const [photosLoading, setPhotosLoading] = useState(false)

  const [reviewItems, setReviewItems] = useState<readonly PeopleReviewQueueItem[]>([])
  const [reviewTotalCount, setReviewTotalCount] = useState(0)

  const [modelStatus, setModelStatus] = useState<PeopleModelStatusDto | null>(null)
  const [recognitionProgress, setRecognitionProgress] =
    useState<PeopleRecognitionProgressDto | null>(null)

  const listSeqRef = useRef(0)
  const detailSeqRef = useRef(0)
  const mutationInFlightRef = useRef(0)
  const selectedIdentityIdRef = useRef<string | null>(null)

  useEffect(() => {
    selectedIdentityIdRef.current = selectedIdentityId
  }, [selectedIdentityId])

  const loadIdentities = useCallback(
    async (opts?: { readonly silent?: boolean }) => {
      if (!window.api?.listIdentities) {
        setLoading(false)
        return
      }
      const seq = ++listSeqRef.current
      if (!opts?.silent) {
        setLoading(true)
      }
      try {
        const res = await window.api.listIdentities({
          filter,
          query: searchQuery.trim() || undefined,
          includeHidden,
          limit: 200
        })
        if (seq !== listSeqRef.current) return
        setIdentities(res.items)
        setCounts(res.counts)
        if (typeof res.canUndo === 'boolean') {
          setCanUndo(res.canUndo)
        }
      } catch (err: unknown) {
        if (seq !== listSeqRef.current) return
        setError(err instanceof Error ? err.message : 'Unable to load People & Pets profiles.')
      } finally {
        if (seq === listSeqRef.current && !opts?.silent) {
          setLoading(false)
        }
      }
    },
    [filter, searchQuery, includeHidden]
  )

  const loadIdentitiesRef = useRef(loadIdentities)
  useEffect(() => {
    loadIdentitiesRef.current = loadIdentities
  }, [loadIdentities])

  const loadSelectedIdentityData = useCallback(
    async (identityId: string | null) => {
      const seq = ++detailSeqRef.current
      if (!identityId || !window.api?.getIdentityDetail || !window.api?.getIdentityPhotos) {
        setSelectedIdentity(null)
        setDatedPhotos([])
        setUnknownDatePhotos([])
        setTotalDatedCount(0)
        setTotalUnknownDateCount(0)
        setReviewItems([])
        setReviewTotalCount(0)
        return
      }
      setPhotosLoading(true)
      try {
        const [detailRes, photosRes, reviewRes] = await Promise.all([
          window.api.getIdentityDetail(identityId),
          window.api.getIdentityPhotos({
            identityId,
            sortOrder,
            confirmedOnly,
            limit: 200
          }),
          window.api.getPeopleReviewQueue
            ? window.api.getPeopleReviewQueue({ identityId, limit: 50 })
            : Promise.resolve({ items: [], totalCount: 0 })
        ])
        if (seq !== detailSeqRef.current) return
        if (!detailRes.identity) {
          setSelectedIdentityId(null)
          setSelectedIdentity(null)
          return
        }
        setSelectedIdentity(detailRes.identity)
        setDatedPhotos(photosRes.datedPhotos)
        setUnknownDatePhotos(photosRes.unknownDatePhotos)
        setTotalDatedCount(photosRes.totalDatedCount)
        setTotalUnknownDateCount(photosRes.totalUnknownDateCount)
        setReviewItems(reviewRes.items)
        setReviewTotalCount(reviewRes.totalCount)
      } catch (err: unknown) {
        if (seq !== detailSeqRef.current) return
        setError(err instanceof Error ? err.message : 'Unable to load individual gallery.')
      } finally {
        if (seq === detailSeqRef.current) {
          setPhotosLoading(false)
        }
      }
    },
    [sortOrder, confirmedOnly]
  )

  const refreshAll = useCallback(async () => {
    await loadIdentities()
    const currentId = selectedIdentityIdRef.current
    if (currentId) {
      await loadSelectedIdentityData(currentId)
    }
  }, [loadIdentities, loadSelectedIdentityData])

  useEffect(() => {
    let cancelled = false
    if (!window.api?.listIdentities) return
    const seq = ++listSeqRef.current
    window.api
      .listIdentities({
        filter,
        query: searchQuery.trim() || undefined,
        includeHidden,
        limit: 200
      })
      .then((res) => {
        if (cancelled || seq !== listSeqRef.current) return
        setIdentities(res.items)
        setCounts(res.counts)
        if (typeof res.canUndo === 'boolean') {
          setCanUndo(res.canUndo)
        }
        setLoading(false)
      })
      .catch((err: unknown) => {
        if (cancelled || seq !== listSeqRef.current) return
        setError(err instanceof Error ? err.message : 'Unable to load People & Pets profiles.')
        setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [filter, searchQuery, includeHidden])

  useEffect(() => {
    let cancelled = false
    if (!selectedIdentityId || !window.api?.getIdentityDetail || !window.api?.getIdentityPhotos) {
      return
    }
    const seq = ++detailSeqRef.current
    Promise.all([
      window.api.getIdentityDetail(selectedIdentityId),
      window.api.getIdentityPhotos({
        identityId: selectedIdentityId,
        sortOrder,
        confirmedOnly,
        limit: 200
      }),
      window.api.getPeopleReviewQueue
        ? window.api.getPeopleReviewQueue({ identityId: selectedIdentityId, limit: 50 })
        : Promise.resolve({ items: [], totalCount: 0 })
    ])
      .then(([detailRes, photosRes, reviewRes]) => {
        if (cancelled || seq !== detailSeqRef.current) return
        if (!detailRes.identity) {
          setSelectedIdentityId(null)
          setSelectedIdentity(null)
          return
        }
        setSelectedIdentity(detailRes.identity)
        setDatedPhotos(photosRes.datedPhotos)
        setUnknownDatePhotos(photosRes.unknownDatePhotos)
        setTotalDatedCount(photosRes.totalDatedCount)
        setTotalUnknownDateCount(photosRes.totalUnknownDateCount)
        setReviewItems(reviewRes.items)
        setReviewTotalCount(reviewRes.totalCount)
      })
      .catch((err: unknown) => {
        if (cancelled || seq !== detailSeqRef.current) return
        setError(err instanceof Error ? err.message : 'Unable to load individual gallery.')
      })
    return () => {
      cancelled = true
    }
  }, [selectedIdentityId, sortOrder, confirmedOnly])

  useEffect(() => {
    if (!window.api?.getPeopleModelStatus || !window.api?.getPeopleIndexProgress) return
    void window.api
      .getPeopleModelStatus()
      .then(setModelStatus)
      .catch(() => {})
    void window.api
      .getPeopleIndexProgress()
      .then(setRecognitionProgress)
      .catch(() => {})
    const offStatus = window.api.onPeopleModelStatus?.((status) => {
      setModelStatus(status)
    })
    const offProgress = window.api.onPeopleIndexProgress?.((progress) => {
      setRecognitionProgress(progress)
      if (
        mutationInFlightRef.current === 0 &&
        (progress.status === 'completed' ||
          (progress.processedPhotos > 0 && progress.processedPhotos % 10 === 0))
      ) {
        void loadIdentitiesRef.current({ silent: true })
      }
    })
    return () => {
      offStatus?.()
      offProgress?.()
    }
  }, [])

  const selectIdentity = useCallback(async (identityId: string | null) => {
    detailSeqRef.current++
    selectedIdentityIdRef.current = identityId
    setSelectedIdentityId(identityId)
    if (!identityId) {
      setSelectedIdentity(null)
      setDatedPhotos([])
      setUnknownDatePhotos([])
      setTotalDatedCount(0)
      setTotalUnknownDateCount(0)
      setReviewItems([])
      setReviewTotalCount(0)
    }
  }, [])

  const runMutation = useCallback(
    async (
      fn: () => Promise<PeopleActionResponse>,
      options?: { readonly undoable?: boolean; readonly openIdentityId?: string | null }
    ): Promise<PeopleActionResponse | null> => {
      setError(null)
      mutationInFlightRef.current++
      try {
        const res = await fn()
        if (!res.success) {
          setError(res.error ?? 'Operation could not be completed.')
          return res
        }
        if (typeof res.canUndo === 'boolean') {
          setCanUndo(res.canUndo)
        } else if (options?.undoable) {
          setCanUndo(true)
        }
        if (res.summary) {
          setNotice(res.summary)
        }
        if (options?.openIdentityId !== undefined) {
          selectedIdentityIdRef.current = options.openIdentityId
          setSelectedIdentityId(options.openIdentityId)
        }
        await loadIdentities({ silent: true })
        const targetId =
          options?.openIdentityId !== undefined
            ? options.openIdentityId
            : selectedIdentityIdRef.current
        if (targetId) {
          await loadSelectedIdentityData(targetId)
        }
        onDataChangedRef.current?.()
        return res
      } catch (err: unknown) {
        setError(err instanceof Error ? err.message : 'Unable to save change.')
        return null
      } finally {
        mutationInFlightRef.current = Math.max(0, mutationInFlightRef.current - 1)
      }
    },
    [loadIdentities, loadSelectedIdentityData]
  )

  const createIdentity = useCallback(
    (req: PeopleCreateIdentityRequest) =>
      runMutation(async () => {
        if (!window.api?.createIdentity) return { success: false, error: 'Unavailable' }
        return window.api.createIdentity(req)
      }),
    [runMutation]
  )

  const updateIdentity = useCallback(
    (req: PeopleUpdateIdentityRequest) =>
      runMutation(
        async () => {
          if (!window.api?.updateIdentity) return { success: false, error: 'Unavailable' }
          return window.api.updateIdentity(req)
        },
        { undoable: true }
      ),
    [runMutation]
  )

  const addRelationship = useCallback(
    (req: PeopleAddRelationshipRequest) =>
      runMutation(
        async () => {
          if (!window.api?.addRelationship) return { success: false, error: 'Unavailable' }
          return window.api.addRelationship(req)
        },
        { undoable: true }
      ),
    [runMutation]
  )

  const removeRelationship = useCallback(
    (relationshipId: number) =>
      runMutation(
        async () => {
          if (!window.api?.removeRelationship) return { success: false, error: 'Unavailable' }
          return window.api.removeRelationship(relationshipId)
        },
        { undoable: true }
      ),
    [runMutation]
  )

  const assignObservation = useCallback(
    (req: PeopleAssignObservationRequest) =>
      runMutation(
        async () => {
          if (!window.api?.assignObservation) return { success: false, error: 'Unavailable' }
          return window.api.assignObservation(req)
        },
        { undoable: true }
      ),
    [runMutation]
  )

  const bulkConfirmObservations = useCallback(
    (observationIds: readonly string[], identityId: string) =>
      runMutation(
        async () => {
          if (!window.api?.bulkConfirmObservations) return { success: false, error: 'Unavailable' }
          return window.api.bulkConfirmObservations({
            observationIds: [...observationIds],
            identityId
          })
        },
        { undoable: true }
      ),
    [runMutation]
  )

  const mergeIdentities = useCallback(
    (req: PeopleMergeIdentitiesRequest) =>
      runMutation(
        async () => {
          if (!window.api?.mergeIdentities) return { success: false, error: 'Unavailable' }
          return window.api.mergeIdentities(req)
        },
        {
          undoable: true,
          openIdentityId:
            selectedIdentityId === req.sourceIdentityId ? req.targetIdentityId : selectedIdentityId
        }
      ),
    [runMutation, selectedIdentityId]
  )

  const reclassifyIdentity = useCallback(
    (req: PeopleReclassifyIdentityRequest) =>
      runMutation(
        async () => {
          if (!window.api?.reclassifyIdentity) return { success: false, error: 'Unavailable' }
          return window.api.reclassifyIdentity(req)
        },
        { undoable: true }
      ),
    [runMutation]
  )

  const splitObservations = useCallback(
    (req: PeopleSplitObservationsRequest) =>
      runMutation(
        async () => {
          if (!window.api?.splitObservations) return { success: false, error: 'Unavailable' }
          return window.api.splitObservations(req)
        },
        { undoable: true }
      ),
    [runMutation]
  )

  const deleteIdentity = useCallback(
    (identityId: string) =>
      runMutation(
        async () => {
          if (!window.api?.deleteIdentity) return { success: false, error: 'Unavailable' }
          return window.api.deleteIdentity(identityId)
        },
        {
          undoable: true,
          openIdentityId: selectedIdentityId === identityId ? null : selectedIdentityId
        }
      ),
    [runMutation, selectedIdentityId]
  )

  const setPhotoUserDate = useCallback(
    (req: PeopleSetPhotoDateRequest) =>
      runMutation(
        async () => {
          if (!window.api?.setPhotoUserDate) return { success: false, error: 'Unavailable' }
          return window.api.setPhotoUserDate(req)
        },
        { undoable: true }
      ),
    [runMutation]
  )

  const undoLastAction = useCallback(async () => {
    if (!window.api?.undoPeopleAction) return
    setError(null)
    mutationInFlightRef.current++
    try {
      const res = await window.api.undoPeopleAction()
      if (typeof res.canUndo === 'boolean') {
        setCanUndo(res.canUndo)
      }
      if (!res.undone) {
        setCanUndo(false)
        setNotice(res.error ?? 'Nothing left to undo.')
        return
      }
      setNotice(res.summary ? `Undid: ${res.summary}` : 'Undid the last change.')
      await refreshAll()
      onDataChangedRef.current?.()
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Unable to undo.')
    } finally {
      mutationInFlightRef.current = Math.max(0, mutationInFlightRef.current - 1)
    }
  }, [refreshAll])

  const downloadModels = useCallback(async (): Promise<PeopleModelStatusDto | null> => {
    if (!window.api?.downloadPeopleModels) return null
    setError(null)
    try {
      const status = await window.api.downloadPeopleModels()
      setModelStatus(status)
      return status
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Model download failed.')
      return null
    }
  }, [])

  const importModelsFromFolder = useCallback(async () => {
    if (!window.api?.importPeopleModelsFromFolder) return
    setError(null)
    try {
      const status = await window.api.importPeopleModelsFromFolder()
      setModelStatus(status)
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Model import failed.')
    }
  }, [])

  const cancelModelDownload = useCallback(async () => {
    if (!window.api?.cancelPeopleModelDownload) return
    try {
      const status = await window.api.cancelPeopleModelDownload()
      setModelStatus(status)
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Unable to cancel model download.')
    }
  }, [])

  const setExecutionProvider = useCallback(
    async (executionProvider: PeopleSetExecutionPrefRequest['executionProvider']) => {
      if (!window.api?.setPeopleExecutionProvider) return
      try {
        const status = await window.api.setPeopleExecutionProvider({ executionProvider })
        setModelStatus(status)
      } catch (err: unknown) {
        setError(err instanceof Error ? err.message : 'Unable to change processor setting.')
      }
    },
    []
  )

  const startRecognition = useCallback(
    async (scopeMode: 'all' | 'human' | 'pet' | 'incremental' = 'all') => {
      if (!window.api?.startPeopleIndexing) return
      setError(null)
      try {
        const prog = await window.api.startPeopleIndexing({ scopeMode })
        setRecognitionProgress(prog)
      } catch (err: unknown) {
        setError(err instanceof Error ? err.message : 'Could not start people & pets analysis.')
      }
    },
    []
  )

  const pauseRecognition = useCallback(async () => {
    if (!window.api?.pausePeopleIndexing) return
    try {
      const prog = await window.api.pausePeopleIndexing()
      setRecognitionProgress(prog)
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Unable to pause people & pets analysis.')
    }
  }, [])

  const resumeRecognition = useCallback(async () => {
    if (!window.api?.resumePeopleIndexing) return
    try {
      const prog = await window.api.resumePeopleIndexing()
      setRecognitionProgress(prog)
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Unable to resume people & pets analysis.')
    }
  }, [])

  const cancelRecognition = useCallback(async () => {
    if (!window.api?.cancelPeopleIndexing) return
    try {
      const prog = await window.api.cancelPeopleIndexing()
      setRecognitionProgress(prog)
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Unable to stop people & pets analysis.')
    }
  }, [])

  return {
    identities,
    counts,
    filter,
    searchQuery,
    includeHidden,
    loading,
    error,
    notice,
    canUndo,
    selectedIdentity,
    datedPhotos,
    unknownDatePhotos,
    totalDatedCount,
    totalUnknownDateCount,
    sortOrder,
    confirmedOnly,
    photosLoading,
    reviewItems,
    reviewTotalCount,
    modelStatus,
    recognitionProgress,
    setFilter,
    setSearchQuery,
    setIncludeHidden,
    setSortOrder,
    setConfirmedOnly,
    refreshAll,
    selectIdentity,
    createIdentity,
    updateIdentity,
    addRelationship,
    removeRelationship,
    assignObservation,
    bulkConfirmObservations,
    mergeIdentities,
    reclassifyIdentity,
    splitObservations,
    deleteIdentity,
    setPhotoUserDate,
    undoLastAction,
    downloadModels,
    importModelsFromFolder,
    cancelModelDownload,
    setExecutionProvider,
    startRecognition,
    pauseRecognition,
    resumeRecognition,
    cancelRecognition,
    clearNotice: () => setNotice(null),
    clearError: () => setError(null)
  }
}
