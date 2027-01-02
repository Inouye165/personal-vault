/**
 * Personal Vault — Automatic Backup Scheduler (Coalesced, Loop-Safe, Opt-In)
 *
 * Guarantees:
 * - Strictly opt-in per destination (`enabledDestinationIds` defaults to empty).
 * - Short quiet-period debounce (default 30s) batches rapid edits and multi-file imports.
 * - Bounded maximum delay (default 5m) ensures continuous imports still get protected.
 * - At most one pending backup coalesced while an active backup is running.
 * - Fingerprint check skips unchanged libraries so backup completion metadata NEVER
 *   triggers a self-perpetuating backup loop.
 * - Startup check detects durable pending changes (`changes_to_back_up`) left across restarts.
 * - Bounded retry backoff on transient disconnects (`30s → 2m → 5m → 15m`), reset on success.
 * - Encrypted destinations without a cached/available recovery secret report `waiting_for_key`
 *   cleanly instead of failing loudly in the background.
 */

import type { BackupDestinationStatus } from './coordinator'

export type AutoBackupState =
  | 'disabled'
  | 'idle_protected'
  | 'idle_unprotected'
  | 'scheduled'
  | 'running'
  | 'pending_after_active'
  | 'waiting_for_key'
  | 'retry_backoff'
  | 'disconnected'

export interface AutoBackupScheduleStatus {
  readonly destinationId: string
  readonly state: AutoBackupState
  readonly enabled: boolean
  readonly nextRunAtMs: number | null
  readonly retryAttempt: number
  readonly reason: string | null
}

export interface AutoBackupSchedulerOptions {
  readonly quietPeriodMs?: number
  readonly maxDelayMs?: number
  readonly retryDelaysMs?: readonly number[]
  readonly nowMs?: () => number
  readonly isDestinationEnabled: (destinationId: string) => boolean
  readonly listDestinationStatuses: () => Promise<readonly BackupDestinationStatus[]>
  readonly hasUnprotectedChanges: (destinationId: string) => boolean
  readonly canStartBackup: (destinationId: string) => {
    readonly ok: boolean
    readonly reason?: 'waiting_for_key' | 'disconnected' | 'busy' | 'disabled'
  }
  readonly startBackup: (destinationId: string) => Promise<{
    readonly status: string
    readonly errorCode?: string | null
  } | null>
  readonly isBackupActive: (destinationId: string) => boolean
  readonly log?: (message: string) => void
}

const DEFAULT_QUIET_PERIOD_MS = 30_000
const DEFAULT_MAX_DELAY_MS = 5 * 60_000
const DEFAULT_RETRY_DELAYS_MS = [30_000, 120_000, 300_000, 900_000] as const

interface DestinationScheduleEntry {
  timer: ReturnType<typeof setTimeout> | null
  firstDirtyAtMs: number | null
  nextRunAtMs: number | null
  pendingAfterActive: boolean
  retryAttempt: number
  state: AutoBackupState
  reason: string | null
  inFlight: boolean
}

export class AutoBackupScheduler {
  private readonly quietPeriodMs: number
  private readonly maxDelayMs: number
  private readonly retryDelaysMs: readonly number[]
  private readonly nowMs: () => number
  private readonly options: AutoBackupSchedulerOptions
  private readonly entries = new Map<string, DestinationScheduleEntry>()
  private isShutdown = false

  public constructor(options: AutoBackupSchedulerOptions) {
    this.options = options
    this.quietPeriodMs = Math.max(50, options.quietPeriodMs ?? DEFAULT_QUIET_PERIOD_MS)
    this.maxDelayMs = Math.max(this.quietPeriodMs, options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS)
    this.retryDelaysMs =
      options.retryDelaysMs && options.retryDelaysMs.length > 0
        ? options.retryDelaysMs
        : DEFAULT_RETRY_DELAYS_MS
    this.nowMs = options.nowMs ?? (() => Date.now())
  }

  private getOrCreate(destinationId: string): DestinationScheduleEntry {
    let entry = this.entries.get(destinationId)
    if (!entry) {
      entry = {
        timer: null,
        firstDirtyAtMs: null,
        nextRunAtMs: null,
        pendingAfterActive: false,
        retryAttempt: 0,
        state: this.options.isDestinationEnabled(destinationId) ? 'idle_protected' : 'disabled',
        reason: null,
        inFlight: false
      }
      this.entries.set(destinationId, entry)
    }
    return entry
  }

  private clearTimer(entry: DestinationScheduleEntry): void {
    if (entry.timer) {
      clearTimeout(entry.timer)
      entry.timer = null
    }
    entry.nextRunAtMs = null
  }

