/**
 * Personal Vault — Auto Document Processing Scheduler
 *
 * When document content search is enabled (the local search model is verified
 * and ready), automatically coordinates newly scanned or changed documents:
 *   1. Text extraction (reusing already-extracted current revisions)
 *   2. Offline OCR ONLY when needed AND the user has authorized scanned-page
 *      reading (verified OCR model ready)
 *   3. Document semantic indexing for unindexed or stale tracks
 *
 * Queues at most one follow-up pass when a scan completes mid-run and respects
 * shutdown / disposal cleanly. Never triggers model downloads automatically.
 */

import type { DocumentExtractionProgressDto as DocumentExtractionProgress } from '../../../shared/validation/ipc-schemas'
import type { DocumentOcrProgress } from './ocr/coordinator'
import type { DocumentSemanticProgress } from './semantic/coordinator'
import type { DocSemanticJobRecord } from '../catalog/document-semantic-repository'

export interface AutoDocumentScanProgressEvent {
  readonly jobId: number
  readonly status: string
}

export interface AutoDocumentExtractionPort {
  startExtraction(input?: {
    scope?: 'all' | 'filtered'
    retryFailed?: boolean
  }): Promise<DocumentExtractionProgress>
  onProgress(listener: (progress: DocumentExtractionProgress) => void): () => void
  waitForIdle?(): Promise<void>
}

export interface AutoDocumentOcrPort {
  startOcr(input?: {
    scope?: 'ocr_needed' | 'filtered' | 'all'
    retryFailed?: boolean
  }): Promise<DocumentOcrProgress>
  getProgress(): DocumentOcrProgress
  onProgress(listener: (progress: DocumentOcrProgress) => void): () => void
}

export interface AutoDocumentSemanticPort {
  startIndexing(options: {
    scopeKind: 'unindexed_or_stale' | 'filtered' | 'all'
    retryFailed?: boolean
  }): Promise<DocSemanticJobRecord | null>
  getProgress(): DocumentSemanticProgress
  onProgress(listener: (progress: DocumentSemanticProgress) => void): () => void
}

export interface AutoDocumentModelManagerPort {
  getStatus(): { readonly state: string }
  onStatusChange?(listener: (status: { readonly state: string }) => void): () => void
}

export interface AutoDocumentSchedulerOptions {
  readonly extractionCoordinator: AutoDocumentExtractionPort
  readonly ocrCoordinator?: AutoDocumentOcrPort
  readonly ocrModelManager?: AutoDocumentModelManagerPort
  readonly semanticCoordinator: AutoDocumentSemanticPort
  readonly semanticModelManager: AutoDocumentModelManagerPort
  readonly isCatalogClosed: () => boolean
  readonly isDisabled?: () => boolean
  readonly shouldYield?: () => boolean
  readonly yieldRetryMs?: number
  readonly log?: (message: string) => void
}

const TERMINAL_STATUSES = new Set([
  'idle',
  'completed',
  'failed',
  'cancelled',
  'paused',
  'interrupted'
])

function waitForTerminal<T extends { readonly status: string }>(
  onProgress: (listener: (p: T) => void) => () => void,
  initial: T,
  isDisposed: () => boolean,
  timeoutMs = 120_000
): Promise<T> {
  if (TERMINAL_STATUSES.has(initial.status) || isDisposed()) {
    return Promise.resolve(initial)
  }
  return new Promise<T>((resolve) => {
    let settled = false
    const finish = (val: T): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      unsub()
      resolve(val)
    }
    const timer = setTimeout(() => finish(initial), timeoutMs)
    const unsub = onProgress((prog) => {
      if (isDisposed() || TERMINAL_STATUSES.has(prog.status)) {
        finish(prog)
      }
    })
  })
}

export class AutoDocumentProcessingScheduler {
  private readonly extraction: AutoDocumentExtractionPort
  private readonly ocr?: AutoDocumentOcrPort
  private readonly ocrModelManager?: AutoDocumentModelManagerPort
  private readonly semantic: AutoDocumentSemanticPort
  private readonly semanticModelManager: AutoDocumentModelManagerPort
  private readonly isCatalogClosed: () => boolean
  private readonly isDisabled: () => boolean
  private readonly shouldYield?: () => boolean
  private readonly yieldRetryMs: number
  private readonly log?: (message: string) => void

  private readonly scanJobLastStatus = new Map<number, string>()
  private running = false
  private queuedFollowUp = false
  private disposed = false
  private activeRunPromise: Promise<void> | null = null
  private yieldTimer: ReturnType<typeof setTimeout> | null = null

  public constructor(options: AutoDocumentSchedulerOptions) {
    this.extraction = options.extractionCoordinator
    this.ocr = options.ocrCoordinator
    this.ocrModelManager = options.ocrModelManager
    this.semantic = options.semanticCoordinator
    this.semanticModelManager = options.semanticModelManager
    this.isCatalogClosed = options.isCatalogClosed
    this.isDisabled = options.isDisabled ?? (() => false)
    this.shouldYield = options.shouldYield
    this.yieldRetryMs = Math.max(50, options.yieldRetryMs ?? 5_000)
    this.log = options.log
  }

