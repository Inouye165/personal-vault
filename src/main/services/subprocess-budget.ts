/**
 * Personal Vault — Subprocess & Auxiliary Worker Resource Limiters (Batch 5B)
 *
 * Provides separately enforced, deadlock-free resource limits for:
 *  1. FFmpeg / FFprobe subprocesses (`globalFfmpegLimiter`)
 *  2. Document catalog snapshot query workers (`globalSnapshotQueryLimiter`)
 *  3. Backup / restore SQLite snapshot, validate & rebind workers (`globalBackupWorkerLimiter`)
 *
 * Kept intentionally separate from `AppWorkerBudget` so:
 *  - Document/OCR coordinators holding `AppWorkerBudget` slots never deadlock waiting on
 *    nested repository snapshot workers.
 *  - Safety-critical backups, restores, and update/shutdown drains never block behind
 *    background AI indexing workers.
 * All three limiters publish live, peak, waiting, and total telemetry into
 * `PHOTOS_GET_DIAGNOSTICS`.
 */

import type { ChildProcess } from 'node:child_process'

export type ResourcePriority = 'interactive' | 'background'

export interface LimiterMetrics {
  readonly active: number
  readonly peak: number
  readonly totalAcquired: number
  readonly waitingInteractive: number
  readonly waitingBackground: number
  readonly maxConcurrent: number
  readonly maxQueued: number
}

interface LimiterWaiter {
  readonly priority: ResourcePriority
  readonly signal?: AbortSignal
  readonly resolve: (release: () => void) => void
  readonly reject: (err: Error) => void
  onAbort?: () => void
}

function createAbortError(message: string): Error {
  const err = new Error(message)
  err.name = 'AbortError'
  return err
}

export class AuxiliaryWorkerLimiter {
  private readonly label: string
  private maxConcurrent: number
  private readonly maxQueued: number
  private readonly maxInteractiveConsecutive: number

  private activeCount = 0
  private peakCount = 0
  private totalAcquired = 0
  private consecutiveInteractive = 0
  private readonly interactiveWaiters: LimiterWaiter[] = []
  private readonly backgroundWaiters: LimiterWaiter[] = []

  public constructor(options: {
    readonly label: string
    readonly maxConcurrent: number
    readonly maxQueued?: number
    readonly maxInteractiveConsecutive?: number
  }) {
    this.label = options.label
    this.maxConcurrent = Math.max(1, Math.floor(options.maxConcurrent))
    this.maxQueued = Math.max(1, Math.floor(options.maxQueued ?? 32))
    this.maxInteractiveConsecutive = Math.max(1, Math.floor(options.maxInteractiveConsecutive ?? 4))
  }

  public setMaxConcurrent(next: number): void {
    this.maxConcurrent = Math.max(1, Math.floor(next))
    this.drain()
  }

  public getLiveCount(): number {
    return this.activeCount
  }

  public getMetrics(): LimiterMetrics {
    return {
      active: this.activeCount,
      peak: this.peakCount,
      totalAcquired: this.totalAcquired,
      waitingInteractive: this.interactiveWaiters.length,
      waitingBackground: this.backgroundWaiters.length,
      maxConcurrent: this.maxConcurrent,
      maxQueued: this.maxQueued
    }
  }

  public acquire(
    priority: ResourcePriority = 'background',
    signal?: AbortSignal
  ): Promise<() => void> {
    if (signal?.aborted) {
      return Promise.reject(createAbortError(`${this.label} acquisition aborted`))
    }
    const antiStarve =
      priority === 'interactive' &&
      this.backgroundWaiters.length > 0 &&
      this.consecutiveInteractive >= this.maxInteractiveConsecutive
    if (!antiStarve && this.activeCount < this.maxConcurrent) {
      return Promise.resolve(this.grant(priority))
    }
    if (this.interactiveWaiters.length + this.backgroundWaiters.length >= this.maxQueued) {
      const err = new Error(`${this.label} queue full (${this.maxQueued})`) as Error & {
        code?: string
      }
      err.code = 'RESOURCE_LIMITER_OVERLOAD'
      return Promise.reject(err)
    }

    return new Promise<() => void>((resolve, reject) => {
      const waiter: LimiterWaiter = {
        priority,
        signal,
        resolve,
        reject
      }
      if (signal) {
        const onAbort = (): void => {
          this.removeWaiter(waiter)
          reject(createAbortError(`${this.label} acquisition aborted`))
          this.drain()
        }
        waiter.onAbort = onAbort
        signal.addEventListener('abort', onAbort, { once: true })
      }
      if (priority === 'interactive') {
        this.interactiveWaiters.push(waiter)
        if (antiStarve) this.drain()
      } else {
        this.backgroundWaiters.push(waiter)
      }
    })
  }