  /**
   * Checks enabled destinations after startup to pick up durable pending changes
   * (`freshnessStatus === 'changes_to_back_up'`) left across app restarts.
   */
  public async reconcileOnStartup(): Promise<void> {
    if (this.isShutdown) return
    const statuses = await this.options.listDestinationStatuses()
    if (this.isShutdown) return
    for (const status of statuses) {
      if (!this.options.isDestinationEnabled(status.destinationId)) {
        const entry = this.getOrCreate(status.destinationId)
        this.clearTimer(entry)
        entry.state = 'disabled'
        entry.reason = null
        continue
      }
      if (status.freshnessStatus === 'changes_to_back_up') {
        this.notifyLibraryChanged(status.destinationId, 'startup_pending_changes')
      } else if (status.freshnessStatus === 'disconnected') {
        const entry = this.getOrCreate(status.destinationId)
        entry.state = 'disconnected'
        entry.reason = 'destination_unavailable'
      } else if (
        status.freshnessStatus === 'never_backed_up' ||
        status.freshnessStatus === 'unknown'
      ) {
        const entry = this.getOrCreate(status.destinationId)
        entry.state = 'idle_unprotected'
        entry.reason = status.freshnessStatus
      } else {
        const entry = this.getOrCreate(status.destinationId)
        entry.state = 'idle_protected'
        entry.reason = null
      }
    }
  }

  /**
   * Signals that meaningful user data changed (import, scan, rating/favorite, identity edit).
   * Never call this from backup completion metadata updates.
   */
  public notifyLibraryChanged(destinationId: string, reason = 'library_changed'): void {
    if (this.isShutdown) return
    const entry = this.getOrCreate(destinationId)
    if (!this.options.isDestinationEnabled(destinationId)) {
      this.clearTimer(entry)
      entry.firstDirtyAtMs = null
      entry.pendingAfterActive = false
      entry.state = 'disabled'
      entry.reason = null
      return
    }

    if (entry.inFlight || this.options.isBackupActive(destinationId)) {
      entry.pendingAfterActive = true
      entry.state = 'pending_after_active'
      entry.reason = reason
      return
    }

    // Do not bypass an active retry backoff timer with a shorter quiet-period probe.
    if (entry.state === 'retry_backoff' && entry.timer !== null) {
      entry.reason = reason
      return
    }

    const now = this.nowMs()
    if (entry.firstDirtyAtMs === null) {
      entry.firstDirtyAtMs = now
    }
    const quietTarget = now + this.quietPeriodMs
    const maxTarget = entry.firstDirtyAtMs + this.maxDelayMs
    const fireAt = Math.max(now, Math.min(quietTarget, maxTarget))
    const delayMs = Math.max(0, fireAt - now)

    this.clearTimer(entry)
    entry.nextRunAtMs = fireAt
    entry.state = 'scheduled'
    entry.reason = reason
    entry.timer = setTimeout(() => {
      entry.timer = null
      entry.nextRunAtMs = null
      void this.tryRun(destinationId)
    }, delayMs)
    entry.timer.unref?.()
  }

  /**
   * Broadcasts a meaningful library change to all tracked/enabled destinations.
   */
  public notifyAllDestinations(
    destinationIds: readonly string[],
    reason = 'library_changed'
  ): void {
    for (const id of destinationIds) {
      this.notifyLibraryChanged(id, reason)
    }
  }

  /**
   * Called when an external (manual) backup finishes so an already-queued
   * `pending_after_active` change wakes cleanly instead of stalling.
   * Never triggers a new backup unless changes were already waiting.
   */
  public notifyBackupFinished(destinationId: string): void {
    if (this.isShutdown) return
    const entry = this.entries.get(destinationId)
    if (!entry || entry.inFlight || !entry.pendingAfterActive) return
    if (!this.options.isDestinationEnabled(destinationId)) {
      entry.pendingAfterActive = false
      entry.state = 'disabled'
      return
    }
    entry.pendingAfterActive = false
    if (this.options.hasUnprotectedChanges(destinationId)) {
      this.notifyLibraryChanged(destinationId, 'after_manual_backup')
    } else {
      entry.state = 'idle_protected'
      entry.reason = null
    }
  }

  /**
   * Resets retry backoff and immediately schedules a check if changes remain unprotected.
   */
  public notifyDestinationReconnected(destinationId: string): void {
    if (this.isShutdown) return
    const entry = this.getOrCreate(destinationId)
    entry.retryAttempt = 0
    this.clearTimer(entry)
    if (!this.options.isDestinationEnabled(destinationId)) return
    if (this.options.hasUnprotectedChanges(destinationId)) {
      entry.state = 'idle_unprotected'
      this.notifyLibraryChanged(destinationId, 'destination_reconnected')
    } else {
      entry.firstDirtyAtMs = null
      entry.state = 'idle_protected'
      entry.reason = null
    }
  }

  public getScheduleStatus(destinationId: string): AutoBackupScheduleStatus {
    const enabled = this.options.isDestinationEnabled(destinationId)
    const entry = this.getOrCreate(destinationId)
    return {
      destinationId,
      enabled,
      state: enabled ? entry.state : 'disabled',
      nextRunAtMs: enabled ? entry.nextRunAtMs : null,
      retryAttempt: entry.retryAttempt,
      reason: enabled ? entry.reason : null
    }
  }

