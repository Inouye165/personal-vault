/**
 * Personal Vault — Shared ONNX Media Inference Worker Client (Batch D)
 *
 * Manages a single lazy `worker_threads` instance hosting CLIP vision, CLIP text,
 * and People & Pets video-keyframe ONNX sessions off Electron's main thread.
 *
 * - Zero startup cost until the first inference request arrives.
 * - Single worker instance shared across VideoVisualIndexService,
 *   DocumentVisualSearchCoordinator, and VideoFrameIdentityDetector to eliminate
 *   duplicate model loading.
 * - Supports AbortSignal cancellation, idle auto-release (releasing native ONNX
 *   memory after inactivity), crash recovery with automatic respawn on next call,
 *   and deterministic shutdown().
 */

import { resolve } from 'node:path'
import { type TransferListItem, Worker } from 'node:worker_threads'
import type { VideoFrameIdentityDetectResult } from '../video/video-frame-identity-detector'
import { resolveMainWorkerScriptPath } from '../worker-path'
import {
  acquireWorkerBudgetSlot,
  type AppWorkerBudget,
  type WorkerBudgetPriority,
  type WorkerBudgetReservation
} from '../worker-budget'
import type { OnnxMediaWorkerRequest, OnnxMediaWorkerResponse } from './media-inference-worker'

const DEFAULT_IDLE_RELEASE_MS = 60_000
const DEFAULT_RELEASE_TIMEOUT_MS = 5_000
const DEFAULT_MAX_PENDING_REQUESTS = 64

export function resolveOnnxMediaWorkerScriptPath(customPath?: string): string {
  return resolveMainWorkerScriptPath({
    workerFileName: 'onnx_media_worker.js',
    sourceEntryPath: resolve(__dirname, 'media-inference-worker.ts'),
    customPath,
    moduleDir: __dirname,
    esbuildExternals: ['sharp', 'electron', 'onnxruntime-node']
  })
}

export interface OnnxMediaWorkerClientOptions {
  readonly workerScriptPath?: string
  readonly idleReleaseMs?: number
  readonly releaseTimeoutMs?: number
  readonly maxPendingRequests?: number
  readonly workerBudget?: AppWorkerBudget
  readonly tryReleaseExternalIdleWorker?: () => Promise<boolean>
  readonly log?: (message: string) => void
}

interface PendingCall {
  readonly resolve: (value: Float32Array | null | VideoFrameIdentityDetectResult) => void
  readonly reject: (err: Error) => void
  readonly onAbort?: () => void
  readonly signal?: AbortSignal
}

interface WorkerInstance {
  readonly worker: Worker
  readonly pending: Map<number, PendingCall>
  releaseId: number | null
  releaseResolve: (() => void) | null
}

function createAbortError(message = 'ONNX inference aborted'): Error {
  const err = new Error(message)
  err.name = 'AbortError'
  return err
}

export class OnnxMediaWorkerClient {
  private readonly customWorkerScriptPath?: string
  private readonly idleReleaseMs: number
  private readonly releaseTimeoutMs: number
  private readonly maxPendingRequests: number
  private readonly workerBudget?: AppWorkerBudget
  private readonly tryReleaseExternalIdleWorker?: () => Promise<boolean>
  private readonly log?: (message: string) => void

  private current: WorkerInstance | null = null
  private activeSpawnPromise: Promise<WorkerInstance> | null = null
  private readonly terminatingWorkers = new Set<Worker>()
  private resolvedScriptPath: string | null = null
  private nextRequestId = 1
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  private releaseInFlightPromise: Promise<void> | null = null
  private queuedWhileReleasing = 0
  private acquiringCallers = 0
  private activeSpawnWaiters = 0
  private peakPendingRequests = 0
  private totalCompletedRequests = 0
  private shutdownPromise: Promise<void> | null = null
  private disposed = false

  public constructor(options: OnnxMediaWorkerClientOptions = {}) {
    this.customWorkerScriptPath = options.workerScriptPath
    this.idleReleaseMs = options.idleReleaseMs ?? DEFAULT_IDLE_RELEASE_MS
    this.releaseTimeoutMs = options.releaseTimeoutMs ?? DEFAULT_RELEASE_TIMEOUT_MS
    this.maxPendingRequests = Math.max(
      1,
      options.maxPendingRequests ?? DEFAULT_MAX_PENDING_REQUESTS
    )
    this.workerBudget = options.workerBudget
    this.tryReleaseExternalIdleWorker = options.tryReleaseExternalIdleWorker
    this.log = options.log
  }

