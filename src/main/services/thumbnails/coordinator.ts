/**
 * Personal Vault — Bounded Thumbnail, Perceptual & Semantic Coordinator (Stages 5A, 5C, 6B)
 *
 * Coordinates decoding jobs with bounded concurrency, queue limits,
 * priority ordering, per-job timeouts, cache lookup/atomic store,
 * worker thread lifecycle management, cancellation, and strict source
 * file preservation.
 */

import { lstatSync, promises as fsPromises, realpathSync, statSync } from 'node:fs'
import { dirname, parse, relative, resolve } from 'node:path'
import { Worker } from 'node:worker_threads'
import { monitorEventLoopDelay, type IntervalHistogram } from 'node:perf_hooks'
import { hasValidWebPStructure, ThumbnailDiskCache, readWebPDimensions } from './cache'
import { isPathContainedInRoot } from '../hashing/path-security'
import { resolveMainWorkerScriptPath } from '../worker-path'
import {
  AppWorkerBudget,
  acquireWorkerBudgetSlot,
  type WorkerBudgetPriority
} from '../worker-budget'
import { openSync, readSync, closeSync } from 'node:fs'
import {
  THUMBNAIL_LIMITS,
  type CancelThumbnailOptions,
  type ThumbnailCoordinatorOptions,
  type ThumbnailPrepareResult,
  type ThumbnailRequestParams,
  type ThumbnailDiagnostics,
  type FingerprintJobResult,
  type SemanticEmbedRequestParams,
  type SemanticEmbedJobResult,
  type SourceVerificationJobResult,
  type MetadataExtractRequestParams,
  type MetadataExtractJobResult,
  type MetadataSourceVerifyResult
} from './types'
import type { OriginalPhotoResult, ThumbnailResult } from '../../../shared/validation/ipc-schemas'
import type { SemanticModelArtifactSpec } from '../semantic/manifest'
import type { ExtractedPhotoMetadataResult } from '../metadata/types'

export { readWebPDimensions }

interface NormalizedThumbnailRequestParams {
  readonly locationId: number
  readonly sourcePath: string
  readonly expectedByteSize: number
  readonly expectedMtimeMs: number | null
  readonly expectedSha256: string | null
  readonly priority?: 'high' | 'normal' | 'low'
  readonly consumerType: 'ui' | 'background'
  readonly approvedRootsOverride?: readonly string[]
  readonly verifySourceBeforeCacheHit?: boolean
}

interface ThumbnailWaiter {
  readonly waiterId: number
  readonly locationId: number
  readonly consumerType: 'ui' | 'background'
  readonly priorityOrder: number
  readonly resolve: (res: ThumbnailResult) => void
}

interface PreFlightToken {
  readonly waiterId: number
  readonly locationId: number
  readonly consumerType: 'ui' | 'background'
  cancelled: boolean
}

interface CoalescedThumbnailJob {
  readonly coalesceKey: string
  readonly cacheKey: string
  readonly item: QueuedThumbnailItem
  waiters: ThumbnailWaiter[]
  settled: boolean
}

interface QueuedThumbnailItem {
  id: number
  action: 'decode' | 'validate_cache'
  params: NormalizedThumbnailRequestParams
  cacheKey: string
  cachedBuf?: Buffer
  coalescedJob?: CoalescedThumbnailJob
  resolve: (res: ThumbnailResult) => void
  reject: (err: unknown) => void
  priorityOrder: number
}

interface QueuedFingerprintItem {
  id: number
  action: 'fingerprint'
  params: NormalizedThumbnailRequestParams
  cacheKey: string
  cachedBuf?: Buffer
  resolve: (res: FingerprintJobResult) => void
  reject: (err: unknown) => void
  priorityOrder: number
}

interface QueuedSemanticEmbedItem {
  id: number
  action: 'semantic_embed'
  params: SemanticEmbedRequestParams
  cacheKey: string
  resolve: (res: SemanticEmbedJobResult) => void
  reject: (err: unknown) => void
  priorityOrder: number
}

interface QueuedVerifySourceItem {
  id: number
  action: 'verify_source'
  params: {
    sourcePath: string
    expectedByteSize?: number
    expectedMtimeMs?: number | null
    expectedSha256?: string | null
    approvedRootsOverride?: readonly string[]
  }
  cacheKey: string
  resolve: (res: SourceVerificationJobResult) => void
  reject: (err: unknown) => void
  priorityOrder: number
}

interface QueuedVerifyModelItem {
  id: number
  action: 'verify_model'
  directoryPath: string
  specs: readonly SemanticModelArtifactSpec[]
  cacheKey: string
  resolve: (res: { ok: boolean; error?: string }) => void
  reject: (err: unknown) => void
  priorityOrder: number
}

interface QueuedExtractMetadataItem {
  id: number
  action: 'extract_metadata'
  params: MetadataExtractRequestParams
  cacheKey: string
  resolve: (res: MetadataExtractJobResult) => void
  reject: (err: unknown) => void
  priorityOrder: number
}

interface QueuedVerifyMetadataSourceItem {
  id: number
  action: 'verify_metadata_source'
  params: {
    sourcePath: string
    expectedByteSize?: number
    expectedMtimeMs?: number | null
    expectedSha256?: string | null
    approvedRootsOverride?: readonly string[]
  }
  cacheKey: string
  resolve: (res: MetadataSourceVerifyResult) => void
  reject: (err: unknown) => void
  priorityOrder: number
}

interface QueuedDecodeOriginalItem {
  id: number
  action: 'decode_original'
  params: ThumbnailRequestParams & { readonly locationId: number }
  cacheKey: string
  resolve: (res: OriginalPhotoResult) => void
  reject: (err: unknown) => void
  priorityOrder: number
}

type QueuedItem =
  | QueuedThumbnailItem
  | QueuedDecodeOriginalItem
  | QueuedFingerprintItem
  | QueuedSemanticEmbedItem
  | QueuedVerifySourceItem
  | QueuedVerifyModelItem
  | QueuedExtractMetadataItem
  | QueuedVerifyMetadataSourceItem

interface ActiveWorkerEntry {
  worker: Worker
  jobId: number | null
  locationId: number | null
  item: QueuedItem | null
  timeoutTimer: NodeJS.Timeout | null
  isTerminating: boolean
  isReady: boolean
  hasLoadedSemanticModel: boolean
}

export function resolveWorkerScriptPath(customPath?: string): string {
  const localWorkerSource = resolve(__dirname, 'worker.ts')
  return resolveMainWorkerScriptPath({
    workerFileName: 'thumbnail_worker.js',
    sourceEntryPath: localWorkerSource,
    customPath,
    moduleDir: __dirname,
    esbuildExternals: ['sharp', 'electron', 'onnxruntime-node']
  })
}

function normalizeRequestParams(params: ThumbnailRequestParams): NormalizedThumbnailRequestParams {
  const locationId = params.locationId ?? params.fileLocationId ?? params.photoId ?? 0
  return {
    locationId,
    sourcePath: params.sourcePath,
    expectedByteSize: params.expectedByteSize,
    expectedMtimeMs: params.expectedMtimeMs ?? null,
    expectedSha256: params.expectedSha256 ?? null,
    priority: params.priority,
    consumerType: params.consumerType ?? 'ui',
    approvedRootsOverride: params.approvedRootsOverride,
    verifySourceBeforeCacheHit: params.verifySourceBeforeCacheHit
  }
}

function isPathInsideRoot(candidatePath: string, rootPath: string): boolean {
  const normCandidate = process.platform === 'win32' ? candidatePath.toLowerCase() : candidatePath
  const normRoot = process.platform === 'win32' ? rootPath.toLowerCase() : rootPath
  return (
    normCandidate === normRoot ||
    normCandidate.startsWith(normRoot + '\\') ||
    normCandidate.startsWith(normRoot + '/')
  )
}

function isUnavailableErrno(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code
  return code === 'ENOENT' || code === 'ENOTDIR' || code === 'ENXIO'
}

export class ThumbnailCoordinator {
  private readonly cache: ThumbnailDiskCache
  private readonly approvedRoots?: readonly string[] | (() => readonly string[])
  private readonly maxActiveJobs: number
  private readonly maxQueuedJobs: number
  private readonly jobTimeoutMs: number
  private readonly maxSourceSizeBytes: number
  private readonly maxInputPixels: number
  private readonly workerScriptPath: string
  private readonly maxAppLiveWorkers: number
  private readonly getExternalLiveWorkers?: () => number
  private readonly tryReleaseExternalIdleWorker?: () => Promise<boolean>
  private readonly workerBudget: AppWorkerBudget
  private readonly idleWorkerTimeoutMs: number
  private readonly eventLoopMonitor: IntervalHistogram

  private workers: ActiveWorkerEntry[] = []
  private queue: QueuedItem[] = []
  private readonly pendingSlotAcquisitions = new Map<
    symbol,
    { readonly priority: WorkerBudgetPriority; readonly ac: AbortController }
  >()
  private slotRetryTimer: ReturnType<typeof setTimeout> | null = null
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  private nextJobId = 1
  private nextWaiterId = 1
  private isShuttingDown = false
  private preFlightTokens = new Map<number, Set<PreFlightToken>>()
  private coalescedThumbnailJobs = new Map<string, CoalescedThumbnailJob>()
  private cachedCanonicalRoots: { key: string; roots: string[] } | null = null

  // Diagnostics counters
  private totalDecodes = 0
  private cacheHits = 0
  private cacheMisses = 0
  private workerIsolatePeakHeapUsedBytes = 0
  private workerIsolateLastHeapUsedBytes = 0
  private workerIsolatePeakExternalBytes = 0

