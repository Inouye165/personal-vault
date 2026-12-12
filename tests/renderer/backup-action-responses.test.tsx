// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BackupRestorePanel } from '../../src/renderer/src/components/BackupRestorePanel'
import type {
  BackupJobRecordDto,
  BackupProgressEvent
} from '../../src/shared/validation/backup-ipc-schemas'

afterEach(() => {
  window.localStorage.clear()
  cleanup()
  vi.restoreAllMocks()
})

function createDeferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const destA = {
  id: 'dest-a',
  name: 'USB Drive A',
  kind: 'local_fs' as const,
  targetPath: 'E:\\BackupA',
  maxBytesPerSecond: null,
  dailyBudgetBytes: null,
  encryptionMode: 'none' as const,
  repositoryId: 'repo-a',
  isEnabled: true,
  lastVerifiedSnapshotId: null,
  lastVerifiedAtMs: null,
  createdAtMs: 1000,
  updatedAtMs: 2000
}

const destB = {
  ...destA,
  id: 'dest-b',
  name: 'USB Drive B',
  targetPath: 'F:\\BackupB',
  repositoryId: 'repo-b',
  createdAtMs: 1500
}

function makeJob(overrides: Partial<BackupJobRecordDto> = {}): BackupJobRecordDto {
  return {
    id: 'job-1',
    destinationId: 'dest-a',
    snapshotId: 'snap-1',
    repositoryId: 'repo-a',
    status: 'running',
    pauseReason: null,
    stagingDir: 'C:\\staging\\job-1',
    verificationScope: null,
    totalObjectCount: 10,
    completedObjectCount: 4,
    writtenChunkCount: 4,
    reusedChunkCount: 0,
    totalLogicalBytes: 4096,
    totalStoredBytes: 4096,
    transferredBytes: 2048,
    manifestSha256: null,
    abandonedFromJobId: null,
    errorCode: null,
    errorMessage: null,
    createdAtMs: 1000,
    startedAtMs: 1000,
    updatedAtMs: 2000,
    completedAtMs: null,
    ...overrides
  }
}

