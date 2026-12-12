import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  DocSemanticModelStatusDto,
  DocumentExtractionProgressDto,
  DocumentOcrProgressDto,
  DocumentSemanticProgressDto,
  OcrModelStatusDto
} from '../../../shared/validation/document-schemas'
import {
  formatDownloadProgress,
  getDocumentSearchSetupController,
  runAndAwaitTerminal,
  type DocumentSetupSnapshot,
  type DocumentSetupStep
} from './document-search-setup'
import type { ScanSearchPreparationPlan } from './useScanJobs'
import { useSemanticIndex } from './useSemanticIndex'

export type SearchReadinessKind =
  | 'idle'
  | 'waiting'
  | 'downloading'
  | 'preparing'
  | 'ready'
  | 'partial'
  | 'stopped'
  | 'failed'
  | 'empty'

export interface PhotoReadinessState {
  readonly kind: SearchReadinessKind
  readonly statusPill: string
  readonly message: string
  readonly indexedCount: number
  readonly totalCount: number
  readonly unpreparedCount: number
  readonly failedCount: number
  readonly downloadedBytes: number
  readonly requiredBytes: number
  readonly processedPhotos: number
  readonly totalPhotos: number
  readonly detailError: string | null
  readonly canRetry: boolean
}

export interface DocumentReadinessState {
  readonly kind: SearchReadinessKind
  readonly statusPill: string
  readonly message: string
  readonly activeStep: DocumentSetupStep
  readonly verifiedSearchableCount: number | null
  readonly verifiedTotalCount: number | null
  readonly unpreparedCount: number
  readonly progressValue: number | null
  readonly progressMax: number | null
  readonly detailError: string | null
  readonly canRetry: boolean
}

export interface CombinedSearchReadinessSummary {
  readonly hasRequestedSetup: boolean
  readonly headline: string
  readonly isActive: boolean
  readonly isComplete: boolean
  readonly needsAttention: boolean
  readonly pillLabel: string
  readonly pillTone: 'neutral' | 'success' | 'warn' | 'error'
}

export interface ScanSearchPreparationState {
  readonly plan: ScanSearchPreparationPlan | null
  readonly photos: PhotoReadinessState
  readonly documents: DocumentReadinessState
  readonly summary: CombinedSearchReadinessSummary
  readonly retryPhotos: () => void
  readonly retryDocuments: () => void
  readonly retryAllFailed: () => void
}

function isInProgressKind(kind: SearchReadinessKind): boolean {
  return kind === 'waiting' || kind === 'downloading' || kind === 'preparing'
}

function isAttentionKind(kind: SearchReadinessKind): boolean {
  return kind === 'partial' || kind === 'failed' || kind === 'stopped'
}

function isCleanDoneKind(kind: SearchReadinessKind): boolean {
  return kind === 'ready' || kind === 'empty'
}

function formatPhotoCount(count: number, total: number): string {
  if (total > 0 && count === total) {
    return `${count} ${count === 1 ? 'photo' : 'photos'} ready for search.`
  }
  return `${count} of ${total} photos ready for search.`
}

function formatDocumentReadyMessage(
  searchableCount: number | null,
  totalCount: number | null
): string {
  if (searchableCount === null) {
    return 'Document search is ready.'
  }
  if (totalCount !== null && totalCount > 0 && searchableCount !== totalCount) {
    return `${searchableCount} of ${totalCount} documents are searchable.`
  }
  return `${searchableCount} ${searchableCount === 1 ? 'document is' : 'documents are'} searchable.`
}

