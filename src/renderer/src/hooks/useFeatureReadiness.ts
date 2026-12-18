import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  DOC_SEMANTIC_MODEL_TOTAL_BYTES,
  OCR_MODEL_TOTAL_BYTES,
  PEOPLE_MODELS_TOTAL_BYTES,
  PHOTO_SEMANTIC_MODEL_TOTAL_BYTES
} from '../../../shared/constants/document-model-manifests'
import type {
  DocSemanticModelStatusDto,
  DocumentExtractionProgressDto,
  DocumentOcrProgressDto,
  DocumentSemanticProgressDto,
  OcrModelStatusDto
} from '../../../shared/validation/document-schemas'
import type {
  SemanticIndexProgressResponse,
  SemanticModelStatusResponse
} from '../../../shared/validation/ipc-schemas'
import type {
  PeopleRecognitionProgressDto,
  PeopleModelStatusDto
} from '../../../shared/validation/people-ipc-schemas'
import {
  classifyFeatureError,
  formatBytesTransfer,
  type FeatureId,
  type FeatureReadinessItem
} from '../utils/feature-status'
import {
  getDocumentSearchSetupController,
  runAndAwaitTerminal,
  type DocumentSetupSnapshot
} from './document-search-setup'

export type OnboardingStatus = 'pending' | 'completed' | 'skipped'

export interface ConsumerFeaturePreferences {
  readonly onboardingStatus: OnboardingStatus
  readonly photoSearchEnabled: boolean
  readonly peoplePetsEnabled: boolean
  readonly documentSearchEnabled: boolean
  readonly scannedOcrEnabled: boolean
}

export const CONSUMER_FEATURES_STORAGE_KEY = 'pv.consumer.features.v1'

const DEFAULT_PREFERENCES: ConsumerFeaturePreferences = {
  onboardingStatus: 'pending',
  photoSearchEnabled: false,
  peoplePetsEnabled: false,
  documentSearchEnabled: false,
  scannedOcrEnabled: false
}

const MAX_TRANSIENT_RETRIES = 2
const RETRY_BASE_DELAY_MS = 2000

function readStoredPreferences(): ConsumerFeaturePreferences {
  if (typeof window === 'undefined') return DEFAULT_PREFERENCES
  try {
    const raw = window.localStorage.getItem(CONSUMER_FEATURES_STORAGE_KEY)
    if (!raw) return DEFAULT_PREFERENCES
    const parsed = JSON.parse(raw) as Partial<ConsumerFeaturePreferences>
    return {
      onboardingStatus:
        parsed.onboardingStatus === 'completed' || parsed.onboardingStatus === 'skipped'
          ? parsed.onboardingStatus
          : 'pending',
      photoSearchEnabled: Boolean(parsed.photoSearchEnabled),
      peoplePetsEnabled: Boolean(parsed.peoplePetsEnabled),
      documentSearchEnabled: Boolean(parsed.documentSearchEnabled),
      scannedOcrEnabled: Boolean(parsed.scannedOcrEnabled)
    }
  } catch {
    return DEFAULT_PREFERENCES
  }
}

function writeStoredPreferences(next: ConsumerFeaturePreferences): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(CONSUMER_FEATURES_STORAGE_KEY, JSON.stringify(next))
  } catch {
    // Ignore restricted storage environments
  }
}

export interface FeatureReadinessState {
  readonly preferences: ConsumerFeaturePreferences
  readonly features: Record<FeatureId, FeatureReadinessItem>
  readonly featureList: readonly FeatureReadinessItem[]
  readonly anyActive: boolean
  readonly anyFailed: boolean
  readonly remainingDownloadBytesFor: (selection: {
    readonly photoSearch: boolean
    readonly peoplePets: boolean
    readonly documentSearch: boolean
    readonly scannedOcr: boolean
  }) => number
  readonly setOnboardingStatus: (status: OnboardingStatus) => void
  readonly updateFeaturePreferences: (partial: Partial<ConsumerFeaturePreferences>) => void
  readonly refreshStatuses: () => Promise<void>
  readonly startAuthorizedFeatures: (selection?: {
    readonly photoSearch?: boolean
    readonly peoplePets?: boolean
    readonly documentSearch?: boolean
    readonly scannedOcr?: boolean
  }) => Promise<void>
  readonly enableFeature: (id: FeatureId) => Promise<void>
  readonly disableFeature: (id: FeatureId) => void
  readonly retryFeature: (id: FeatureId) => Promise<void>
  readonly retryAllFailed: () => Promise<void>
}

