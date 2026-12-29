/**
 * Shared atomic application-wide worker budget across thumbnail, semantic-search,
 * document-extraction, and document-snapshot coordinators.
 *
 * Guarantees:
 * - Atomic synchronous reservation (`tryReserve`) before any `await` continuation.
 * - Priority-aware async slot acquisition (`acquireSlot`) with bounded waiter
 *   queue, interactive reservation (when `maxLiveWorkers >= 3`, background jobs
 *   yield at least 1 slot when an interactive waiter is pending), and
 *   anti-starvation fairness (`maxInteractiveConsecutive`).
 * - Single-set tracking of live Worker instances (active + terminating) so
 *   transitioning a worker to terminating never double-counts it.
 * - Capacity is released only on spawn failure (`releaseReservation` /
 *   `releaseSlot`) or confirmed Worker `'exit'`.
 */

import type { Worker } from 'node:worker_threads'

export type WorkerBudgetPriority = 'interactive' | 'background'

export interface WorkerBudgetReservation {
  readonly id: symbol
  readonly priority?: WorkerBudgetPriority
  readonly label?: string
}

export interface AppWorkerBudgetOptions {
  readonly maxLiveWorkers?: number
  readonly maxQueued?: number
  readonly maxInteractiveConsecutive?: number
}

export interface AcquireSlotOptions {
  readonly priority?: WorkerBudgetPriority
  readonly signal?: AbortSignal
  readonly label?: string
  readonly getExternalLiveWorkers?: () => number
}

export interface WorkerBudgetMetrics {
  readonly liveWorkers: number
  readonly reserved: number
  readonly waitingInteractive: number
  readonly waitingBackground: number
  readonly peakLiveWorkers: number
  readonly rejectedCount: number
  readonly totalGrantedInteractive: number
  readonly totalGrantedBackground: number
}

interface SlotWaiter {
  readonly priority: WorkerBudgetPriority
  readonly label?: string
  readonly signal?: AbortSignal
  readonly getExternalLiveWorkers?: () => number
  readonly resolve: (reservation: WorkerBudgetReservation) => void
  readonly reject: (err: unknown) => void
  onAbort?: () => void
}

function createAbortError(message = 'Worker budget acquisition aborted'): Error {
  const err = new Error(message)
  err.name = 'AbortError'
  return err
}

export class AppWorkerBudget {
  private readonly maxLiveWorkers: number
  private readonly maxQueued: number
  private readonly maxInteractiveConsecutive: number
  private readonly reservations = new Set<symbol>()
  private readonly liveWorkers = new Set<Worker>()
  private readonly interactiveWaiters: SlotWaiter[] = []
  private readonly backgroundWaiters: SlotWaiter[] = []

  private consecutiveInteractive = 0
  private peakLiveWorkers = 0
  private rejectedCount = 0
  private totalGrantedInteractive = 0
  private totalGrantedBackground = 0

  public constructor(maxLiveWorkersOrOptions: number | AppWorkerBudgetOptions = 3) {
    if (typeof maxLiveWorkersOrOptions === 'number') {
      this.maxLiveWorkers = Math.max(1, maxLiveWorkersOrOptions)
      this.maxQueued = 64
      this.maxInteractiveConsecutive = 4
    } else {
      this.maxLiveWorkers = Math.max(1, maxLiveWorkersOrOptions.maxLiveWorkers ?? 3)
      this.maxQueued = Math.max(0, maxLiveWorkersOrOptions.maxQueued ?? 64)
      this.maxInteractiveConsecutive = Math.max(
        1,
        maxLiveWorkersOrOptions.maxInteractiveConsecutive ?? 4
      )
    }
  }

  public getMaxLiveWorkers(): number {
    return this.maxLiveWorkers
  }

  private readExternalLiveWorkers(
    getExternalLiveWorkers?: () => number
  ): { ok: true; count: number } | { ok: false; error: unknown } {
    if (!getExternalLiveWorkers) return { ok: true, count: 0 }
    try {
      const count = getExternalLiveWorkers()
      return { ok: true, count: Number.isFinite(count) && count > 0 ? count : 0 }
    } catch (error) {
      return { ok: false, error }
    }
  }

