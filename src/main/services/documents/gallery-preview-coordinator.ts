import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { Worker } from 'node:worker_threads'
import {
  PLAIN_TEXT_TILE_EXTENSIONS,
  supportsDocumentTile
} from '../../../shared/types/document-tile-formats'
import {
  GetDocumentTileResponseSchema,
  type GetDocumentTileResponse
} from '../../../shared/validation/document-schemas'
import { resolveDocumentPreviewLocation } from '../backup/recovered-file-resolver'
import type { CatalogDatabase } from '../catalog'
import { resolveMainWorkerScriptPath } from '../worker-path'
import {
  acquireWorkerBudgetSlot,
  type AppWorkerBudget,
  type WorkerBudgetReservation
} from '../worker-budget'
import { readTextCover } from './gallery-preview'
import type {
  GalleryPreviewWorkerRequestMessage,
  GalleryPreviewWorkerResponseMessage
} from './gallery-preview-worker'
import {
  DEFAULT_SOURCE_READER_FS_DEPS,
  readAndVerifySourceWithExplicitLimit,
  type DocumentSourceReaderFsDeps
} from './source-reader'

const PDF_MAX_INPUT_BYTES = 32 * 1024 * 1024
const TEXT_MAX_INPUT_BYTES = 512 * 1024

const DEFAULT_PDF_RENDER_TIMEOUT_MS = 5_000
const DEFAULT_TEXT_READ_TIMEOUT_MS = 5_000
const DEFAULT_MAX_ORPHANED_READS = 16
const DEFAULT_MAX_CACHE_ENTRIES = 128
const DEFAULT_MAX_CACHE_BYTES = 32 * 1024 * 1024
const DEFAULT_MAX_PENDING_PDF_JOBS = 64
const DEFAULT_MAX_PENDING_TEXT_JOBS = 64
const DEFAULT_MAX_CONCURRENT_TEXT_READS = 4
const DEFAULT_IDLE_WORKER_TIMEOUT_MS = 30_000

const EMPTY_TILE: GetDocumentTileResponse = { image: null, text: null }

export interface DocumentGalleryPreviewCoordinatorOptions {
  readonly catalog: CatalogDatabase
  readonly workerScriptPath?: string
  readonly appPath?: string | null
  readonly isPackaged?: boolean
  readonly workerBudget?: AppWorkerBudget
  readonly tryReleaseExternalIdleWorker?: () => Promise<boolean>
  readonly pdfRenderTimeoutMs?: number
  readonly textReadTimeoutMs?: number
  readonly maxOrphanedReads?: number
  readonly maxCacheEntries?: number
  readonly maxCacheBytes?: number
  readonly maxPendingPdfJobs?: number
  readonly maxPendingTextJobs?: number
  readonly maxConcurrentTextReads?: number
  readonly idleWorkerTimeoutMs?: number
  readonly fsDeps?: DocumentSourceReaderFsDeps
}

interface CacheEntry {
  readonly value: GetDocumentTileResponse
  readonly approxBytes: number
}

interface TileCaller {
  readonly callerId: string
  readonly resolve: (tile: GetDocumentTileResponse) => void
}

interface SharedTileJob {
  readonly key: string
  readonly kind: 'worker' | 'text'
  readonly extension: string
  readonly fileLocationId: number
  readonly maxInputBytes: number
  readonly callers: Map<string, TileCaller>
  state: 'queued' | 'running' | 'settled'
  abandoned: boolean
}

interface ActiveWorkerRender {
  readonly requestId: number
  readonly worker: Worker
  readonly job: SharedTileJob
  readonly timer: ReturnType<typeof setTimeout>
}

export class DocumentGalleryPreviewCoordinator {
  private readonly catalog: CatalogDatabase
  private readonly workerScriptPath?: string
  private readonly appPathOverride?: string | null
  private readonly isPackagedOverride?: boolean
  private readonly workerBudget?: AppWorkerBudget
  private readonly tryReleaseExternalIdleWorker?: () => Promise<boolean>
  private readonly pdfRenderTimeoutMs: number
  private readonly textReadTimeoutMs: number
  private readonly maxOrphanedReads: number
  private readonly maxCacheEntries: number
  private readonly maxCacheBytes: number
  private readonly maxPendingPdfJobs: number
  private readonly maxPendingTextJobs: number
  private readonly maxConcurrentTextReads: number
  private readonly idleWorkerTimeoutMs: number
  private readonly fsDeps: DocumentSourceReaderFsDeps

