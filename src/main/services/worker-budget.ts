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

export interface HardwareResourceProfile {
  readonly tier: 'low' | 'standard' | 'high'
  readonly cpuCount: number
  readonly totalMemoryMB: number
  readonly maxLiveWorkers: number
  readonly maxConcurrentFfmpeg: number
  readonly workerIdleMs: number
  readonly reserveInteractiveAtTwo: boolean
}

function parsePositiveIntEnv(raw: string | undefined): number | null {
  if (!raw || !raw.trim()) return null
  const n = Number(raw.trim())
  return Number.isInteger(n) && n >= 1 && n <= 16 ? n : null
}

/**
 * Computes conservative hardware-adaptive worker & FFmpeg concurrency budgets.
 * Respects optional `PV_RESOURCE_PROFILE=low|standard|high` or explicit
 * `PV_MAX_LIVE_WORKERS` / `PV_MAX_FFMPEG_CONCURRENCY` overrides for diagnostics & tests.
 */
export function computeHardwareResourceProfile(input: {
  readonly cpuCount: number
  readonly totalMemoryMB: number
  readonly env?: NodeJS.ProcessEnv
}): HardwareResourceProfile {
  const cpuCount = Math.max(1, Math.floor(input.cpuCount || 1))
  const totalMemoryMB = Math.max(512, Math.floor(input.totalMemoryMB || 4096))
  const env = input.env
  const requestedTier = env?.PV_RESOURCE_PROFILE?.trim().toLowerCase()

  let tier: HardwareResourceProfile['tier']
  if (requestedTier === 'low' || requestedTier === 'standard' || requestedTier === 'high') {
    tier = requestedTier
  } else if (cpuCount <= 2 || totalMemoryMB <= 4096) {
    tier = 'low'
  } else if (cpuCount <= 5 || totalMemoryMB <= 8192) {
    tier = 'standard'
  } else {
    tier = 'high'
  }

  let maxLiveWorkers = tier === 'low' ? 2 : 3
  let maxConcurrentFfmpeg = tier === 'high' ? 2 : 1
  const workerIdleMs = tier === 'low' ? 15_000 : tier === 'standard' ? 30_000 : 45_000

  const envWorkers = parsePositiveIntEnv(env?.PV_MAX_LIVE_WORKERS)
  if (envWorkers !== null) maxLiveWorkers = envWorkers
  const envFfmpeg = parsePositiveIntEnv(env?.PV_MAX_FFMPEG_CONCURRENCY)
  if (envFfmpeg !== null) maxConcurrentFfmpeg = envFfmpeg

  return {
    tier,
    cpuCount,
    totalMemoryMB,
    maxLiveWorkers,
    maxConcurrentFfmpeg,
    workerIdleMs,
    reserveInteractiveAtTwo: tier === 'low' && maxLiveWorkers === 2
  }
}