  constructor(options: ThumbnailCoordinatorOptions) {
    this.cache = new ThumbnailDiskCache({
      cacheDir: options.cacheDir,
      maxSizeBytes: options.diskCacheBudget,
      sourceRoots: options.approvedRoots,
      vaultPath: options.vaultPath,
      validateBuffer: false
    })
    this.approvedRoots = options.approvedRoots
    this.maxActiveJobs = options.maxActiveJobs ?? THUMBNAIL_LIMITS.MAX_ACTIVE_JOBS
    this.maxQueuedJobs = options.maxQueuedJobs ?? THUMBNAIL_LIMITS.MAX_QUEUED_JOBS
    this.jobTimeoutMs = options.jobTimeoutMs ?? THUMBNAIL_LIMITS.JOB_TIMEOUT_MS
    this.maxSourceSizeBytes = options.maxSourceSizeBytes ?? THUMBNAIL_LIMITS.MAX_SOURCE_SIZE_BYTES
    this.maxInputPixels = options.maxInputPixels ?? THUMBNAIL_LIMITS.MAX_INPUT_PIXELS
    this.workerScriptPath = resolveWorkerScriptPath(options.workerScriptPath)
    this.maxAppLiveWorkers = Math.max(1, options.maxAppLiveWorkers ?? 3)
    this.getExternalLiveWorkers = options.getExternalLiveWorkers
    this.tryReleaseExternalIdleWorker = options.tryReleaseExternalIdleWorker
    this.workerBudget = options.workerBudget ?? new AppWorkerBudget(this.maxAppLiveWorkers)
    this.idleWorkerTimeoutMs = Math.max(0, options.idleWorkerTimeoutMs ?? 0)
    this.eventLoopMonitor = monitorEventLoopDelay({ resolution: 10 })
    this.eventLoopMonitor.enable()
    void this.cache.cleanupStagingFiles()
  }

  public async initialize(): Promise<void> {
    await this.cache.cleanupStagingFiles()
  }

  private getApprovedRoots(): readonly string[] {
    if (!this.approvedRoots) return []
    if (typeof this.approvedRoots === 'function') {
      return this.approvedRoots()
    }
    return this.approvedRoots
  }

  private resolveEffectiveRoots(override?: readonly string[]): readonly string[] {
    return override && override.length > 0 ? override : this.getApprovedRoots()
  }

  public getCache(): ThumbnailDiskCache {
    return this.cache
  }

  public getLiveWorkerCount(): number {
    return this.workers.length
  }

  public getQueuedJobCount(): number {
    return this.queue.length
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
  }