  private readonly tileCache = new Map<string, CacheEntry>()
  private tileCacheBytes = 0

  private readonly inFlightByKey = new Map<string, SharedTileJob>()
  private readonly callerToJob = new Map<string, SharedTileJob>()
  private readonly pdfQueue: SharedTileJob[] = []
  private readonly textQueue: SharedTileJob[] = []

  private activePdfJob: SharedTileJob | null = null
  private activePdfReadAbort: AbortController | null = null
  private activeWorkerRender: ActiveWorkerRender | null = null
  private activeTextJobs = 0
  private readonly activeTextPromises = new Set<Promise<void>>()
  private readonly activeTextAborts = new Set<AbortController>()
  private orphanedReads = 0

  private worker: Worker | null = null
  private readonly workerListeners = new WeakMap<
    Worker,
    {
      readonly onMessage: (rawMsg: unknown) => void
      readonly onError: () => void
      readonly onExit: () => void
    }
  >()
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  private readonly terminatingWorkers = new Set<Promise<number>>()

  private autoCallerSeq = 0
  private workerRequestSeq = 0
  private isShutdown = false

  public constructor(options: DocumentGalleryPreviewCoordinatorOptions) {
    this.catalog = options.catalog
    this.workerScriptPath = options.workerScriptPath
    this.appPathOverride = options.appPath
    this.isPackagedOverride = options.isPackaged
    this.workerBudget = options.workerBudget
    this.tryReleaseExternalIdleWorker = options.tryReleaseExternalIdleWorker
    this.pdfRenderTimeoutMs = options.pdfRenderTimeoutMs ?? DEFAULT_PDF_RENDER_TIMEOUT_MS
    this.textReadTimeoutMs = options.textReadTimeoutMs ?? DEFAULT_TEXT_READ_TIMEOUT_MS
    this.maxOrphanedReads = Math.max(1, options.maxOrphanedReads ?? DEFAULT_MAX_ORPHANED_READS)
    this.maxCacheEntries = Math.max(1, options.maxCacheEntries ?? DEFAULT_MAX_CACHE_ENTRIES)
    this.maxCacheBytes = Math.max(1024, options.maxCacheBytes ?? DEFAULT_MAX_CACHE_BYTES)
    this.maxPendingPdfJobs = Math.max(1, options.maxPendingPdfJobs ?? DEFAULT_MAX_PENDING_PDF_JOBS)
    this.maxPendingTextJobs = Math.max(
      1,
      options.maxPendingTextJobs ?? DEFAULT_MAX_PENDING_TEXT_JOBS
    )
    this.maxConcurrentTextReads = Math.max(
      1,
      options.maxConcurrentTextReads ?? DEFAULT_MAX_CONCURRENT_TEXT_READS
    )
    this.idleWorkerTimeoutMs = Math.max(
      0,
      options.idleWorkerTimeoutMs ?? DEFAULT_IDLE_WORKER_TIMEOUT_MS
    )
    this.fsDeps = options.fsDeps ?? DEFAULT_SOURCE_READER_FS_DEPS
  }