export interface AppWorkerBudgetOptions {
  readonly maxLiveWorkers?: number
  readonly maxQueued?: number
  readonly maxInteractiveConsecutive?: number
  readonly reserveInteractiveAtTwo?: boolean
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

export interface WorkerBudgetError extends Error {
  code: string
}

function createAbortError(
  message = 'Worker budget acquisition aborted',
  code?: string
): WorkerBudgetError {
  const err = new Error(message) as WorkerBudgetError
  err.name = 'AbortError'
  if (code) {
    err.code = code
  }
  return err
}

function createOverloadError(message: string): WorkerBudgetError {
  const err = new Error(message) as WorkerBudgetError
  err.code = 'WORKER_BUDGET_OVERLOAD'
  return err
}

export class AppWorkerBudget {
  private readonly maxLiveWorkers: number
  private readonly maxQueued: number
  private readonly maxInteractiveConsecutive: number
  private readonly reserveInteractiveAtTwo: boolean
  private readonly reservations = new Set<symbol>()
  private readonly reservationExternalCounters = new Map<symbol, () => number>()
  private readonly liveWorkers = new Set<Worker>()
  private readonly liveWorkerLabels = new Map<Worker, string>()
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
      this.reserveInteractiveAtTwo = false
    } else {
      this.maxLiveWorkers = Math.max(1, maxLiveWorkersOrOptions.maxLiveWorkers ?? 3)
      this.maxQueued = Math.max(0, maxLiveWorkersOrOptions.maxQueued ?? 64)
      this.maxInteractiveConsecutive = Math.max(
        1,
        maxLiveWorkersOrOptions.maxInteractiveConsecutive ?? 4
      )
      this.reserveInteractiveAtTwo = Boolean(maxLiveWorkersOrOptions.reserveInteractiveAtTwo)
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

  public getLiveWorkerLabels(): readonly string[] {
    return Array.from(this.liveWorkerLabels.values())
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
    if (getExternalLiveWorkers) {
      this.reservationExternalCounters.set(id, getExternalLiveWorkers)
    }
    this.recordPeak(getExternalLiveWorkers)
    return { id }
  }

  public acquireSlot(options: AcquireSlotOptions = {}): Promise<WorkerBudgetReservation> {
    const priority: WorkerBudgetPriority = options.priority ?? 'interactive'
    const { signal, label, getExternalLiveWorkers } = options

    if (signal?.aborted) {
      return Promise.reject(createAbortError())
    }

    const antiStarvationBlocksInteractive =
      priority === 'interactive' &&
      this.backgroundWaiters.length > 0 &&
      this.consecutiveInteractive >= this.maxInteractiveConsecutive

    const canGrantInteractiveFast =
      priority === 'interactive' &&
      this.interactiveWaiters.length === 0 &&
      !antiStarvationBlocksInteractive &&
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
        createOverloadError(`Worker budget queue full (${this.maxQueued} pending requests)`)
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

      if (antiStarvationBlocksInteractive) {
        this.drainWaiters()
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
    const getExternalLiveWorkers = this.reservationExternalCounters.get(reservation.id)
    this.reservationExternalCounters.delete(reservation.id)
    this.reservations.delete(reservation.id)
    this.liveWorkers.add(worker)
    this.liveWorkerLabels.set(worker, reservation.label ?? 'unlabeled')
    this.recordPeak(getExternalLiveWorkers)
    worker.once('exit', () => {
      this.liveWorkers.delete(worker)
      this.liveWorkerLabels.delete(worker)
      this.drainWaiters()
    })
  }

  public releaseReservation(
    reservation: WorkerBudgetReservation,
    options?: { readonly aborted?: boolean }
  ): void {
    this.reservationExternalCounters.delete(reservation.id)
    const deleted = this.reservations.delete(reservation.id)
    if (deleted) {
      if (options?.aborted && reservation.priority === 'interactive') {
        this.consecutiveInteractive = Math.max(0, this.consecutiveInteractive - 1)
      }
      this.drainWaiters()
    }
  }

  /**
   * Rejects all currently queued interactive and background waiters with an
   * AbortError and removes their abort listeners. Does not release active
   * reservations or live workers owned by callers.
   */
  public drain(reason = 'Worker budget drained'): number {
    const err = createAbortError(reason, 'WORKER_BUDGET_CANCELLED')
    const waiters = [...this.interactiveWaiters.splice(0), ...this.backgroundWaiters.splice(0)]
    for (const waiter of waiters) {
      this.cleanupWaiterAbort(waiter)
      waiter.reject(err)
    }
    return waiters.length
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
    const reserveMin = this.reserveInteractiveAtTwo ? 2 : 3
    if (
      !antiStarvationOverride &&
      this.maxLiveWorkers >= reserveMin &&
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
    if (getExternalLiveWorkers) {
      this.reservationExternalCounters.set(id, getExternalLiveWorkers)
    }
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

  private pickEligibleWaiter(
    queue: SlotWaiter[],
    checkInteractiveReserve: boolean
  ): { readonly selected?: SlotWaiter; readonly rejected?: boolean } {
    for (let i = 0; i < queue.length; i++) {
      const candidate = queue[i]!
      const ext = this.readExternalLiveWorkers(candidate.getExternalLiveWorkers)
      if (!ext.ok) {
        queue.splice(i, 1)
        this.cleanupWaiterAbort(candidate)
        candidate.reject(ext.error)
        return { rejected: true }
      }
      const live = this.reservations.size + this.liveWorkers.size + ext.count
      if (live >= this.maxLiveWorkers) {
        continue
      }
      const reserveMin = this.reserveInteractiveAtTwo ? 2 : 3
      if (
        checkInteractiveReserve &&
        this.maxLiveWorkers >= reserveMin &&
        this.interactiveWaiters.length > 0 &&
        live >= this.maxLiveWorkers - 1
      ) {
        continue
      }
      queue.splice(i, 1)
      return { selected: candidate }
    }
    return {}
  }

  private drainWaiters(): void {
    while (this.interactiveWaiters.length > 0 || this.backgroundWaiters.length > 0) {
      if (this.reservations.size + this.liveWorkers.size >= this.maxLiveWorkers) {
        break
      }

      const hasInteractive = this.interactiveWaiters.length > 0
      const hasBackground = this.backgroundWaiters.length > 0
      const forceBackgroundForFairness =
        hasBackground &&
        hasInteractive &&
        this.consecutiveInteractive >= this.maxInteractiveConsecutive

      let selected: SlotWaiter | undefined
      if (forceBackgroundForFairness) {
        const bgPick = this.pickEligibleWaiter(this.backgroundWaiters, false)
        if (bgPick.rejected) continue
        selected = bgPick.selected
        if (!selected) {
          const intPick = this.pickEligibleWaiter(this.interactiveWaiters, false)
          if (intPick.rejected) continue
          selected = intPick.selected
        }
      } else if (hasInteractive) {
        const intPick = this.pickEligibleWaiter(this.interactiveWaiters, false)
        if (intPick.rejected) continue
        selected = intPick.selected
        if (!selected && hasBackground) {
          const bgPick = this.pickEligibleWaiter(this.backgroundWaiters, true)
          if (bgPick.rejected) continue
          selected = bgPick.selected
        }
      } else if (hasBackground) {
        const bgPick = this.pickEligibleWaiter(this.backgroundWaiters, true)
        if (bgPick.rejected) continue
        selected = bgPick.selected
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

export interface AcquireWorkerBudgetSlotOptions {
  readonly budget: AppWorkerBudget
  readonly priority: WorkerBudgetPriority
  readonly label: string
  readonly signal?: AbortSignal
  readonly getExternalLiveWorkers?: () => number
  readonly tryReleaseExternalIdleWorker?: () => Promise<boolean>
  readonly shouldCancel?: () => boolean
  readonly timeoutMs?: number
  readonly externalPollIntervalMs?: number
  readonly createCancelledError?: () => Error
  readonly createTimeoutError?: () => Error
}

/**
 * Acquires a priority-aware slot from `AppWorkerBudget.acquireSlot(...)` while:
 * - Trying fast idle reclamation (`tryReleaseExternalIdleWorker`) when full before blocking.
 * - Wiring `AbortSignal`, optional `shouldCancel` polling, and optional admission timeout.
 * - Polling briefly ONLY when external workers (not tracked by `AppWorkerBudget`'s own exit
 *   listeners) occupy capacity, keeping pure event-driven FIFO/priority fairness when budget
 *   capacity is held internally.
 */
export async function acquireWorkerBudgetSlot(
  options: AcquireWorkerBudgetSlotOptions
): Promise<WorkerBudgetReservation> {
  const {
    budget,
    priority,
    label,
    signal,
    getExternalLiveWorkers,
    tryReleaseExternalIdleWorker,
    shouldCancel,
    timeoutMs,
    externalPollIntervalMs = 25,
    createCancelledError = () => createAbortError(`Worker budget acquisition cancelled (${label})`),
    createTimeoutError = () =>
      new Error(`WORKER_BUDGET_EXHAUSTED: Timed out waiting for worker budget slot (${label})`)
  } = options

  const isAborted = (): boolean => Boolean(signal?.aborted || shouldCancel?.())
  const deadline = timeoutMs !== undefined ? Date.now() + Math.max(0, timeoutMs) : undefined
  const idleEvictRetryIntervalMs = 150
  let evictAttempts = 0

  for (;;) {
    if (isAborted()) {
      throw createCancelledError()
    }

    if (
      tryReleaseExternalIdleWorker &&
      evictAttempts < 2 &&
      budget.getLiveCount(getExternalLiveWorkers) >= budget.getMaxLiveWorkers()
    ) {
      const released = await tryReleaseExternalIdleWorker()
      if (isAborted()) {
        throw createCancelledError()
      }
      if (released) {
        evictAttempts += 1
      }
    }

    const isFullNow = budget.getLiveCount(getExternalLiveWorkers) >= budget.getMaxLiveWorkers()
    if (deadline !== undefined && Date.now() >= deadline && isFullNow) {
      throw createTimeoutError()
    }

    const remainingMs = deadline !== undefined ? Math.max(1, deadline - Date.now()) : undefined
    const blockedByExternal =
      Boolean(getExternalLiveWorkers) &&
      isFullNow &&
      budget.getWorkerCount() + budget.getReservedCount() < budget.getMaxLiveWorkers()
    const shouldRetryEvict =
      priority === 'interactive' &&
      Boolean(tryReleaseExternalIdleWorker) &&
      isFullNow &&
      evictAttempts < 2

    const pollIntervalMs = blockedByExternal
      ? externalPollIntervalMs
      : shouldRetryEvict
        ? idleEvictRetryIntervalMs
        : undefined
    const pollMs =
      pollIntervalMs !== undefined
        ? remainingMs !== undefined
          ? Math.min(remainingMs, pollIntervalMs)
          : pollIntervalMs
        : remainingMs

    const attemptAc = new AbortController()
    let timedOut = false
    let polledExternal = false
    let polledEvict = false
    let externalAbortListener: (() => void) | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    let cancelPollTimer: ReturnType<typeof setInterval> | undefined

    if (signal) {
      if (signal.aborted) {
        throw createCancelledError()
      }
      externalAbortListener = () => attemptAc.abort()
      signal.addEventListener('abort', externalAbortListener, { once: true })
    }

    if (pollMs !== undefined) {
      timer = setTimeout(() => {
        if (blockedByExternal && (remainingMs === undefined || pollMs < remainingMs)) {
          polledExternal = true
        } else if (shouldRetryEvict && (remainingMs === undefined || pollMs < remainingMs)) {
          polledEvict = true
        } else {
          timedOut = true
        }
        attemptAc.abort()
      }, pollMs)
      timer.unref?.()
    }

    if (shouldCancel) {
      cancelPollTimer = setInterval(() => {
        if (shouldCancel()) {
          attemptAc.abort()
        }
      }, 25)
      cancelPollTimer.unref?.()
    }

    try {
      const reservation = await budget.acquireSlot({
        priority,
        signal: attemptAc.signal,
        label,
        getExternalLiveWorkers
      })
      if (isAborted()) {
        budget.releaseReservation(reservation, { aborted: true })
        throw createCancelledError()
      }
      return reservation
    } catch (err) {
      if (isAborted()) {
        throw createCancelledError()
      }
      if (timedOut) {
        throw createTimeoutError()
      }
      if (polledExternal || polledEvict) {
        continue
      }
      throw err
    } finally {
      if (timer) clearTimeout(timer)
      if (cancelPollTimer) clearInterval(cancelPollTimer)
      if (signal && externalAbortListener) {
        signal.removeEventListener('abort', externalAbortListener)
      }
    }
  }
}
