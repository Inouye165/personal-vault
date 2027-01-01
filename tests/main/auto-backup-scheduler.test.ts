import { afterEach, describe, expect, it, vi } from 'vitest'
import { AutoBackupScheduler } from '../../src/main/services/backup/auto-backup-scheduler'
import type { BackupDestinationStatus } from '../../src/main/services/backup/coordinator'

function makeStatus(overrides: Partial<BackupDestinationStatus> = {}): BackupDestinationStatus {
  return {
    destinationId: 'dest-1',
    name: 'Test USB',
    kind: 'local_fs',
    targetPath: 'E:\\Backup',
    encryptionMode: 'none',
    locationType: 'usb_drive',
    displayLabel: 'Test USB',
    folderName: 'Backup',
    driveLetter: 'E:',
    driveLabel: 'USB',
    isConnected: true,
    freshnessStatus: 'changes_to_back_up',
    lastVerifiedSnapshotId: '2026-12-01T00-00-00Z_abc12345',
    lastVerifiedAtMs: 1_700_000_000_000,
    latestJobId: null,
    latestJobStatus: null,
    latestJobErrorCode: null,
    latestJobErrorMessage: null,
    ...overrides
  }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('AutoBackupScheduler', () => {
  it('batches rapid changes with quiet period and respects maxDelay during continuous imports', async () => {
    vi.useFakeTimers()
    let hasChanges = true
    const starts: string[] = []
    const scheduler = new AutoBackupScheduler({
      quietPeriodMs: 100,
      maxDelayMs: 250,
      isDestinationEnabled: () => true,
      listDestinationStatuses: async () => [makeStatus()],
      hasUnprotectedChanges: () => hasChanges,
      canStartBackup: () => ({ ok: true }),
      startBackup: async (id) => {
        starts.push(id)
        hasChanges = false
        return { status: 'completed' }
      },
      isBackupActive: () => false
    })

    // Repeated events every 60ms would postpone quietPeriod forever without maxDelay.
    scheduler.notifyLibraryChanged('dest-1', 'import_1')
    await vi.advanceTimersByTimeAsync(60)
    scheduler.notifyLibraryChanged('dest-1', 'import_2')
    await vi.advanceTimersByTimeAsync(60)
    scheduler.notifyLibraryChanged('dest-1', 'import_3')
    await vi.advanceTimersByTimeAsync(60)
    scheduler.notifyLibraryChanged('dest-1', 'import_4')
    await vi.advanceTimersByTimeAsync(60)
    scheduler.notifyLibraryChanged('dest-1', 'import_5')
    expect(starts).toHaveLength(0)

    await vi.advanceTimersByTimeAsync(20)
    expect(starts).toHaveLength(1)
    expect(scheduler.getScheduleStatus('dest-1').state).toBe('idle_protected')
    scheduler.shutdown()
  })

  it('skips backup when nothing changed (no self-perpetuating backup loop) and does nothing when disabled', async () => {
    vi.useFakeTimers()
    const starts: string[] = []
    const disabledScheduler = new AutoBackupScheduler({
      quietPeriodMs: 50,
      isDestinationEnabled: () => false,
      listDestinationStatuses: async () => [makeStatus()],
      hasUnprotectedChanges: () => true,
      canStartBackup: () => ({ ok: true }),
      startBackup: async (id) => {
        starts.push(id)
        return { status: 'completed' }
      },
      isBackupActive: () => false
    })
    disabledScheduler.notifyLibraryChanged('dest-1')
    await vi.advanceTimersByTimeAsync(200)
    expect(starts).toHaveLength(0)
    expect(disabledScheduler.getScheduleStatus('dest-1').state).toBe('disabled')
    disabledScheduler.shutdown()

    const noOpScheduler = new AutoBackupScheduler({
      quietPeriodMs: 50,
      isDestinationEnabled: () => true,
      listDestinationStatuses: async () => [makeStatus({ freshnessStatus: 'up_to_date' })],
      hasUnprotectedChanges: () => false,
      canStartBackup: () => ({ ok: true }),
      startBackup: async (id) => {
        starts.push(id)
        return { status: 'completed' }
      },
      isBackupActive: () => false
    })
    noOpScheduler.notifyLibraryChanged('dest-1')
    await vi.advanceTimersByTimeAsync(200)
    expect(starts).toHaveLength(0)
    expect(noOpScheduler.getScheduleStatus('dest-1').state).toBe('idle_protected')
    noOpScheduler.shutdown()
  })

  it('coalesces changes arriving during an active backup into at most one follow-up run', async () => {
    vi.useFakeTimers()
    let hasChanges = true
    let resolveRun: ((v: { status: string }) => void) | null = null
    let runCount = 0

    const scheduler = new AutoBackupScheduler({
      quietPeriodMs: 50,
      maxDelayMs: 200,
      isDestinationEnabled: () => true,
      listDestinationStatuses: async () => [makeStatus()],
      hasUnprotectedChanges: () => hasChanges,
      canStartBackup: () => ({ ok: true }),
      startBackup: async () => {
        runCount += 1
        if (runCount === 1) {
          return await new Promise<{ status: string }>((resolve) => {
            resolveRun = resolve
          })
        }
        hasChanges = false
        return { status: 'completed' }
      },
      isBackupActive: () => false
    })

    scheduler.notifyLibraryChanged('dest-1')
    await vi.advanceTimersByTimeAsync(60)
    expect(runCount).toBe(1)

    // Multiple edits during active backup coalesce into one pending follow-up.
    scheduler.notifyLibraryChanged('dest-1', 'edit_a')
    scheduler.notifyLibraryChanged('dest-1', 'edit_b')
    scheduler.notifyLibraryChanged('dest-1', 'edit_c')
    expect(scheduler.getScheduleStatus('dest-1').state).toBe('pending_after_active')

    resolveRun!({ status: 'completed' })
    await vi.advanceTimersByTimeAsync(10)
    expect(runCount).toBe(1)

    await vi.advanceTimersByTimeAsync(60)
    expect(runCount).toBe(2)
    expect(scheduler.getScheduleStatus('dest-1').state).toBe('idle_protected')
    scheduler.shutdown()
  })

  it('reconciles pending changes on startup, backs off on disconnect, resets on reconnect, and reports waiting_for_key / idle_unprotected', async () => {
    vi.useFakeTimers()
    let connected = false
    let needsKey = false
    let mode: 'run' | 'cancel' = 'run'
    let attempts = 0

    const scheduler = new AutoBackupScheduler({
      quietPeriodMs: 50,
      retryDelaysMs: [100, 200, 400],
      isDestinationEnabled: () => true,
      listDestinationStatuses: async () => [makeStatus({ freshnessStatus: 'changes_to_back_up' })],
      hasUnprotectedChanges: () => true,
      canStartBackup: () => {
        if (needsKey) return { ok: false, reason: 'waiting_for_key' }
        if (!connected) return { ok: false, reason: 'disconnected' }
        return { ok: true }
      },
      startBackup: async () => {
        attempts += 1
        return { status: mode === 'cancel' ? 'cancelled' : 'completed' }
      },
      isBackupActive: () => false
    })

    await scheduler.reconcileOnStartup()
    await vi.advanceTimersByTimeAsync(60)
    expect(scheduler.getScheduleStatus('dest-1').state).toBe('retry_backoff')
    expect(scheduler.getScheduleStatus('dest-1').retryAttempt).toBe(1)

    // Reconnect resets backoff and triggers promptly.
    connected = true
    mode = 'cancel'
    scheduler.notifyDestinationReconnected('dest-1')
    expect(scheduler.getScheduleStatus('dest-1').retryAttempt).toBe(0)
    await vi.advanceTimersByTimeAsync(60)
    expect(attempts).toBe(1)
    // Cancelled with remaining unprotected changes must NOT report idle_protected.
    expect(scheduler.getScheduleStatus('dest-1').state).toBe('idle_unprotected')

    needsKey = true
    scheduler.notifyLibraryChanged('dest-1')
    await vi.advanceTimersByTimeAsync(60)
    expect(scheduler.getScheduleStatus('dest-1').state).toBe('waiting_for_key')
    scheduler.shutdown()
  })

  it('does not spin on non-transient pauses, preserves retry_backoff across edits, wakes after manual backup, and reports never_backed_up on startup', async () => {
    vi.useFakeTimers()
    let activeExternal = true
    let startResult = { status: 'paused', errorCode: 'daily_budget_exhausted' as string | null }
    let starts = 0

    const scheduler = new AutoBackupScheduler({
      quietPeriodMs: 50,
      maxDelayMs: 200,
      retryDelaysMs: [500, 1000],
      isDestinationEnabled: () => true,
      listDestinationStatuses: async () => [makeStatus({ freshnessStatus: 'never_backed_up' })],
      hasUnprotectedChanges: () => true,
      canStartBackup: () => ({ ok: true }),
      startBackup: async () => {
        starts += 1
        return startResult
      },
      isBackupActive: () => activeExternal
    })

    await scheduler.reconcileOnStartup()
    expect(scheduler.getScheduleStatus('dest-1').state).toBe('idle_unprotected')

    // Queues behind active manual backup and wakes on notifyBackupFinished().
    scheduler.notifyLibraryChanged('dest-1', 'edit_during_manual')
    expect(scheduler.getScheduleStatus('dest-1').state).toBe('pending_after_active')
    activeExternal = false
    scheduler.notifyBackupFinished('dest-1')
    expect(scheduler.getScheduleStatus('dest-1').state).toBe('scheduled')
    await vi.advanceTimersByTimeAsync(60)
    expect(starts).toBe(1)
    // Non-transient pause must NOT schedule retry_backoff.
    expect(scheduler.getScheduleStatus('dest-1').state).toBe('idle_unprotected')
    await vi.advanceTimersByTimeAsync(2000)
    expect(starts).toBe(1)

    // Transient disconnect enters retry_backoff and ignores shorter quietPeriod overwrites.
    startResult = { status: 'paused', errorCode: 'destination_unavailable' }
    scheduler.notifyLibraryChanged('dest-1')
    await vi.advanceTimersByTimeAsync(60)
    expect(starts).toBe(2)
    expect(scheduler.getScheduleStatus('dest-1').state).toBe('retry_backoff')
    const scheduledAt = scheduler.getScheduleStatus('dest-1').nextRunAtMs
    scheduler.notifyLibraryChanged('dest-1', 'another_edit')
    expect(scheduler.getScheduleStatus('dest-1').nextRunAtMs).toBe(scheduledAt)
    scheduler.shutdown()
  })
})