  public getDocumentTile(request: {
    readonly fileLocationId: number
    readonly requestId?: string
  }): Promise<GetDocumentTileResponse> {
    if (this.isShutdown) {
      return Promise.resolve(EMPTY_TILE)
    }

    const doc = this.catalog.getDocumentDetail(request.fileLocationId)
    if (!doc) {
      return Promise.resolve(EMPTY_TILE)
    }

    const extension = doc.extension.toLowerCase()
    if (!supportsDocumentTile(extension)) {
      return Promise.resolve(EMPTY_TILE)
    }

    const kind = PLAIN_TEXT_TILE_EXTENSIONS.has(extension) ? 'text' : 'worker'
    const maxInputBytes = kind === 'worker' ? PDF_MAX_INPUT_BYTES : TEXT_MAX_INPUT_BYTES
    if (doc.byteSize <= 0 || doc.byteSize > maxInputBytes) {
      return Promise.resolve(EMPTY_TILE)
    }

    const key = `${doc.fileLocationId}:${doc.discoveryObservationId}:${doc.byteSize}:${doc.filesystemMtimeMs}:${doc.activeHash}`
    const cached = this.getCached(key)
    if (cached) {
      return Promise.resolve(cached)
    }

    const callerId = request.requestId ?? `__auto_${++this.autoCallerSeq}`
    if (this.callerToJob.has(callerId)) {
      this.cancelTileRequest(callerId)
    }

    const existing = this.inFlightByKey.get(key)
    if (existing && existing.state !== 'settled') {
      existing.abandoned = false
      return new Promise<GetDocumentTileResponse>((resolvePromise) => {
        existing.callers.set(callerId, { callerId, resolve: resolvePromise })
        this.callerToJob.set(callerId, existing)
      })
    }

    if (kind === 'worker') {
      const pendingPdfCount = this.pdfQueue.length + (this.activePdfJob ? 1 : 0)
      if (pendingPdfCount >= this.maxPendingPdfJobs) {
        return Promise.resolve(EMPTY_TILE)
      }
    } else {
      const pendingTextCount = this.textQueue.length + this.activeTextJobs
      if (pendingTextCount >= this.maxPendingTextJobs) {
        return Promise.resolve(EMPTY_TILE)
      }
    }

    return new Promise<GetDocumentTileResponse>((resolvePromise) => {
      const job: SharedTileJob = {
        key,
        kind,
        extension,
        fileLocationId: request.fileLocationId,
        maxInputBytes,
        callers: new Map([[callerId, { callerId, resolve: resolvePromise }]]),
        state: 'queued',
        abandoned: false
      }
      this.inFlightByKey.set(key, job)
      this.callerToJob.set(callerId, job)

      if (kind === 'worker') {
        this.pdfQueue.push(job)
        this.preemptAbandonedActivePdfIfNeeded()
        this.pumpPdfQueue()
      } else {
        this.textQueue.push(job)
        this.pumpTextQueue()
      }
    })
  }

  public cancelTileRequest(requestId: string): boolean {
    const job = this.callerToJob.get(requestId)
    if (!job) {
      return false
    }
    this.callerToJob.delete(requestId)
    const caller = job.callers.get(requestId)
    if (caller) {
      job.callers.delete(requestId)
      caller.resolve(EMPTY_TILE)
    }

    if (job.callers.size > 0) {
      return true
    }

    if (job.state === 'queued') {
      job.state = 'settled'
      this.inFlightByKey.delete(job.key)
      const queue = job.kind === 'worker' ? this.pdfQueue : this.textQueue
      const idx = queue.indexOf(job)
      if (idx !== -1) {
        queue.splice(idx, 1)
      }
      return true
    }

    if (job.state === 'running') {
      job.abandoned = true
      if (job.kind === 'worker') {
        this.preemptAbandonedActivePdfIfNeeded()
      }
    }
    return true
  }

  public getDiagnostics(): {
    readonly cacheEntries: number
    readonly cacheBytes: number
    readonly queuedPdfCount: number
    readonly queuedTextCount: number
    readonly activeTextJobs: number
    readonly orphanedReads: number
    readonly hasActivePdfJob: boolean
    readonly hasLiveWorker: boolean
    readonly liveWorkers: number
    readonly terminatingWorkers: number
  } {
    const active = this.worker !== null ? 1 : 0
    const terminating = this.terminatingWorkers.size
    return {
      cacheEntries: this.tileCache.size,
      cacheBytes: this.tileCacheBytes,
      queuedPdfCount: this.pdfQueue.length,
      queuedTextCount: this.textQueue.length,
      activeTextJobs: this.activeTextJobs,
      orphanedReads: this.orphanedReads,
      hasActivePdfJob: this.activePdfJob !== null,
      hasLiveWorker: active > 0,
      liveWorkers: active + terminating,
      terminatingWorkers: terminating
    }
  }

  public async shutdown(): Promise<void> {
    this.isShutdown = true
    this.clearIdleTimer()
    this.activePdfReadAbort?.abort()
    this.activePdfReadAbort = null
    for (const ctrl of this.activeTextAborts) {
      ctrl.abort()
    }

    if (this.activeWorkerRender) {
      clearTimeout(this.activeWorkerRender.timer)
      this.activeWorkerRender = null
    }

    while (this.pdfQueue.length > 0) {
      const job = this.pdfQueue.shift()!
      this.settleJob(job, EMPTY_TILE, false)
    }
    while (this.textQueue.length > 0) {
      const job = this.textQueue.shift()!
      this.settleJob(job, EMPTY_TILE, false)
    }
    if (this.activePdfJob) {
      this.settleJob(this.activePdfJob, EMPTY_TILE, false)
      this.activePdfJob = null
    }

    if (this.worker) {
      const w = this.worker
      this.worker = null
      this.detachWorkerListeners(w)
      const term = this.retireWorkerGracefully(w)
      this.terminatingWorkers.add(term)
      void term.finally(() => this.terminatingWorkers.delete(term))
    }

    await Promise.all([...this.terminatingWorkers, ...this.activeTextPromises])
  }