function describeDocumentPreparingStep(
  step: DocumentSetupStep,
  extProg: DocumentExtractionProgressDto | null,
  docModel: DocSemanticModelStatusDto | null,
  ocrModel: OcrModelStatusDto | null,
  ocrProg: DocumentOcrProgressDto | null,
  semProg: DocumentSemanticProgressDto | null
): {
  readonly message: string
  readonly progressValue: number | null
  readonly progressMax: number | null
} {
  switch (step) {
    case 'extracting': {
      const done = extProg?.processedDocuments ?? 0
      const total = extProg?.totalDocuments ?? 0
      if (total > 0) {
        return {
          message: `Reading text · ${done} of ${total} documents`,
          progressValue: done,
          progressMax: total
        }
      }
      return { message: 'Reading text in your documents…', progressValue: null, progressMax: null }
    }
    case 'downloading_search': {
      const downloaded = docModel?.downloadedBytes ?? 0
      const total = docModel?.totalBytes ?? 0
      return {
        message:
          total > 0
            ? `Downloading document search files · ${formatDownloadProgress(downloaded, total)}`
            : 'Downloading document search files…',
        progressValue: total > 0 ? downloaded : null,
        progressMax: total > 0 ? total : null
      }
    }
    case 'downloading_ocr': {
      const downloaded = ocrModel?.downloadedBytes ?? 0
      const total = ocrModel?.requiredBytes ?? 0
      return {
        message:
          total > 0
            ? `Downloading scan-reading files · ${formatDownloadProgress(downloaded, total)}`
            : 'Downloading scan-reading files…',
        progressValue: total > 0 ? downloaded : null,
        progressMax: total > 0 ? total : null
      }
    }
    case 'reading_scans': {
      const done = ocrProg?.processedItems ?? 0
      const total = ocrProg?.totalItems ?? 0
      if (total > 0) {
        return {
          message: `Reading scanned pages · ${done} of ${total} documents`,
          progressValue: done,
          progressMax: total
        }
      }
      return { message: 'Reading scanned pages…', progressValue: null, progressMax: null }
    }
    case 'indexing': {
      const done = semProg?.processedItems ?? 0
      const total = semProg?.totalItems ?? 0
      if (total > 0) {
        return {
          message: `Preparing document search index · ${done} of ${total}`,
          progressValue: done,
          progressMax: total
        }
      }
      return {
        message: 'Preparing document text for search…',
        progressValue: null,
        progressMax: null
      }
    }
    default:
      return {
        message: 'Preparing document text for search…',
        progressValue: null,
        progressMax: null
      }
  }
}

