import type {
  DocSemanticModelStatusDto,
  DocumentExtractionProgressDto,
  DocumentOcrProgressDto,
  DocumentSemanticProgressDto,
  OcrModelStatusDto
} from '../../../shared/validation/document-schemas'

export type DocumentSetupStep =
  'idle' | 'extracting' | 'downloading_search' | 'downloading_ocr' | 'reading_scans' | 'indexing'

export interface DocumentSetupFailure {
  readonly step: Exclude<DocumentSetupStep, 'idle'>
  readonly summary: string
  readonly detail: string
}

export interface DocumentSetupSnapshot {
  readonly isRunning: boolean
  readonly activeStep: DocumentSetupStep
  readonly includeScannedPages: boolean
  readonly failure: DocumentSetupFailure | null
  readonly completedRun: boolean
  readonly resumePending: boolean
}

const pendingSetupKey = 'personal-vault:pending-document-search-setup'

function pendingSetup(): 'text' | 'scans' | null {
  try {
    const value = window.localStorage.getItem(pendingSetupKey)
    return value === 'text' || value === 'scans' ? value : null
  } catch {
    return null
  }
}

export function formatApproxMb(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB'
  if (bytes >= 1_000_000) {
    return `${Math.max(1, Math.round(bytes / 1_000_000))} MB`
  }
  if (bytes >= 1_000) {
    return `${Math.max(1, Math.round(bytes / 1_000))} KB`
  }
  return `${Math.round(bytes)} B`
}

export function formatDownloadProgress(downloadedBytes: number, totalBytes: number): string {
  if (!Number.isFinite(totalBytes) || totalBytes <= 0) {
    return formatApproxMb(downloadedBytes)
  }
  if (totalBytes >= 1_000_000) {
    const totalMb = Math.max(1, Math.round(totalBytes / 1_000_000))
    const doneMb = Math.min(totalMb, Math.max(0, Math.round(downloadedBytes / 1_000_000)))
    return `${doneMb} of ${totalMb} MB`
  }
  if (totalBytes >= 1_000) {
    const totalKb = Math.max(1, Math.round(totalBytes / 1_000))
    const doneKb = Math.min(totalKb, Math.max(0, Math.round(downloadedBytes / 1_000)))
    return `${doneKb} of ${totalKb} KB`
  }
  return `${Math.min(totalBytes, Math.max(0, Math.round(downloadedBytes)))} of ${Math.round(totalBytes)} B`
}

function stepFailureSummary(step: Exclude<DocumentSetupStep, 'idle'>): string {
  switch (step) {
    case 'extracting':
      return 'Personal Vault couldn’t finish reading your document text.'
    case 'downloading_search':
      return 'Personal Vault couldn’t download the search files.'
    case 'downloading_ocr':
      return 'Personal Vault couldn’t download the scan-reading files.'
    case 'reading_scans':
      return 'Personal Vault couldn’t finish reading scanned pages.'
    case 'indexing':
      return 'Personal Vault couldn’t finish indexing your documents for search.'
  }
}

export async function runAndAwaitTerminal<T>(
  subscribe: ((cb: (value: T) => void) => () => void) | undefined,
  trigger: () => Promise<T>,
  isTerminal: (value: T | null | undefined) => boolean
): Promise<T | null> {
  let settled = false
  let unsubscribe: (() => void) | undefined
  let resolveWait!: (value: T | null) => void
  const waitPromise = new Promise<T | null>((resolve) => {
    resolveWait = resolve
  })

  if (typeof subscribe === 'function') {
    unsubscribe = subscribe((val) => {
      if (!settled && isTerminal(val)) {
        settled = true
        unsubscribe?.()
        resolveWait(val)
      }
    })
  }

  try {
    const immediate = await trigger()
    if (!immediate || isTerminal(immediate) || typeof subscribe !== 'function') {
      if (!settled) {
        settled = true
        unsubscribe?.()
      }
      return immediate ?? null
    }
    return await waitPromise
  } catch (err) {
    if (!settled) {
      settled = true
      unsubscribe?.()
    }
    throw err
  }
}