export function useFeatureReadiness(options?: {
  readonly sourceCount?: number
  readonly completedScanJobId?: number | null
}): FeatureReadinessState {
  const sourceCount = options?.sourceCount ?? 0
  const completedScanJobId = options?.completedScanJobId ?? null
  const [preferences, setPreferences] = useState<ConsumerFeaturePreferences>(() =>
    readStoredPreferences()
  )
  const [photoModel, setPhotoModel] = useState<SemanticModelStatusResponse | null>(null)
  const [photoIndex, setPhotoIndex] = useState<SemanticIndexProgressResponse | null>(null)
  const [peopleModel, setPeopleModel] = useState<PeopleModelStatusDto | null>(null)
  const [peopleIndex, setPeopleIndex] = useState<PeopleRecognitionProgressDto | null>(null)
  const [docModel, setDocModel] = useState<DocSemanticModelStatusDto | null>(null)
  const [ocrModel, setOcrModel] = useState<OcrModelStatusDto | null>(null)
  const [extProgress, setExtProgress] = useState<DocumentExtractionProgressDto | null>(null)
  const [ocrProgress, setOcrProgress] = useState<DocumentOcrProgressDto | null>(null)
  const [docSemProgress, setDocSemProgress] = useState<DocumentSemanticProgressDto | null>(null)
  const [triggerErrors, setTriggerErrors] = useState<Partial<Record<FeatureId, string>>>({})
  const docController = useMemo(() => getDocumentSearchSetupController(), [])
  const [docSetupSnap, setDocSetupSnap] = useState<DocumentSetupSnapshot>(() =>
    docController.getSnapshot()
  )

  const prefsRef = useRef(preferences)
  useEffect(() => {
    prefsRef.current = preferences
  }, [preferences])

  const retryCountsRef = useRef<Record<FeatureId, number>>({
    photoSearch: 0,
    peoplePets: 0,
    documentSearch: 0,
    scannedOcr: 0
  })
  const lastAutoScanJobRef = useRef<number | null>(null)
  const retryTimersRef = useRef<Partial<Record<FeatureId, ReturnType<typeof setTimeout>>>>({})

  const persistPrefs = useCallback(
    (updater: (prev: ConsumerFeaturePreferences) => ConsumerFeaturePreferences) => {
      setPreferences((prev) => {
        const next = updater(prev)
        prefsRef.current = next
        writeStoredPreferences(next)
        return next
      })
    },
    []
  )

  const setOnboardingStatus = useCallback(
    (status: OnboardingStatus) => {
      persistPrefs((prev) => ({ ...prev, onboardingStatus: status }))
    },
    [persistPrefs]
  )

  const updateFeaturePreferences = useCallback(
    (partial: Partial<ConsumerFeaturePreferences>) => {
      persistPrefs((prev) => ({ ...prev, ...partial }))
    },
    [persistPrefs]
  )

  const refreshStatuses = useCallback(async () => {
    const api = window.api
    if (!api) return
    const [pMod, pIdx, peMod, peIdx, dMod, oMod, extP, oProg, dsProg] = await Promise.all([
      api.getSemanticModelStatus?.().catch(() => null) ?? Promise.resolve(null),
      api.getSemanticIndexProgress?.().catch(() => null) ?? Promise.resolve(null),
      api.getPeopleModelStatus?.().catch(() => null) ?? Promise.resolve(null),
      api.getPeopleIndexProgress?.().catch(() => null) ?? Promise.resolve(null),
      api.getDocSemanticModelStatus?.().catch(() => null) ?? Promise.resolve(null),
      api.getOcrModelStatus?.().catch(() => null) ?? Promise.resolve(null),
      api.getDocumentExtractionProgress?.().catch(() => null) ?? Promise.resolve(null),
      api.getDocumentOcrProgress?.().catch(() => null) ?? Promise.resolve(null),
      api.getDocumentSemanticProgress?.().catch(() => null) ?? Promise.resolve(null)
    ])
    if (pMod) setPhotoModel(pMod)
    if (pIdx) setPhotoIndex(pIdx)
    if (peMod) setPeopleModel(peMod)
    if (peIdx) setPeopleIndex(peIdx)
    if (dMod) setDocModel(dMod)
    if (oMod) setOcrModel(oMod)
    if (extP) setExtProgress(extP)
    if (oProg) setOcrProgress(oProg)
    if (dsProg) setDocSemProgress(dsProg)
  }, [])

  const mountedRef = useRef(true)
  const inFlightRef = useRef<{
    photoSearch: boolean
    peoplePets: boolean
    documentSearch: boolean
  }>({ photoSearch: false, peoplePets: false, documentSearch: false })

  useEffect(() => {
    mountedRef.current = true
    let active = true
    const api = window.api
    if (!api) return
    queueMicrotask(() => {
      if (active) void refreshStatuses()
    })
    const unsubs: Array<(() => void) | undefined> = [
      api.onSemanticModelStatus?.((s) => active && setPhotoModel(s)),
      api.onSemanticIndexProgress?.((p) => active && setPhotoIndex(p)),
      api.onPeopleModelStatus?.((s) => active && setPeopleModel(s)),
      api.onPeopleIndexProgress?.((p) => active && setPeopleIndex(p)),
      api.onDocSemanticModelStatus?.((s) => active && setDocModel(s)),
      api.onOcrModelStatus?.((s) => active && setOcrModel(s)),
      api.onDocumentExtractionProgress?.((p) => active && setExtProgress(p)),
      api.onDocumentOcrProgress?.((p) => active && setOcrProgress(p)),
      api.onDocumentSemanticProgress?.((p) => active && setDocSemProgress(p)),
      docController.subscribe((snap) => active && setDocSetupSnap(snap))
    ]
    return () => {
      active = false
      mountedRef.current = false
      for (const unsub of unsubs) unsub?.()
      for (const t of Object.values(retryTimersRef.current)) {
        if (t) clearTimeout(t)
      }
      retryTimersRef.current = {}
    }
  }, [docController, refreshStatuses])

  const isFeatureEnabledInPrefs = useCallback((id: FeatureId): boolean => {
    const p = prefsRef.current
    if (id === 'photoSearch') return p.photoSearchEnabled
    if (id === 'peoplePets') return p.peoplePetsEnabled
    if (id === 'documentSearch') return p.documentSearchEnabled
    return p.scannedOcrEnabled
  }, [])

  const clearRetryTimer = useCallback((id: FeatureId) => {
    const existing = retryTimersRef.current[id]
    if (existing) {
      clearTimeout(existing)
      delete retryTimersRef.current[id]
    }
  }, [])

  const setFeatureError = useCallback((id: FeatureId, err: string | null) => {
    if (!mountedRef.current) return
    setTriggerErrors((prev) => {
      if (err === null) {
        if (!(id in prev)) return prev
        const next = { ...prev }
        delete next[id]
        return next
      }
      return { ...prev, [id]: err }
    })
  }, [])

  const scheduleTransientRetry = useCallback(
    (id: FeatureId, rawError: string, runner: () => Promise<void>) => {
      if (!mountedRef.current || !isFeatureEnabledInPrefs(id)) return
      const classified = classifyFeatureError(rawError)
      if (!classified.isTransient) return
      const attempts = retryCountsRef.current[id]
      if (attempts >= MAX_TRANSIENT_RETRIES) return
      retryCountsRef.current[id] = attempts + 1
      clearRetryTimer(id)
      retryTimersRef.current[id] = setTimeout(
        () => {
          delete retryTimersRef.current[id]
          if (!mountedRef.current || !isFeatureEnabledInPrefs(id)) return
          void runner()
        },
        RETRY_BASE_DELAY_MS * Math.pow(2, attempts)
      )
    },
    [clearRetryTimer, isFeatureEnabledInPrefs]
  )

  const runPhotoSearchSetupRef = useRef<(() => Promise<void>) | null>(null)
  const runPeoplePetsSetupRef = useRef<(() => Promise<void>) | null>(null)
  const runDocumentSetupRef = useRef<
    ((includeOcr: boolean, isRetry?: boolean) => Promise<void>) | null
  >(null)

  const runPhotoSearchSetup = useCallback(async () => {
    const api = window.api
    if (!api || inFlightRef.current.photoSearch || !isFeatureEnabledInPrefs('photoSearch')) return
    inFlightRef.current.photoSearch = true
    setFeatureError('photoSearch', null)
    try {
      const current = await api.getSemanticModelStatus?.()
      if (!mountedRef.current || !isFeatureEnabledInPrefs('photoSearch')) return
      if (current) setPhotoModel(current)
      const model =
        current?.state === 'ready'
          ? current
          : typeof api.downloadSemanticModel === 'function'
            ? await runAndAwaitTerminal(
                api.onSemanticModelStatus?.bind(api),
                () => api.downloadSemanticModel(),
                (s) => s?.state !== 'installing'
              )
            : null
      if (!mountedRef.current || !isFeatureEnabledInPrefs('photoSearch')) return
      if (model) setPhotoModel(model)
      if (model?.state !== 'ready') {
        const msg = model?.error ?? 'Model directory does not exist'
        setFeatureError('photoSearch', msg)
        scheduleTransientRetry('photoSearch', msg, async () => {
          await runPhotoSearchSetupRef.current?.()
        })
        return
      }
      retryCountsRef.current.photoSearch = 0
      const page = await api
        .getPhotosPage?.({ offset: 0, limit: 1, mediaKindFilter: 'photo' })
        .catch(() => ({ totalCount: 0 }))
      if (!mountedRef.current || !isFeatureEnabledInPrefs('photoSearch')) return
      if ((page?.totalCount ?? 0) > 0 && typeof api.getSemanticIndexProgress === 'function') {
        const prog = await api.getSemanticIndexProgress()
        if (!mountedRef.current) return
        setPhotoIndex(prog)
        if (prog.status === 'paused' || prog.status === 'interrupted') {
          await api.resumeSemanticIndexing?.()
        } else if (
          prog.status !== 'running' &&
          (prog.currentIndexedPhotos < page.totalCount || prog.status === 'failed')
        ) {
          await api.startSemanticIndexing?.()
        }
      }
      await refreshStatuses()
    } catch (err) {
      if (!mountedRef.current || !isFeatureEnabledInPrefs('photoSearch')) return
      const msg = err instanceof Error ? err.message : String(err)
      setFeatureError('photoSearch', msg)
      scheduleTransientRetry('photoSearch', msg, async () => {
        await runPhotoSearchSetupRef.current?.()
      })
    } finally {
      inFlightRef.current.photoSearch = false
    }
  }, [isFeatureEnabledInPrefs, refreshStatuses, scheduleTransientRetry, setFeatureError])

  const runPeoplePetsSetup = useCallback(async () => {
    const api = window.api
    if (!api || inFlightRef.current.peoplePets || !isFeatureEnabledInPrefs('peoplePets')) return
    inFlightRef.current.peoplePets = true
    setFeatureError('peoplePets', null)
    try {
      const current = await api.getPeopleModelStatus?.()
      if (!mountedRef.current || !isFeatureEnabledInPrefs('peoplePets')) return
      if (current) setPeopleModel(current)
      const ready = Boolean(current?.state === 'ready' && current.humanReady && current.petReady)
      const busy = current?.state === 'downloading' || current?.state === 'verifying'
      if (busy) return
      const model = ready
        ? current
        : typeof api.downloadPeopleModels === 'function'
          ? await api.downloadPeopleModels()
          : null
      if (!mountedRef.current || !isFeatureEnabledInPrefs('peoplePets')) return
      if (model) setPeopleModel(model)
      if (!model || model.state !== 'ready' || !model.humanReady || !model.petReady) {
        const msg = model?.error ?? 'Model directory does not exist'
        setFeatureError('peoplePets', msg)
        scheduleTransientRetry('peoplePets', msg, async () => {
          await runPeoplePetsSetupRef.current?.()
        })
        return
      }
      retryCountsRef.current.peoplePets = 0
      if (typeof api.startPeopleIndexing === 'function') {
        await api.startPeopleIndexing({ scopeMode: 'all' }).catch((err) => {
          if (!mountedRef.current || !isFeatureEnabledInPrefs('peoplePets')) return
          const msg = err instanceof Error ? err.message : String(err)
          setFeatureError('peoplePets', msg)
        })
      }
      await refreshStatuses()
    } catch (err) {
      if (!mountedRef.current || !isFeatureEnabledInPrefs('peoplePets')) return
      const msg = err instanceof Error ? err.message : String(err)
      setFeatureError('peoplePets', msg)
      scheduleTransientRetry('peoplePets', msg, async () => {
        await runPeoplePetsSetupRef.current?.()
      })
    } finally {
      inFlightRef.current.peoplePets = false
    }
  }, [isFeatureEnabledInPrefs, refreshStatuses, scheduleTransientRetry, setFeatureError])

  const runDocumentSetup = useCallback(
    async (includeOcr: boolean, isRetry = false) => {
      const api = window.api
      if (!api || inFlightRef.current.documentSearch) return
      if (
        !isFeatureEnabledInPrefs('documentSearch') &&
        !(includeOcr && isFeatureEnabledInPrefs('scannedOcr'))
      ) {
        return
      }
      inFlightRef.current.documentSearch = true
      setFeatureError('documentSearch', null)
      if (includeOcr) setFeatureError('scannedOcr', null)
      try {
        const page = await api.getDocumentsPage?.({ offset: 0, limit: 1 }).catch(() => null)
        if (!mountedRef.current) return
        if (!page || page.totalCount === 0) {
          await refreshStatuses()
          return
        }
        await docController.startOrResume({
          includeScannedPages: includeOcr,
          isRetry
        })
        await refreshStatuses()
      } catch (err) {
        if (!mountedRef.current) return
        const msg = err instanceof Error ? err.message : String(err)
        if (isFeatureEnabledInPrefs('documentSearch')) {
          setFeatureError('documentSearch', msg)
          scheduleTransientRetry('documentSearch', msg, async () => {
            await runDocumentSetupRef.current?.(includeOcr, true)
          })
        }
        if (includeOcr && isFeatureEnabledInPrefs('scannedOcr')) {
          setFeatureError('scannedOcr', msg)
        }
      } finally {
        inFlightRef.current.documentSearch = false
      }
    },
    [
      docController,
      isFeatureEnabledInPrefs,
      refreshStatuses,
      scheduleTransientRetry,
      setFeatureError
    ]
  )

  useEffect(() => {
    runPhotoSearchSetupRef.current = runPhotoSearchSetup
    runPeoplePetsSetupRef.current = runPeoplePetsSetup
    runDocumentSetupRef.current = runDocumentSetup
  }, [runPhotoSearchSetup, runPeoplePetsSetup, runDocumentSetup])

  const startAuthorizedFeatures = useCallback(
    async (selection?: {
      readonly photoSearch?: boolean
      readonly peoplePets?: boolean
      readonly documentSearch?: boolean
      readonly scannedOcr?: boolean
    }) => {
      const next: ConsumerFeaturePreferences = {
        ...prefsRef.current,
        photoSearchEnabled: selection?.photoSearch ?? prefsRef.current.photoSearchEnabled,
        peoplePetsEnabled: selection?.peoplePets ?? prefsRef.current.peoplePetsEnabled,
        documentSearchEnabled: selection?.documentSearch ?? prefsRef.current.documentSearchEnabled,
        scannedOcrEnabled: selection?.scannedOcr ?? prefsRef.current.scannedOcrEnabled
      }
      persistPrefs(() => next)

      const jobs: Promise<void>[] = []
      if (next.photoSearchEnabled) {
        jobs.push(runPhotoSearchSetup())
      }
      if (next.peoplePetsEnabled) {
        jobs.push(runPeoplePetsSetup())
      }
      if (next.documentSearchEnabled || next.scannedOcrEnabled) {
        jobs.push(runDocumentSetup(next.scannedOcrEnabled))
      }
      await Promise.allSettled(jobs)
    },
    [persistPrefs, runDocumentSetup, runPeoplePetsSetup, runPhotoSearchSetup]
  )

  const enableFeature = useCallback(
    async (id: FeatureId) => {
      clearRetryTimer(id)
      retryCountsRef.current[id] = 0
      if (id === 'photoSearch') {
        persistPrefs((p) => ({ ...p, photoSearchEnabled: true }))
        await runPhotoSearchSetup()
      } else if (id === 'peoplePets') {
        persistPrefs((p) => ({ ...p, peoplePetsEnabled: true }))
        await runPeoplePetsSetup()
      } else if (id === 'documentSearch') {
        persistPrefs((p) => ({ ...p, documentSearchEnabled: true }))
        await runDocumentSetup(prefsRef.current.scannedOcrEnabled)
      } else if (id === 'scannedOcr') {
        persistPrefs((p) => ({ ...p, scannedOcrEnabled: true, documentSearchEnabled: true }))
        await runDocumentSetup(true)
      }
    },
    [clearRetryTimer, persistPrefs, runDocumentSetup, runPeoplePetsSetup, runPhotoSearchSetup]
  )

  const disableFeature = useCallback(
    (id: FeatureId) => {
      const timer = retryTimersRef.current[id]
      if (timer) {
        clearTimeout(timer)
        delete retryTimersRef.current[id]
      }
      setFeatureError(id, null)
      if (id === 'photoSearch') {
        persistPrefs((p) => ({ ...p, photoSearchEnabled: false }))
      } else if (id === 'peoplePets') {
        persistPrefs((p) => ({ ...p, peoplePetsEnabled: false }))
      } else if (id === 'documentSearch') {
        persistPrefs((p) => ({ ...p, documentSearchEnabled: false }))
      } else if (id === 'scannedOcr') {
        persistPrefs((p) => ({ ...p, scannedOcrEnabled: false }))
      }
    },
    [persistPrefs, setFeatureError]
  )

  const retryFeature = useCallback(
    async (id: FeatureId) => {
      clearRetryTimer(id)
      retryCountsRef.current[id] = 0
      if (id === 'photoSearch') await runPhotoSearchSetup()
      else if (id === 'peoplePets') await runPeoplePetsSetup()
      else if (id === 'documentSearch')
        await runDocumentSetup(prefsRef.current.scannedOcrEnabled, true)
      else if (id === 'scannedOcr') await runDocumentSetup(true, true)
    },
    [clearRetryTimer, runDocumentSetup, runPeoplePetsSetup, runPhotoSearchSetup]
  )

  // Automatically trigger incremental preparation for enabled features after new folder scans complete
  useEffect(() => {
    if (completedScanJobId === null || sourceCount === 0) return
    if (lastAutoScanJobRef.current === completedScanJobId) return
    lastAutoScanJobRef.current = completedScanJobId
    const p = prefsRef.current
    if (
      p.photoSearchEnabled ||
      p.peoplePetsEnabled ||
      p.documentSearchEnabled ||
      p.scannedOcrEnabled
    ) {
      queueMicrotask(() => {
        void startAuthorizedFeatures()
      })
    }
  }, [completedScanJobId, sourceCount, startAuthorizedFeatures])

  const features = useMemo<Record<FeatureId, FeatureReadinessItem>>(() => {
    // 1. Photo search
    const pInstalled = photoModel?.state === 'ready'
    const pReqBytes = photoModel?.requiredBytes || PHOTO_SEMANTIC_MODEL_TOTAL_BYTES
    const pErrRaw =
      triggerErrors.photoSearch ??
      (photoModel?.state === 'error' ? photoModel.error : null) ??
      (photoIndex?.status === 'failed' ? photoIndex.lastError : null)
    let photoSearch: FeatureReadinessItem
    if (photoModel?.state === 'installing') {
      photoSearch = {
        id: 'photoSearch',
        label: 'Find photos by description',
        shortLabel: 'Photo search',
        status: 'downloading',
        enabled: true,
        modelInstalled: false,
        requiredBytes: pReqBytes,
        downloadedBytes: photoModel.downloadedBytes,
        progressLabel: `Preparing photo search (${formatBytesTransfer(photoModel.downloadedBytes, pReqBytes)})…`,
        progressValue: photoModel.downloadedBytes,
        progressMax: pReqBytes,
        skippedCount: 0,
        error: null
      }
    } else if (photoIndex?.status === 'running') {
      const done = photoIndex.processedPhotos
      const total = photoIndex.totalPhotos
      photoSearch = {
        id: 'photoSearch',
        label: 'Find photos by description',
        shortLabel: 'Photo search',
        status: 'preparing',
        enabled: true,
        modelInstalled: pInstalled,
        requiredBytes: pInstalled ? 0 : pReqBytes,
        downloadedBytes: pInstalled ? pReqBytes : 0,
        progressLabel:
          total > 0 ? `Preparing photo search (${done} of ${total})…` : 'Preparing photo search…',
        progressValue: total > 0 ? done : null,
        progressMax: total > 0 ? total : null,
        skippedCount: photoIndex.unsupportedPhotos,
        error: null
      }
    } else if (!preferences.photoSearchEnabled) {
      photoSearch = {
        id: 'photoSearch',
        label: 'Find photos by description',
        shortLabel: 'Photo search',
        status: pInstalled ? 'ready_to_enable' : 'not_enabled',
        enabled: false,
        modelInstalled: pInstalled,
        requiredBytes: pInstalled ? 0 : pReqBytes,
        downloadedBytes: pInstalled ? pReqBytes : 0,
        progressLabel: null,
        progressValue: null,
        progressMax: null,
        skippedCount: 0,
        error: null
      }
    } else if (pErrRaw) {
      photoSearch = {
        id: 'photoSearch',
        label: 'Find photos by description',
        shortLabel: 'Photo search',
        status: 'failed_action_required',
        enabled: true,
        modelInstalled: pInstalled,
        requiredBytes: pInstalled ? 0 : pReqBytes,
        downloadedBytes: 0,
        progressLabel: null,
        progressValue: null,
        progressMax: null,
        skippedCount: photoIndex?.unsupportedPhotos ?? 0,
        error: classifyFeatureError(pErrRaw)
      }
    } else if (pInstalled) {
      const skipped = (photoIndex?.failedPhotos ?? 0) + (photoIndex?.unsupportedPhotos ?? 0)
      photoSearch = {
        id: 'photoSearch',
        label: 'Find photos by description',
        shortLabel: 'Photo search',
        status:
          skipped > 0 && (photoIndex?.currentIndexedPhotos ?? 0) > 0
            ? 'completed_with_skipped'
            : 'available',
        enabled: true,
        modelInstalled: true,
        requiredBytes: 0,
        downloadedBytes: pReqBytes,
        progressLabel: null,
        progressValue: null,
        progressMax: null,
        skippedCount: skipped,
        error: null
      }
    } else {
      photoSearch = {
        id: 'photoSearch',
        label: 'Find photos by description',
        shortLabel: 'Photo search',
        status: 'temporarily_unavailable',
        enabled: true,
        modelInstalled: false,
        requiredBytes: pReqBytes,
        downloadedBytes: 0,
        progressLabel: null,
        progressValue: null,
        progressMax: null,
        skippedCount: 0,
        error: classifyFeatureError('Model directory does not exist')
      }
    }

    // 2. People & Pets
    const peInstalled = Boolean(
      peopleModel?.state === 'ready' && peopleModel.humanReady && peopleModel.petReady
    )
    const peReqBytes = peopleModel?.totalBytes || PEOPLE_MODELS_TOTAL_BYTES
    const peErrRaw =
      triggerErrors.peoplePets ??
      (peopleModel?.state === 'error' ? peopleModel.error : null) ??
      (peopleIndex?.status === 'failed' ? peopleIndex.errorMessage : null)
    let peoplePets: FeatureReadinessItem
    if (peopleModel?.state === 'downloading' || peopleModel?.state === 'verifying') {
      peoplePets = {
        id: 'peoplePets',
        label: 'Recognize people and pets',
        shortLabel: 'People & Pets',
        status: 'downloading',
        enabled: true,
        modelInstalled: false,
        requiredBytes: peReqBytes,
        downloadedBytes: peopleModel.downloadedBytes,
        progressLabel: `Preparing People & Pets (${formatBytesTransfer(peopleModel.downloadedBytes, peReqBytes)})…`,
        progressValue: peopleModel.downloadedBytes,
        progressMax: peReqBytes,
        skippedCount: 0,
        error: null
      }
    } else if (peopleIndex?.status === 'running') {
      const done = peopleIndex.processedPhotos
      const total = peopleIndex.totalPhotos
      peoplePets = {
        id: 'peoplePets',
        label: 'Recognize people and pets',
        shortLabel: 'People & Pets',
        status: 'preparing',
        enabled: true,
        modelInstalled: peInstalled,
        requiredBytes: peInstalled ? 0 : peReqBytes,
        downloadedBytes: peInstalled ? peReqBytes : 0,
        progressLabel:
          total > 0 ? `Finding people and pets (${done} of ${total})…` : 'Finding people and pets…',
        progressValue: total > 0 ? done : null,
        progressMax: total > 0 ? total : null,
        skippedCount: peopleIndex.unsupportedPhotos + peopleIndex.failedPhotos,
        error: null
      }
    } else if (!preferences.peoplePetsEnabled) {
      peoplePets = {
        id: 'peoplePets',
        label: 'Recognize people and pets',
        shortLabel: 'People & Pets',
        status: peInstalled ? 'ready_to_enable' : 'not_enabled',
        enabled: false,
        modelInstalled: peInstalled,
        requiredBytes: peInstalled ? 0 : peReqBytes,
        downloadedBytes: peInstalled ? peReqBytes : 0,
        progressLabel: null,
        progressValue: null,
        progressMax: null,
        skippedCount: 0,
        error: null
      }
    } else if (peErrRaw) {
      peoplePets = {
        id: 'peoplePets',
        label: 'Recognize people and pets',
        shortLabel: 'People & Pets',
        status: 'failed_action_required',
        enabled: true,
        modelInstalled: peInstalled,
        requiredBytes: peInstalled ? 0 : peReqBytes,
        downloadedBytes: 0,
        progressLabel: null,
        progressValue: null,
        progressMax: null,
        skippedCount: (peopleIndex?.unsupportedPhotos ?? 0) + (peopleIndex?.failedPhotos ?? 0),
        error: classifyFeatureError(peErrRaw)
      }
    } else if (peInstalled) {
      const peSkipped = (peopleIndex?.unsupportedPhotos ?? 0) + (peopleIndex?.failedPhotos ?? 0)
      peoplePets = {
        id: 'peoplePets',
        label: 'Recognize people and pets',
        shortLabel: 'People & Pets',
        status:
          peSkipped > 0 && (peopleIndex?.processedPhotos ?? 0) > 0
            ? 'completed_with_skipped'
            : 'available',
        enabled: true,
        modelInstalled: true,
        requiredBytes: 0,
        downloadedBytes: peReqBytes,
        progressLabel: null,
        progressValue: null,
        progressMax: null,
        skippedCount: peSkipped,
        error: null
      }
    } else {
      peoplePets = {
        id: 'peoplePets',
        label: 'Recognize people and pets',
        shortLabel: 'People & Pets',
        status: 'temporarily_unavailable',
        enabled: true,
        modelInstalled: false,
        requiredBytes: peReqBytes,
        downloadedBytes: 0,
        progressLabel: null,
        progressValue: null,
        progressMax: null,
        skippedCount: 0,
        error: classifyFeatureError('Model directory does not exist')
      }
    }

    // 3. Document search
    const dInstalled = docModel?.state === 'ready'
    const dReqBytes = docModel?.totalBytes || DOC_SEMANTIC_MODEL_TOTAL_BYTES
    const dErrRaw =
      triggerErrors.documentSearch ??
      (docSetupSnap.failure?.step === 'downloading_search' ||
      docSetupSnap.failure?.step === 'indexing' ||
      docSetupSnap.failure?.step === 'extracting'
        ? docSetupSnap.failure.detail
        : null) ??
      (docModel?.state === 'error' || docModel?.state === 'corrupt'
        ? docModel.errorMessage
        : null) ??
      (docSemProgress?.status === 'failed' ? docSemProgress.lastError : null)
    let documentSearch: FeatureReadinessItem
    if (docModel?.state === 'downloading' || docModel?.state === 'verifying') {
      documentSearch = {
        id: 'documentSearch',
        label: 'Search inside documents',
        shortLabel: 'Document search',
        status: 'downloading',
        enabled: true,
        modelInstalled: false,
        requiredBytes: dReqBytes,
        downloadedBytes: docModel.downloadedBytes,
        progressLabel: `Preparing document search (${formatBytesTransfer(docModel.downloadedBytes, dReqBytes)})…`,
        progressValue: docModel.downloadedBytes,
        progressMax: dReqBytes,
        skippedCount: 0,
        error: null
      }
    } else if (
      docSetupSnap.activeStep === 'extracting' ||
      docSetupSnap.activeStep === 'indexing' ||
      extProgress?.status === 'running' ||
      docSemProgress?.status === 'running'
    ) {
      const done =
        docSemProgress?.status === 'running'
          ? docSemProgress.processedItems
          : (extProgress?.processedDocuments ?? 0)
      const total =
        docSemProgress?.status === 'running'
          ? docSemProgress.totalItems
          : (extProgress?.totalDocuments ?? 0)
      documentSearch = {
        id: 'documentSearch',
        label: 'Search inside documents',
        shortLabel: 'Document search',
        status: 'preparing',
        enabled: true,
        modelInstalled: dInstalled,
        requiredBytes: dInstalled ? 0 : dReqBytes,
        downloadedBytes: dInstalled ? dReqBytes : 0,
        progressLabel:
          total > 0
            ? `Preparing document search (${done} of ${total})…`
            : 'Preparing document search…',
        progressValue: total > 0 ? done : null,
        progressMax: total > 0 ? total : null,
        skippedCount: 0,
        error: null
      }
    } else if (!preferences.documentSearchEnabled) {
      documentSearch = {
        id: 'documentSearch',
        label: 'Search inside documents',
        shortLabel: 'Document search',
        status: dInstalled ? 'ready_to_enable' : 'not_enabled',
        enabled: false,
        modelInstalled: dInstalled,
        requiredBytes: dInstalled ? 0 : dReqBytes,
        downloadedBytes: dInstalled ? dReqBytes : 0,
        progressLabel: null,
        progressValue: null,
        progressMax: null,
        skippedCount: 0,
        error: null
      }
    } else if (dErrRaw) {
      documentSearch = {
        id: 'documentSearch',
        label: 'Search inside documents',
        shortLabel: 'Document search',
        status: 'failed_action_required',
        enabled: true,
        modelInstalled: dInstalled,
        requiredBytes: dInstalled ? 0 : dReqBytes,
        downloadedBytes: 0,
        progressLabel: null,
        progressValue: null,
        progressMax: null,
        skippedCount: 0,
        error: classifyFeatureError(dErrRaw)
      }
    } else if (dInstalled) {
      const skipped =
        (extProgress?.coverage?.failedDocuments ?? 0) +
        (docSemProgress?.coverage?.failedTracks ?? 0)
      documentSearch = {
        id: 'documentSearch',
        label: 'Search inside documents',
        shortLabel: 'Document search',
        status:
          skipped > 0 && (docSemProgress?.coverage?.indexedDocuments ?? 0) > 0
            ? 'completed_with_skipped'
            : 'available',
        enabled: true,
        modelInstalled: true,
        requiredBytes: 0,
        downloadedBytes: dReqBytes,
        progressLabel: null,
        progressValue: null,
        progressMax: null,
        skippedCount: skipped,
        error: null
      }
    } else {
      documentSearch = {
        id: 'documentSearch',
        label: 'Search inside documents',
        shortLabel: 'Document search',
        status: 'temporarily_unavailable',
        enabled: true,
        modelInstalled: false,
        requiredBytes: dReqBytes,
        downloadedBytes: 0,
        progressLabel: null,
        progressValue: null,
        progressMax: null,
        skippedCount: 0,
        error: classifyFeatureError('Model directory does not exist')
      }
    }

    // 4. Scanned document text reading (OCR)
    const oInstalled = ocrModel?.state === 'ready'
    const oReqBytes = ocrModel?.requiredBytes || OCR_MODEL_TOTAL_BYTES
    const oErrRaw =
      triggerErrors.scannedOcr ??
      (docSetupSnap.failure?.step === 'downloading_ocr' ||
      docSetupSnap.failure?.step === 'reading_scans'
        ? docSetupSnap.failure.detail
        : null) ??
      (ocrModel?.state === 'error' ? ocrModel.error : null) ??
      (ocrProgress?.status === 'failed' ? ocrProgress.lastError : null)
    let scannedOcr: FeatureReadinessItem
    if (ocrModel?.state === 'installing') {
      scannedOcr = {
        id: 'scannedOcr',
        label: 'Read text in scanned documents',
        shortLabel: 'Scanned documents',
        status: 'downloading',
        enabled: true,
        modelInstalled: false,
        requiredBytes: oReqBytes,
        downloadedBytes: ocrModel.downloadedBytes,
        progressLabel: `Preparing scanned document reading (${formatBytesTransfer(ocrModel.downloadedBytes, oReqBytes)})…`,
        progressValue: ocrModel.downloadedBytes,
        progressMax: oReqBytes,
        skippedCount: 0,
        error: null
      }
    } else if (docSetupSnap.activeStep === 'reading_scans' || ocrProgress?.status === 'running') {
      const done = ocrProgress?.processedItems ?? 0
      const total = ocrProgress?.totalItems ?? 0
      scannedOcr = {
        id: 'scannedOcr',
        label: 'Read text in scanned documents',
        shortLabel: 'Scanned documents',
        status: 'preparing',
        enabled: true,
        modelInstalled: oInstalled,
        requiredBytes: oInstalled ? 0 : oReqBytes,
        downloadedBytes: oInstalled ? oReqBytes : 0,
        progressLabel:
          total > 0
            ? `Reading words in scanned pages (${done} of ${total})…`
            : 'Reading words in scanned pages…',
        progressValue: total > 0 ? done : null,
        progressMax: total > 0 ? total : null,
        skippedCount: 0,
        error: null
      }
    } else if (!preferences.scannedOcrEnabled) {
      scannedOcr = {
        id: 'scannedOcr',
        label: 'Read text in scanned documents',
        shortLabel: 'Scanned documents',
        status: oInstalled ? 'ready_to_enable' : 'not_enabled',
        enabled: false,
        modelInstalled: oInstalled,
        requiredBytes: oInstalled ? 0 : oReqBytes,
        downloadedBytes: oInstalled ? oReqBytes : 0,
        progressLabel: null,
        progressValue: null,
        progressMax: null,
        skippedCount: 0,
        error: null
      }
    } else if (oErrRaw) {
      scannedOcr = {
        id: 'scannedOcr',
        label: 'Read text in scanned documents',
        shortLabel: 'Scanned documents',
        status: 'failed_action_required',
        enabled: true,
        modelInstalled: oInstalled,
        requiredBytes: oInstalled ? 0 : oReqBytes,
        downloadedBytes: 0,
        progressLabel: null,
        progressValue: null,
        progressMax: null,
        skippedCount: 0,
        error: classifyFeatureError(oErrRaw)
      }
    } else if (oInstalled) {
      scannedOcr = {
        id: 'scannedOcr',
        label: 'Read text in scanned documents',
        shortLabel: 'Scanned documents',
        status: 'available',
        enabled: true,
        modelInstalled: true,
        requiredBytes: 0,
        downloadedBytes: oReqBytes,
        progressLabel: null,
        progressValue: null,
        progressMax: null,
        skippedCount: 0,
        error: null
      }
    } else {
      scannedOcr = {
        id: 'scannedOcr',
        label: 'Read text in scanned documents',
        shortLabel: 'Scanned documents',
        status: 'temporarily_unavailable',
        enabled: true,
        modelInstalled: false,
        requiredBytes: oReqBytes,
        downloadedBytes: 0,
        progressLabel: null,
        progressValue: null,
        progressMax: null,
        skippedCount: 0,
        error: classifyFeatureError('Model directory does not exist')
      }
    }

    return { photoSearch, peoplePets, documentSearch, scannedOcr }
  }, [
    docModel,
    docSemProgress,
    docSetupSnap,
    extProgress,
    ocrModel,
    ocrProgress,
    peopleIndex,
    peopleModel,
    photoIndex,
    photoModel,
    preferences,
    triggerErrors
  ])

  const featureList = useMemo(() => Object.values(features), [features])
  const anyActive = featureList.some((f) => f.status === 'downloading' || f.status === 'preparing')
  const anyFailed = featureList.some(
    (f) => f.status === 'failed_action_required' || f.status === 'temporarily_unavailable'
  )

  const retryAllFailed = useCallback(async () => {
    const failedIds = featureList
      .filter(
        (f) =>
          f.enabled &&
          (f.status === 'failed_action_required' || f.status === 'temporarily_unavailable')
      )
      .map((f) => f.id)
    const tasks: Array<Promise<void>> = []
    let docRetryScheduled = false
    for (const id of failedIds) {
      if (id === 'documentSearch' || id === 'scannedOcr') {
        if (docRetryScheduled) continue
        docRetryScheduled = true
        const includeOcr = failedIds.includes('scannedOcr') || prefsRef.current.scannedOcrEnabled
        clearRetryTimer('documentSearch')
        clearRetryTimer('scannedOcr')
        retryCountsRef.current.documentSearch = 0
        retryCountsRef.current.scannedOcr = 0
        tasks.push(runDocumentSetup(includeOcr, true))
      } else {
        tasks.push(retryFeature(id))
      }
    }
    await Promise.allSettled(tasks)
  }, [clearRetryTimer, featureList, retryFeature, runDocumentSetup])

  const remainingDownloadBytesFor = useCallback(
    (selection: {
      readonly photoSearch: boolean
      readonly peoplePets: boolean
      readonly documentSearch: boolean
      readonly scannedOcr: boolean
    }) => {
      let total = 0
      if (selection.photoSearch && !features.photoSearch.modelInstalled) {
        total += features.photoSearch.requiredBytes
      }
      if (selection.peoplePets && !features.peoplePets.modelInstalled) {
        total += features.peoplePets.requiredBytes
      }
      if (selection.documentSearch && !features.documentSearch.modelInstalled) {
        total += features.documentSearch.requiredBytes
      }
      if (selection.scannedOcr && !features.scannedOcr.modelInstalled) {
        total += features.scannedOcr.requiredBytes
      }
      return total
    },
    [features]
  )

  return {
    preferences,
    features,
    featureList,
    anyActive,
    anyFailed,
    remainingDownloadBytesFor,
    setOnboardingStatus,
    updateFeaturePreferences,
    refreshStatuses,
    startAuthorizedFeatures,
    enableFeature,
    disableFeature,
    retryFeature,
    retryAllFailed
  }
}