  public async releaseIdleWorker(): Promise<boolean> {
    if (this.isShutdown || this.activePdfJob !== null || this.pdfQueue.length > 0) {
      return false
    }
    if (!this.worker) {
      return false
    }
    this.clearIdleTimer()
    const w = this.worker
    this.worker = null
    this.detachWorkerListeners(w)
    const term = this.retireWorkerGracefully(w)
    this.terminatingWorkers.add(term)
    try {
      await term
    } finally {
      this.terminatingWorkers.delete(term)
      this.pumpPdfQueue()
    }
    return true
  }

  private getCached(key: string): GetDocumentTileResponse | null {
    const entry = this.tileCache.get(key)
    if (!entry) return null
    // Refresh recency for LRU eviction.
    this.tileCache.delete(key)
    this.tileCache.set(key, entry)
    return entry.value
  }

  private setCached(key: string, value: GetDocumentTileResponse): void {
    if (!value.image && !value.text) return
    const approxBytes = (value.image?.length ?? 0) + (value.text?.length ?? 0)
    if (approxBytes > this.maxCacheBytes) return

    const existing = this.tileCache.get(key)
    if (existing) {
      this.tileCacheBytes -= existing.approxBytes
      this.tileCache.delete(key)
    }

    this.tileCache.set(key, { value, approxBytes })
    this.tileCacheBytes += approxBytes

    while (this.tileCache.size > this.maxCacheEntries || this.tileCacheBytes > this.maxCacheBytes) {
      const oldestKey = this.tileCache.keys().next().value
      if (oldestKey === undefined) break
      const oldest = this.tileCache.get(oldestKey)
      this.tileCache.delete(oldestKey)
      if (oldest) {
        this.tileCacheBytes -= oldest.approxBytes
      }
    }
  }

  private settleJob(
    job: SharedTileJob,
    tile: GetDocumentTileResponse,
    cacheIfNonEmpty: boolean
  ): void {
    if (job.state === 'settled') return
    job.state = 'settled'
    this.inFlightByKey.delete(job.key)

    if (cacheIfNonEmpty && !job.abandoned && (tile.image || tile.text)) {
      this.setCached(job.key, tile)
    }

    for (const [callerId, caller] of job.callers) {
      this.callerToJob.delete(callerId)
      caller.resolve(tile)
    }
    job.callers.clear()
  }

  private async readVerifiedDocumentBuffer(
    job: SharedTileJob,
    signal?: AbortSignal
  ): Promise<{ readonly ok: true; readonly buffer: Buffer } | { readonly ok: false }> {
    const resolved = await resolveDocumentPreviewLocation(this.catalog, job.fileLocationId, signal)
    if (!resolved || signal?.aborted) {
      return { ok: false }
    }
    if (resolved.expectedByteSize <= 0 || resolved.expectedByteSize > job.maxInputBytes) {
      return { ok: false }
    }
    const read = await readAndVerifySourceWithExplicitLimit(
      {
        sourcePath: resolved.filePath,
        approvedRoots: resolved.approvedRoots,
        expectedByteSize: resolved.expectedByteSize,
        expectedMtimeMs: resolved.expectedMtimeMs,
        expectedSha256: resolved.expectedSha256,
        maxInputBytes: job.maxInputBytes,
        signal
      },
      this.fsDeps
    )
    if (!read.ok || !read.buffer) {
      return { ok: false }
    }
    return { ok: true, buffer: read.buffer }
  }