  public getLiveCount(getExternalLiveWorkers?: () => number): number {
    const ext = this.readExternalLiveWorkers(getExternalLiveWorkers)
    return this.reservations.size + this.liveWorkers.size + (ext.ok ? ext.count : 0)
  }

  public getReservedCount(): number {
    return this.reservations.size
  }

  public getWorkerCount(): number {
    return this.liveWorkers.size
  }

  public getMetrics(getExternalLiveWorkers?: () => number): WorkerBudgetMetrics {
    const ext = this.readExternalLiveWorkers(getExternalLiveWorkers)
    return {
      liveWorkers: this.liveWorkers.size + (ext.ok ? ext.count : 0),
      reserved: this.reservations.size,
      waitingInteractive: this.interactiveWaiters.length,
      waitingBackground: this.backgroundWaiters.length,
      peakLiveWorkers: this.peakLiveWorkers,
      rejectedCount: this.rejectedCount,
      totalGrantedInteractive: this.totalGrantedInteractive,
      totalGrantedBackground: this.totalGrantedBackground
    }
  }

  public tryReserve(getExternalLiveWorkers?: () => number): WorkerBudgetReservation | null {
    const live = this.getLiveCount(getExternalLiveWorkers)
    if (live >= this.maxLiveWorkers) {
      return null
    }
    const id = Symbol('worker-budget-slot')
    this.reservations.add(id)
    this.recordPeak(getExternalLiveWorkers)
    return { id }
  }

  public acquireSlot(options: AcquireSlotOptions = {}): Promise<WorkerBudgetReservation> {
    const priority: WorkerBudgetPriority = options.priority ?? 'interactive'
    const { signal, label, getExternalLiveWorkers } = options

    if (signal?.aborted) {
      return Promise.reject(createAbortError())
    }

    const canGrantInteractiveFast =
      priority === 'interactive' &&
      this.interactiveWaiters.length === 0 &&
      (this.backgroundWaiters.length === 0 ||
        this.consecutiveInteractive < this.maxInteractiveConsecutive) &&
      this.getLiveCount(getExternalLiveWorkers) < this.maxLiveWorkers

    const canGrantBackgroundFast =
      priority === 'background' &&
      this.backgroundWaiters.length === 0 &&
      this.canGrantBackground(getExternalLiveWorkers, false)

    if (canGrantInteractiveFast || canGrantBackgroundFast) {
      return Promise.resolve(this.grantSlot(priority, label, getExternalLiveWorkers))
    }

    const totalWaiting = this.interactiveWaiters.length + this.backgroundWaiters.length
    if (totalWaiting >= this.maxQueued) {
      this.rejectedCount++
      return Promise.reject(
        new Error(`Worker budget queue full (${this.maxQueued} pending requests)`)
      )
    }

    return new Promise<WorkerBudgetReservation>((resolve, reject) => {
      const waiter: SlotWaiter = {
        priority,
        label,
        signal,
        getExternalLiveWorkers,
        resolve,
        reject
      }

      if (signal) {
        const onAbort = (): void => {
          this.removeWaiter(waiter)
          reject(createAbortError())
          this.drainWaiters()
        }
        waiter.onAbort = onAbort
        signal.addEventListener('abort', onAbort, { once: true })
      }

      if (priority === 'interactive') {
        this.interactiveWaiters.push(waiter)
      } else {
        this.backgroundWaiters.push(waiter)
      }
    })
  }

  public releaseSlot(reservation: WorkerBudgetReservation): void {
    this.releaseReservation(reservation)
  }

  public promote(reservation: WorkerBudgetReservation, worker: Worker): void {
    if (!this.reservations.has(reservation.id)) {
      return
    }
    this.reservations.delete(reservation.id)
    this.liveWorkers.add(worker)
    this.recordPeak()
    worker.once('exit', () => {
      this.liveWorkers.delete(worker)
      this.drainWaiters()
    })
  }

  public releaseReservation(reservation: WorkerBudgetReservation): void {
    const deleted = this.reservations.delete(reservation.id)
    if (deleted) {
      this.drainWaiters()
    }
  }

  private recordPeak(getExternalLiveWorkers?: () => number): void {
    const current = this.getLiveCount(getExternalLiveWorkers)
    if (current > this.peakLiveWorkers) {
      this.peakLiveWorkers = current
    }
  }