  private scheduleIdleTimer(): void {
    this.clearIdleTimer()
    if (this.isShuttingDown || this.idleWorkerTimeoutMs <= 0) {
      return
    }
    const hasIdle = this.workers.some((w) => w.jobId === null && !w.isTerminating)
    if (!hasIdle || this.queue.length > 0) {
      return
    }
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null
      if (this.isShuttingDown || this.queue.length > 0) return
      void this.releaseOneIdleWorker().finally(() => {
        if (!this.isShuttingDown && this.queue.length === 0) {
          this.scheduleIdleTimer()
        }
      })
    }, this.idleWorkerTimeoutMs)
    this.idleTimer.unref?.()
  }

  public async releaseOneIdleWorker(): Promise<boolean> {
    const idleEntry =
      this.workers.find(
        (w) => w.isReady && w.jobId === null && !w.isTerminating && !w.hasLoadedSemanticModel
      ) ?? this.workers.find((w) => w.isReady && w.jobId === null && !w.isTerminating)
    if (!idleEntry) {
      return false
    }
    idleEntry.isTerminating = true
    if (idleEntry.timeoutTimer) {
      clearTimeout(idleEntry.timeoutTimer)
      idleEntry.timeoutTimer = null
    }
    await new Promise<void>((resolveExit) => {
      let settled = false
      let fallbackTimer: ReturnType<typeof setTimeout> | null = null
      const done = () => {
        if (!settled) {
          settled = true
          if (fallbackTimer) {
            clearTimeout(fallbackTimer)
            fallbackTimer = null
          }
          idleEntry.worker.off('exit', done)
          this.removeWorker(idleEntry)
          this.processNext()
          resolveExit()
        }
      }
      idleEntry.worker.once('exit', done)
      fallbackTimer = setTimeout(() => {
        fallbackTimer = null
        void idleEntry.worker.terminate().catch(() => {
          done()
        })
      }, 5_000)
      fallbackTimer.unref?.()
      try {
        idleEntry.worker.postMessage({ id: -1, action: 'shutdown' })
      } catch {
        void idleEntry.worker.terminate().catch(() => {
          done()
        })
      }
    })
    return true
  }

  public getActiveWorkerEntries(): readonly ActiveWorkerEntry[] {
    return this.workers
  }

  public hasInteractiveWorkPending(): boolean {
    const highQueued = this.queue.some((q) => q.priorityOrder <= 1)
    if (highQueued) return true
    const highActive = this.workers.some(
      (w) => w.item !== null && w.item.priorityOrder <= 1 && !w.isTerminating
    )
    return highActive && this.workers.length >= this.maxActiveJobs
  }

  public getDiagnostics(): ThumbnailDiagnostics {
    const active = this.workers.filter((w) => w.jobId !== null || w.isTerminating).length
    const terminating = this.workers.filter((w) => w.isTerminating).length
    const activeSemantic = this.workers.filter(
      (w) => w.item?.action === 'semantic_embed' && !w.isTerminating
    ).length
    const activeMetadata = this.workers.filter(
      (w) =>
        (w.item?.action === 'extract_metadata' || w.item?.action === 'verify_metadata_source') &&
        !w.isTerminating
    ).length
    const loadedSemantic = this.workers.filter(
      (w) => w.hasLoadedSemanticModel && !w.isTerminating
    ).length
    const delayP95 = this.eventLoopMonitor.percentile(95) / 1e6
    const delayMax = this.eventLoopMonitor.max / 1e6
    const delayMean = this.eventLoopMonitor.mean / 1e6
    const mem = process.memoryUsage()

    return {
      activeWorkers: active,
      terminatingWorkers: terminating,
      liveWorkers: this.workers.length,
      activeSemanticTasks: activeSemantic,
      activeMetadataTasks: activeMetadata,
      semanticModelLoadedWorkers: loadedSemantic,
      queuedJobs: this.queue.length,
      totalDecodes: this.totalDecodes,
      cacheHits: this.cacheHits,
      cacheMisses: this.cacheMisses,
      mainEventLoopDelayP95Ms: isFinite(delayP95) ? delayP95 : 0,
      mainEventLoopDelayMaxMs: isFinite(delayMax) ? delayMax : 0,
      mainEventLoopDelayMeanMs: isFinite(delayMean) ? delayMean : 0,
      mainProcessRssBytes: mem.rss,
      mainProcessHeapUsedBytes: mem.heapUsed,
      workerIsolatePeakHeapUsedBytes: this.workerIsolatePeakHeapUsedBytes,
      workerIsolateLastHeapUsedBytes: this.workerIsolateLastHeapUsedBytes,
      workerIsolatePeakExternalBytes: this.workerIsolatePeakExternalBytes
    }
  }

  private getCanonicalApprovedRoots(roots: readonly string[]): string[] {
    const key = roots.join('\0')
    if (this.cachedCanonicalRoots && this.cachedCanonicalRoots.key === key) {
      return this.cachedCanonicalRoots.roots
    }
    const resolvedRoots: string[] = []
    let allResolved = true
    for (const root of roots) {
      try {
        resolvedRoots.push(realpathSync.native(root))
      } catch {
        allResolved = false
      }
    }
    if (allResolved) {
      this.cachedCanonicalRoots = { key, roots: resolvedRoots }
    }
    return resolvedRoots
  }

  private isOfflinePathSafelyContained(sourcePath: string, roots: readonly string[]): boolean {
    if (roots.length === 0) return true
    const resolvedSource = resolve(sourcePath)
    const matchingRoot = roots.find((r) => isPathInsideRoot(resolvedSource, resolve(r)))
    if (!matchingRoot) return false

    // Check any existing ancestor segments from the root down (or above an unplugged root) for symlink escapes.
    const parsed = parse(resolvedSource)
    const rel = relative(parsed.root, resolvedSource)
    let cur = parsed.root
    if (rel) {
      for (const seg of rel.split(/[/\\]+/)) {
        if (!seg) continue
        cur = resolve(cur, seg)
        try {
          const st = lstatSync(cur)
          if (st.isSymbolicLink()) {
            return false
          }
        } catch (err) {
          if (isUnavailableErrno(err)) {
            break
          }
          return false
        }
      }
    }

    // If the matching root itself exists on disk, ensure the deepest existing ancestor resolves inside canonical root.
    try {
      const canonicalRoot = realpathSync.native(matchingRoot)
      let probe = dirname(resolvedSource)
      while (probe && probe !== parse(probe).root) {
        try {
          const canonicalProbe = realpathSync.native(probe)
          return isPathInsideRoot(canonicalProbe, canonicalRoot)
        } catch (err) {
          if (!isUnavailableErrno(err)) return false
          const parent = dirname(probe)
          if (parent === probe) break
          probe = parent
        }
      }
    } catch {
      // Matching root itself is unplugged/offline; lexical + existing-ancestor symlink check passed.
    }

    return true
  }

  private reprioritizeQueueItem(item: QueuedItem): void {
    const idx = this.queue.indexOf(item)
    if (idx === -1) return
    this.queue.splice(idx, 1)
    const insertIndex = this.queue.findIndex((q) => q.priorityOrder > item.priorityOrder)
    if (insertIndex === -1) {
      this.queue.push(item)
    } else {
      this.queue.splice(insertIndex, 0, item)
    }
  }

  private settleCoalescedThumbnailJob(job: CoalescedThumbnailJob, result: ThumbnailResult): void {
    if (job.settled) return
    job.settled = true
    this.coalescedThumbnailJobs.delete(job.coalesceKey)
    const waiters = job.waiters
    job.waiters = []
    for (const waiter of waiters) {
      waiter.resolve({ ...result, locationId: waiter.locationId })
    }
  }

  public cancelRequest(locationId: number, options?: CancelThumbnailOptions): boolean {
    const targetConsumerType = options?.consumerType
    const queuedOnly = options?.queuedOnly === true
    let cancelled = false

    // 1. Check in-flight pre-flight tokens for this locationId
    const preFlights = this.preFlightTokens.get(locationId)
    if (preFlights) {
      for (const token of preFlights) {
        if (!targetConsumerType || token.consumerType === targetConsumerType) {
          token.cancelled = true
          cancelled = true
        }
      }
    }

    // 2. Check coalesced thumbnail jobs (queued or active)
    for (const job of Array.from(this.coalescedThumbnailJobs.values())) {
      const removedWaiters: ThumbnailWaiter[] = []
      const remainingWaiters: ThumbnailWaiter[] = []
      for (const w of job.waiters) {
        if (
          w.locationId === locationId &&
          (!targetConsumerType || w.consumerType === targetConsumerType)
        ) {
          removedWaiters.push(w)
        } else {
          remainingWaiters.push(w)
        }
      }
      if (removedWaiters.length === 0) continue

      cancelled = true
      job.waiters = remainingWaiters
      for (const w of removedWaiters) {
        w.resolve({
          status: 'error',
          locationId: w.locationId,
          code: 'CANCELLED',
          message: 'Thumbnail request was cancelled'
        })
      }

      if (remainingWaiters.length > 0) {
        // Another visible tile or background pass still needs this thumbnail: downgrade priority if needed, never cancel!
        job.item.priorityOrder = Math.min(...remainingWaiters.map((w) => w.priorityOrder))
        this.reprioritizeQueueItem(job.item)
        continue
      }

      // No remaining waiters: remove from queue if still queued
      const qIndex = this.queue.indexOf(job.item)
      if (qIndex !== -1) {
        this.queue.splice(qIndex, 1)
        job.settled = true
        this.coalescedThumbnailJobs.delete(job.coalesceKey)
        continue
      }

      // Active in a worker: for scroll-away queuedOnly cancellation, let the worker finish and populate disk cache
      if (queuedOnly) {
        continue
      }

      const entry = this.workers.find(
        (w) =>
          !w.isTerminating &&
          w.item === job.item &&
          (w.item?.action === 'decode' || w.item?.action === 'validate_cache')
      )
      if (entry && entry.item) {
        entry.isTerminating = true
        if (entry.timeoutTimer) {
          clearTimeout(entry.timeoutTimer)
          entry.timeoutTimer = null
        }
        entry.item = null
        entry.jobId = null
        entry.locationId = null
        job.settled = true
        this.coalescedThumbnailJobs.delete(job.coalesceKey)

        void entry.worker.terminate().finally(() => {
          this.removeWorker(entry)
          this.processNext()
        })
      }
    }

    return cancelled
  }

  public async cancelSemanticRequests(): Promise<void> {
    // Remove all queued semantic_embed or verify_source jobs
    const remaining: QueuedItem[] = []
    for (const item of this.queue) {
      if (item.action === 'semantic_embed') {
        item.resolve({
          status: 'error',
          locationId: item.params.locationId,
          code: 'CANCELLED',
          message: 'Semantic indexing cancelled'
        })
      } else {
        remaining.push(item)
      }
    }
    this.queue = remaining

    // Terminate any active semantic worker immediately
    const semanticWorkers = this.workers.filter(
      (w) => !w.isTerminating && w.item?.action === 'semantic_embed'
    )
    await Promise.all(
      semanticWorkers.map(async (entry) => {
        entry.isTerminating = true
        if (entry.timeoutTimer) {
          clearTimeout(entry.timeoutTimer)
          entry.timeoutTimer = null
        }
        const item = entry.item
        entry.item = null
        entry.jobId = null
        entry.locationId = null
        if (item && item.action === 'semantic_embed') {
          item.resolve({
            status: 'error',
            locationId: item.params.locationId,
            code: 'CANCELLED',
            message: 'Semantic indexing cancelled'
          })
        }
        try {
          await entry.worker.terminate()
        } catch {
          // ignore
        } finally {
          this.removeWorker(entry)
          this.processNext()
        }
      })
    )
  }

  public releaseSemanticModelSession(): void {
    for (const entry of this.workers) {
      if (!entry.isTerminating && entry.jobId === null && entry.hasLoadedSemanticModel) {
        entry.hasLoadedSemanticModel = false
        try {
          entry.worker.postMessage({ id: -1, action: 'release_model' })
        } catch {
          // ignore
        }
      }
    }
  }

  public async cancelMetadataRequests(): Promise<void> {
    const remaining: QueuedItem[] = []
    for (const item of this.queue) {
      if (item.action === 'extract_metadata') {
        item.resolve({
          status: 'error',
          locationId: item.params.locationId,
          code: 'CANCELLED',
          message: 'Metadata extraction cancelled'
        })
      } else if (item.action === 'verify_metadata_source') {
        item.resolve({
          ok: false,
          errorCode: 'CANCELLED',
          errorMessage: 'Metadata source verification cancelled'
        })
      } else {
        remaining.push(item)
      }
    }
    this.queue = remaining

    const metadataWorkers = this.workers.filter(
      (w) =>
        !w.isTerminating &&
        (w.item?.action === 'extract_metadata' || w.item?.action === 'verify_metadata_source')
    )
    await Promise.all(
      metadataWorkers.map(async (entry) => {
        entry.isTerminating = true
        if (entry.timeoutTimer) {
          clearTimeout(entry.timeoutTimer)
          entry.timeoutTimer = null
        }
        const item = entry.item
        entry.item = null
        entry.jobId = null
        entry.locationId = null
        if (item?.action === 'extract_metadata') {
          item.resolve({
            status: 'error',
            locationId: item.params.locationId,
            code: 'CANCELLED',
            message: 'Metadata extraction cancelled'
          })
        } else if (item?.action === 'verify_metadata_source') {
          item.resolve({
            ok: false,
            errorCode: 'CANCELLED',
            errorMessage: 'Metadata source verification cancelled'
          })
        }
        try {
          await entry.worker.terminate()
        } catch {
          // ignore
        } finally {
          this.removeWorker(entry)
          this.processNext()
        }
      })
    )
  }

  public async requestThumbnail(rawParams: ThumbnailRequestParams): Promise<ThumbnailResult> {
    const params = normalizeRequestParams(rawParams)
    if (this.isShuttingDown) {
      return {
        status: 'error',
        locationId: params.locationId,
        code: 'SHUTTING_DOWN',
        message: 'Thumbnail service is shutting down'
      }
    }

    const token: PreFlightToken = {
      waiterId: this.nextWaiterId++,
      locationId: params.locationId,
      consumerType: params.consumerType,
      cancelled: false
    }
    let set = this.preFlightTokens.get(params.locationId)
    if (!set) {
      set = new Set()
      this.preFlightTokens.set(params.locationId, set)
    }
    set.add(token)

    try {
      return await this.executeRequestThumbnail(params, token)
    } finally {
      set.delete(token)
      if (set.size === 0) {
        this.preFlightTokens.delete(params.locationId)
      }
    }
  }

  public async prepareThumbnailIfNeeded(
    rawParams: ThumbnailRequestParams
  ): Promise<ThumbnailPrepareResult> {
    const params = normalizeRequestParams({
      ...rawParams,
      priority: 'low',
      consumerType: 'background'
    })
    if (this.isShuttingDown) {
      return {
        status: 'deferred',
        code: 'SHUTTING_DOWN',
        message: 'Thumbnail service is shutting down'
      }
    }

    const cacheKey = this.cache.computeCacheKey({
      locationId: params.locationId,
      sourcePath: params.sourcePath,
      sha256: params.expectedSha256,
      byteSize: params.expectedByteSize,
      mtimeMs: params.expectedMtimeMs
    })

    // Fast path: if source is online & unchanged and cache already holds a valid .thumb file, reuse without decoding!
    if (!params.verifySourceBeforeCacheHit && process.env.PV_TEST_STUCK_VALIDATION !== '1') {
      try {
        const st = await fsPromises.lstat(params.sourcePath)
        if (
          !st.isSymbolicLink() &&
          st.isFile() &&
          st.size <= this.maxSourceSizeBytes &&
          st.size === params.expectedByteSize &&
          (params.expectedMtimeMs === null ||
            Math.abs(st.mtimeMs - params.expectedMtimeMs) <= 1.0) &&
          this.cache.has(cacheKey)
        ) {
          const cached = await this.cache.get(cacheKey)
          if (cached && hasValidWebPStructure(cached, THUMBNAIL_LIMITS.MAX_THUMBNAIL_BYTES)) {
            return { status: 'ready', fromCache: true, cacheKey }
          }
        }
      } catch {
        // Fall through to full requestThumbnail for accurate error/unavailable classification
      }
    }

    const res = await this.requestThumbnail(params)
    if (res.status === 'ready') {
      if (res.originalUnavailable) {
        return {
          status: 'unavailable',
          code: 'FILE_UNAVAILABLE',
          message: 'Original file is unavailable'
        }
      }
      return { status: 'ready', fromCache: false, cacheKey }
    }
    if (res.status === 'unsupported') {
      return { status: 'unsupported', reason: res.reason }
    }
    if (res.status === 'missing') {
      return { status: 'unavailable', code: 'FILE_UNAVAILABLE', message: res.reason }
    }
    if (
      res.code === 'QUEUE_FULL' ||
      res.code === 'CANCELLED' ||
      res.code === 'SHUTTING_DOWN' ||
      res.code === 'ABORTED'
    ) {
      return { status: 'deferred', code: res.code, message: res.message }
    }
    if (
      res.code === 'ACCESS_DENIED' ||
      (res.code === 'READ_FAILED' && /ENOENT|no such file|unavailable/i.test(res.message))
    ) {
      return { status: 'unavailable', code: res.code, message: res.message }
    }
    return { status: 'failed', code: res.code, message: res.message }
  }

  public async computePerceptualHash(params: {
    fileLocationId: number
    sourcePath: string
    expectedByteSize: number
    expectedMtimeMs: number | null
    expectedSha256?: string | null
  }): Promise<
    | {
        status: 'ok'
        fingerprint: string
        width: number
        height: number
        computedSha256: string
      }
    | {
        status: 'unsupported_format' | 'error'
        errorCode: string
        errorMessage: string
      }
  > {
    const res = await this.requestFingerprint({
      locationId: params.fileLocationId,
      sourcePath: params.sourcePath,
      expectedByteSize: params.expectedByteSize,
      expectedMtimeMs: params.expectedMtimeMs,
      expectedSha256: params.expectedSha256 ?? null,
      priority: 'low'
    })
    if (res.status === 'ready') {
      return {
        status: 'ok',
        fingerprint: res.fingerprint,
        width: res.width,
        height: res.height,
        computedSha256: res.computedSha256
      }
    }
    if (res.status === 'unsupported') {
      return {
        status: 'unsupported_format',
        errorCode: 'UNSUPPORTED_FORMAT',
        errorMessage: res.reason
      }
    }
    return {
      status: 'error',
      errorCode: res.code,
      errorMessage: res.message
    }
  }

  /**
   * Decodes a photograph at full resolution on demand without caching it in the thumbnail cache.
   */
  private isOversizedPhotoshopHeader(filePath: string): boolean {
    let fd: number | null = null
    try {
      fd = openSync(filePath, 'r')
      const hdr = Buffer.alloc(6)
      const bytesRead = readSync(fd, hdr, 0, hdr.length, 0)
      return (
        bytesRead === 6 &&
        hdr.toString('ascii', 0, 4) === '8BPS' &&
        (hdr.readUInt16BE(4) === 1 || hdr.readUInt16BE(4) === 2)
      )
    } catch {
      return false
    } finally {
      if (fd !== null) {
        try {
          closeSync(fd)
        } catch {
          // ignore
        }
      }
    }
  }

  public async getOriginalPhoto(
    params: ThumbnailRequestParams & { readonly locationId: number }
  ): Promise<OriginalPhotoResult> {
    if (this.isShuttingDown) {
      return {
        status: 'error',
        locationId: params.locationId,
        reason: 'Thumbnail service is shutting down'
      }
    }
    if (this.queue.length >= this.maxQueuedJobs) {
      return {
        status: 'error',
        locationId: params.locationId,
        reason: 'Worker queue is full'
      }
    }

    return new Promise<OriginalPhotoResult>((resolve, reject) => {
      const item: QueuedDecodeOriginalItem = {
        id: this.nextJobId++,
        action: 'decode_original',
        params,
        cacheKey: '',
        resolve,
        reject,
        priorityOrder: 0
      }
      this.enqueueItem(item)
    })
  }

  /**
   * Returns a cached WebP preview when neither the original file nor a verified
   * vault copy is currently accessible.
   */
  public async getCachedPreviewForOriginal(params: {
    readonly locationId: number
    readonly sourcePath: string
    readonly expectedByteSize: number
    readonly expectedMtimeMs: number | null
    readonly expectedSha256?: string | null
  }): Promise<{
    readonly dataUrl: string
    readonly mimeType: string
    readonly width: number
    readonly height: number
  } | null> {
    const cacheKey = this.cache.computeCacheKey({
      locationId: params.locationId,
      sourcePath: params.sourcePath,
      sha256: params.expectedSha256 ?? null,
      byteSize: params.expectedByteSize,
      mtimeMs: params.expectedMtimeMs
    })
    try {
      const cachedBuf = await this.cache.get(cacheKey)
      if (!cachedBuf || cachedBuf.length === 0) {
        return null
      }
      const dims = hasValidWebPStructure(cachedBuf, THUMBNAIL_LIMITS.MAX_THUMBNAIL_BYTES)
      if (!dims) {
        return null
      }
      return {
        dataUrl: `data:image/webp;base64,${cachedBuf.toString('base64')}`,
        mimeType: 'image/webp',
        width: dims.width,
        height: dims.height
      }
    } catch {
      return null
    }
  }

  public async verifyModelDirectory(
    directoryPath: string,
    specs: readonly SemanticModelArtifactSpec[]
  ): Promise<{ ok: boolean; error?: string }> {
    if (this.isShuttingDown) {
      return { ok: false, error: 'Thumbnail service is shutting down' }
    }
    if (this.queue.length >= this.maxQueuedJobs) {
      return { ok: false, error: 'Worker queue is full' }
    }

    return new Promise<{ ok: boolean; error?: string }>((resolve, reject) => {
      const item: QueuedVerifyModelItem = {
        id: this.nextJobId++,
        action: 'verify_model',
        directoryPath,
        specs,
        cacheKey: '',
        resolve,
        reject,
        priorityOrder: 1
      }
      this.enqueueItem(item)
    })
  }

  public async verifySourceFile(params: {
    sourcePath: string
    expectedByteSize?: number
    expectedMtimeMs?: number | null
    expectedSha256?: string | null
    approvedRootsOverride?: readonly string[]
  }): Promise<SourceVerificationJobResult> {
    if (this.isShuttingDown) {
      return {
        ok: false,
        category: 'error',
        errorCode: 'SHUTTING_DOWN',
        errorMessage: 'Thumbnail service is shutting down'
      }
    }
    if (this.queue.length >= this.maxQueuedJobs) {
      return {
        ok: false,
        category: 'error',
        errorCode: 'QUEUE_FULL',
        errorMessage: 'Worker queue is full'
      }
    }

    return new Promise<SourceVerificationJobResult>((resolve, reject) => {
      const item: QueuedVerifySourceItem = {
        id: this.nextJobId++,
        action: 'verify_source',
        params,
        cacheKey: '',
        resolve,
        reject,
        priorityOrder: 2
      }
      this.enqueueItem(item)
    })
  }

  public async requestSemanticEmbedding(
    params: SemanticEmbedRequestParams
  ): Promise<SemanticEmbedJobResult> {
    if (this.isShuttingDown) {
      return {
        status: 'error',
        locationId: params.locationId,
        code: 'SHUTTING_DOWN',
        message: 'Worker service is shutting down'
      }
    }

    // Reserve at least 8 queue slots for interactive browsing requests
    const maxSemanticQueueThreshold = Math.max(4, this.maxQueuedJobs - 8)
    if (this.queue.length >= maxSemanticQueueThreshold) {
      return {
        status: 'error',
        locationId: params.locationId,
        code: 'QUEUE_FULL',
        message: 'Interactive queue capacity reserved; semantic task deferred'
      }
    }

    return new Promise<SemanticEmbedJobResult>((resolve, reject) => {
      const item: QueuedSemanticEmbedItem = {
        id: this.nextJobId++,
        action: 'semantic_embed',
        params,
        cacheKey: '',
        resolve,
        reject,
        priorityOrder: 3 // Lowest priority so interactive thumbnails (0, 1) and fingerprints (2) preempt
      }
      this.enqueueItem(item)
    })
  }

  public async verifySourceForMetadata(params: {
    sourcePath: string
    expectedByteSize?: number
    expectedMtimeMs?: number | null
    expectedSha256?: string | null
    approvedRootsOverride?: readonly string[]
  }): Promise<MetadataSourceVerifyResult> {
    if (this.isShuttingDown) {
      return {
        ok: false,
        errorCode: 'SHUTTING_DOWN',
        errorMessage: 'Worker service is shutting down'
      }
    }
    const maxBackgroundQueueThreshold = Math.max(4, this.maxQueuedJobs - 8)
    if (this.queue.length >= maxBackgroundQueueThreshold) {
      return {
        ok: false,
        errorCode: 'QUEUE_FULL',
        errorMessage: 'Interactive queue capacity reserved; metadata verification deferred'
      }
    }

    return new Promise<MetadataSourceVerifyResult>((resolve, reject) => {
      const item: QueuedVerifyMetadataSourceItem = {
        id: this.nextJobId++,
        action: 'verify_metadata_source',
        params,
        cacheKey: '',
        resolve,
        reject,
        priorityOrder: 2.5
      }
      this.enqueueItem(item)
    })
  }

  public async requestMetadataExtraction(
    params: MetadataExtractRequestParams
  ): Promise<MetadataExtractJobResult> {
    if (this.isShuttingDown) {
      return {
        status: 'error',
        locationId: params.locationId,
        code: 'SHUTTING_DOWN',
        message: 'Worker service is shutting down'
      }
    }

    // Reserve at least 8 queue slots for interactive browsing requests
    const maxBackgroundQueueThreshold = Math.max(4, this.maxQueuedJobs - 8)
    if (this.queue.length >= maxBackgroundQueueThreshold) {
      return {
        status: 'error',
        locationId: params.locationId,
        code: 'QUEUE_FULL',
        message: 'Interactive queue capacity reserved; metadata task deferred'
      }
    }

    return new Promise<MetadataExtractJobResult>((resolve, reject) => {
      const item: QueuedExtractMetadataItem = {
        id: this.nextJobId++,
        action: 'extract_metadata',
        params,
        cacheKey: '',
        resolve,
        reject,
        priorityOrder: 2.5 // Behind interactive thumbnails (0, 1) and perceptual fingerprints (2)
      }
      this.enqueueItem(item)
    })
  }

  public async requestFingerprint(
    rawParams: ThumbnailRequestParams
  ): Promise<FingerprintJobResult> {
    const params = normalizeRequestParams(rawParams)
    if (this.isShuttingDown) {
      return {
        status: 'error',
        locationId: params.locationId,
        code: 'SHUTTING_DOWN',
        message: 'Thumbnail service is shutting down'
      }
    }

    if (this.queue.length >= this.maxQueuedJobs) {
      return {
        status: 'error',
        locationId: params.locationId,
        code: 'QUEUE_FULL',
        message: `Image processing queue limit reached (${this.maxQueuedJobs} jobs)`
      }
    }

    // Validate root containment if approved roots are configured
    const roots =
      params.approvedRootsOverride && params.approvedRootsOverride.length > 0
        ? params.approvedRootsOverride
        : this.getApprovedRoots()
    if (roots.length > 0) {
      try {
        const canonicalSource = realpathSync.native(params.sourcePath)
        const isApproved = roots.some((root) => {
          try {
            const canonicalRoot = realpathSync.native(root)
            return isPathContainedInRoot(canonicalRoot, canonicalSource)
          } catch {
            return false
          }
        })
        if (!isApproved) {
          return {
            status: 'error',
            locationId: params.locationId,
            code: 'ACCESS_DENIED',
            message: `Source path is outside approved roots: ${params.sourcePath}`
          }
        }
      } catch {
        return {
          status: 'error',
          locationId: params.locationId,
          code: 'ACCESS_DENIED',
          message: `Source path cannot be verified: ${params.sourcePath}`
        }
      }
    }

    // Check live source stability
    try {
      const st = statSync(params.sourcePath)
      if (
        st.size > this.maxSourceSizeBytes &&
        !this.isOversizedPhotoshopHeader(params.sourcePath)
      ) {
        return {
          status: 'error',
          locationId: params.locationId,
          code: 'OVERSIZED_SOURCE',
          message: `Source file size (${st.size} bytes) exceeds limit (${this.maxSourceSizeBytes} bytes)`
        }
      }
      if (params.expectedByteSize !== undefined && st.size !== params.expectedByteSize) {
        return {
          status: 'error',
          locationId: params.locationId,
          code: 'SOURCE_MODIFIED',
          message: 'Source file size changed on disk'
        }
      }
    } catch {
      return {
        status: 'error',
        locationId: params.locationId,
        code: 'SOURCE_UNAVAILABLE',
        message: 'Source file is not accessible'
      }
    }

    const priority = params.priority ?? 'low'
    const priorityOrder = priority === 'high' ? 0 : priority === 'normal' ? 1 : 2

    return new Promise<FingerprintJobResult>((resolve, reject) => {
      const item: QueuedFingerprintItem = {
        id: this.nextJobId++,
        action: 'fingerprint',
        params,
        cacheKey: '',
        resolve,
        reject,
        priorityOrder
      }
      this.enqueueItem(item)
    })
  }

  private enqueueItem(item: QueuedItem): void {
    const insertIndex = this.queue.findIndex((q) => q.priorityOrder > item.priorityOrder)
    if (insertIndex === -1) {
      this.queue.push(item)
    } else {
      this.queue.splice(insertIndex, 0, item)
    }
    this.processNext()
  }

  private async executeRequestThumbnail(
    params: NormalizedThumbnailRequestParams,
    preFlightToken: PreFlightToken
  ): Promise<ThumbnailResult> {
    if (preFlightToken.cancelled) {
      return {
        status: 'error',
        locationId: params.locationId,
        code: 'CANCELLED',
        message: 'Thumbnail request was cancelled'
      }
    }

    const roots = this.resolveEffectiveRoots(params.approvedRootsOverride)
    let sourceOffline = false

    // 1. Validate root containment and live source stability
    if (params.verifySourceBeforeCacheHit) {
      if (roots.length > 0) {
        try {
          const canonicalSource = await fsPromises.realpath(params.sourcePath)
          const canonicalRoots = this.getCanonicalApprovedRoots(roots)
          const isApproved = canonicalRoots.some((canonicalRoot) =>
            isPathInsideRoot(canonicalSource, canonicalRoot)
          )
          if (!isApproved) {
            return {
              status: 'error',
              locationId: params.locationId,
              code: 'ACCESS_DENIED',
              message: `Source path is outside approved roots: ${params.sourcePath}`
            }
          }
        } catch {
          return {
            status: 'error',
            locationId: params.locationId,
            code: 'ACCESS_DENIED',
            message: `Source path cannot be verified: ${params.sourcePath}`
          }
        }
      }

      try {
        const st = await fsPromises.stat(params.sourcePath)
        if (
          st.size > this.maxSourceSizeBytes &&
          !this.isOversizedPhotoshopHeader(params.sourcePath)
        ) {
          return {
            status: 'error',
            locationId: params.locationId,
            code: 'OVERSIZED_SOURCE',
            message: `Source file size (${st.size} bytes) exceeds limit (${this.maxSourceSizeBytes} bytes)`
          }
        }
        if (params.expectedByteSize !== undefined && st.size !== params.expectedByteSize) {
          return {
            status: 'error',
            locationId: params.locationId,
            code: 'SOURCE_MODIFIED',
            message: `Source file size changed out-of-band: expected ${params.expectedByteSize}, found ${st.size}`
          }
        }
        if (
          params.expectedMtimeMs !== null &&
          params.expectedMtimeMs !== undefined &&
          Math.abs(st.mtimeMs - params.expectedMtimeMs) > 1.0
        ) {
          return {
            status: 'error',
            locationId: params.locationId,
            code: 'SOURCE_MODIFIED',
            message: 'Source file modification time changed out-of-band'
          }
        }
      } catch {
        return {
          status: 'error',
          locationId: params.locationId,
          code: 'SOURCE_MODIFIED',
          message: 'Source file is inaccessible or changed'
        }
      }
    } else {
      try {
        const lst = await fsPromises.lstat(params.sourcePath)
        if (lst.isSymbolicLink() || !lst.isFile()) {
          return {
            status: 'error',
            locationId: params.locationId,
            code: 'NOT_A_REGULAR_FILE',
            message: 'Source is not a regular file or is a symbolic link'
          }
        }
        if (roots.length > 0) {
          const canonicalSource = await fsPromises.realpath(params.sourcePath)
          const canonicalRoots = this.getCanonicalApprovedRoots(roots)
          const isApproved = canonicalRoots.some((canonicalRoot) =>
            isPathInsideRoot(canonicalSource, canonicalRoot)
          )
          if (!isApproved) {
            return {
              status: 'error',
              locationId: params.locationId,
              code: 'ACCESS_DENIED',
              message: `Source path is outside approved roots: ${params.sourcePath}`
            }
          }
        }
        if (
          lst.size > this.maxSourceSizeBytes &&
          !this.isOversizedPhotoshopHeader(params.sourcePath)
        ) {
          return {
            status: 'error',
            locationId: params.locationId,
            code: 'OVERSIZED_SOURCE',
            message: `Source file size (${lst.size} bytes) exceeds limit (${this.maxSourceSizeBytes} bytes)`
          }
        }
        if (params.expectedByteSize !== undefined && lst.size !== params.expectedByteSize) {
          return {
            status: 'error',
            locationId: params.locationId,
            code: 'SOURCE_MODIFIED',
            message: `Source file size changed out-of-band: expected ${params.expectedByteSize}, found ${lst.size}`
          }
        }
        if (
          params.expectedMtimeMs !== null &&
          params.expectedMtimeMs !== undefined &&
          Math.abs(lst.mtimeMs - params.expectedMtimeMs) > 1.0
        ) {
          return {
            status: 'error',
            locationId: params.locationId,
            code: 'SOURCE_MODIFIED',
            message: 'Source file modification time changed out-of-band'
          }
        }
      } catch (err) {
        if (isUnavailableErrno(err)) {
          if (!this.isOfflinePathSafelyContained(params.sourcePath, roots)) {
            return {
              status: 'error',
              locationId: params.locationId,
              code: 'ACCESS_DENIED',
              message: `Source path is outside approved roots: ${params.sourcePath}`
            }
          }
          sourceOffline = true
        } else {
          return {
            status: 'error',
            locationId: params.locationId,
            code: 'READ_FAILED',
            message: err instanceof Error ? err.message : 'Source file is inaccessible'
          }
        }
      }
    }

    // 2. Compute cache key and check cache
    const cacheKey = this.cache.computeCacheKey({
      locationId: params.locationId,
      sourcePath: params.sourcePath,
      sha256: params.expectedSha256,
      byteSize: params.expectedByteSize,
      mtimeMs: params.expectedMtimeMs
    })

    let candidateBuf: Buffer | null = null
    try {
      const cachedBuf = await this.cache.get(cacheKey)
      if (cachedBuf && cachedBuf.length > 0) {
        candidateBuf = cachedBuf
      }
    } catch {
      // Non-fatal if cache read fails, proceed to decode
    }

    if (preFlightToken.cancelled) {
      return {
        status: 'error',
        locationId: params.locationId,
        code: 'CANCELLED',
        message: 'Thumbnail request was cancelled'
      }
    }

    if (sourceOffline) {
      if (candidateBuf) {
        const dims = hasValidWebPStructure(candidateBuf, THUMBNAIL_LIMITS.MAX_THUMBNAIL_BYTES)
        if (dims) {
          this.cacheHits++
          return {
            status: 'ready',
            locationId: params.locationId,
            dataUrl: `data:image/webp;base64,${candidateBuf.toString('base64')}`,
            mimeType: 'image/webp',
            width: dims.width,
            height: dims.height,
            originalUnavailable: true
          }
        }
        this.cache.delete(cacheKey)
      }
      this.cacheMisses++
      return {
        status: 'missing',
        locationId: params.locationId,
        reason: 'Original file or source folder is unavailable'
      }
    }

    // Fast path for ordinary valid cache hits without worker roundtrip
    const requiresWorkerValidation =
      params.verifySourceBeforeCacheHit === true || process.env.PV_TEST_STUCK_VALIDATION === '1'
    if (candidateBuf && !requiresWorkerValidation) {
      const dims = hasValidWebPStructure(candidateBuf, THUMBNAIL_LIMITS.MAX_THUMBNAIL_BYTES)
      if (dims) {
        this.cacheHits++
        return {
          status: 'ready',
          locationId: params.locationId,
          dataUrl: `data:image/webp;base64,${candidateBuf.toString('base64')}`,
          mimeType: 'image/webp',
          width: dims.width,
          height: dims.height
        }
      }
      this.cache.delete(cacheKey)
      candidateBuf = null
    }

    if (!candidateBuf) {
      this.cacheMisses++
    }

    // 3. Priority ordering: high=0, normal=1, low=2
    const priority = params.priority ?? 'normal'
    const priorityOrder = priority === 'high' ? 0 : priority === 'normal' ? 1 : 2
    const coalesceKey = `${cacheKey}:${params.verifySourceBeforeCacheHit ? 'v' : 'n'}`

    // 4. Coalesce onto an existing queued or active job for the same cacheKey
    const existingJob = this.coalescedThumbnailJobs.get(coalesceKey)
    if (existingJob && !existingJob.settled) {
      return new Promise<ThumbnailResult>((resolveWaiter) => {
        existingJob.waiters.push({
          waiterId: preFlightToken.waiterId,
          locationId: params.locationId,
          consumerType: params.consumerType,
          priorityOrder,
          resolve: resolveWaiter
        })
        if (priorityOrder < existingJob.item.priorityOrder) {
          existingJob.item.priorityOrder = priorityOrder
          this.reprioritizeQueueItem(existingJob.item)
        }
      })
    }

    // 5. Enforce queue bounds
    if (this.queue.length >= this.maxQueuedJobs) {
      return {
        status: 'error',
        locationId: params.locationId,
        code: 'QUEUE_FULL',
        message: 'Thumbnail decode queue is full'
      }
    }

    return new Promise<ThumbnailResult>((resolveWaiter, rejectWaiter) => {
      const item: QueuedThumbnailItem = {
        id: this.nextJobId++,
        action: candidateBuf ? 'validate_cache' : 'decode',
        params,
        cacheKey,
        cachedBuf: candidateBuf ?? undefined,
        resolve: resolveWaiter,
        reject: rejectWaiter,
        priorityOrder
      }
      const coalescedJob: CoalescedThumbnailJob = {
        coalesceKey,
        cacheKey,
        item,
        waiters: [
          {
            waiterId: preFlightToken.waiterId,
            locationId: params.locationId,
            consumerType: params.consumerType,
            priorityOrder,
            resolve: resolveWaiter
          }
        ],
        settled: false
      }
      item.coalescedJob = coalescedJob
      this.coalescedThumbnailJobs.set(coalesceKey, coalescedJob)
      this.enqueueItem(item)
    })
  }

  private processNext(): void {
    if (this.isShuttingDown) {
      return
    }
    if (this.queue.length === 0) {
      this.scheduleIdleTimer()
      return
    }
    this.clearIdleTimer()

    // Total live workers (including terminating workers) cannot exceed maxActiveJobs.
    const idleWorkers = this.workers.filter((w) => w.jobId === null && !w.isTerminating)
    if (idleWorkers.length === 0 && this.workers.length >= this.maxActiveJobs) {
      return
    }

    // Check if an active semantic or metadata task is already running
    const activeSemanticCount = this.workers.filter(
      (w) => !w.isTerminating && w.item?.action === 'semantic_embed'
    ).length
    const activeMetadataCount = this.workers.filter(
      (w) =>
        !w.isTerminating &&
        (w.item?.action === 'extract_metadata' || w.item?.action === 'verify_metadata_source')
    ).length

    // Find the first eligible item in queue
    const nextIdx = this.queue.findIndex((candidate) => {
      if (candidate.action === 'semantic_embed') {
        // At most 1 active semantic embedding task at any time
        if (activeSemanticCount >= 1) return false
        // If another worker already holds the loaded semantic model and is busy, wait for it
        // rather than loading a 2nd heavyweight ONNX session into the other thumbnail worker!
        const busySemanticOwner = this.workers.find(
          (w) => !w.isTerminating && w.hasLoadedSemanticModel && w.jobId !== null
        )
        if (busySemanticOwner) return false
      }
      if (
        candidate.action === 'extract_metadata' ||
        candidate.action === 'verify_metadata_source'
      ) {
        // At most 1 active metadata task at any time so the 2nd worker remains free for interactive thumbnails
        if (activeMetadataCount >= 1) return false
      }
      return true
    })

    if (nextIdx === -1) {
      return
    }

    const item = this.queue.splice(nextIdx, 1)[0]
    if (!item) {
      return
    }

    this.dispatchToWorker(item)
  }

  private getBudgetPriority(item: QueuedItem): WorkerBudgetPriority {
    return item.priorityOrder < 2 ? 'interactive' : 'background'
  }

  private upgradePendingBackgroundSlotIfNeeded(item: QueuedItem): void {
    if (this.getBudgetPriority(item) !== 'interactive') {
      return
    }
    for (const pending of this.pendingSlotAcquisitions.values()) {
      if (pending.priority === 'background' && !pending.ac.signal.aborted) {
        pending.ac.abort()
        break
      }
    }
  }

  private requestWorkerSlot(priority: WorkerBudgetPriority, label: string): void {
    if (
      this.isShuttingDown ||
      this.workers.length + this.pendingSlotAcquisitions.size >= this.maxActiveJobs
    ) {
      return
    }

    const token = Symbol('thumbnail-slot-request')
    const ac = new AbortController()
    this.pendingSlotAcquisitions.set(token, { priority, ac })

    void acquireWorkerBudgetSlot({
      budget: this.workerBudget,
      priority,
      label,
      signal: ac.signal,
      getExternalLiveWorkers: this.getExternalLiveWorkers,
      tryReleaseExternalIdleWorker: this.tryReleaseExternalIdleWorker,
      shouldCancel: () => this.isShuttingDown
    })
      .then((reservation) => {
        this.pendingSlotAcquisitions.delete(token)
        const hasIdleWorker = this.workers.some((w) => w.jobId === null && !w.isTerminating)
        if (
          this.isShuttingDown ||
          this.queue.length === 0 ||
          this.workers.length >= this.maxActiveJobs ||
          hasIdleWorker
        ) {
          this.workerBudget.releaseReservation(reservation)
          if (!this.isShuttingDown) {
            this.processNext()
          }
          return
        }

        let promoted = false
        try {
          const entry = this.spawnWorker()
          this.workerBudget.promote(reservation, entry.worker)
          promoted = true
        } catch (err) {
          const head = this.queue.shift()
          if (head) {
            this.resolveWorkerErrorItem(
              head,
              'WORKER_SPAWN_FAILED',
              err instanceof Error ? err.message : 'Failed to spawn thumbnail worker'
            )
          }
        } finally {
          if (!promoted) {
            this.workerBudget.releaseReservation(reservation)
          }
        }

        if (!this.isShuttingDown) {
          this.processNext()
        }
      })
      .catch(() => {
        this.pendingSlotAcquisitions.delete(token)
        if (this.isShuttingDown || this.queue.length === 0) {
          return
        }
        if (ac.signal.aborted) {
          // Upgraded to interactive priority or cancelled cleanly; re-evaluate queue.
          this.processNext()
          return
        }
        if (!this.slotRetryTimer && this.workers.length === 0) {
          this.slotRetryTimer = setTimeout(() => {
            this.slotRetryTimer = null
            if (!this.isShuttingDown) {
              this.processNext()
            }
          }, 25)
          this.slotRetryTimer.unref?.()
        }
      })
  }

  private dispatchToWorker(item: QueuedItem): void {
    let entry: ActiveWorkerEntry | undefined

    if (item.action === 'semantic_embed') {
      // Prefer the idle worker that already has the semantic model loaded
      entry =
        this.workers.find(
          (w) => w.jobId === null && !w.isTerminating && w.hasLoadedSemanticModel
        ) ?? this.workers.find((w) => w.jobId === null && !w.isTerminating)
    } else {
      // For non-semantic work, prefer an idle worker without the semantic model first
      entry =
        this.workers.find(
          (w) => w.jobId === null && !w.isTerminating && !w.hasLoadedSemanticModel
        ) ?? this.workers.find((w) => w.jobId === null && !w.isTerminating)
    }

    if (!entry) {
      this.queue.unshift(item)
      this.upgradePendingBackgroundSlotIfNeeded(item)
      const priority = this.getBudgetPriority(item)
      const label = priority === 'interactive' ? 'thumbnail-decode' : 'thumbnail-background'
      this.requestWorkerSlot(priority, label)
      return
    }

    const currentEntry = entry
    currentEntry.jobId = item.id
    currentEntry.locationId =
      item.action === 'decode' ||
      item.action === 'validate_cache' ||
      item.action === 'fingerprint' ||
      item.action === 'semantic_embed' ||
      item.action === 'extract_metadata'
        ? item.params.locationId
        : null
    currentEntry.item = item

    // Setup hard timeout (allow 30s for semantic model init + inference, jobTimeoutMs for others)
    const timeoutMs =
      item.action === 'semantic_embed' || item.action === 'verify_model'
        ? Math.max(this.jobTimeoutMs, 30_000)
        : this.jobTimeoutMs

    currentEntry.timeoutTimer = setTimeout(() => {
      void this.handleWorkerTimeout(currentEntry)
    }, timeoutMs)

    if (item.action === 'validate_cache') {
      currentEntry.worker.postMessage({
        id: item.id,
        action: 'validate_cache',
        buffer: item.cachedBuf,
        maxBytes: THUMBNAIL_LIMITS.MAX_THUMBNAIL_BYTES,
        stuck: process.env.PV_TEST_STUCK_VALIDATION === '1',
        verifySource: item.params.verifySourceBeforeCacheHit === true,
        params:
          item.params.verifySourceBeforeCacheHit === true
            ? {
                sourcePath: item.params.sourcePath,
                expectedByteSize: item.params.expectedByteSize,
                expectedMtimeMs: item.params.expectedMtimeMs,
                expectedSha256: item.params.expectedSha256,
                maxInputPixels: this.maxInputPixels,
                maxSourceSizeBytes: this.maxSourceSizeBytes,
                approvedRoots:
                  item.params.approvedRootsOverride && item.params.approvedRootsOverride.length > 0
                    ? item.params.approvedRootsOverride
                    : this.getApprovedRoots()
              }
            : undefined
      })
    } else if (item.action === 'fingerprint') {
      currentEntry.worker.postMessage({
        id: item.id,
        action: 'fingerprint',
        params: {
          sourcePath: item.params.sourcePath,
          expectedByteSize: item.params.expectedByteSize,
          expectedMtimeMs: item.params.expectedMtimeMs,
          expectedSha256: item.params.expectedSha256,
          maxInputPixels: this.maxInputPixels,
          maxSourceSizeBytes: this.maxSourceSizeBytes,
          approvedRoots: this.getApprovedRoots()
        }
      })
    } else if (item.action === 'semantic_embed') {
      currentEntry.hasLoadedSemanticModel = true
      currentEntry.worker.postMessage({
        id: item.id,
        action: 'semantic_embed',
        params: {
          sourcePath: item.params.sourcePath,
          expectedByteSize: item.params.expectedByteSize,
          expectedMtimeMs: item.params.expectedMtimeMs,
          expectedSha256: item.params.expectedSha256 ?? null,
          modelInstallDir: item.params.modelInstallDir,
          maxInputPixels: this.maxInputPixels,
          maxSourceSizeBytes: this.maxSourceSizeBytes,
          approvedRoots: this.resolveEffectiveRoots(item.params.approvedRootsOverride)
        }
      })
    } else if (item.action === 'verify_source') {
      currentEntry.worker.postMessage({
        id: item.id,
        action: 'verify_source',
        params: {
          sourcePath: item.params.sourcePath,
          expectedByteSize: item.params.expectedByteSize,
          expectedMtimeMs: item.params.expectedMtimeMs,
          expectedSha256: item.params.expectedSha256,
          maxInputPixels: this.maxInputPixels,
          maxSourceSizeBytes: this.maxSourceSizeBytes,
          approvedRoots: this.resolveEffectiveRoots(item.params.approvedRootsOverride)
        }
      })
    } else if (item.action === 'decode_original') {
      currentEntry.worker.postMessage({
        id: item.id,
        action: 'decode_original',
        params: {
          sourcePath: item.params.sourcePath,
          expectedByteSize: item.params.expectedByteSize,
          expectedMtimeMs: item.params.expectedMtimeMs,
          expectedSha256: item.params.expectedSha256,
          approvedRoots: this.resolveEffectiveRoots(item.params.approvedRootsOverride)
        }
      })
    } else if (item.action === 'verify_model') {
      currentEntry.worker.postMessage({
        id: item.id,
        action: 'verify_model',
        directoryPath: item.directoryPath,
        specs: item.specs
      })
    } else if (item.action === 'verify_metadata_source') {
      currentEntry.worker.postMessage({
        id: item.id,
        action: 'verify_metadata_source',
        params: {
          sourcePath: item.params.sourcePath,
          expectedByteSize: item.params.expectedByteSize,
          expectedMtimeMs: item.params.expectedMtimeMs,
          expectedSha256: item.params.expectedSha256 ?? null,
          maxSourceSizeBytes: this.maxSourceSizeBytes,
          approvedRoots: this.resolveEffectiveRoots(item.params.approvedRootsOverride)
        }
      })
    } else if (item.action === 'extract_metadata') {
      currentEntry.worker.postMessage({
        id: item.id,
        action: 'extract_metadata',
        stuck: process.env.PV_TEST_STUCK_METADATA === '1',
        params: {
          sourcePath: item.params.sourcePath,
          recordedExtension: item.params.recordedExtension,
          expectedByteSize: item.params.expectedByteSize,
          expectedMtimeMs: item.params.expectedMtimeMs,
          expectedSha256: item.params.expectedSha256 ?? null,
          maxSourceSizeBytes: this.maxSourceSizeBytes,
          approvedRoots: this.resolveEffectiveRoots(item.params.approvedRootsOverride)
        }
      })
    } else {
      this.totalDecodes++
      currentEntry.worker.postMessage({
        id: item.id,
        action: 'decode',
        params: {
          sourcePath: item.params.sourcePath,
          expectedByteSize: item.params.expectedByteSize,
          expectedMtimeMs: item.params.expectedMtimeMs,
          expectedSha256: item.params.expectedSha256,
          maxDimension: THUMBNAIL_LIMITS.MAX_DIMENSION_PX,
          maxInputPixels: this.maxInputPixels,
          maxSourceSizeBytes: this.maxSourceSizeBytes,
          approvedRoots: this.resolveEffectiveRoots(item.params.approvedRootsOverride)
        }
      })
    }
  }

  private spawnWorker(): ActiveWorkerEntry {
    const worker = new Worker(this.workerScriptPath)
    const entry: ActiveWorkerEntry = {
      worker,
      jobId: null,
      locationId: null,
      item: null,
      timeoutTimer: null,
      isTerminating: false,
      isReady: false,
      hasLoadedSemanticModel: false
    }

    worker.on('message', (msg: { id: number; status: string; [key: string]: unknown }) => {
      entry.isReady = true
      this.handleWorkerMessage(entry, msg)
    })

    worker.on('error', (err: Error) => {
      this.handleWorkerFailure(entry, err.message)
    })

    worker.on('exit', (code: number) => {
      if (!entry.isTerminating && code !== 0) {
        this.handleWorkerFailure(entry, `Worker exited with code ${code}`)
      }
    })

    this.workers.push(entry)
    return entry
  }

  private handleWorkerMessage(
    entry: ActiveWorkerEntry,
    msg: { id: number; status: string; [key: string]: unknown }
  ): void {
    if (msg.id === -1 || entry.isTerminating || entry.jobId !== msg.id || !entry.item) {
      return
    }

    if (entry.timeoutTimer) {
      clearTimeout(entry.timeoutTimer)
      entry.timeoutTimer = null
    }

    const item = entry.item

    if (item.action === 'decode_original') {
      entry.item = null
      entry.jobId = null
      entry.locationId = null
      if (msg.status === 'ready' && msg.buffer) {
        const buf = Buffer.isBuffer(msg.buffer) ? msg.buffer : Buffer.from(msg.buffer as Uint8Array)
        const mimeType = typeof msg.mimeType === 'string' ? msg.mimeType : 'image/webp'
        item.resolve({
          status: 'ready',
          locationId: item.params.locationId,
          dataUrl: `data:${mimeType};base64,${buf.toString('base64')}`,
          mimeType,
          width: Number(msg.width) || 1,
          height: Number(msg.height) || 1,
          sourceKind: 'original'
        })
      } else {
        const msgText =
          (typeof msg.message === 'string' && msg.message) ||
          (typeof msg.reason === 'string' && msg.reason) ||
          'Failed to decode original photograph'
        const isMissing =
          msg.status === 'missing' ||
          msg.code === 'FILE_NOT_FOUND' ||
          msg.code === 'ENOENT' ||
          /Failed to resolve source path|ENOENT|no such file/i.test(msgText)
        const status = isMissing
          ? 'missing'
          : msg.status === 'unsupported' || msg.status === 'corrupt'
            ? msg.status
            : 'error'
        item.resolve({
          status,
          locationId: item.params.locationId,
          reason: msgText
        })
      }
      this.processNext()
      return
    }

    if (item.action === 'verify_model') {
      entry.item = null
      entry.jobId = null
      entry.locationId = null
      item.resolve({
        ok: Boolean(msg.ok),
        error: typeof msg.error === 'string' ? msg.error : undefined
      })
      this.processNext()
      return
    }

    if (item.action === 'verify_metadata_source') {
      entry.item = null
      entry.jobId = null
      entry.locationId = null
      if (msg.status === 'ok') {
        item.resolve({
          ok: true,
          sha256: String(msg.sha256),
          observedByteSize: Number(msg.observedByteSize),
          observedMtimeMs: Number(msg.observedMtimeMs)
        })
      } else {
        item.resolve({
          ok: false,
          errorCode: typeof msg.code === 'string' ? msg.code : 'VERIFY_FAILED',
          errorMessage:
            typeof msg.message === 'string' ? msg.message : 'Metadata source verification failed'
        })
      }
      this.processNext()
      return
    }

    if (item.action === 'extract_metadata') {
      entry.item = null
      entry.jobId = null
      entry.locationId = null
      if (typeof msg.workerHeapUsedBytes === 'number' && msg.workerHeapUsedBytes > 0) {
        this.workerIsolateLastHeapUsedBytes = msg.workerHeapUsedBytes
        this.workerIsolatePeakHeapUsedBytes = Math.max(
          this.workerIsolatePeakHeapUsedBytes,
          msg.workerHeapUsedBytes
        )
      }
      if (typeof msg.workerExternalBytes === 'number' && msg.workerExternalBytes > 0) {
        this.workerIsolatePeakExternalBytes = Math.max(
          this.workerIsolatePeakExternalBytes,
          msg.workerExternalBytes
        )
      }
      if (msg.status === 'ok' && msg.extracted && typeof msg.extracted === 'object') {
        item.resolve({
          status: 'ok',
          locationId: item.params.locationId,
          extracted: msg.extracted as ExtractedPhotoMetadataResult
        })
      } else {
        item.resolve({
          status: 'error',
          locationId: item.params.locationId,
          code: typeof msg.code === 'string' ? msg.code : 'METADATA_EXTRACT_FAILED',
          message:
            typeof msg.message === 'string' ? msg.message : 'Photo metadata extraction failed'
        })
      }
      this.processNext()
      return
    }

    if (item.action === 'verify_source') {
      entry.item = null
      entry.jobId = null
      entry.locationId = null
      if (msg.status === 'ok') {
        item.resolve({
          ok: true,
          sha256: String(msg.sha256),
          observedByteSize: Number(msg.observedByteSize),
          observedMtimeMs: Number(msg.observedMtimeMs)
        })
      } else if (msg.status === 'unsupported') {
        item.resolve({
          ok: false,
          category: 'unsupported',
          errorCode: 'UNSUPPORTED_FORMAT',
          errorMessage: typeof msg.reason === 'string' ? msg.reason : 'Unsupported format'
        })
      } else {
        item.resolve({
          ok: false,
          category: 'error',
          errorCode: typeof msg.code === 'string' ? msg.code : 'VERIFY_FAILED',
          errorMessage: typeof msg.message === 'string' ? msg.message : 'Source verification failed'
        })
      }
      this.processNext()
      return
    }

    if (item.action === 'semantic_embed') {
      entry.item = null
      entry.jobId = null
      entry.locationId = null
      if (typeof msg.workerHeapUsedBytes === 'number' && msg.workerHeapUsedBytes > 0) {
        this.workerIsolateLastHeapUsedBytes = msg.workerHeapUsedBytes
        this.workerIsolatePeakHeapUsedBytes = Math.max(
          this.workerIsolatePeakHeapUsedBytes,
          msg.workerHeapUsedBytes
        )
      }
      if (typeof msg.workerExternalBytes === 'number' && msg.workerExternalBytes > 0) {
        this.workerIsolatePeakExternalBytes = Math.max(
          this.workerIsolatePeakExternalBytes,
          msg.workerExternalBytes
        )
      }
      if (msg.status === 'ready' && msg.vector instanceof Float32Array) {
        item.resolve({
          status: 'ready',
          locationId: item.params.locationId,
          vector: msg.vector,
          width: Number(msg.width),
          height: Number(msg.height),
          computedSha256: String(msg.computedSha256),
          observedByteSize: Number(msg.observedByteSize),
          observedMtimeMs: Number(msg.observedMtimeMs)
        })
      } else if (msg.status === 'unsupported') {
        item.resolve({
          status: 'unsupported',
          locationId: item.params.locationId,
          reason: typeof msg.reason === 'string' ? msg.reason : 'Unsupported image format'
        })
      } else {
        item.resolve({
          status: 'error',
          locationId: item.params.locationId,
          code: typeof msg.code === 'string' ? msg.code : 'EMBED_FAILED',
          message: typeof msg.message === 'string' ? msg.message : 'Semantic embedding failed'
        })
      }
      this.processNext()
      return
    }

    if (item.action === 'validate_cache') {
      if (msg.status === 'valid' && item.cachedBuf) {
        entry.item = null
        entry.jobId = null
        entry.locationId = null

        this.cacheHits++
        const width = typeof msg.width === 'number' ? msg.width : 512
        const height = typeof msg.height === 'number' ? msg.height : 512
        const readyResult: ThumbnailResult = {
          status: 'ready',
          locationId: item.params.locationId,
          dataUrl: `data:image/webp;base64,${item.cachedBuf.toString('base64')}`,
          mimeType: 'image/webp',
          width,
          height
        }
        if (item.coalescedJob) {
          this.settleCoalescedThumbnailJob(item.coalescedJob, readyResult)
        } else {
          item.resolve(readyResult)
        }
        this.processNext()
        return
      } else if (msg.status === 'source_invalid') {
        this.cacheMisses++
        this.cache.delete(item.cacheKey)

        entry.item = null
        entry.jobId = null
        entry.locationId = null

        const invalidResult: ThumbnailResult = {
          status: 'error',
          locationId: item.params.locationId,
          code: typeof msg.code === 'string' ? msg.code : 'SOURCE_MODIFIED',
          message:
            typeof msg.message === 'string'
              ? msg.message
              : 'Recovered vault payload verification failed'
        }
        if (item.coalescedJob) {
          this.settleCoalescedThumbnailJob(item.coalescedJob, invalidResult)
        } else {
          item.resolve(invalidResult)
        }
        this.processNext()
        return
      } else {
        // Cache entry is corrupt or validation failed! Discard and regenerate from source
        this.cacheMisses++
        this.cache.delete(item.cacheKey)

        item.action = 'decode'
        item.cachedBuf = undefined

        entry.item = null
        entry.jobId = null
        entry.locationId = null

        this.queue.unshift(item)
        this.processNext()
        return
      }
    }

    if (item.action === 'fingerprint') {
      entry.item = null
      entry.jobId = null
      entry.locationId = null

      if (msg.status === 'ready') {
        item.resolve({
          status: 'ready',
          locationId: item.params.locationId,
          fingerprint: msg.fingerprint as string,
          bucket0: msg.bucket0 as number,
          bucket1: msg.bucket1 as number,
          bucket2: msg.bucket2 as number,
          bucket3: msg.bucket3 as number,
          width: msg.width as number,
          height: msg.height as number,
          algorithmVersion: msg.algorithmVersion as string,
          computedSha256: msg.computedSha256 as string
        })
      } else if (msg.status === 'unsupported') {
        item.resolve({
          status: 'unsupported',
          locationId: item.params.locationId,
          reason: (msg.reason as string) || 'Unsupported image format'
        })
      } else {
        item.resolve({
          status: 'error',
          locationId: item.params.locationId,
          code: (msg.code as string) || 'FINGERPRINT_FAILED',
          message: (msg.message as string) || 'Failed to compute fingerprint'
        })
      }
      this.processNext()
      return
    }

    entry.item = null
    entry.jobId = null
    entry.locationId = null

    if (
      msg.status === 'ready' &&
      (Buffer.isBuffer(msg.buffer) || msg.buffer instanceof Uint8Array)
    ) {
      const buffer = Buffer.isBuffer(msg.buffer) ? msg.buffer : Buffer.from(msg.buffer)
      const width = typeof msg.width === 'number' ? msg.width : 512
      const height = typeof msg.height === 'number' ? msg.height : 512
      const mimeType = typeof msg.mimeType === 'string' ? msg.mimeType : 'image/webp'

      void this.cache
        .put(item.cacheKey, buffer)
        .catch(() => {
          // If caching fails, non-fatal: still return ready thumbnail
        })
        .finally(() => {
          const readyResult: ThumbnailResult = {
            status: 'ready',
            locationId: item.params.locationId,
            dataUrl: `data:image/webp;base64,${buffer.toString('base64')}`,
            mimeType,
            width,
            height
          }
          if (item.coalescedJob) {
            this.settleCoalescedThumbnailJob(item.coalescedJob, readyResult)
          } else {
            item.resolve(readyResult)
          }
          this.processNext()
        })
    } else if (msg.status === 'unsupported') {
      const unsupportedResult: ThumbnailResult = {
        status: 'unsupported',
        locationId: item.params.locationId,
        reason: typeof msg.reason === 'string' ? msg.reason : 'Unsupported image format'
      }
      if (item.coalescedJob) {
        this.settleCoalescedThumbnailJob(item.coalescedJob, unsupportedResult)
      } else {
        item.resolve(unsupportedResult)
      }
      this.processNext()
    } else {
      const errResult: ThumbnailResult = {
        status: 'error',
        locationId: item.params.locationId,
        code: typeof msg.code === 'string' ? msg.code : 'DECODE_FAILED',
        message: typeof msg.message === 'string' ? msg.message : 'Decode failed'
      }
      if (item.coalescedJob) {
        this.settleCoalescedThumbnailJob(item.coalescedJob, errResult)
      } else {
        item.resolve(errResult)
      }
      this.processNext()
    }
  }

  private async handleWorkerTimeout(entry: ActiveWorkerEntry): Promise<void> {
    if (entry.isTerminating) return
    entry.isTerminating = true

    if (entry.timeoutTimer) {
      clearTimeout(entry.timeoutTimer)
      entry.timeoutTimer = null
    }

    const item = entry.item
    entry.item = null
    entry.jobId = null
    entry.locationId = null

    // Concurrency capacity is NOT freed until the worker actually terminates!
    try {
      await entry.worker.terminate()
    } catch {
      // ignore
    }

    this.removeWorker(entry)

    if (item) {
      this.resolveWorkerErrorItem(
        item,
        'TIMEOUT',
        item.action === 'validate_cache'
          ? `Thumbnail validation exceeded timeout limit (${this.jobTimeoutMs} ms)`
          : item.action === 'extract_metadata' || item.action === 'verify_metadata_source'
            ? `Metadata parser exceeded timeout limit (${this.jobTimeoutMs} ms)`
            : `Thumbnail decode exceeded timeout limit (${this.jobTimeoutMs} ms)`
      )
    }

    this.processNext()
  }

  private handleWorkerFailure(entry: ActiveWorkerEntry, errorMessage: string): void {
    if (entry.isTerminating) return
    entry.isTerminating = true

    if (entry.timeoutTimer) {
      clearTimeout(entry.timeoutTimer)
      entry.timeoutTimer = null
    }

    const item = entry.item
    entry.item = null
    entry.jobId = null
    entry.locationId = null

    void entry.worker.terminate().finally(() => {
      this.removeWorker(entry)
      this.processNext()
    })

    if (item) {
      this.resolveWorkerErrorItem(item, 'WORKER_CRASHED', `Worker failure: ${errorMessage}`)
    }
  }

  private resolveWorkerErrorItem(item: QueuedItem, code: string, message: string): void {
    if (item.action === 'decode' || item.action === 'validate_cache') {
      const errResult: ThumbnailResult = {
        status: 'error',
        locationId: item.params.locationId,
        code,
        message
      }
      if (item.coalescedJob) {
        this.settleCoalescedThumbnailJob(item.coalescedJob, errResult)
      } else {
        item.resolve(errResult)
      }
    } else if (item.action === 'fingerprint') {
      item.resolve({
        status: 'error',
        locationId: item.params.locationId,
        code,
        message
      })
    } else if (item.action === 'semantic_embed') {
      item.resolve({
        status: 'error',
        locationId: item.params.locationId,
        code,
        message
      })
    } else if (item.action === 'verify_source') {
      item.resolve({
        ok: false,
        category: 'error',
        errorCode: code,
        errorMessage: message
      })
    } else if (item.action === 'decode_original') {
      item.resolve({
        status: 'error',
        locationId: item.params.locationId,
        reason: message
      })
    } else if (item.action === 'verify_model') {
      item.resolve({
        ok: false,
        error: message
      })
    } else if (item.action === 'extract_metadata') {
      item.resolve({
        status: 'error',
        locationId: item.params.locationId,
        code,
        message
      })
    } else if (item.action === 'verify_metadata_source') {
      item.resolve({
        ok: false,
        errorCode: code,
        errorMessage: message
      })
    }
  }

  private removeWorker(entry: ActiveWorkerEntry): void {
    const idx = this.workers.indexOf(entry)
    if (idx !== -1) {
      this.workers.splice(idx, 1)
    }
  }

  public async shutdown(): Promise<void> {
    this.isShuttingDown = true
    this.clearIdleTimer()
    if (this.slotRetryTimer) {
      clearTimeout(this.slotRetryTimer)
      this.slotRetryTimer = null
    }
    for (const pending of this.pendingSlotAcquisitions.values()) {
      pending.ac.abort()
    }
    this.pendingSlotAcquisitions.clear()
    this.cache.abort()
    try {
      this.eventLoopMonitor.disable()
    } catch {
      // ignore
    }

    for (const item of this.queue) {
      this.resolveWorkerErrorItem(item, 'ABORTED', 'Thumbnail service shutdown')
    }
    this.queue = []
    this.coalescedThumbnailJobs.clear()
    this.preFlightTokens.clear()

    const terminations = this.workers.map(async (entry) => {
      entry.isTerminating = true
      if (entry.timeoutTimer) {
        clearTimeout(entry.timeoutTimer)
        entry.timeoutTimer = null
      }
      if (entry.item) {
        this.resolveWorkerErrorItem(entry.item, 'ABORTED', 'Thumbnail service shutdown')
        entry.item = null
      }
      try {
        await entry.worker.terminate()
      } catch {
        // ignore
      }
    })

    await Promise.all(terminations)
    this.workers = []
    await this.cache.cleanupStagingFiles()
  }
}