  private readVerifiedDocumentBufferWithDeadline(
    job: SharedTileJob,
    timeoutMs: number,
    externalAbort?: AbortController
  ): Promise<{ readonly ok: true; readonly buffer: Buffer } | { readonly ok: false }> {
    if (this.orphanedReads >= this.maxOrphanedReads) {
      return Promise.resolve({ ok: false })
    }
    const abortController = externalAbort ?? new AbortController()
    if (abortController.signal.aborted) {
      return Promise.resolve({ ok: false })
    }

    let readSettled = false
    const readPromise = this.readVerifiedDocumentBuffer(job, abortController.signal)
      .catch(() => ({ ok: false as const }))
      .finally(() => {
        readSettled = true
      })

    return new Promise((resolvePromise) => {
      let resolved = false
      const cleanup = () => {
        clearTimeout(timer)
        abortController.signal.removeEventListener('abort', onAbort)
      }
      const finishTimedOut = () => {
        if (resolved) return
        resolved = true
        cleanup()
        abortController.abort()
        if (!readSettled) {
          this.orphanedReads += 1
          void readPromise.finally(() => {
            this.orphanedReads = Math.max(0, this.orphanedReads - 1)
          })
        }
        resolvePromise({ ok: false })
      }
      const onAbort = () => finishTimedOut()
      const timer = setTimeout(finishTimedOut, Math.max(1, timeoutMs))
      abortController.signal.addEventListener('abort', onAbort, { once: true })

      void readPromise.then((res) => {
        if (resolved) return
        resolved = true
        cleanup()
        resolvePromise(res)
      })
    })
  }

  private preemptAbandonedActivePdfIfNeeded(): void {
    if (
      this.isShutdown ||
      !this.activePdfJob ||
      !this.activePdfJob.abandoned ||
      this.pdfQueue.length === 0
    ) {
      return
    }
    const activeJob = this.activePdfJob
    if (this.activeWorkerRender && this.activeWorkerRender.job === activeJob) {
      this.handlePdfWorkerFailure(this.activeWorkerRender.worker, activeJob, true)
      return
    }
    if (this.activePdfReadAbort) {
      this.activePdfReadAbort.abort()
    }
  }

  private pumpTextQueue(): void {
    while (!this.isShutdown && this.activeTextJobs < this.maxConcurrentTextReads) {
      const next = this.textQueue.shift()
      if (!next) break
      if (next.state === 'settled' || next.abandoned || next.callers.size === 0) {
        this.settleJob(next, EMPTY_TILE, false)
        continue
      }
      next.state = 'running'
      this.activeTextJobs += 1
      const p = this.runTextJob(next).finally(() => {
        this.activeTextJobs -= 1
        this.activeTextPromises.delete(p)
        this.pumpTextQueue()
      })
      this.activeTextPromises.add(p)
    }
  }

  private async runTextJob(job: SharedTileJob): Promise<void> {
    const readAbort = new AbortController()
    this.activeTextAborts.add(readAbort)
    try {
      if (this.isShutdown || job.abandoned || job.callers.size === 0) {
        this.settleJob(job, EMPTY_TILE, false)
        return
      }
      const fileRead = await this.readVerifiedDocumentBufferWithDeadline(
        job,
        this.textReadTimeoutMs,
        readAbort
      )
      if (!fileRead.ok || this.isShutdown || job.abandoned || job.callers.size === 0) {
        this.settleJob(job, EMPTY_TILE, false)
        return
      }
      const parsed = GetDocumentTileResponseSchema.safeParse({
        image: null,
        text: readTextCover(fileRead.buffer)
      })
      if (!parsed.success) {
        this.settleJob(job, EMPTY_TILE, false)
        return
      }
      this.settleJob(job, parsed.data, true)
    } catch {
      this.settleJob(job, EMPTY_TILE, false)
    } finally {
      this.activeTextAborts.delete(readAbort)
    }
  }

  private pumpPdfQueue(): void {
    if (this.isShutdown || this.activePdfJob !== null || this.terminatingWorkers.size > 0) return

    while (this.pdfQueue.length > 0) {
      const next = this.pdfQueue.shift()!
      if (next.state === 'settled' || next.abandoned || next.callers.size === 0) {
        this.settleJob(next, EMPTY_TILE, false)
        continue
      }
      next.state = 'running'
      this.activePdfJob = next
      this.clearIdleTimer()
      void this.runPdfJob(next)
      return
    }

    this.armIdleTimer()
  }