export function summarizeScanSearchReadiness(
  plan: ScanSearchPreparationPlan | null,
  photos: PhotoReadinessState,
  documents: DocumentReadinessState
): CombinedSearchReadinessSummary {
  const wantsPhotos = Boolean(plan?.options.photos)
  const wantsDocs = Boolean(plan?.options.documents)

  if (!plan || (!wantsPhotos && !wantsDocs)) {
    return {
      hasRequestedSetup: false,
      headline:
        'You can browse your library and search by filename right away. You can turn on photo or document search anytime in Photos or Documents.',
      isActive: false,
      isComplete: false,
      needsAttention: false,
      pillLabel: 'Skipped',
      pillTone: 'neutral'
    }
  }

  if (plan.phase === 'waiting') {
    const waitingHeadline =
      wantsPhotos && wantsDocs
        ? 'Photo and document search setup will start after the scan.'
        : wantsPhotos
          ? 'Photo search setup will start after the scan.'
          : 'Document search setup will start after the scan.'
    return {
      hasRequestedSetup: true,
      headline: waitingHeadline,
      isActive: true,
      isComplete: false,
      needsAttention: false,
      pillLabel: 'Queued',
      pillTone: 'neutral'
    }
  }

  if (plan.phase === 'stopped') {
    return {
      hasRequestedSetup: true,
      headline: 'Search setup didn’t start because the scan stopped.',
      isActive: false,
      isComplete: false,
      needsAttention: true,
      pillLabel: 'Stopped',
      pillTone: 'warn'
    }
  }

  const pActive = wantsPhotos && isInProgressKind(photos.kind)
  const dActive = wantsDocs && isInProgressKind(documents.kind)
  const pDone = !wantsPhotos || isCleanDoneKind(photos.kind)
  const dDone = !wantsDocs || isCleanDoneKind(documents.kind)
  const pAttn = wantsPhotos && isAttentionKind(photos.kind)
  const dAttn = wantsDocs && isAttentionKind(documents.kind)

  if (pDone && dDone) {
    return {
      hasRequestedSetup: true,
      headline: 'Search setup complete.',
      isActive: false,
      isComplete: true,
      needsAttention: false,
      pillLabel: 'Ready',
      pillTone: 'success'
    }
  }

  if (pActive || dActive) {
    let headline = 'We’re still preparing search. You can browse while it finishes.'
    if (wantsPhotos && wantsDocs) {
      if (!pActive && !pAttn && dActive) {
        headline =
          'Photo search is ready. We’re still preparing document search. You can browse while it finishes.'
      } else if (pActive && !dActive && !dAttn) {
        headline =
          'Document search is ready. We’re still preparing photo search. You can browse while it finishes.'
      } else if (pActive && dActive) {
        headline = 'We’re preparing photo and document search. You can browse while it finishes.'
      } else if (dActive && pAttn) {
        headline =
          'Photo search needs attention. We’re still preparing document search. You can browse while it finishes.'
      } else if (pActive && dAttn) {
        headline =
          'Document search needs attention. We’re still preparing photo search. You can browse while it finishes.'
      }
    } else if (wantsPhotos) {
      headline = 'We’re still preparing photo search. You can browse while it finishes.'
    } else {
      headline = 'We’re still preparing document search. You can browse while it finishes.'
    }

    return {
      hasRequestedSetup: true,
      headline,
      isActive: true,
      isComplete: false,
      needsAttention: pAttn || dAttn,
      pillLabel: 'Setting up',
      pillTone: 'neutral'
    }
  }

  // No active work remains, and at least one modality is partial/failed/stopped
  let headline: string
  if (wantsPhotos && wantsDocs) {
    if (isCleanDoneKind(photos.kind) && documents.kind === 'partial') {
      headline = `Photo search is ready. ${documents.message}`
    } else if (isCleanDoneKind(photos.kind) && dAttn) {
      headline = 'Photo search is ready. Document search needs attention.'
    } else if (isCleanDoneKind(documents.kind) && photos.kind === 'partial') {
      headline = `Document search is ready. ${photos.message}`
    } else if (isCleanDoneKind(documents.kind) && pAttn) {
      headline = 'Document search is ready. Photo search needs attention.'
    } else if (photos.kind === 'partial' || documents.kind === 'partial') {
      headline =
        'Search setup finished. Some files’ contents couldn’t be searched. You can continue to your library or review what happened.'
    } else {
      headline =
        'Search setup couldn’t finish. You can still browse and search by filename, or try again below.'
    }
  } else if (wantsPhotos) {
    headline =
      photos.kind === 'partial'
        ? photos.message
        : 'Photo search needs attention. You can still browse your photos, or try again below.'
  } else {
    headline =
      documents.kind === 'partial'
        ? documents.message
        : 'Document search needs attention. You can still browse and search filenames, or try again below.'
  }

  const anyFailed =
    (wantsPhotos && photos.kind === 'failed') || (wantsDocs && documents.kind === 'failed')
  return {
    hasRequestedSetup: true,
    headline,
    isActive: false,
    isComplete: false,
    needsAttention: true,
    pillLabel: anyFailed ? 'Needs attention' : 'Finished with exceptions',
    pillTone: anyFailed ? 'error' : 'warn'
  }
}