  public drainAll(reason = `${this.label} drained`): number {
    const err = createAbortError(reason)
    const waiters = [...this.interactiveWaiters.splice(0), ...this.backgroundWaiters.splice(0)]
    for (const w of waiters) {
      if (w.signal && w.onAbort) {
        w.signal.removeEventListener('abort', w.onAbort)
        w.onAbort = undefined
      }
      w.reject(err)
    }
    return waiters.length
  }

  private grant(priority: ResourcePriority): () => void {
    this.activeCount += 1
    this.totalAcquired += 1
    if (this.activeCount > this.peakCount) {
      this.peakCount = this.activeCount
    }
    if (priority === 'interactive') {
      this.consecutiveInteractive += 1
    } else {
      this.consecutiveInteractive = 0
    }
    let released = false
    return () => {
      if (released) return
      released = true
      this.activeCount = Math.max(0, this.activeCount - 1)
      this.drain()
    }
  }

  private removeWaiter(waiter: LimiterWaiter): void {
    if (waiter.signal && waiter.onAbort) {
      waiter.signal.removeEventListener('abort', waiter.onAbort)
      waiter.onAbort = undefined
    }
    const q = waiter.priority === 'interactive' ? this.interactiveWaiters : this.backgroundWaiters
    const idx = q.indexOf(waiter)
    if (idx !== -1) q.splice(idx, 1)
  }

  private drain(): void {
    while (
      this.activeCount < this.maxConcurrent &&
      (this.interactiveWaiters.length > 0 || this.backgroundWaiters.length > 0)
    ) {
      const preferBg =
        this.backgroundWaiters.length > 0 &&
        this.interactiveWaiters.length > 0 &&
        this.consecutiveInteractive >= this.maxInteractiveConsecutive
      const q = preferBg
        ? this.backgroundWaiters
        : this.interactiveWaiters.length > 0
          ? this.interactiveWaiters
          : this.backgroundWaiters
      const waiter = q.shift()
      if (!waiter) break
      if (waiter.signal && waiter.onAbort) {
        waiter.signal.removeEventListener('abort', waiter.onAbort)
        waiter.onAbort = undefined
      }
      if (waiter.signal?.aborted) {
        waiter.reject(createAbortError(`${this.label} acquisition aborted`))
        continue
      }
      waiter.resolve(this.grant(waiter.priority))
    }
  }
}

export class SubprocessResourceLimiter extends AuxiliaryWorkerLimiter {
  private readonly liveChildren = new Set<ChildProcess>()
  private totalSpawned = 0

  public constructor(maxConcurrent = 2, maxQueued = 64) {
    super({
      label: 'FFmpegSubprocess',
      maxConcurrent,
      maxQueued,
      maxInteractiveConsecutive: 4
    })
  }

  public trackChild(child: ChildProcess): () => void {
    this.liveChildren.add(child)
    this.totalSpawned += 1
    let untracked = false
    const untrack = (): void => {
      if (untracked) return
      untracked = true
      this.liveChildren.delete(child)
    }
    child.once('close', untrack)
    child.once('exit', untrack)
    child.once('error', untrack)
    return untrack
  }

  public getLiveChildCount(): number {
    return this.liveChildren.size
  }

  public getSubprocessMetrics() {
    const m = this.getMetrics()
    return {
      activeFfmpeg: this.liveChildren.size > m.active ? this.liveChildren.size : m.active,
      liveFfmpegChildren: this.liveChildren.size,
      peakFfmpeg: m.peak,
      totalFfmpegSpawns: this.totalSpawned,
      waitingFfmpeg: m.waitingInteractive + m.waitingBackground,
      waitingInteractive: m.waitingInteractive,
      waitingBackground: m.waitingBackground,
      maxConcurrentFfmpeg: m.maxConcurrent
    }
  }

  public shutdown(): number {
    this.drainAll('Application shutting down')
    let killed = 0
    for (const child of Array.from(this.liveChildren)) {
      try {
        if (child.exitCode === null && !child.killed) {
          child.kill('SIGKILL')
          killed += 1
        }
      } catch {
        // ignore already-exited child
      }
    }
    this.liveChildren.clear()
    return killed
  }
}

export const globalFfmpegLimiter = new SubprocessResourceLimiter(2, 64)
export const globalSnapshotQueryLimiter = new AuxiliaryWorkerLimiter({
  label: 'SnapshotQueryWorker',
  maxConcurrent: 1,
  maxQueued: 32
})
export const globalBackupWorkerLimiter = new AuxiliaryWorkerLimiter({
  label: 'BackupRestoreWorker',
  maxConcurrent: 2,
  maxQueued: 16
})