  public isWorkerActive(): boolean {
    return this.current !== null || this.activeSpawnPromise !== null
  }

  public getLiveWorkerCount(): number {
    const curLive = this.current && !this.terminatingWorkers.has(this.current.worker) ? 1 : 0
    return curLive + this.terminatingWorkers.size
  }

  public getPendingCount(): number {
    return (this.current ? this.current.pending.size : 0) + this.queuedWhileReleasing
  }

  public getDiagnostics() {
    return {
      activeWorkers: this.current && !this.terminatingWorkers.has(this.current.worker) ? 1 : 0,
      terminatingWorkers: this.terminatingWorkers.size,
      liveWorkers: this.getLiveWorkerCount(),
      pendingRequests: this.getPendingCount(),
      peakPendingRequests: this.peakPendingRequests,
      totalCompletedRequests: this.totalCompletedRequests,
      spawning: this.activeSpawnPromise !== null
    }
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
  }

  private scheduleIdleRelease(): void {
    this.clearIdleTimer()
    if (
      this.disposed ||
      this.current === null ||
      this.current.pending.size > 0 ||
      this.idleReleaseMs <= 0
    ) {
      return
    }
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null
      if (this.disposed || !this.current || this.current.pending.size > 0) return
      this.log?.('[OnnxMediaWorkerClient] Idle timeout reached; releasing ONNX worker')
      void this.releaseCurrentWorker()
    }, this.idleReleaseMs)
    this.idleTimer.unref?.()
  }

  private rejectPendingFor(instance: WorkerInstance, err: Error): void {
    for (const [, entry] of instance.pending) {
      if (entry.signal && entry.onAbort) {
        entry.signal.removeEventListener('abort', entry.onAbort)
      }
      entry.reject(err)
    }
    instance.pending.clear()
    if (instance.releaseResolve) {
      const done = instance.releaseResolve
      instance.releaseId = null
      instance.releaseResolve = null
      done()
    }
  }

  private async ensureWorker(priority: WorkerBudgetPriority): Promise<WorkerInstance> {
    if (this.disposed) {
      throw new Error('OnnxMediaWorkerClient has been shut down')
    }
    if (this.releaseInFlightPromise) {
      throw new Error('OnnxMediaWorkerClient release is still in progress')
    }
    if (this.current) {
      return this.current
    }
    if (this.activeSpawnPromise) {
      // Deferred Low (Reviewer C-L2): single shared ONNX worker reuses an in-flight cold spawn
      // rather than aborting/re-queuing it, avoiding cancellation races with waiting callers.
      return await this.activeSpawnPromise
    }

    const spawnPromise = (async (): Promise<WorkerInstance> => {
      let reservation: WorkerBudgetReservation | null = null
      if (this.workerBudget) {
        reservation = await acquireWorkerBudgetSlot({
          budget: this.workerBudget,
          priority,
          label: `onnx-media:${priority}`,
          tryReleaseExternalIdleWorker: this.tryReleaseExternalIdleWorker,
          shouldCancel: () =>
            this.disposed || this.releaseInFlightPromise !== null || this.activeSpawnWaiters === 0,
          timeoutMs: 30_000,
          createCancelledError: () => createAbortError('ONNX worker budget acquisition cancelled')
        })
      }

      let worker: Worker
      let promoted = false
      try {
        if (this.disposed || this.releaseInFlightPromise !== null) {
          throw createAbortError('ONNX worker spawn aborted before start')
        }
        if (!this.resolvedScriptPath) {
          this.resolvedScriptPath = resolveOnnxMediaWorkerScriptPath(this.customWorkerScriptPath)
        }
        worker = new Worker(this.resolvedScriptPath)
        if (this.workerBudget && reservation) {
          this.workerBudget.promote(reservation, worker)
          promoted = true
        }
      } finally {
        if (!promoted && this.workerBudget && reservation) {
          this.workerBudget.releaseReservation(reservation, { aborted: this.disposed })
        }
      }

      const spawned = worker!
      const instance: WorkerInstance = {
        worker: spawned,
        pending: new Map<number, PendingCall>(),
        releaseId: null,
        releaseResolve: null
      }
      spawned.on('message', (msg: OnnxMediaWorkerResponse) => {
        if (instance.releaseId !== null && msg.id === instance.releaseId) {
          const done = instance.releaseResolve
          instance.releaseId = null
          instance.releaseResolve = null
          done?.()
          return
        }
        const entry = instance.pending.get(msg.id)
        if (!entry) return
        instance.pending.delete(msg.id)
        this.totalCompletedRequests += 1
        if (entry.signal && entry.onAbort) {
          entry.signal.removeEventListener('abort', entry.onAbort)
        }
        if (msg.ok) {
          entry.resolve(msg.result)
        } else {
          entry.reject(new Error(msg.error))
        }
        if (this.current === instance) {
          this.scheduleIdleRelease()
        }
      })
      spawned.on('error', (err) => {
        this.log?.(`[OnnxMediaWorkerClient] Worker error: ${err.message}`)
        if (this.current === instance) {
          this.current = null
          this.clearIdleTimer()
        }
        this.rejectPendingFor(instance, err instanceof Error ? err : new Error(String(err)))
      })
      spawned.on('exit', (code) => {
        this.terminatingWorkers.delete(spawned)
        if (this.current === instance) {
          this.current = null
          this.clearIdleTimer()
        }
        this.rejectPendingFor(
          instance,
          new Error(`ONNX media worker exited unexpectedly (code ${code})`)
        )
      })
      this.current = instance
      this.scheduleIdleRelease()
      return instance
    })()

    this.activeSpawnPromise = spawnPromise
    try {
      return await spawnPromise
    } finally {
      if (this.activeSpawnPromise === spawnPromise) {
        this.activeSpawnPromise = null
      }
    }
  }

  private async sendRequest<T extends Float32Array | null | VideoFrameIdentityDetectResult>(
    priority: WorkerBudgetPriority,
    buildReq: (id: number) => OnnxMediaWorkerRequest,
    signal?: AbortSignal,
    transferList?: readonly TransferListItem[]
  ): Promise<T> {
    if (this.disposed) {
      throw new Error('OnnxMediaWorkerClient has been shut down')
    }
    if (signal?.aborted) {
      throw createAbortError()
    }
    if (this.getPendingCount() >= this.maxPendingRequests) {
      const err = new Error(
        `ONNX media worker queue full (${this.maxPendingRequests})`
      ) as Error & { code?: string }
      err.code = 'ONNX_WORKER_OVERLOAD'
      throw err
    }
    if (this.releaseInFlightPromise) {
      const waitP = this.releaseInFlightPromise
      this.queuedWhileReleasing += 1
      await new Promise<void>((resolveWait, rejectWait) => {
        const onAbortWhileWaiting = (): void => {
          this.queuedWhileReleasing = Math.max(0, this.queuedWhileReleasing - 1)
          signal?.removeEventListener('abort', onAbortWhileWaiting)
          rejectWait(createAbortError())
        }
        signal?.addEventListener('abort', onAbortWhileWaiting, { once: true })
        void waitP.then(() => {
          if (signal?.aborted) return
          signal?.removeEventListener('abort', onAbortWhileWaiting)
          this.queuedWhileReleasing = Math.max(0, this.queuedWhileReleasing - 1)
          resolveWait()
        })
      })
      return this.sendRequest<T>(priority, buildReq, signal, transferList)
    }

    this.clearIdleTimer()
    this.acquiringCallers += 1
    this.activeSpawnWaiters += 1
    // Isolate per-caller AbortSignal from the shared worker spawn so one caller
    // aborting never cancels another caller awaiting the same worker initialization.
    let instance: WorkerInstance
    try {
      if (signal) {
        let onSpawnAbort: (() => void) | undefined
        try {
          instance = await Promise.race([
            this.ensureWorker(priority),
            new Promise<never>((_res, rej) => {
              if (signal.aborted) {
                rej(createAbortError())
                return
              }
              onSpawnAbort = () => rej(createAbortError())
              signal.addEventListener('abort', onSpawnAbort, { once: true })
            })
          ])
        } finally {
          if (onSpawnAbort) {
            signal.removeEventListener('abort', onSpawnAbort)
          }
        }
      } else {
        instance = await this.ensureWorker(priority)
      }
      this.activeSpawnWaiters = Math.max(0, this.activeSpawnWaiters - 1)
    } catch (err) {
      this.activeSpawnWaiters = Math.max(0, this.activeSpawnWaiters - 1)
      this.acquiringCallers = Math.max(0, this.acquiringCallers - 1)
      throw err
    }
    this.clearIdleTimer()
    if (this.disposed) {
      this.acquiringCallers = Math.max(0, this.acquiringCallers - 1)
      throw new Error('OnnxMediaWorkerClient has been shut down')
    }
    if (signal?.aborted) {
      this.acquiringCallers = Math.max(0, this.acquiringCallers - 1)
      throw createAbortError()
    }
    if (this.current !== instance) {
      this.acquiringCallers = Math.max(0, this.acquiringCallers - 1)
      return this.sendRequest<T>(priority, buildReq, signal, transferList)
    }
    this.acquiringCallers = Math.max(0, this.acquiringCallers - 1)

    const id = this.nextRequestId++
    return new Promise<T>((resolvePromise, rejectPromise) => {
      const onAbort = (): void => {
        const entry = instance.pending.get(id)
        if (!entry) return
        instance.pending.delete(id)
        signal?.removeEventListener('abort', onAbort)
        entry.reject(createAbortError())
        if (this.current === instance) {
          this.scheduleIdleRelease()
        }
      }

      instance.pending.set(id, {
        resolve: resolvePromise as (
          v: Float32Array | null | VideoFrameIdentityDetectResult
        ) => void,
        reject: rejectPromise,
        signal,
        onAbort: signal ? onAbort : undefined
      })
      const curPending = this.getPendingCount()
      if (curPending > this.peakPendingRequests) {
        this.peakPendingRequests = curPending
      }
      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true })
      }
      try {
        instance.worker.postMessage(buildReq(id), transferList)
      } catch (err) {
        instance.pending.delete(id)
        if (signal) {
          signal.removeEventListener('abort', onAbort)
        }
        rejectPromise(err instanceof Error ? err : new Error(String(err)))
        if (this.current === instance) {
          this.scheduleIdleRelease()
        }
      }
    })
  }

  public async embedClipImage(
    modelDir: string,
    imageBytes: Buffer,
    dimensions = 512,
    signal?: AbortSignal
  ): Promise<Float32Array | null> {
    const copy = new Uint8Array(imageBytes.byteLength)
    copy.set(imageBytes)
    const raw = await this.sendRequest<Float32Array | null>(
      'background',
      (id) => ({
        id,
        type: 'embed_clip_image',
        modelDir,
        imageBytes: copy,
        dimensions
      }),
      signal,
      [copy.buffer]
    )
    if (signal?.aborted) {
      throw createAbortError()
    }
    return raw ? new Float32Array(raw) : null
  }

  public async embedClipText(
    modelDir: string,
    queryText: string,
    signal?: AbortSignal
  ): Promise<Float32Array | null> {
    const raw = await this.sendRequest<Float32Array | null>(
      'interactive',
      (id) => ({
        id,
        type: 'embed_clip_text',
        modelDir,
        queryText
      }),
      signal
    )
    if (signal?.aborted) {
      throw createAbortError()
    }
    return raw ? new Float32Array(raw) : null
  }

  public async detectVideoFrameIdentities(params: {
    readonly imageBytes: Buffer
    readonly timestampMs: number
    readonly executionProviderPreference: 'auto' | 'dml' | 'cpu'
    readonly yunetPath: string | null
    readonly sfacePath: string | null
    readonly rtdetrPath: string | null
    readonly dinov2Path: string | null
    readonly runHuman: boolean
    readonly runPet: boolean
    readonly signal?: AbortSignal
  }): Promise<VideoFrameIdentityDetectResult> {
    const copy = new Uint8Array(params.imageBytes.byteLength)
    copy.set(params.imageBytes)
    const res = await this.sendRequest<VideoFrameIdentityDetectResult>(
      'background',
      (id) => ({
        id,
        type: 'detect_video_frame_identities',
        imageBytes: copy,
        timestampMs: params.timestampMs,
        executionProviderPreference: params.executionProviderPreference,
        yunetPath: params.yunetPath,
        sfacePath: params.sfacePath,
        rtdetrPath: params.rtdetrPath,
        dinov2Path: params.dinov2Path,
        runHuman: params.runHuman,
        runPet: params.runPet
      }),
      params.signal,
      [copy.buffer]
    )
    // Re-wrap embeddings as owned Float32Array instances across worker boundary.
    return {
      ...res,
      detections: res.detections.map((d) => ({
        ...d,
        embedding: d.embedding ? new Float32Array(d.embedding) : null
      }))
    }
  }

  private releaseCurrentWorker(): Promise<void> {
    this.clearIdleTimer()
    if (this.releaseInFlightPromise) {
      return this.releaseInFlightPromise
    }
    const instance = this.current
    if (!instance) return Promise.resolve()
    this.current = null
    this.terminatingWorkers.add(instance.worker)
    let releasePromise: Promise<void> | null = null
    releasePromise = (async () => {
      let timeoutHandle: ReturnType<typeof setTimeout> | null = null
      let exitTimer: ReturnType<typeof setTimeout> | null = null
      try {
        const exitPromise = new Promise<void>((resolveExit) => {
          const onExit = (): void => {
            if (exitTimer) {
              clearTimeout(exitTimer)
              exitTimer = null
            }
            instance.worker.off('exit', onExit)
            resolveExit()
          }
          instance.worker.once('exit', onExit)
          exitTimer = setTimeout(() => {
            exitTimer = null
            instance.worker.off('exit', onExit)
            void instance.worker.terminate().then(
              () => resolveExit(),
              () => resolveExit()
            )
          }, 5_000)
          exitTimer.unref?.()
        })
        await Promise.race([
          new Promise<void>((resolveRelease) => {
            const id = this.nextRequestId++
            instance.releaseId = id
            instance.releaseResolve = resolveRelease
            try {
              instance.worker.postMessage({
                id,
                type: 'release',
                closePort: true
              } satisfies OnnxMediaWorkerRequest)
            } catch {
              instance.releaseId = null
              instance.releaseResolve = null
              resolveRelease()
            }
          }),
          new Promise<void>((resolveTimeout) => {
            timeoutHandle = setTimeout(resolveTimeout, this.releaseTimeoutMs)
            timeoutHandle.unref?.()
          })
        ])
        await exitPromise
      } catch {
        // ignore release failure prior to exit
      } finally {
        if (timeoutHandle) {
          clearTimeout(timeoutHandle)
          timeoutHandle = null
        }
        if (exitTimer) {
          clearTimeout(exitTimer)
          exitTimer = null
        }
        this.terminatingWorkers.delete(instance.worker)
        this.rejectPendingFor(instance, createAbortError('ONNX media worker released'))
        if (releasePromise !== null && this.releaseInFlightPromise === releasePromise) {
          this.releaseInFlightPromise = null
        }
      }
    })()
    this.releaseInFlightPromise = releasePromise
    return releasePromise
  }

  /**
   * Releases the worker ONLY when completely idle (zero pending calls, zero
   * queued callers, and no active spawn or release). Safe to call from
   * `tryReleaseExternalIdleWorker` without aborting active video/doc inference.
   */
  public async releaseIdleWorker(): Promise<boolean> {
    if (
      this.disposed ||
      !this.current ||
      this.current.pending.size > 0 ||
      this.queuedWhileReleasing > 0 ||
      this.acquiringCallers > 0 ||
      this.activeSpawnPromise !== null ||
      this.releaseInFlightPromise !== null
    ) {
      return false
    }
    await this.releaseCurrentWorker()
    return true
  }

  public async release(): Promise<void> {
    if (this.disposed) return
    await this.releaseCurrentWorker()
  }

  public async shutdown(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise
    this.disposed = true
    if (this.activeSpawnPromise) {
      await this.activeSpawnPromise.catch(() => undefined)
    }
    this.shutdownPromise = this.releaseCurrentWorker()
    await this.shutdownPromise
  }
}