export function useScanSearchPreparation(
  plan: ScanSearchPreparationPlan | null
): ScanSearchPreparationState {
  const semanticIndex = useSemanticIndex()
  const docController = useMemo(() => getDocumentSearchSetupController(), [])
  const [docSetupSnap, setDocSetupSnap] = useState<DocumentSetupSnapshot>(() =>
    docController.getSnapshot()
  )
  const [photoTriggerPhase, setPhotoTriggerPhase] = useState<
    'idle' | 'checking' | 'starting' | 'watching' | 'empty' | 'failed'
  >('idle')
  const [photoTriggerError, setPhotoTriggerError] = useState<string | null>(null)
  const [docTriggerPhase, setDocTriggerPhase] = useState<
    'idle' | 'checking' | 'watching' | 'empty' | 'failed'
  >('idle')
  const [docTriggerError, setDocTriggerError] = useState<string | null>(null)
  const [docPageTotal, setDocPageTotal] = useState<number | null>(null)
  const [extProgress, setExtProgress] = useState<DocumentExtractionProgressDto | null>(null)
  const [docModelStatus, setDocModelStatus] = useState<DocSemanticModelStatusDto | null>(null)
  const [ocrModelStatus, setOcrModelStatus] = useState<OcrModelStatusDto | null>(null)
  const [ocrProgress, setOcrProgress] = useState<DocumentOcrProgressDto | null>(null)
  const [docSemProgress, setDocSemProgress] = useState<DocumentSemanticProgressDto | null>(null)

  const startedPhotoJobIdRef = useRef<number | null>(null)
  const startedDocJobIdRef = useRef<number | null>(null)

  const refreshDocCoverage = useCallback(async () => {
    const api = window.api
    if (!api) return
    try {
      const [extRes, docModRes, ocrModRes, ocrRes, semRes, pageRes] = await Promise.all([
        typeof api.getDocumentExtractionProgress === 'function'
          ? api.getDocumentExtractionProgress().catch(() => null)
          : Promise.resolve(null),
        typeof api.getDocSemanticModelStatus === 'function'
          ? api.getDocSemanticModelStatus().catch(() => null)
          : Promise.resolve(null),
        typeof api.getOcrModelStatus === 'function'
          ? api.getOcrModelStatus().catch(() => null)
          : Promise.resolve(null),
        typeof api.getDocumentOcrProgress === 'function'
          ? api.getDocumentOcrProgress().catch(() => null)
          : Promise.resolve(null),
        typeof api.getDocumentSemanticProgress === 'function'
          ? api.getDocumentSemanticProgress().catch(() => null)
          : Promise.resolve(null),
        typeof api.getDocumentsPage === 'function'
          ? api.getDocumentsPage({ offset: 0, limit: 1 }).catch(() => null)
          : Promise.resolve(null)
      ])
      if (extRes) setExtProgress(extRes)
      if (docModRes) setDocModelStatus(docModRes)
      if (ocrModRes) setOcrModelStatus(ocrModRes)
      if (ocrRes) setOcrProgress(ocrRes)
      if (semRes) setDocSemProgress(semRes)
      if (pageRes && typeof pageRes.totalCount === 'number') {
        setDocPageTotal(pageRes.totalCount)
      }
    } catch {
      // Ignore individual coverage poll failures
    }
  }, [])

  // Subscribe to document setup controller & live backend document preparation progress
  useEffect(() => {
    const unsubCtrl = docController.subscribe((snap) => {
      setDocSetupSnap(snap)
      if (!snap.isRunning) {
        void refreshDocCoverage()
      }
    })
    const api = window.api
    const unsubs: Array<(() => void) | undefined> = [
      api?.onDocumentExtractionProgress?.((p) => setExtProgress(p)),
      api?.onDocSemanticModelStatus?.((s) => setDocModelStatus(s)),
      api?.onOcrModelStatus?.((s) => setOcrModelStatus(s)),
      api?.onDocumentOcrProgress?.((p) => setOcrProgress(p)),
      api?.onDocumentSemanticProgress?.((p) => setDocSemProgress(p))
    ]
    return () => {
      unsubCtrl()
      for (const unsub of unsubs) unsub?.()
    }
  }, [docController, refreshDocCoverage])

  const startOrRetryPhotos = useCallback(async () => {
    const api = window.api
    if (!api) return
    setPhotoTriggerError(null)
    setPhotoTriggerPhase('checking')
    try {
      const photos =
        typeof api.getPhotosPage === 'function'
          ? await api.getPhotosPage({ offset: 0, limit: 1, mediaKindFilter: 'photo' })
          : { totalCount: 0 }
      if (!photos.totalCount) {
        setPhotoTriggerPhase('empty')
        return
      }

      setPhotoTriggerPhase('starting')
      const currentModel =
        typeof api.getSemanticModelStatus === 'function'
          ? await api.getSemanticModelStatus()
          : { state: 'error' as const, error: 'Photo search service unavailable.' }
      const model =
        currentModel.state === 'ready'
          ? currentModel
          : typeof api.downloadSemanticModel === 'function'
            ? await runAndAwaitTerminal(
                api.onSemanticModelStatus?.bind(api),
                () => api.downloadSemanticModel(),
                (status) => status?.state !== 'installing'
              )
            : null
      if (model?.state !== 'ready') {
        setPhotoTriggerError(model?.error ?? 'Could not download photo search files.')
        setPhotoTriggerPhase('failed')
        return
      }

      if (typeof api.getSemanticIndexProgress === 'function') {
        const progress = await api.getSemanticIndexProgress()
        if (progress.status === 'paused' || progress.status === 'interrupted') {
          await api.resumeSemanticIndexing?.()
        } else if (
          progress.status !== 'running' &&
          (progress.currentIndexedPhotos < photos.totalCount || progress.status === 'failed')
        ) {
          await api.startSemanticIndexing?.()
        }
      }
      await semanticIndex.refreshAll()
      setPhotoTriggerPhase('watching')
    } catch (err) {
      setPhotoTriggerError(err instanceof Error ? err.message : String(err))
      setPhotoTriggerPhase('failed')
    }
  }, [semanticIndex])

  const startOrRetryDocuments = useCallback(
    async (options?: { readonly isRetry?: boolean }) => {
      const api = window.api
      if (!api) return
      setDocTriggerError(null)
      setDocTriggerPhase('checking')
      try {
        const page =
          typeof api.getDocumentsPage === 'function'
            ? await api.getDocumentsPage({ offset: 0, limit: 1 })
            : { totalCount: 0 }
        setDocPageTotal(page.totalCount ?? 0)
        if (!page.totalCount) {
          setDocTriggerPhase('empty')
          return
        }
        setDocTriggerPhase('watching')
        await docController.startOrResume({
          includeScannedPages: true,
          isRetry: options?.isRetry === true
        })
        await refreshDocCoverage()
      } catch (err) {
        setDocTriggerError(err instanceof Error ? err.message : String(err))
        setDocTriggerPhase('failed')
      }
    },
    [docController, refreshDocCoverage]
  )

  // Trigger preparation once per completed scan job
  useEffect(() => {
    if (!plan) {
      startedPhotoJobIdRef.current = null
      startedDocJobIdRef.current = null
      return
    }

    if (plan.phase !== 'ready') return

    if (plan.options.photos && startedPhotoJobIdRef.current !== plan.jobId) {
      startedPhotoJobIdRef.current = plan.jobId
      queueMicrotask(() => {
        void startOrRetryPhotos()
      })
    }
    if (plan.options.documents && startedDocJobIdRef.current !== plan.jobId) {
      startedDocJobIdRef.current = plan.jobId
      queueMicrotask(() => {
        void startOrRetryDocuments()
      })
    }
  }, [plan, startOrRetryDocuments, startOrRetryPhotos])

  const photoState = useMemo<PhotoReadinessState>(() => {
    const modelStatus = semanticIndex.modelStatus
    const indexProgress = semanticIndex.indexProgress
    const baseCounts = {
      indexedCount: indexProgress.currentIndexedPhotos,
      totalCount: indexProgress.totalCatalogPhotos,
      unpreparedCount: Math.max(
        indexProgress.failedPhotos + indexProgress.unsupportedPhotos,
        Math.max(0, indexProgress.totalCatalogPhotos - indexProgress.currentIndexedPhotos)
      ),
      failedCount: indexProgress.failedPhotos,
      downloadedBytes: modelStatus.downloadedBytes,
      requiredBytes: modelStatus.requiredBytes,
      processedPhotos: indexProgress.processedPhotos,
      totalPhotos: indexProgress.totalPhotos
    }

    if (!plan || !plan.options.photos) {
      return {
        kind: 'idle',
        statusPill: 'Off',
        message: '',
        ...baseCounts,
        detailError: null,
        canRetry: false
      }
    }
    if (plan.phase === 'waiting') {
      return {
        kind: 'waiting',
        statusPill: 'Queued',
        message: 'Photo search will start after the scan finishes.',
        ...baseCounts,
        detailError: null,
        canRetry: false
      }
    }
    if (plan.phase === 'stopped') {
      return {
        kind: 'stopped',
        statusPill: 'Stopped',
        message: 'Photo search setup didn’t start because the scan stopped.',
        ...baseCounts,
        detailError: null,
        canRetry: false
      }
    }
    if (photoTriggerPhase === 'empty') {
      return {
        kind: 'empty',
        statusPill: 'No photos',
        message: 'There are no photos to prepare for search.',
        ...baseCounts,
        detailError: null,
        canRetry: false
      }
    }
    if (modelStatus.state === 'installing') {
      const progressText =
        modelStatus.requiredBytes > 0
          ? ` (${formatDownloadProgress(modelStatus.downloadedBytes, modelStatus.requiredBytes)})`
          : ''
      return {
        kind: 'downloading',
        statusPill: 'Downloading',
        message: `Downloading photo search files${progressText}…`,
        ...baseCounts,
        detailError: null,
        canRetry: false
      }
    }
    const detailError =
      photoTriggerError ??
      semanticIndex.actionError ??
      modelStatus.error ??
      indexProgress.lastError ??
      null
    if (
      photoTriggerPhase === 'failed' ||
      (photoTriggerPhase === 'watching' && indexProgress.status === 'failed') ||
      modelStatus.state === 'error'
    ) {
      return {
        kind: 'failed',
        statusPill: 'Needs attention',
        message: 'Photo search setup needs attention.',
        ...baseCounts,
        detailError,
        canRetry: true
      }
    }
    if (
      photoTriggerPhase === 'checking' ||
      photoTriggerPhase === 'starting' ||
      indexProgress.status === 'running'
    ) {
      const countNote =
        indexProgress.totalPhotos > 0
          ? ` (${indexProgress.processedPhotos} of ${indexProgress.totalPhotos})`
          : ''
      return {
        kind: 'preparing',
        statusPill: 'Preparing',
        message: `Preparing photos for search${countNote}…`,
        ...baseCounts,
        detailError: null,
        canRetry: false
      }
    }
    if (
      indexProgress.status === 'paused' ||
      indexProgress.status === 'cancelled' ||
      indexProgress.status === 'interrupted'
    ) {
      return {
        kind: 'stopped',
        statusPill: 'Paused',
        message: 'Photo search setup stopped before finishing.',
        ...baseCounts,
        detailError: null,
        canRetry: true
      }
    }
    if (indexProgress.failedPhotos > 0 || indexProgress.unsupportedPhotos > 0) {
      if (indexProgress.currentIndexedPhotos > 0) {
        const issueCount =
          baseCounts.unpreparedCount > 0
            ? baseCounts.unpreparedCount
            : indexProgress.failedPhotos + indexProgress.unsupportedPhotos
        return {
          kind: 'partial',
          statusPill: 'Finished with exceptions',
          message: `Search setup finished. ${issueCount} ${issueCount === 1 ? 'photo’s contents couldn’t be searched.' : 'photos’ contents couldn’t be searched.'} ${indexProgress.currentIndexedPhotos} of ${indexProgress.totalCatalogPhotos} photos are searchable.`,
          ...baseCounts,
          detailError,
          canRetry: indexProgress.failedPhotos > 0
        }
      }
      return {
        kind: 'failed',
        statusPill: 'Needs attention',
        message: 'Photo search setup couldn’t prepare your photos.',
        ...baseCounts,
        detailError,
        canRetry: true
      }
    }
    if (
      indexProgress.totalCatalogPhotos > 0 &&
      indexProgress.currentIndexedPhotos > 0 &&
      indexProgress.currentIndexedPhotos < indexProgress.totalCatalogPhotos
    ) {
      const issueCount = baseCounts.unpreparedCount
      return {
        kind: 'partial',
        statusPill: 'Finished with exceptions',
        message: `Search setup finished. ${issueCount} ${issueCount === 1 ? 'photo’s contents couldn’t be searched.' : 'photos’ contents couldn’t be searched.'} ${indexProgress.currentIndexedPhotos} of ${indexProgress.totalCatalogPhotos} photos are searchable.`,
        ...baseCounts,
        detailError: null,
        canRetry: true
      }
    }

    if (
      modelStatus.state !== 'ready' ||
      (indexProgress.status === 'idle' &&
        indexProgress.totalCatalogPhotos > 0 &&
        indexProgress.currentIndexedPhotos === 0)
    ) {
      return {
        kind: 'preparing',
        statusPill: 'Preparing',
        message: 'Preparing photos for search…',
        ...baseCounts,
        detailError: null,
        canRetry: false
      }
    }

    return {
      kind: 'ready',
      statusPill: 'Ready',
      message: formatPhotoCount(
        indexProgress.currentIndexedPhotos,
        indexProgress.totalCatalogPhotos
      ),
      ...baseCounts,
      detailError: null,
      canRetry: false
    }
  }, [photoTriggerError, photoTriggerPhase, plan, semanticIndex])

  const documentState = useMemo<DocumentReadinessState>(() => {
    if (!plan || !plan.options.documents) {
      return {
        kind: 'idle',
        statusPill: 'Off',
        message: '',
        activeStep: 'idle',
        verifiedSearchableCount: null,
        verifiedTotalCount: null,
        unpreparedCount: 0,
        progressValue: null,
        progressMax: null,
        detailError: null,
        canRetry: false
      }
    }
    if (plan.phase === 'waiting') {
      return {
        kind: 'waiting',
        statusPill: 'Queued',
        message: 'Document search will start after the scan finishes.',
        activeStep: 'idle',
        verifiedSearchableCount: null,
        verifiedTotalCount: null,
        unpreparedCount: 0,
        progressValue: null,
        progressMax: null,
        detailError: null,
        canRetry: false
      }
    }
    if (plan.phase === 'stopped') {
      return {
        kind: 'stopped',
        statusPill: 'Stopped',
        message: 'Document search setup didn’t start because the scan stopped.',
        activeStep: 'idle',
        verifiedSearchableCount: null,
        verifiedTotalCount: null,
        unpreparedCount: 0,
        progressValue: null,
        progressMax: null,
        detailError: null,
        canRetry: false
      }
    }
    if (docTriggerPhase === 'empty') {
      return {
        kind: 'empty',
        statusPill: 'No documents',
        message: 'There are no documents to prepare for search.',
        activeStep: 'idle',
        verifiedSearchableCount: 0,
        verifiedTotalCount: 0,
        unpreparedCount: 0,
        progressValue: null,
        progressMax: null,
        detailError: null,
        canRetry: false
      }
    }
    const catalogTotalCandidates = [
      extProgress?.coverage.totalDocuments,
      docPageTotal,
      docSemProgress?.coverage.totalDocumentsWithText
    ].filter((n): n is number => typeof n === 'number' && Number.isFinite(n))
    const knownCatalogTotal =
      catalogTotalCandidates.length > 0 ? Math.max(...catalogTotalCandidates) : null

    if (docTriggerPhase === 'failed' || docSetupSnap.failure) {
      const vCount = docSemProgress?.coverageReady ? docSemProgress.coverage.indexedDocuments : null
      const vTotal = docSemProgress?.coverageReady
        ? Math.max(docSemProgress.coverage.indexedDocuments, knownCatalogTotal ?? 0)
        : knownCatalogTotal
      return {
        kind: 'failed',
        statusPill: 'Needs attention',
        message: docSetupSnap.failure?.summary ?? 'Document search setup needs attention.',
        activeStep: docSetupSnap.activeStep,
        verifiedSearchableCount: vCount,
        verifiedTotalCount: vTotal,
        unpreparedCount: vCount !== null && vTotal !== null ? Math.max(0, vTotal - vCount) : 0,
        progressValue: null,
        progressMax: null,
        detailError: docSetupSnap.failure?.detail ?? docTriggerError,
        canRetry: true
      }
    }
    if (docTriggerPhase === 'checking' || docSetupSnap.isRunning) {
      const desc = describeDocumentPreparingStep(
        docSetupSnap.activeStep,
        extProgress,
        docModelStatus,
        ocrModelStatus,
        ocrProgress,
        docSemProgress
      )
      return {
        kind: 'preparing',
        statusPill: 'Preparing',
        message: desc.message,
        activeStep: docSetupSnap.activeStep,
        verifiedSearchableCount: null,
        verifiedTotalCount: null,
        unpreparedCount: 0,
        progressValue: desc.progressValue,
        progressMax: desc.progressMax,
        detailError: null,
        canRetry: false
      }
    }
    if (!docSetupSnap.completedRun) {
      const vCount = docSemProgress?.coverageReady ? docSemProgress.coverage.indexedDocuments : null
      const vTotal = docSemProgress?.coverageReady
        ? Math.max(docSemProgress.coverage.indexedDocuments, knownCatalogTotal ?? 0)
        : knownCatalogTotal
      return {
        kind: 'stopped',
        statusPill: 'Paused',
        message: 'Document search setup stopped before finishing.',
        activeStep: 'idle',
        verifiedSearchableCount: vCount,
        verifiedTotalCount: vTotal,
        unpreparedCount: vCount !== null && vTotal !== null ? Math.max(0, vTotal - vCount) : 0,
        progressValue: null,
        progressMax: null,
        detailError: null,
        canRetry: true
      }
    }

    const coverageReady = Boolean(docSemProgress?.coverageReady)
    const verifiedCount = coverageReady ? (docSemProgress?.coverage.indexedDocuments ?? 0) : null
    const verifiedTotal = coverageReady
      ? Math.max(docSemProgress?.coverage.indexedDocuments ?? 0, knownCatalogTotal ?? 0)
      : knownCatalogTotal

    const failedTracks = docSemProgress?.coverage.failedTracks ?? 0
    const failedExt = extProgress?.coverage.failedDocuments ?? 0
    const failedOcr = ocrProgress?.coverage.failedDocuments ?? 0
    const hasFailures = failedTracks > 0 || failedExt > 0 || failedOcr > 0
    const unpreparedCount =
      verifiedCount !== null && verifiedTotal !== null
        ? Math.max(0, verifiedTotal - verifiedCount)
        : 0

    if (coverageReady && verifiedCount === 0 && (verifiedTotal ?? 0) > 0) {
      return {
        kind: 'failed',
        statusPill: 'Needs attention',
        message: 'Document search couldn’t prepare your documents.',
        activeStep: 'idle',
        verifiedSearchableCount: 0,
        verifiedTotalCount: verifiedTotal,
        unpreparedCount: verifiedTotal ?? 0,
        progressValue: null,
        progressMax: null,
        detailError:
          docSemProgress?.lastError ?? extProgress?.lastError ?? ocrProgress?.lastError ?? null,
        canRetry: true
      }
    }

    if (coverageReady && (unpreparedCount > 0 || hasFailures)) {
      const issueCount =
        unpreparedCount > 0 ? unpreparedCount : failedTracks + failedExt + failedOcr
      const searchableSummary =
        verifiedCount !== null && verifiedTotal !== null
          ? ` ${verifiedCount} of ${verifiedTotal} documents are searchable.`
          : ''
      return {
        kind: 'partial',
        statusPill: 'Finished with exceptions',
        message:
          issueCount > 0
            ? `Search setup finished. ${issueCount} ${issueCount === 1 ? 'document’s contents couldn’t be searched.' : 'documents’ contents couldn’t be searched.'}${searchableSummary}`
            : `Search setup finished.${searchableSummary}`,
        activeStep: 'idle',
        verifiedSearchableCount: verifiedCount,
        verifiedTotalCount: verifiedTotal,
        unpreparedCount: issueCount,
        progressValue: null,
        progressMax: null,
        detailError:
          docSemProgress?.lastError ?? extProgress?.lastError ?? ocrProgress?.lastError ?? null,
        canRetry: hasFailures
      }
    }

    return {
      kind: 'ready',
      statusPill: 'Ready',
      message: formatDocumentReadyMessage(verifiedCount, verifiedTotal),
      activeStep: 'idle',
      verifiedSearchableCount: verifiedCount,
      verifiedTotalCount: verifiedTotal,
      unpreparedCount: 0,
      progressValue: null,
      progressMax: null,
      detailError: null,
      canRetry: false
    }
  }, [
    docModelStatus,
    docPageTotal,
    docSemProgress,
    docSetupSnap,
    docTriggerError,
    docTriggerPhase,
    extProgress,
    ocrModelStatus,
    ocrProgress,
    plan
  ])

  const summary = useMemo(
    () => summarizeScanSearchReadiness(plan, photoState, documentState),
    [documentState, photoState, plan]
  )

  const retryPhotos = useCallback(() => {
    void startOrRetryPhotos()
  }, [startOrRetryPhotos])

  const retryDocuments = useCallback(() => {
    void startOrRetryDocuments({ isRetry: true })
  }, [startOrRetryDocuments])

  const retryAllFailed = useCallback(() => {
    if (plan?.options.photos && photoState.canRetry) {
      void startOrRetryPhotos()
    }
    if (plan?.options.documents && documentState.canRetry) {
      void startOrRetryDocuments({ isRetry: true })
    }
  }, [documentState.canRetry, photoState.canRetry, plan, startOrRetryDocuments, startOrRetryPhotos])

  return {
    plan,
    photos: photoState,
    documents: documentState,
    summary,
    retryPhotos,
    retryDocuments,
    retryAllFailed
  }
}
