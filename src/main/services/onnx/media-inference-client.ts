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
import type { OnnxMediaWorkerRequest, OnnxMediaWorkerResponse } from './media-inference-worker'

const DEFAULT_IDLE_RELEASE_MS = 60_000
const DEFAULT_RELEASE_TIMEOUT_MS = 5_000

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
  private readonly log?: (message: string) => void

  private current: WorkerInstance | null = null
  private resolvedScriptPath: string | null = null
  private nextRequestId = 1
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  private releaseInFlightPromise: Promise<void> | null = null
  private queuedWhileReleasing = 0
  private shutdownPromise: Promise<void> | null = null
  private disposed = false

  public constructor(options: OnnxMediaWorkerClientOptions = {}) {
    this.customWorkerScriptPath = options.workerScriptPath
    this.idleReleaseMs = options.idleReleaseMs ?? DEFAULT_IDLE_RELEASE_MS
    this.releaseTimeoutMs = options.releaseTimeoutMs ?? DEFAULT_RELEASE_TIMEOUT_MS
    this.log = options.log
  }

  public isWorkerActive(): boolean {
    return this.current !== null
  }

  public getPendingCount(): number {
    return (this.current ? this.current.pending.size : 0) + this.queuedWhileReleasing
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

  private ensureWorker(): WorkerInstance {
    if (this.disposed) {
      throw new Error('OnnxMediaWorkerClient has been shut down')
    }
    if (this.releaseInFlightPromise) {
      throw new Error('OnnxMediaWorkerClient release is still in progress')
    }
    if (this.current) {
      return this.current
    }
    if (!this.resolvedScriptPath) {
      this.resolvedScriptPath = resolveOnnxMediaWorkerScriptPath(this.customWorkerScriptPath)
    }
    const worker = new Worker(this.resolvedScriptPath)
    const instance: WorkerInstance = {
      worker,
      pending: new Map<number, PendingCall>(),
      releaseId: null,
      releaseResolve: null
    }
    worker.on('message', (msg: OnnxMediaWorkerResponse) => {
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
    worker.on('error', (err) => {
      this.log?.(`[OnnxMediaWorkerClient] Worker error: ${err.message}`)
      if (this.current === instance) {
        this.current = null
        this.clearIdleTimer()
      }
      this.rejectPendingFor(instance, err instanceof Error ? err : new Error(String(err)))
    })
    worker.on('exit', (code) => {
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
    return instance
  }

  private sendRequest<T extends Float32Array | null | VideoFrameIdentityDetectResult>(
    buildReq: (id: number) => OnnxMediaWorkerRequest,
    signal?: AbortSignal,
    transferList?: readonly TransferListItem[]
  ): Promise<T> {
    if (this.disposed) {
      return Promise.reject(new Error('OnnxMediaWorkerClient has been shut down'))
    }
    if (signal?.aborted) {
      return Promise.reject(createAbortError())
    }
    if (this.releaseInFlightPromise) {
      const waitP = this.releaseInFlightPromise
      this.queuedWhileReleasing += 1
      return new Promise<T>((resolvePromise, rejectPromise) => {
        const onAbortWhileWaiting = (): void => {
          this.queuedWhileReleasing = Math.max(0, this.queuedWhileReleasing - 1)
          signal?.removeEventListener('abort', onAbortWhileWaiting)
          rejectPromise(createAbortError())
        }
        signal?.addEventListener('abort', onAbortWhileWaiting, { once: true })
        void waitP.then(() => {
          if (signal?.aborted) {
            // Already handled by onAbortWhileWaiting
            return
          }
          signal?.removeEventListener('abort', onAbortWhileWaiting)
          this.queuedWhileReleasing = Math.max(0, this.queuedWhileReleasing - 1)
          this.sendRequest<T>(buildReq, signal, transferList).then(resolvePromise, rejectPromise)
        })
      })
    }

    this.clearIdleTimer()
    let instance: WorkerInstance
    try {
      instance = this.ensureWorker()
    } catch (err) {
      return Promise.reject(err instanceof Error ? err : new Error(String(err)))
    }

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
    let releasePromise: Promise<void> | null = null
    releasePromise = (async () => {
      let timeoutHandle: ReturnType<typeof setTimeout> | null = null
      try {
        await Promise.race([
          new Promise<void>((resolveRelease) => {
            const id = this.nextRequestId++
            instance.releaseId = id
            instance.releaseResolve = resolveRelease
            try {
              instance.worker.postMessage({ id, type: 'release' } satisfies OnnxMediaWorkerRequest)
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
      } catch {
        // ignore release failure prior to terminate
      } finally {
        if (timeoutHandle) {
          clearTimeout(timeoutHandle)
          timeoutHandle = null
        }
        await instance.worker.terminate().catch(() => undefined)
        this.rejectPendingFor(instance, createAbortError('ONNX media worker released'))
        if (releasePromise !== null && this.releaseInFlightPromise === releasePromise) {
          this.releaseInFlightPromise = null
        }
      }
    })()
    this.releaseInFlightPromise = releasePromise
    return releasePromise
  }

  public async release(): Promise<void> {
    if (this.disposed) return
    await this.releaseCurrentWorker()
  }

  public async shutdown(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise
    this.disposed = true
    this.shutdownPromise = this.releaseCurrentWorker()
    await this.shutdownPromise
  }
}