async function waitForExistingTerminal<T>(
  subscribe: ((cb: (value: T) => void) => () => void) | undefined,
  fetchCurrent: (() => Promise<T>) | undefined,
  isTerminal: (value: T | null | undefined) => boolean
): Promise<T | null> {
  if (typeof subscribe !== 'function') {
    return typeof fetchCurrent === 'function' ? await fetchCurrent() : null
  }
  return await new Promise<T | null>((resolve) => {
    let settled = false
    const finish = (val: T | null) => {
      if (settled) return
      settled = true
      unsub()
      resolve(val)
    }
    const unsub = subscribe((val) => {
      if (isTerminal(val)) finish(val)
    })
    if (typeof fetchCurrent === 'function') {
      void fetchCurrent()
        .then((curr) => {
          if (isTerminal(curr)) finish(curr)
        })
        .catch(() => {})
    }
  })
}

const isExtractionTerminal = (p: DocumentExtractionProgressDto | null | undefined): boolean =>
  !p ||
  p.status === 'completed' ||
  p.status === 'paused' ||
  p.status === 'cancelled' ||
  p.status === 'interrupted' ||
  p.status === 'failed'

const isOcrTerminal = (p: DocumentOcrProgressDto | null | undefined): boolean =>
  !p ||
  p.status === 'completed' ||
  p.status === 'paused' ||
  p.status === 'cancelled' ||
  p.status === 'interrupted' ||
  p.status === 'failed'

const isSemanticTerminal = (p: DocumentSemanticProgressDto | null | undefined): boolean =>
  !p ||
  p.status === 'completed' ||
  p.status === 'paused' ||
  p.status === 'cancelled' ||
  p.status === 'interrupted' ||
  p.status === 'failed'

const isDocModelTerminal = (s: DocSemanticModelStatusDto | null | undefined): boolean =>
  !s ||
  s.state === 'ready' ||
  s.state === 'error' ||
  s.state === 'cancelled' ||
  s.state === 'corrupt' ||
  s.state === 'unprovisioned'

const isOcrModelTerminal = (s: OcrModelStatusDto | null | undefined): boolean =>
  !s ||
  s.state === 'ready' ||
  s.state === 'error' ||
  s.state === 'cancelled' ||
  s.state === 'missing'

export class DocumentSearchSetupController {
  private readonly interruptedSetup = pendingSetup()
  private state: DocumentSetupSnapshot = {
    isRunning: false,
    activeStep: 'idle',
    includeScannedPages: this.interruptedSetup === 'scans',
    failure: null,
    completedRun: false,
    resumePending: this.interruptedSetup !== null
  }
  private readonly listeners = new Set<(snapshot: DocumentSetupSnapshot) => void>()
  private readonly refreshCallbacks = new Set<() => void>()
  private activePromise: Promise<void> | null = null
  private stopRequested = false

  public getSnapshot(): DocumentSetupSnapshot {
    return { ...this.state }
  }