  private async runPdfJob(job: SharedTileJob): Promise<void> {
    const startedAtMs = Date.now()
    const readAbort = new AbortController()
    this.activePdfReadAbort = readAbort
    let fileRead: { readonly ok: true; readonly buffer: Buffer } | { readonly ok: false }
    try {
      fileRead = await this.readVerifiedDocumentBufferWithDeadline(
        job,
        this.pdfRenderTimeoutMs,
        readAbort
      )
    } catch {
      fileRead = { ok: false }
    } finally {
      if (this.activePdfReadAbort === readAbort) {
        this.activePdfReadAbort = null
      }
    }

    const remainingMs = this.pdfRenderTimeoutMs - (Date.now() - startedAtMs)
    if (
      !fileRead.ok ||
      remainingMs <= 0 ||
      this.isShutdown ||
      job.state === 'settled' ||
      job.abandoned ||
      job.callers.size === 0
    ) {
      if (this.activePdfJob === job) {
        this.activePdfJob = null
      }
      this.settleJob(job, EMPTY_TILE, false)
      this.pumpPdfQueue()
      return
    }

    let worker: Worker
    try {
      worker = await this.ensurePdfWorker(Math.max(100, remainingMs))
    } catch {
      if (this.activePdfJob === job) {
        this.activePdfJob = null
      }
      this.settleJob(job, EMPTY_TILE, false)
      this.pumpPdfQueue()
      return
    }
    if (
      this.isShutdown ||
      (job.state as SharedTileJob['state']) === 'settled' ||
      job.abandoned ||
      job.callers.size === 0 ||
      this.worker !== worker
    ) {
      if (this.activePdfJob === job) {
        this.activePdfJob = null
      }
      this.settleJob(job, EMPTY_TILE, false)
      this.pumpPdfQueue()
      return
    }

    const requestId = ++this.workerRequestSeq
    // Copy into an isolated ArrayBuffer so transferring never detaches Node's Buffer slab pool.
    const payload = new Uint8Array(fileRead.buffer)
    const timer = setTimeout(() => {
      if (this.activeWorkerRender?.requestId !== requestId) return
      this.handlePdfWorkerFailure(worker, job, true)
    }, remainingMs)

    this.activeWorkerRender = {
      requestId,
      worker,
      job,
      timer
    }

    try {
      const msg: GalleryPreviewWorkerRequestMessage =
        job.extension === '.pdf'
          ? { id: requestId, type: 'render_pdf', bytes: payload }
          : { id: requestId, type: 'extract_text', extension: job.extension, bytes: payload }
      worker.postMessage(msg, [payload.buffer])
    } catch {
      if (this.activeWorkerRender?.requestId === requestId) {
        clearTimeout(timer)
        this.handlePdfWorkerFailure(worker, job, true)
      }
    }
  }

  private async ensurePdfWorker(timeoutMs: number): Promise<Worker> {
    if (this.worker) return this.worker

    let reservation: WorkerBudgetReservation | null = null
    if (this.workerBudget) {
      reservation = await acquireWorkerBudgetSlot({
        budget: this.workerBudget,
        priority: 'interactive',
        label: 'document-gallery-preview',
        tryReleaseExternalIdleWorker: this.tryReleaseExternalIdleWorker,
        shouldCancel: () => this.isShutdown,
        timeoutMs
      })
    }

    let worker: Worker
    let promoted = false
    try {
      if (this.isShutdown) {
        throw new Error('DocumentGalleryPreviewCoordinator shut down')
      }
      const scriptPath = this.resolveWorkerPath()
      worker = new Worker(scriptPath)
      if (this.workerBudget && reservation) {
        this.workerBudget.promote(reservation, worker)
        promoted = true
      }
    } finally {
      if (!promoted && this.workerBudget && reservation) {
        this.workerBudget.releaseReservation(reservation, { aborted: this.isShutdown })
      }
    }

    const spawned = worker!
    const onMessage = (rawMsg: unknown): void => {
      this.handleWorkerMessage(spawned, rawMsg)
    }
    const onError = (): void => {
      const active = this.activeWorkerRender
      if (active && active.worker === spawned) {
        this.handlePdfWorkerFailure(spawned, active.job, true)
      } else if (this.worker === spawned) {
        this.worker = null
        this.detachWorkerListeners(spawned)
      }
    }
    const onExit = (): void => {
      const active = this.activeWorkerRender
      if (active && active.worker === spawned) {
        this.handlePdfWorkerFailure(spawned, active.job, false)
      } else if (this.worker === spawned) {
        this.worker = null
      }
    }
    this.workerListeners.set(spawned, { onMessage, onError, onExit })
    spawned.on('message', onMessage)
    spawned.on('error', onError)
    spawned.on('exit', onExit)

    this.worker = spawned
    return spawned
  }