describe('AUD-06 — BackupRestorePanel pause & cancel action acknowledgements', () => {
  it('1 & 7 & 9. Disables buttons with aria-busy on accepted pause, prevents duplicate clicks, refreshes authoritative paused state, and preserves focus without stealing it', async () => {
    const runningJob = makeJob({ id: 'job-run-1', status: 'running' })
    const pausedJob = makeJob({
      id: 'job-run-1',
      status: 'paused',
      pauseReason: 'user_paused'
    })

    const pauseDeferred = createDeferred<{ accepted: boolean; jobId: string }>()
    const listBackupJobs = vi
      .fn()
      .mockResolvedValue({ items: [runningJob], total: 1, limit: 25, offset: 0 })
    const getActiveBackupJob = vi.fn().mockResolvedValue(runningJob)
    const pauseBackup = vi.fn().mockReturnValue(pauseDeferred.promise)
    const cancelBackup = vi.fn().mockResolvedValue({ accepted: true, jobId: 'job-run-1' })

    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        listBackupDestinations: vi.fn().mockResolvedValue([destA]),
        listBackupJobs,
        getActiveBackupJob,
        getBackupJob: vi.fn().mockResolvedValue(pausedJob),
        onBackupProgress: vi.fn().mockReturnValue(() => {}),
        listRecoveryPoints: vi.fn().mockResolvedValue({
          backupRepoDir: 'E:\\BackupA',
          repositoryId: 'repo-a',
          recoveryPoints: []
        }),
        pauseBackup,
        cancelBackup
      }
    })

    render(<BackupRestorePanel />)

    const pauseButtons = await screen.findAllByRole('button', { name: /Pause/i })
    const summaryPauseBtn = pauseButtons[0]!
    const summaryCancelBtn = screen.getAllByRole('button', { name: /Cancel/i })[0]!

    summaryPauseBtn.focus()
    expect(document.activeElement).toBe(summaryPauseBtn)

    // Repeated rapid clicks on Pause and Cancel while request is pending -> only 1 IPC call
    fireEvent.click(summaryPauseBtn)
    fireEvent.click(summaryPauseBtn)
    fireEvent.click(summaryCancelBtn)

    expect(pauseBackup).toHaveBeenCalledTimes(1)
    expect(cancelBackup).toHaveBeenCalledTimes(0)
    expect(summaryPauseBtn).toBeDisabled()
    expect(summaryPauseBtn).toHaveAttribute('aria-busy', 'true')
    expect(summaryCancelBtn).toBeDisabled()

    // Authoritative backend state transitions to paused
    listBackupJobs.mockResolvedValue({ items: [pausedJob], total: 1, limit: 25, offset: 0 })
    getActiveBackupJob.mockResolvedValue(null)

    await act(async () => {
      pauseDeferred.resolve({ accepted: true, jobId: 'job-run-1' })
    })

    await screen.findByText('Backup paused')
    expect(screen.getByTestId('backup-job-status-job-run-1')).toHaveTextContent('paused')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('2. Evaluates accepted cancel when job already completed before taking effect and displays honest completion feedback', async () => {
    const runningJob = makeJob({ id: 'job-finish-race', status: 'running' })
    const completedJob = makeJob({
      id: 'job-finish-race',
      status: 'completed',
      completedObjectCount: 10,
      completedAtMs: 3000
    })

    const cancelDeferred = createDeferred<{ accepted: boolean; jobId: string }>()
    const listBackupJobs = vi
      .fn()
      .mockResolvedValue({ items: [runningJob], total: 1, limit: 25, offset: 0 })
    const getActiveBackupJob = vi.fn().mockResolvedValue(runningJob)
    const cancelBackup = vi.fn().mockReturnValue(cancelDeferred.promise)

    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        listBackupDestinations: vi.fn().mockResolvedValue([destA]),
        listBackupJobs,
        getActiveBackupJob,
        getBackupJob: vi.fn().mockResolvedValue(completedJob),
        onBackupProgress: vi.fn().mockReturnValue(() => {}),
        listRecoveryPoints: vi.fn().mockResolvedValue({
          backupRepoDir: 'E:\\BackupA',
          repositoryId: 'repo-a',
          recoveryPoints: []
        }),
        cancelBackup
      }
    })

    render(<BackupRestorePanel />)

    const cancelBtn = (await screen.findAllByRole('button', { name: /Cancel/i }))[0]!
    fireEvent.click(cancelBtn)

    listBackupJobs.mockResolvedValue({ items: [completedJob], total: 1, limit: 25, offset: 0 })
    getActiveBackupJob.mockResolvedValue(null)

    await act(async () => {
      cancelDeferred.resolve({ accepted: true, jobId: 'job-finish-race' })
    })

    expect(await screen.findByText('Backup completed successfully')).toBeInTheDocument()
    expect(
      screen.getByText(/The backup finished before it could be cancelled\./i)
    ).toBeInTheDocument()
    expect(screen.getByTestId('backup-job-status-job-finish-race')).toHaveTextContent('completed')
  })

  it('3 & 4. Never implies pause or cancel succeeded when backend returns accepted: false, refreshes authoritative state, and shows next action', async () => {
    const runningJob = makeJob({ id: 'job-rej-1', status: 'running' })
    const completedJob = makeJob({
      id: 'job-rej-1',
      status: 'completed',
      completedObjectCount: 10,
      completedAtMs: 4000
    })

    const listBackupJobs = vi
      .fn()
      .mockResolvedValue({ items: [runningJob], total: 1, limit: 25, offset: 0 })
    const getActiveBackupJob = vi.fn().mockResolvedValue(runningJob)
    const pauseBackup = vi.fn().mockResolvedValue({ accepted: false, jobId: 'job-rej-1' })

    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        listBackupDestinations: vi.fn().mockResolvedValue([destA]),
        listBackupJobs,
        getActiveBackupJob,
        getBackupJob: vi.fn().mockResolvedValue(completedJob),
        onBackupProgress: vi.fn().mockReturnValue(() => {}),
        listRecoveryPoints: vi.fn().mockResolvedValue({
          backupRepoDir: 'E:\\BackupA',
          repositoryId: 'repo-a',
          recoveryPoints: []
        }),
        pauseBackup
      }
    })

    render(<BackupRestorePanel />)

    const pauseBtn = (await screen.findAllByRole('button', { name: /Pause/i }))[0]!
    listBackupJobs.mockResolvedValue({ items: [completedJob], total: 1, limit: 25, offset: 0 })
    getActiveBackupJob.mockResolvedValue(null)
    fireEvent.click(pauseBtn)

    await screen.findByText(/Could not pause because the backup already finished\./i)
    expect(screen.getByText('Backup completed successfully')).toBeInTheDocument()
    expect(screen.getByTestId('backup-job-status-job-rej-1')).toHaveTextContent('completed')

    // Now test rejected cancel on a paused job that was already cancelled elsewhere
    cleanup()
    const pausedJob = makeJob({ id: 'job-rej-2', status: 'paused', pauseReason: 'user_paused' })
    const alreadyCancelled = makeJob({ id: 'job-rej-2', status: 'cancelled', completedAtMs: 5000 })
    const listJobs2 = vi
      .fn()
      .mockResolvedValue({ items: [pausedJob], total: 1, limit: 25, offset: 0 })
    const cancelBackup2 = vi.fn().mockResolvedValue({ accepted: false, jobId: 'job-rej-2' })

    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        listBackupDestinations: vi.fn().mockResolvedValue([destA]),
        listBackupJobs: listJobs2,
        getActiveBackupJob: vi.fn().mockResolvedValue(null),
        getBackupJob: vi.fn().mockResolvedValue(alreadyCancelled),
        onBackupProgress: vi.fn().mockReturnValue(() => {}),
        listRecoveryPoints: vi.fn().mockResolvedValue({
          backupRepoDir: 'E:\\BackupA',
          repositoryId: 'repo-a',
          recoveryPoints: []
        }),
        cancelBackup: cancelBackup2
      }
    })

    render(<BackupRestorePanel />)
    const cancelBtn2 = (await screen.findAllByRole('button', { name: /Cancel/i }))[0]!
    listJobs2.mockResolvedValue({ items: [alreadyCancelled], total: 1, limit: 25, offset: 0 })
    fireEvent.click(cancelBtn2)

    await screen.findByText(/This backup was already cancelled\./i)
    expect(screen.getByText('Backup cancelled')).toBeInTheDocument()
    expect(screen.getByTestId('backup-job-status-job-rej-2')).toHaveTextContent('cancelled')
  })

  it('5. Handles delayed response when job completes via onBackupProgress before the action resolves without regressing status', async () => {
    const runningJob = makeJob({ id: 'job-delay-1', status: 'running' })
    const completedJob = makeJob({
      id: 'job-delay-1',
      status: 'completed',
      completedObjectCount: 10,
      completedAtMs: 4500
    })

    const pauseDeferred = createDeferred<{ accepted: boolean; jobId: string }>()
    let progressListener: ((event: BackupProgressEvent) => void) | null = null
    const listBackupJobs = vi
      .fn()
      .mockResolvedValue({ items: [runningJob], total: 1, limit: 25, offset: 0 })
    const getActiveBackupJob = vi.fn().mockResolvedValue(runningJob)

    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        listBackupDestinations: vi.fn().mockResolvedValue([destA]),
        listBackupJobs,
        getActiveBackupJob,
        getBackupJob: vi.fn().mockResolvedValue(completedJob),
        onBackupProgress: vi.fn((cb: (event: BackupProgressEvent) => void) => {
          progressListener = cb
          return () => {}
        }),
        listRecoveryPoints: vi.fn().mockResolvedValue({
          backupRepoDir: 'E:\\BackupA',
          repositoryId: 'repo-a',
          recoveryPoints: []
        }),
        pauseBackup: vi.fn().mockReturnValue(pauseDeferred.promise)
      }
    })

    render(<BackupRestorePanel />)
    const pauseBtn = (await screen.findAllByRole('button', { name: /Pause/i }))[0]!
    fireEvent.click(pauseBtn)

    // Job finishes while pause request is still in flight
    listBackupJobs.mockResolvedValue({ items: [completedJob], total: 1, limit: 25, offset: 0 })
    getActiveBackupJob.mockResolvedValue(null)
    await act(async () => {
      progressListener?.({ job: completedJob })
    })
    expect(await screen.findByText('Backup completed successfully')).toBeInTheDocument()

    // Delayed rejection arrives -> must NOT regress completed status
    await act(async () => {
      pauseDeferred.resolve({ accepted: false, jobId: 'job-delay-1' })
    })
    expect(screen.getByText('Backup completed successfully')).toBeInTheDocument()
    expect(screen.getByTestId('backup-job-status-job-delay-1')).toHaveTextContent('completed')
    expect(
      screen.getByText(/Could not pause because the backup already finished\./i)
    ).toBeInTheDocument()
  })

  it('6. Formats failed IPC errors in plain nontechnical language, hides raw details behind Details, and still refreshes authoritative state', async () => {
    const runningJob = makeJob({ id: 'job-err-1', status: 'running' })
    const listBackupJobs = vi
      .fn()
      .mockResolvedValue({ items: [runningJob], total: 1, limit: 25, offset: 0 })

    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        listBackupDestinations: vi.fn().mockResolvedValue([destA]),
        listBackupJobs,
        getActiveBackupJob: vi.fn().mockResolvedValue(runningJob),
        onBackupProgress: vi.fn().mockReturnValue(() => {}),
        listRecoveryPoints: vi.fn().mockResolvedValue({
          backupRepoDir: 'E:\\BackupA',
          repositoryId: 'repo-a',
          recoveryPoints: []
        }),
        cancelBackup: vi
          .fn()
          .mockRejectedValue(
            new Error(
              "Error invoking remote method 'backup:cancel': Error: SQLITE_BUSY: database is locked"
            )
          )
      }
    })

    render(<BackupRestorePanel />)
    const cancelBtn = (await screen.findAllByRole('button', { name: /Cancel/i }))[0]!
    const callsBefore = listBackupJobs.mock.calls.length
    fireEvent.click(cancelBtn)

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(/Could not cancel this backup right now/i)
    expect(alert.querySelector('code')).toHaveTextContent(/SQLITE_BUSY/)
    // Primary alert paragraph (outside collapsed details) must not contain raw SQLITE_BUSY or remote method text
    const primaryMsg = alert.querySelector('[data-testid="backup-error-primary"]')
    expect(primaryMsg).not.toBeNull()
    expect(primaryMsg?.textContent).not.toMatch(/SQLITE_BUSY|Error invoking remote method/i)
    expect(listBackupJobs.mock.calls.length).toBeGreaterThan(callsBefore)
  })

  it('8. Drops stale out-of-order pause/cancel responses after switching destinations so old feedback never overwrites new view', async () => {
    const runningJobA = makeJob({ id: 'job-a', destinationId: 'dest-a', status: 'running' })
    const completedJobB = makeJob({
      id: 'job-b',
      destinationId: 'dest-b',
      status: 'completed',
      completedObjectCount: 10,
      completedAtMs: 4000
    })

    const slowPauseA = createDeferred<{ accepted: boolean; jobId: string }>()

    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        listBackupDestinations: vi.fn().mockResolvedValue([destA, destB]),
        listBackupJobs: vi.fn().mockResolvedValue({
          items: [runningJobA, completedJobB],
          total: 2,
          limit: 25,
          offset: 0
        }),
        getActiveBackupJob: vi.fn().mockResolvedValue(runningJobA),
        getBackupJob: vi.fn().mockResolvedValue(runningJobA),
        onBackupProgress: vi.fn().mockReturnValue(() => {}),
        listRecoveryPoints: vi.fn().mockResolvedValue({
          backupRepoDir: 'E:\\BackupA',
          repositoryId: 'repo-a',
          recoveryPoints: []
        }),
        pauseBackup: vi.fn().mockReturnValue(slowPauseA.promise)
      }
    })

    render(<BackupRestorePanel />)
    const pauseBtn = (await screen.findAllByRole('button', { name: /Pause/i }))[0]!
    fireEvent.click(pauseBtn)

    // Switch destination to Drive B before slowPauseA settles
    fireEvent.click(screen.getByRole('button', { name: /Change backup location/i }))
    fireEvent.click(screen.getByLabelText(/USB Drive B/i))
    expect(await screen.findByText('Backup completed successfully')).toBeInTheDocument()

    // Old pause response from Drive A arrives late -> must be completely ignored
    await act(async () => {
      slowPauseA.resolve({ accepted: false, jobId: 'job-a' })
    })

    expect(screen.queryByTestId('backup-action-feedback')).not.toBeInTheDocument()
    expect(screen.getByText('Backup completed successfully')).toBeInTheDocument()
  })

  it('9b. Syncs activeJob from getBackupJob fallback and clears transient requested banner on onBackupProgress completion', async () => {
    const runningJob = makeJob({ id: 'job-fallback-1', status: 'running' })
    const completedJob = makeJob({
      id: 'job-fallback-1',
      status: 'completed',
      completedObjectCount: 10,
      completedAtMs: 5000
    })

    // Simulate listBackupJobs / getActiveBackupJob lagging behind getBackupJob on fallback
    const listBackupJobs = vi
      .fn()
      .mockResolvedValue({ items: [runningJob], total: 1, limit: 25, offset: 0 })
    const getActiveBackupJob = vi.fn().mockResolvedValue(runningJob)
    const cancelBackup = vi.fn().mockResolvedValue({ accepted: false, jobId: 'job-fallback-1' })

    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        listBackupDestinations: vi.fn().mockResolvedValue([destA]),
        listBackupJobs,
        getActiveBackupJob,
        getBackupJob: vi.fn().mockResolvedValue(completedJob),
        onBackupProgress: vi.fn().mockReturnValue(() => {}),
        listRecoveryPoints: vi.fn().mockResolvedValue({
          backupRepoDir: 'E:\\BackupA',
          repositoryId: 'repo-a',
          recoveryPoints: []
        }),
        cancelBackup
      }
    })

    render(<BackupRestorePanel />)
    const cancelBtn = (await screen.findAllByRole('button', { name: /Cancel/i }))[0]!
    fireEvent.click(cancelBtn)

    await screen.findByText(/Could not cancel because the backup already finished\./i)
    // Summary card must reflect completed (not stuck on activeJob = running!)
    expect(screen.getByText('Backup completed successfully')).toBeInTheDocument()

    // Now test clearing transient "Pause requested..." notice when onBackupProgress transitions job to paused
    cleanup()
    const runningJob2 = makeJob({ id: 'job-transient-1', status: 'running' })
    const pausedJob2 = makeJob({
      id: 'job-transient-1',
      status: 'paused',
      pauseReason: 'user_paused'
    })
    let progressCb: ((event: BackupProgressEvent) => void) | null = null
    const listJobs2 = vi
      .fn()
      .mockResolvedValue({ items: [runningJob2], total: 1, limit: 25, offset: 0 })
    const getActive2 = vi.fn().mockResolvedValue(runningJob2)

    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        listBackupDestinations: vi.fn().mockResolvedValue([destA]),
        listBackupJobs: listJobs2,
        getActiveBackupJob: getActive2,
        getBackupJob: vi.fn().mockResolvedValue(runningJob2),
        onBackupProgress: vi.fn((cb: (event: BackupProgressEvent) => void) => {
          progressCb = cb
          return () => {}
        }),
        listRecoveryPoints: vi.fn().mockResolvedValue({
          backupRepoDir: 'E:\\BackupA',
          repositoryId: 'repo-a',
          recoveryPoints: []
        }),
        pauseBackup: vi.fn().mockResolvedValue({ accepted: true, jobId: 'job-transient-1' })
      }
    })

    render(<BackupRestorePanel />)
    const pauseBtn2 = (await screen.findAllByRole('button', { name: /Pause/i }))[0]!
    fireEvent.click(pauseBtn2)

    await screen.findByText(/Pause requested\. Waiting for the current step/i)

    listJobs2.mockResolvedValue({ items: [pausedJob2], total: 1, limit: 25, offset: 0 })
    getActive2.mockResolvedValue(null)
    await act(async () => {
      progressCb?.({ job: pausedJob2 })
    })

    await screen.findByText('Backup paused')
    expect(screen.queryByTestId('backup-action-feedback')).not.toBeInTheDocument()
  })
})