  private scheduleYieldRetry(): void {
    if (this.disposed || this.yieldTimer !== null) return
    this.yieldTimer = setTimeout(() => {
      this.yieldTimer = null
      if (this.isEnabled()) {
        void this.triggerPipeline('yield_retry')
      }
    }, this.yieldRetryMs)
    this.yieldTimer.unref?.()
  }

  public isEnabled(): boolean {
    return (
      !this.disposed &&
      !this.isDisabled() &&
      !this.isCatalogClosed() &&
      this.semanticModelManager.getStatus().state === 'ready'
    )
  }

  public handleScanProgress(event: AutoDocumentScanProgressEvent): void {
    const prev = this.scanJobLastStatus.get(event.jobId)
    this.scanJobLastStatus.set(event.jobId, event.status)
    if (prev === 'completed' || event.status !== 'completed') return
    if (!this.isEnabled()) return
    this.triggerPipeline('scan_completed')
  }

  public triggerPipeline(reason: string): Promise<void> {
    if (!this.isEnabled()) return Promise.resolve()
    if (this.running) {
      this.queuedFollowUp = true
      return this.activeRunPromise ?? Promise.resolve()
    }
    this.running = true
    const run = this.executePipeline(reason).finally(() => {
      this.running = false
      this.activeRunPromise = null
      if (this.queuedFollowUp && this.isEnabled()) {
        this.queuedFollowUp = false
        void this.triggerPipeline('queued_follow_up')
      }
    })
    this.activeRunPromise = run
    return run
  }

  private async executePipeline(reason: string): Promise<void> {
    try {
      if (this.shouldYield?.()) {
        this.log?.(`autoDocumentScheduler: yielding to interactive work (${reason})`)
        this.scheduleYieldRetry()
        return
      }
      this.log?.(`autoDocumentScheduler: starting pipeline (${reason})`)
      // 1. Extract text for new/changed documents (current revisions reused)
      const extStart = await this.extraction.startExtraction({ scope: 'all', retryFailed: false })
      await waitForTerminal(
        (l) => this.extraction.onProgress(l),
        extStart,
        () => this.disposed || this.isCatalogClosed()
      )
      if (this.disposed || this.isCatalogClosed() || !this.isEnabled()) return

      if (this.shouldYield?.()) {
        this.log?.(`autoDocumentScheduler: yielding before OCR (${reason})`)
        this.scheduleYieldRetry()
        return
      }

      // 2. Run OCR only when authorized (OCR model ready) and needed
      if (this.ocr && this.ocrModelManager?.getStatus().state === 'ready') {
        const ocrStart = await this.ocr.startOcr({ scope: 'ocr_needed', retryFailed: false })
        await waitForTerminal(
          (l) => this.ocr!.onProgress(l),
          ocrStart,
          () => this.disposed || this.isCatalogClosed()
        )
        if (this.disposed || this.isCatalogClosed() || !this.isEnabled()) return
      }

      if (this.shouldYield?.()) {
        this.log?.(`autoDocumentScheduler: yielding before indexing (${reason})`)
        this.scheduleYieldRetry()
        return
      }

      // 3. Index unindexed or stale document tracks for search
      await this.semantic.startIndexing({ scopeKind: 'unindexed_or_stale', retryFailed: false })
      const semProg = this.semantic.getProgress()
      await waitForTerminal(
        (l) => this.semantic.onProgress(l),
        semProg,
        () => this.disposed || this.isCatalogClosed()
      )
      this.log?.(`autoDocumentScheduler: pipeline finished (${reason})`)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.log?.(`autoDocumentScheduler: skipped or failed (${msg})`)
    }
  }

  public dispose(): void {
    this.disposed = true
    this.queuedFollowUp = false
    if (this.yieldTimer) {
      clearTimeout(this.yieldTimer)
      this.yieldTimer = null
    }
  }
}

export function attachAutoDocumentProcessingScheduler(
  options: AutoDocumentSchedulerOptions & {
    readonly scanCoordinator: {
      onProgress(listener: (event: AutoDocumentScanProgressEvent) => void): () => void
    }
  }
): { readonly scheduler: AutoDocumentProcessingScheduler; readonly dispose: () => void } {
  const scheduler = new AutoDocumentProcessingScheduler(options)
  const unsubScan = options.scanCoordinator.onProgress((event) => {
    scheduler.handleScanProgress(event)
  })
  let prevState = options.semanticModelManager.getStatus().state
  const unsubModel = options.semanticModelManager.onStatusChange?.((status) => {
    const wasReady = prevState === 'ready'
    prevState = status.state
    if (!wasReady && status.state === 'ready') {
      void scheduler.triggerPipeline('model_became_ready')
    }
  })

  return {
    scheduler,
    dispose: () => {
      unsubScan()
      unsubModel?.()
      scheduler.dispose()
    }
  }
}