  private resolveWorkerPath(): string {
    if (this.workerScriptPath) {
      if (!existsSync(this.workerScriptPath)) {
        throw new Error(`Document tile worker script not found: ${this.workerScriptPath}`)
      }
      return this.workerScriptPath
    }
    return resolveMainWorkerScriptPath({
      workerFileName: 'document_tile_worker.js',
      sourceEntryPath: resolve(__dirname, 'gallery-preview-worker.ts'),
      appPath: this.appPathOverride,
      isPackaged: this.isPackagedOverride,
      esbuildExternals: [
        'electron',
        'esbuild',
        '@napi-rs/canvas',
        'sharp',
        'pdfjs-dist',
        'pdfjs-dist/legacy/build/pdf.mjs'
      ]
    })
  }

  private handleWorkerMessage(worker: Worker, rawMsg: unknown): void {
    const active = this.activeWorkerRender
    if (!active || active.worker !== worker) return
    const msg = rawMsg as Partial<GalleryPreviewWorkerResponseMessage> | null
    if (!msg || msg.id !== active.requestId) return

    clearTimeout(active.timer)
    this.activeWorkerRender = null
    if (this.activePdfJob === active.job) {
      this.activePdfJob = null
    }

    if (msg.ok) {
      const parsed = GetDocumentTileResponseSchema.safeParse({
        image: msg.image ?? null,
        text: msg.text ?? null
      })
      if (parsed.success && !active.job.abandoned && active.job.callers.size > 0) {
        this.settleJob(active.job, parsed.data, true)
      } else {
        this.settleJob(active.job, EMPTY_TILE, false)
      }
    } else {
      this.settleJob(active.job, EMPTY_TILE, false)
    }

    this.pumpPdfQueue()
  }

  private handlePdfWorkerFailure(
    worker: Worker,
    job: SharedTileJob,
    shouldTerminate: boolean
  ): void {
    if (this.activeWorkerRender?.worker === worker) {
      clearTimeout(this.activeWorkerRender.timer)
      this.activeWorkerRender = null
    }
    if (this.activePdfJob === job) {
      this.activePdfJob = null
    }
    if (this.worker === worker) {
      this.worker = null
    }
    this.detachWorkerListeners(worker)
    if (shouldTerminate) {
      const term = worker.terminate().catch(() => 0)
      this.terminatingWorkers.add(term)
      void term.finally(() => {
        this.terminatingWorkers.delete(term)
        this.pumpPdfQueue()
      })
    }

    this.settleJob(job, EMPTY_TILE, false)
    this.pumpPdfQueue()
  }

  private detachWorkerListeners(worker: Worker): void {
    const listeners = this.workerListeners.get(worker)
    if (!listeners) return
    worker.off('message', listeners.onMessage)
    worker.off('error', listeners.onError)
    worker.off('exit', listeners.onExit)
    this.workerListeners.delete(worker)
  }

  private retireWorkerGracefully(worker: Worker): Promise<number> {
    return new Promise((resolveExit) => {
      let settled = false
      const finish = (code: number): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        worker.off('exit', onExit)
        resolveExit(code)
      }
      const onExit = (code: number): void => finish(code)
      worker.once('exit', onExit)
      const timer = setTimeout(() => {
        worker
          .terminate()
          .then((code) => finish(code))
          .catch(() => finish(0))
      }, 5_000)
      timer.unref?.()
      try {
        worker.postMessage({ id: 0, type: 'shutdown', bytes: new Uint8Array(0) })
      } catch {
        worker
          .terminate()
          .then((code) => finish(code))
          .catch(() => finish(0))
      }
    })
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
  }

  private armIdleTimer(): void {
    this.clearIdleTimer()
    if (
      this.isShutdown ||
      !this.worker ||
      this.activePdfJob !== null ||
      this.pdfQueue.length > 0 ||
      this.idleWorkerTimeoutMs <= 0
    ) {
      return
    }
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null
      if (this.activePdfJob !== null || this.pdfQueue.length > 0 || !this.worker) return
      const w = this.worker
      this.worker = null
      this.detachWorkerListeners(w)
      const term = this.retireWorkerGracefully(w)
      this.terminatingWorkers.add(term)
      void term.finally(() => this.terminatingWorkers.delete(term))
    }, this.idleWorkerTimeoutMs)
    this.idleTimer.unref?.()
  }
}