  public subscribe(listener: (snapshot: DocumentSetupSnapshot) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  public registerRefreshCallback(cb: () => void): () => void {
    this.refreshCallbacks.add(cb)
    return () => {
      this.refreshCallbacks.delete(cb)
    }
  }

  private setState(partial: Partial<DocumentSetupSnapshot>): void {
    this.state = { ...this.state, ...partial }
    const snap = this.getSnapshot()
    for (const listener of this.listeners) {
      try {
        listener(snap)
      } catch {
        // ignore listener errors
      }
    }
  }

  private notifyRefresh(): void {
    for (const cb of this.refreshCallbacks) {
      try {
        cb()
      } catch {
        // ignore callback errors
      }
    }
  }

  public setIncludeScannedPages(enabled: boolean): void {
    this.setState({ includeScannedPages: enabled })
  }

  public clearFailure(): void {
    if (this.state.failure) {
      this.setState({ failure: null })
    }
  }

  public dismissInterruptedSetup(): void {
    try {
      window.localStorage.removeItem(pendingSetupKey)
    } catch {
      // Ignore storage failures when dismissing interrupted state.
    }
    this.setState({ resumePending: false, failure: null })
    this.notifyRefresh()
  }

  public async pauseOrCancelActive(): Promise<void> {
    if (!this.state.isRunning) return
    this.stopRequested = true
    const api = window.api
    if (!api) return
    switch (this.state.activeStep) {
      case 'extracting':
        await api.pauseDocumentExtraction?.().catch(() => {})
        break
      case 'downloading_search':
        await api.cancelDocSemanticModel?.().catch(() => {})
        break
      case 'downloading_ocr':
        await api.cancelOcrModel?.().catch(() => {})
        break
      case 'reading_scans':
        await api.pauseDocumentOcr?.().catch(() => {})
        break
      case 'indexing':
        await api.pauseDocumentSemanticIndexing?.().catch(() => {})
        break
    }
  }

  public async startOrResume(options?: {
    readonly includeScannedPages?: boolean
    readonly isRetry?: boolean
    readonly ocrOnly?: boolean
  }): Promise<void> {
    if (this.activePromise) {
      return await this.activePromise
    }

    const includeScans = options?.includeScannedPages ?? this.state.includeScannedPages
    const isRetry = options?.isRetry === true
    const ocrOnly = options?.ocrOnly === true
    this.stopRequested = false
    try {
      window.localStorage.setItem(pendingSetupKey, includeScans ? 'scans' : 'text')
    } catch {
      // The backend jobs remain resumable if renderer storage is unavailable.
    }
    this.setState({
      isRunning: true,
      includeScannedPages: includeScans,
      failure: null,
      completedRun: false,
      resumePending: true
    })

    const run = async (): Promise<void> => {
      const api = window.api
      if (!api) {
        this.setState({ isRunning: false, activeStep: 'idle' })
        return
      }

      let currentStep: Exclude<DocumentSetupStep, 'idle'> = 'extracting'
      try {
        // 1. Read document text (unless ocrOnly shortcut was triggered from partial-success Details)
        if (!ocrOnly) {
          currentStep = 'extracting'
          this.setState({ activeStep: 'extracting' })
          const extBefore =
            typeof api.getDocumentExtractionProgress === 'function'
              ? await api.getDocumentExtractionProgress()
              : null

          let extFinal: DocumentExtractionProgressDto | null = extBefore
          if (extBefore?.status === 'running') {
            extFinal = await waitForExistingTerminal(
              api.onDocumentExtractionProgress?.bind(api),
              api.getDocumentExtractionProgress?.bind(api),
              isExtractionTerminal
            )
          } else if (extBefore?.status === 'paused' || extBefore?.status === 'interrupted') {
            if (typeof api.resumeDocumentExtraction === 'function') {
              extFinal = await runAndAwaitTerminal(
                api.onDocumentExtractionProgress?.bind(api),
                () => api.resumeDocumentExtraction(),
                isExtractionTerminal
              )
            }
          } else if (typeof api.startDocumentExtraction === 'function') {
            const needsExtraction =
              !extBefore ||
              extBefore.coverage.notExtractedDocuments > 0 ||
              extBefore.coverage.staleDocuments > 0 ||
              (isRetry && extBefore.coverage.failedDocuments > 0)
            if (needsExtraction) {
              extFinal = await runAndAwaitTerminal(
                api.onDocumentExtractionProgress?.bind(api),
                () => api.startDocumentExtraction({ scope: 'all', retryFailed: isRetry }),
                isExtractionTerminal
              )
            }
          }

          if (this.stopRequested) {
            this.setState({ isRunning: false, activeStep: 'idle' })
            this.notifyRefresh()
            return
          }
          if (extFinal?.status === 'failed') {
            throw new Error(extFinal.lastError ?? 'Text extraction failed.')
          }
          if (
            extFinal?.status === 'paused' ||
            extFinal?.status === 'cancelled' ||
            extFinal?.status === 'interrupted'
          ) {
            this.setState({ isRunning: false, activeStep: 'idle' })
            this.notifyRefresh()
            return
          }
        }

        // 2. Download search files if not already installed
        currentStep = 'downloading_search'
        if (typeof api.getDocSemanticModelStatus === 'function') {
          let modelStatus = await api.getDocSemanticModelStatus()
          if (this.stopRequested) {
            this.setState({ isRunning: false, activeStep: 'idle' })
            this.notifyRefresh()
            return
          }
          if (modelStatus.state !== 'ready') {
            this.setState({ activeStep: 'downloading_search' })
            if (
              modelStatus.state === 'downloading' ||
              modelStatus.state === 'importing' ||
              modelStatus.state === 'verifying'
            ) {
              modelStatus =
                (await waitForExistingTerminal(
                  api.onDocSemanticModelStatus?.bind(api),
                  api.getDocSemanticModelStatus?.bind(api),
                  isDocModelTerminal
                )) ?? modelStatus
            } else if (typeof api.downloadDocSemanticModel === 'function') {
              modelStatus = await api.downloadDocSemanticModel()
            }

            if (this.stopRequested || modelStatus.state === 'cancelled') {
              this.setState({ isRunning: false, activeStep: 'idle' })
              this.notifyRefresh()
              return
            }
            if (modelStatus.state !== 'ready') {
              throw new Error(
                modelStatus.errorMessage ?? 'Search files could not be downloaded or verified.'
              )
            }
          }
        }

        // 3. Optional reading of scanned pages (or resume interrupted OCR job)
        const ocrProgBefore =
          typeof api.getDocumentOcrProgress === 'function'
            ? await api.getDocumentOcrProgress()
            : null
        const hasPendingOcrJob =
          ocrProgBefore?.status === 'running' ||
          ocrProgBefore?.status === 'paused' ||
          ocrProgBefore?.status === 'interrupted'

        if (includeScans || ocrOnly || hasPendingOcrJob) {
          currentStep = 'downloading_ocr'
          if (typeof api.getOcrModelStatus === 'function') {
            let ocrModel = await api.getOcrModelStatus()
            if (this.stopRequested) {
              this.setState({ isRunning: false, activeStep: 'idle' })
              this.notifyRefresh()
              return
            }
            if (ocrModel.state !== 'ready') {
              this.setState({ activeStep: 'downloading_ocr' })
              if (ocrModel.state === 'installing') {
                ocrModel =
                  (await waitForExistingTerminal(
                    api.onOcrModelStatus?.bind(api),
                    api.getOcrModelStatus?.bind(api),
                    isOcrModelTerminal
                  )) ?? ocrModel
              } else if (typeof api.downloadOcrModel === 'function') {
                ocrModel = await api.downloadOcrModel()
              }

              if (this.stopRequested || ocrModel.state === 'cancelled') {
                this.setState({ isRunning: false, activeStep: 'idle' })
                this.notifyRefresh()
                return
              }
              if (ocrModel.state !== 'ready') {
                throw new Error(
                  ocrModel.error ?? 'Scan-reading files could not be downloaded or verified.'
                )
              }
            }
          }

          currentStep = 'reading_scans'
          this.setState({ activeStep: 'reading_scans' })
          let ocrFinal: DocumentOcrProgressDto | null = ocrProgBefore
          if (ocrProgBefore?.status === 'running') {
            ocrFinal = await waitForExistingTerminal(
              api.onDocumentOcrProgress?.bind(api),
              api.getDocumentOcrProgress?.bind(api),
              isOcrTerminal
            )
          } else if (
            ocrProgBefore?.status === 'paused' ||
            ocrProgBefore?.status === 'interrupted'
          ) {
            if (typeof api.resumeDocumentOcr === 'function') {
              ocrFinal = await runAndAwaitTerminal(
                api.onDocumentOcrProgress?.bind(api),
                () => api.resumeDocumentOcr(),
                isOcrTerminal
              )
            }
          } else if (typeof api.startDocumentOcr === 'function') {
            const needsOcr =
              !ocrProgBefore ||
              !ocrProgBefore.coverageReady ||
              ocrProgBefore.coverageRefreshing ||
              includeScans ||
              ocrProgBefore.coverage.ocrNeededDocuments > 0 ||
              (isRetry && ocrProgBefore.coverage.failedDocuments > 0)
            if (needsOcr) {
              ocrFinal = await runAndAwaitTerminal(
                api.onDocumentOcrProgress?.bind(api),
                () => api.startDocumentOcr({ scope: 'ocr_needed', retryFailed: isRetry }),
                isOcrTerminal
              )
            }
          }

          if (this.stopRequested) {
            this.setState({ isRunning: false, activeStep: 'idle' })
            this.notifyRefresh()
            return
          }
          if (ocrFinal?.status === 'failed') {
            throw new Error(ocrFinal.lastError ?? 'Reading scanned pages failed.')
          }
          if (
            ocrFinal?.status === 'paused' ||
            ocrFinal?.status === 'cancelled' ||
            ocrFinal?.status === 'interrupted'
          ) {
            this.setState({ isRunning: false, activeStep: 'idle' })
            this.notifyRefresh()
            return
          }
        }

        // 4. Search indexing
        currentStep = 'indexing'
        this.setState({ activeStep: 'indexing' })
        const semBefore =
          typeof api.getDocumentSemanticProgress === 'function'
            ? await api.getDocumentSemanticProgress()
            : null

        let semFinal: DocumentSemanticProgressDto | null = semBefore
        if (semBefore?.status === 'running') {
          semFinal = await waitForExistingTerminal(
            api.onDocumentSemanticProgress?.bind(api),
            api.getDocumentSemanticProgress?.bind(api),
            isSemanticTerminal
          )
        } else if (semBefore?.status === 'paused' || semBefore?.status === 'interrupted') {
          if (typeof api.resumeDocumentSemanticIndexing === 'function') {
            semFinal = await runAndAwaitTerminal(
              api.onDocumentSemanticProgress?.bind(api),
              () => api.resumeDocumentSemanticIndexing(),
              isSemanticTerminal
            )
          }
        } else if (typeof api.startDocumentSemanticIndexing === 'function') {
          const needsIndexing =
            !semBefore ||
            !semBefore.coverageReady ||
            semBefore.coverage.unindexedTracks > 0 ||
            semBefore.coverage.staleTracks > 0 ||
            (isRetry && semBefore.coverage.failedTracks > 0) ||
            semBefore.coverage.indexedDocuments === 0
          if (needsIndexing) {
            semFinal = await runAndAwaitTerminal(
              api.onDocumentSemanticProgress?.bind(api),
              () =>
                api.startDocumentSemanticIndexing({
                  scope: 'unindexed_or_stale',
                  retryFailed: isRetry
                }),
              isSemanticTerminal
            )
          }
        }

        if (this.stopRequested) {
          this.setState({ isRunning: false, activeStep: 'idle' })
          this.notifyRefresh()
          return
        }
        if (semFinal?.status === 'failed') {
          throw new Error(semFinal.lastError ?? 'Search indexing failed.')
        }
        if (
          semFinal?.status === 'paused' ||
          semFinal?.status === 'cancelled' ||
          semFinal?.status === 'interrupted'
        ) {
          this.setState({ isRunning: false, activeStep: 'idle' })
          this.notifyRefresh()
          return
        }

        try {
          window.localStorage.removeItem(pendingSetupKey)
        } catch {
          // Setup completed even if renderer storage is unavailable.
        }
        this.setState({
          isRunning: false,
          activeStep: 'idle',
          failure: null,
          completedRun: true,
          resumePending: false
        })
        this.notifyRefresh()
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err)
        this.setState({
          isRunning: false,
          activeStep: 'idle',
          failure: {
            step: currentStep,
            summary: stepFailureSummary(currentStep),
            detail
          }
        })
        this.notifyRefresh()
      } finally {
        this.activePromise = null
      }
    }

    this.activePromise = run()
    return await this.activePromise
  }
}

const controllersByApi = new WeakMap<object, DocumentSearchSetupController>()
let fallbackController: DocumentSearchSetupController | null = null

export function getDocumentSearchSetupController(): DocumentSearchSetupController {
  const api = typeof window !== 'undefined' ? window.api : undefined
  if (api && typeof api === 'object') {
    let existing = controllersByApi.get(api)
    if (!existing) {
      existing = new DocumentSearchSetupController()
      controllersByApi.set(api, existing)
    }
    return existing
  }
  if (!fallbackController) {
    fallbackController = new DocumentSearchSetupController()
  }
  return fallbackController
}

export function resetDocumentSearchSetupForTests(): void {
  fallbackController = null
}