  private canGrantBackground(
    getExternalLiveWorkers: (() => number) | undefined,
    antiStarvationOverride: boolean
  ): boolean {
    const live = this.getLiveCount(getExternalLiveWorkers)
    if (live >= this.maxLiveWorkers) {
      return false
    }
    if (
      !antiStarvationOverride &&
      this.maxLiveWorkers >= 3 &&
      this.interactiveWaiters.length > 0 &&
      live >= this.maxLiveWorkers - 1
    ) {
      return false
    }
    return true
  }

  private grantSlot(
    priority: WorkerBudgetPriority,
    label?: string,
    getExternalLiveWorkers?: () => number
  ): WorkerBudgetReservation {
    const id = Symbol('worker-budget-slot')
    this.reservations.add(id)
    if (priority === 'interactive') {
      this.totalGrantedInteractive++
      this.consecutiveInteractive++
    } else {
      this.totalGrantedBackground++
      this.consecutiveInteractive = 0
    }
    this.recordPeak(getExternalLiveWorkers)
    return { id, priority, label }
  }

  private removeWaiter(waiter: SlotWaiter): void {
    if (waiter.signal && waiter.onAbort) {
      waiter.signal.removeEventListener('abort', waiter.onAbort)
      waiter.onAbort = undefined
    }
    const queue =
      waiter.priority === 'interactive' ? this.interactiveWaiters : this.backgroundWaiters
    const idx = queue.indexOf(waiter)
    if (idx !== -1) {
      queue.splice(idx, 1)
    }
  }

  private drainWaiters(): void {
    while (this.interactiveWaiters.length > 0 || this.backgroundWaiters.length > 0) {
      const hasInteractive = this.interactiveWaiters.length > 0
      const hasBackground = this.backgroundWaiters.length > 0
      const forceBackgroundForFairness =
        hasBackground &&
        hasInteractive &&
        this.consecutiveInteractive >= this.maxInteractiveConsecutive

      let selected: SlotWaiter | undefined
      if (forceBackgroundForFairness) {
        const candidate = this.backgroundWaiters[0]!
        const ext = this.readExternalLiveWorkers(candidate.getExternalLiveWorkers)
        if (!ext.ok) {
          this.backgroundWaiters.shift()
          this.cleanupWaiterAbort(candidate)
          candidate.reject(ext.error)
          continue
        }
        const live = this.reservations.size + this.liveWorkers.size + ext.count
        if (live < this.maxLiveWorkers) {
          selected = this.backgroundWaiters.shift()
        }
      } else if (hasInteractive) {
        const candidate = this.interactiveWaiters[0]!
        const ext = this.readExternalLiveWorkers(candidate.getExternalLiveWorkers)
        if (!ext.ok) {
          this.interactiveWaiters.shift()
          this.cleanupWaiterAbort(candidate)
          candidate.reject(ext.error)
          continue
        }
        const live = this.reservations.size + this.liveWorkers.size + ext.count
        if (live < this.maxLiveWorkers) {
          selected = this.interactiveWaiters.shift()
        }
      } else if (hasBackground) {
        const candidate = this.backgroundWaiters[0]!
        const ext = this.readExternalLiveWorkers(candidate.getExternalLiveWorkers)
        if (!ext.ok) {
          this.backgroundWaiters.shift()
          this.cleanupWaiterAbort(candidate)
          candidate.reject(ext.error)
          continue
        }
        const live = this.reservations.size + this.liveWorkers.size + ext.count
        const reservedForInteractive =
          this.maxLiveWorkers >= 3 &&
          this.interactiveWaiters.length > 0 &&
          live >= this.maxLiveWorkers - 1
        if (live < this.maxLiveWorkers && !reservedForInteractive) {
          selected = this.backgroundWaiters.shift()
        }
      }

      if (!selected) {
        break
      }

      this.cleanupWaiterAbort(selected)
      if (selected.signal?.aborted) {
        selected.reject(createAbortError())
        continue
      }

      const reservation = this.grantSlot(
        selected.priority,
        selected.label,
        selected.getExternalLiveWorkers
      )
      selected.resolve(reservation)
    }
  }

  private cleanupWaiterAbort(waiter: SlotWaiter): void {
    if (waiter.signal && waiter.onAbort) {
      waiter.signal.removeEventListener('abort', waiter.onAbort)
      waiter.onAbort = undefined
    }
  }
}