  private scheduleRetry(
    destinationId: string,
    entry: DestinationScheduleEntry,
    reason: string
  ): void {
    if (this.isShutdown) return
    const idx = Math.min(entry.retryAttempt, this.retryDelaysMs.length - 1)
    const delayMs = this.retryDelaysMs[idx] ?? DEFAULT_RETRY_DELAYS_MS[0]
    entry.retryAttempt += 1
    const now = this.nowMs()
    this.clearTimer(entry)
    entry.nextRunAtMs = now + delayMs
    entry.state = 'retry_backoff'
    entry.reason = reason
    entry.timer = setTimeout(() => {
      entry.timer = null
      entry.nextRunAtMs = null
      void this.tryRun(destinationId)
    }, delayMs)
    entry.timer.unref?.()
  }

  private async tryRun(destinationId: string): Promise<void> {
    if (this.isShutdown) return
    const entry = this.getOrCreate(destinationId)
    if (!this.options.isDestinationEnabled(destinationId)) {
      entry.firstDirtyAtMs = null
      entry.pendingAfterActive = false
      entry.state = 'disabled'
      entry.reason = null
      return
    }

    // Never run redundant backups or loop on backup completion metadata.
    if (!this.options.hasUnprotectedChanges(destinationId)) {
      entry.firstDirtyAtMs = null
      entry.pendingAfterActive = false
      entry.retryAttempt = 0
      entry.state = 'idle_protected'
      entry.reason = null
      return
    }

    if (entry.inFlight || this.options.isBackupActive(destinationId)) {
      entry.pendingAfterActive = true
      entry.state = 'pending_after_active'
      return
    }

    const guard = this.options.canStartBackup(destinationId)
    if (!guard.ok) {
      if (guard.reason === 'waiting_for_key') {
        entry.state = 'waiting_for_key'
        entry.reason = 'waiting_for_key'
        return
      }
      if (guard.reason === 'disconnected') {
        entry.state = 'disconnected'
        this.scheduleRetry(destinationId, entry, 'destination_unavailable')
        return
      }
      if (guard.reason === 'busy') {
        entry.pendingAfterActive = true
        entry.state = 'pending_after_active'
        return
      }
      entry.state = 'disabled'
      return
    }

    entry.inFlight = true
    entry.firstDirtyAtMs = null
    entry.pendingAfterActive = false
    entry.state = 'running'
    entry.reason = null

    let shouldScheduleFollowUp = false
    try {
      const result = await this.options.startBackup(destinationId)
      if (!result) {
        this.scheduleRetry(destinationId, entry, 'start_returned_null')
        return
      }
      if (result.status === 'completed') {
        entry.retryAttempt = 0
        // Only follow up if NEW changes arrived while the backup was running.
        if (entry.pendingAfterActive && this.options.hasUnprotectedChanges(destinationId)) {
          entry.pendingAfterActive = false
          shouldScheduleFollowUp = true
        } else {
          entry.pendingAfterActive = false
          entry.state = 'idle_protected'
          entry.reason = null
        }
        return
      }
      if (
        result.errorCode === 'recovery_secret_required' ||
        result.errorCode === 'wrong_recovery_secret'
      ) {
        entry.pendingAfterActive = false
        entry.firstDirtyAtMs = null
        entry.state = 'waiting_for_key'
        entry.reason = result.errorCode
        return
      }
      if (
        result.status === 'queued_destination_unavailable' ||
        result.errorCode === 'destination_unavailable' ||
        result.errorCode === 'destination_rate_limited'
      ) {
        entry.pendingAfterActive = false
        this.scheduleRetry(destinationId, entry, result.errorCode ?? result.status)
        return
      }
      if (
        result.status === 'paused' ||
        result.status === 'cancelled' ||
        result.errorCode === 'daily_budget_exhausted' ||
        result.errorCode === 'destination_access_denied'
      ) {
        entry.pendingAfterActive = false
        entry.state = this.options.hasUnprotectedChanges(destinationId)
          ? 'idle_unprotected'
          : 'idle_protected'
        entry.reason = result.errorCode ?? result.status
        return
      }
      entry.pendingAfterActive = false
      this.scheduleRetry(destinationId, entry, result.errorCode ?? 'backup_failed')
    } catch (err) {
      this.options.log?.(
        `[AutoBackupScheduler] error for ${destinationId}: ${err instanceof Error ? err.message : String(err)}`
      )
      this.scheduleRetry(destinationId, entry, 'unexpected_error')
    } finally {
      entry.inFlight = false
      if (shouldScheduleFollowUp) {
        this.notifyLibraryChanged(destinationId, 'changes_during_backup')
      }
    }
  }

  public shutdown(): void {
    this.isShutdown = true
    for (const entry of this.entries.values()) {
      this.clearTimer(entry)
      entry.pendingAfterActive = false
    }
  }
}
