// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BackupRestorePanel } from '../../src/renderer/src/components/BackupRestorePanel'
import type { BackupProgressEvent } from '../../src/shared/validation/backup-ipc-schemas'

afterEach(() => {
  window.localStorage.clear()
  cleanup()
  vi.restoreAllMocks()
})

const baseDest = {
  id: 'dest-1',
  name: 'NAS Share',
  kind: 'local_fs' as const,
  targetPath: '\\\\NAS\\Backups\\PersonalVault',
  maxBytesPerSecond: 10 * 1024 * 1024,
  dailyBudgetBytes: null,
  encryptionMode: 'none' as const,
  repositoryId: 'repo-1',
  isEnabled: true,
  lastVerifiedSnapshotId: '2026-11-21T00-00-00Z_abc12345',
  lastVerifiedAtMs: 2000,
  createdAtMs: 1000,
  updatedAtMs: 2000
}

describe('BackupRestorePanel — Redesigned everyday view', () => {
  it('shows summary first, hides setup behind Change backup location, keeps Backup completed distinct from Verified on, and supports guided restore', async () => {
    const pausedJob = {
      id: 'job-1',
      destinationId: 'dest-1',
      snapshotId: '2026-11-21T00-00-00Z_abc12345',
      repositoryId: 'repo-1',
      status: 'paused' as const,
      pauseReason: 'destination_unavailable' as const,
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
      completedAtMs: null
    }

    const mockApi = {
      listBackupDestinations: vi.fn().mockResolvedValue([baseDest]),
      listBackupJobs: vi
        .fn()
        .mockResolvedValue({ items: [pausedJob], total: 1, limit: 20, offset: 0 }),
      getActiveBackupJob: vi.fn().mockResolvedValue(null),
      onBackupProgress: vi
        .fn<(_listener: (event: BackupProgressEvent) => void) => () => void>()
        .mockReturnValue(() => {}),
      selectBackupDirectory: vi.fn().mockResolvedValue({
        canceled: false,
        directoryPath: 'D:\\Restores\\Run1'
      }),
      configureBackupDestination: vi.fn().mockResolvedValue(baseDest),
      startBackup: vi
        .fn()
        .mockResolvedValue({ ...pausedJob, status: 'capturing', pauseReason: null }),
      pauseBackup: vi.fn().mockResolvedValue({ accepted: true, jobId: 'job-1' }),
      resumeBackup: vi
        .fn()
        .mockResolvedValue({ ...pausedJob, status: 'running', pauseReason: null }),
      cancelBackup: vi.fn().mockResolvedValue({ accepted: true, jobId: 'job-1' }),
      listRecoveryPoints: vi.fn().mockResolvedValue({
        backupRepoDir: '\\\\NAS\\Backups\\PersonalVault',
        repositoryId: 'repo-1',
        recoveryPoints: [
          {
            snapshotId: '2026-11-21T00-00-00Z_abc12345',
            isComplete: true,
            reasons: [],
            repositoryId: 'repo-1',
            createdAtMs: 1000,
            completedAtMs: 2000,
            verificationScope: 'full_readback' as const,
            totalObjectCount: 10,
            totalLogicalBytes: 4096,
            totalStoredBytes: 4096,
            vaultName: 'My Vault',
            vaultCopyCount: 2
          }
        ]
      }),
      verifyRecoveryPoint: vi.fn().mockResolvedValue({
        repositoryId: 'repo-1',
        snapshotId: '2026-11-21T00-00-00Z_abc12345',
        schemaVersion: 17,
        verifiedObjectCount: 10,
        verifiedFileCount: 5,
        hasVault: true,
        hasAnnotations: true
      }),
      restoreRecoveryPoint: vi.fn().mockResolvedValue({
        restoreJobId: 'restore-1',
        repositoryId: 'repo-1',
        snapshotId: '2026-11-21T00-00-00Z_abc12345',
        restoredProfilePath: 'D:\\Restores\\Run1\\profile',
        restoredVaultPath: 'D:\\Restores\\Run1\\vault',
        catalogSha256: 'a'.repeat(64),
        verifiedFileCount: 5,
        restoredAtMs: 3000
      })
    }

    Object.defineProperty(window, 'api', {
      value: mockApi,
      configurable: true
    })

    render(<BackupRestorePanel />)

    expect(screen.getByRole('button', { name: /Back up my library/i })).toBeInTheDocument()

    // Paused job lands directly on Step 3 (Review and back up) with Action needed
    await screen.findByText(/backup paused — destination disconnected/i)
    expect(screen.getByText(/Action needed/i)).toBeInTheDocument()

    // Transfer speed limit and destination setup are hidden until Step 1 Backup settings
    expect(screen.queryByLabelText(/Transfer speed limit/i)).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /^Change$/i }))
    const changeLocationBtn = await screen.findByRole('button', { name: /Backup settings/i })
    fireEvent.click(changeLocationBtn)
    fireEvent.click(screen.getByRole('button', { name: /Advanced: limit transfer speed/i }))
    expect(screen.getByLabelText(/Transfer speed limit/i)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Hide settings/i }))
    expect(screen.queryByLabelText(/Transfer speed limit/i)).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /^Continue$/i }))

    // Paused job stays out of backup history (no 'paused' job row in history),
    // and current attempt snapshot/chunk diagnostics live behind Step 3 Show details
    fireEvent.click(screen.getByRole('button', { name: /View backup history/i }))
    expect(screen.queryByTestId('backup-job-status-job-1')).not.toBeInTheDocument()
    expect(screen.queryByText(/2026-11-21T00-00-00Z_abc12345/)).not.toBeInTheDocument()
    fireEvent.click(screen.getAllByRole('button', { name: /Show details/i })[0]!)
    await waitFor(() => {
      expect(screen.getAllByText(/2026-11-21T00-00-00Z_abc12345/).length).toBeGreaterThan(0)
    })
    expect(screen.getAllByText(/new: 4, reused: 0/i).length).toBeGreaterThan(0)

    // Resume -> running (Backing up stage)
    const runningJob = { ...pausedJob, status: 'running' as const, pauseReason: null }
    mockApi.listBackupJobs.mockResolvedValue({
      items: [runningJob],
      total: 1,
      limit: 20,
      offset: 0
    })
    fireEvent.click(screen.getAllByRole('button', { name: /^Resume$/i })[0]!)
    await waitFor(() => {
      expect(screen.getAllByText(/Backing up/i).length).toBeGreaterThan(0)
    })
    expect(mockApi.resumeBackup).toHaveBeenCalledWith('job-1')

    // Failure notice -> Step 3 stays Action needed (no false Backup verified badge!)
    const failedJob = {
      ...runningJob,
      status: 'failed' as const,
      errorMessage: 'The drive is full.'
    }
    mockApi.listBackupJobs.mockResolvedValue({ items: [failedJob], total: 1, limit: 20, offset: 0 })
    await act(async () => {
      mockApi.onBackupProgress.mock.lastCall?.[0]({ job: failedJob })
    })
    expect(screen.getByRole('alert')).toHaveTextContent(/backup failed/i)
    expect(screen.getAllByText(/the drive is full/i)).not.toHaveLength(0)

    // Completed backup: "Backup verified on" is NOT shown until verifyRecoveryPoint completes
    const completedJob = {
      ...runningJob,
      status: 'completed' as const,
      completedObjectCount: 10,
      completedAtMs: 2000
    }
    mockApi.listBackupJobs.mockResolvedValue({
      items: [completedJob],
      total: 1,
      limit: 20,
      offset: 0
    })
    mockApi.startBackup.mockResolvedValueOnce({ ...runningJob, status: 'capturing' })
    fireEvent.click(screen.getByRole('button', { name: /Back up library information/i }))
    await act(async () => {
      mockApi.onBackupProgress.mock.lastCall?.[0]({ job: completedJob })
    })

    // Verification completes automatically after completion event -> Step 4 Checked on [date] + All set.
    await waitFor(() => {
      expect(mockApi.verifyRecoveryPoint).toHaveBeenCalledWith({
        backupRepoDir: '\\\\NAS\\Backups\\PersonalVault',
        snapshotId: '2026-11-21T00-00-00Z_abc12345'
      })
    })
    expect(await screen.findByText(/All set\./i)).toBeInTheDocument()
    expect(await screen.findAllByText(/Checked on /i)).not.toHaveLength(0)

    // Guided Restore: expand More options -> click Restore a backup -> single "We found your backup" card -> custom location -> Recover -> Step 4
    fireEvent.click(screen.getByRole('button', { name: /More options/i }))
    fireEvent.click(screen.getByRole('button', { name: /Restore a backup/i }))
    expect(await screen.findByText(/We found your backup/i)).toBeInTheDocument()
    fireEvent.click(await screen.findByRole('button', { name: /Choose a different folder/i }))
    fireEvent.change(screen.getByLabelText(/Restore Location/i), {
      target: { value: 'D:\\Restores\\Run1' }
    })
    expect(screen.getByText('D:\\Restores\\Run1\\profile')).toBeInTheDocument()
    expect(screen.getByText('D:\\Restores\\Run1\\vault')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /^Recover my library$/i }))
    await waitFor(() => {
      expect(mockApi.restoreRecoveryPoint).toHaveBeenCalledWith({
        backupRepoDir: '\\\\NAS\\Backups\\PersonalVault',
        snapshotId: '2026-11-21T00-00-00Z_abc12345',
        targetProfileDir: 'D:\\Restores\\Run1\\profile',
        targetVaultDir: 'D:\\Restores\\Run1\\vault'
      })
    })
    expect(await screen.findByText(/Restore complete — 5 files restored/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^Open recovered library$/i })).toBeInTheDocument()
  })

  it('shows zero-file message for catalog-only backup and unavailable count when destination is disconnected', async () => {
    const completedJob = {
      id: 'job-2',
      destinationId: 'dest-1',
      snapshotId: '2026-11-21T01-00-00Z_zero0000',
      repositoryId: 'repo-1',
      status: 'completed' as const,
      pauseReason: null,
      stagingDir: null,
      verificationScope: 'full_readback' as const,
      totalObjectCount: 2,
      completedObjectCount: 2,
      writtenChunkCount: 2,
      reusedChunkCount: 0,
      totalLogicalBytes: 1024,
      totalStoredBytes: 1024,
      transferredBytes: 1024,
      manifestSha256: null,
      abandonedFromJobId: null,
      errorCode: null,
      errorMessage: null,
      createdAtMs: 1000,
      startedAtMs: 1000,
      updatedAtMs: 2000,
      completedAtMs: 2000,
      verifiedAtMs: 2000
    }

    const listRecoveryPoints = vi
      .fn()
      .mockResolvedValueOnce({
        backupRepoDir: '\\\\NAS\\Backups\\PersonalVault',
        repositoryId: 'repo-1',
        recoveryPoints: [
          {
            snapshotId: '2026-11-21T01-00-00Z_zero0000',
            isComplete: true,
            reasons: [],
            repositoryId: 'repo-1',
            createdAtMs: 1000,
            completedAtMs: 2000,
            verificationScope: 'full_readback' as const,
            totalObjectCount: 2,
            totalLogicalBytes: 1024,
            totalStoredBytes: 1024,
            vaultName: null,
            vaultCopyCount: 0
          }
        ]
      })
      .mockRejectedValueOnce(new Error('ENOENT: drive disconnected'))

    Object.defineProperty(window, 'api', {
      value: {
        listBackupDestinations: vi.fn().mockResolvedValue([
          {
            ...baseDest,
            lastVerifiedSnapshotId: '2026-11-21T01-00-00Z_zero0000',
            verifiedSnapshots: { '2026-11-21T01-00-00Z_zero0000': 2000 }
          }
        ]),
        listBackupJobs: vi
          .fn()
          .mockResolvedValue({ items: [completedJob], total: 1, limit: 20, offset: 0 }),
        getActiveBackupJob: vi.fn().mockResolvedValue(null),
        onBackupProgress: vi.fn().mockReturnValue(() => {}),
        listRecoveryPoints
      },
      configurable: true
    })

    render(<BackupRestorePanel />)

    const historyBtn = await screen.findByRole('button', { name: /View backup history/i })
    fireEvent.click(historyBtn)
    expect(
      await screen.findByText(/Library information only \(0 photo copies\)/i)
    ).toBeInTheDocument()

    // Refresh when destination is disconnected -> shows disconnected state
    fireEvent.click(screen.getByRole('button', { name: /Refresh backup history/i }))
    expect(
      await screen.findByText(/This backup location is currently disconnected/i)
    ).toBeInTheDocument()
  })

  it('distinguishes an empty initialized vault from a profile with no vault during restore', async () => {
    const restoreRecoveryPoint = vi.fn().mockResolvedValue({
      restoreJobId: 'restore-empty-vault',
      repositoryId: 'repo-1',
      snapshotId: 'snap-empty-vault',
      restoredProfilePath: 'D:\\Restores\\EmptyVault\\profile',
      restoredVaultPath: 'D:\\Restores\\EmptyVault\\vault',
      catalogSha256: 'b'.repeat(64),
      verifiedFileCount: 2,
      restoredAtMs: 4000
    })

    Object.defineProperty(window, 'api', {
      value: {
        listBackupDestinations: vi.fn().mockResolvedValue([baseDest]),
        listBackupJobs: vi.fn().mockResolvedValue({ items: [], total: 0, limit: 20, offset: 0 }),
        getActiveBackupJob: vi.fn().mockResolvedValue(null),
        onBackupProgress: vi.fn().mockReturnValue(() => {}),
        listRecoveryPoints: vi.fn().mockResolvedValue({
          backupRepoDir: '\\\\NAS\\Backups\\PersonalVault',
          repositoryId: 'repo-1',
          recoveryPoints: [
            {
              snapshotId: 'snap-empty-vault',
              isComplete: true,
              reasons: [],
              repositoryId: 'repo-1',
              createdAtMs: 2000,
              completedAtMs: 3000,
              verificationScope: 'full_readback' as const,
              totalObjectCount: 3,
              totalLogicalBytes: 2048,
              totalStoredBytes: 2048,
              vaultName: 'Empty Vault',
              vaultCopyCount: 0
            },
            {
              snapshotId: 'snap-no-vault',
              isComplete: true,
              reasons: [],
              repositoryId: 'repo-1',
              createdAtMs: 1000,
              completedAtMs: 2000,
              verificationScope: 'full_readback' as const,
              totalObjectCount: 2,
              totalLogicalBytes: 1024,
              totalStoredBytes: 1024,
              vaultName: null,
              vaultCopyCount: 0
            }
          ]
        }),
        restoreRecoveryPoint
      },
      configurable: true
    })

    render(<BackupRestorePanel />)

    fireEvent.click(await screen.findByRole('button', { name: /Recover my library/i }))
    await screen.findAllByText(/Empty Vault/i)
    fireEvent.click(screen.getByRole('button', { name: /^Continue$/i }))
    fireEvent.click(await screen.findByRole('button', { name: /Choose a different folder/i }))
    fireEvent.change(screen.getByLabelText(/Restore Location/i), {
      target: { value: 'D:\\Restores\\EmptyVault' }
    })

    // Empty initialized vault (vaultName !== null, vaultCopyCount === 0) MUST prepare photo copies subfolder
    expect(screen.getByText('D:\\Restores\\EmptyVault\\vault')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /^Recover my library$/i }))
    await waitFor(() => {
      expect(restoreRecoveryPoint).toHaveBeenCalledWith({
        backupRepoDir: '\\\\NAS\\Backups\\PersonalVault',
        snapshotId: 'snap-empty-vault',
        targetProfileDir: 'D:\\Restores\\EmptyVault\\profile',
        targetVaultDir: 'D:\\Restores\\EmptyVault\\vault'
      })
    })

    // Switching to profile with no vault (vaultName === null) passes targetVaultDir: null
    fireEvent.click(await screen.findByRole('button', { name: /Show details/i }))
    fireEvent.click(await screen.findByRole('button', { name: /Recover another backup/i }))
    const backupRadios = within(
      screen.getByRole('radiogroup', { name: /^Backups$/i })
    ).getAllByRole('radio')
    fireEvent.click(backupRadios[1]!)
    fireEvent.click(screen.getByRole('button', { name: /^Continue$/i }))
    expect(screen.queryByText('D:\\Restores\\EmptyVault\\vault')).not.toBeInTheDocument()
    expect(screen.getByText('D:\\Restores\\EmptyVault\\profile')).toBeInTheDocument()
  })

  it('clears the Verified badge when a subsequent re-verification fails', async () => {
    const verifyRecoveryPoint = vi
      .fn()
      .mockResolvedValueOnce({
        repositoryId: 'repo-1',
        snapshotId: 'snap-1',
        schemaVersion: 17,
        verifiedObjectCount: 4,
        verifiedFileCount: 4,
        hasVault: true,
        hasAnnotations: true
      })
      .mockRejectedValueOnce(new Error('Chunk SHA-256 mismatch'))

    Object.defineProperty(window, 'api', {
      value: {
        listBackupDestinations: vi.fn().mockResolvedValue([baseDest]),
        listBackupJobs: vi.fn().mockResolvedValue({ items: [], total: 0, limit: 20, offset: 0 }),
        getActiveBackupJob: vi.fn().mockResolvedValue(null),
        onBackupProgress: vi.fn().mockReturnValue(() => {}),
        listRecoveryPoints: vi.fn().mockResolvedValue({
          backupRepoDir: '\\\\NAS\\Backups\\PersonalVault',
          repositoryId: 'repo-1',
          recoveryPoints: [
            {
              snapshotId: 'snap-1',
              isComplete: true,
              reasons: [],
              repositoryId: 'repo-1',
              createdAtMs: 1000,
              completedAtMs: 2000,
              verificationScope: 'full_readback' as const,
              totalObjectCount: 4,
              totalLogicalBytes: 2048,
              totalStoredBytes: 2048,
              vaultName: 'My Vault',
              vaultCopyCount: 1
            }
          ]
        }),
        verifyRecoveryPoint
      },
      configurable: true
    })

    render(<BackupRestorePanel />)

    // Return visit starts in Overview; click Back up now to reach Step 3 Verify backup
    fireEvent.click(await screen.findByRole('button', { name: /Back up now/i }))
    const verifyBtn = await screen.findByRole('button', { name: /Verify backup/i })
    await waitFor(() => expect(verifyBtn).not.toBeDisabled())

    fireEvent.click(verifyBtn)
    expect(await screen.findAllByText(/Checked on /i)).not.toHaveLength(0)

    // Clicking Back up again (under More options) opens the fresh chooser directly; pick Continue -> Review -> Verify backup fails -> NO Checked on receipt
    fireEvent.click(screen.getByRole('button', { name: /More options/i }))
    fireEvent.click(screen.getByRole('button', { name: /Back up again/i }))
    expect(await screen.findByText(/Your backup location/i)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /^Continue$/i }))
    fireEvent.click(await screen.findByRole('button', { name: /Verify backup/i }))
    expect(await screen.findByRole('alert')).toHaveTextContent(
      /incomplete or damaged|could not be verified/i
    )
    fireEvent.click(screen.getAllByRole('button', { name: /Show details/i })[0]!)
    expect(screen.getByText(/Chunk SHA-256 mismatch/i)).toBeInTheDocument()
    expect(screen.queryByText(/Checked on /i)).not.toBeInTheDocument()
  })

  it('binds restore choices to the folder they were loaded from and blocks restore until reloaded', async () => {
    const listRecoveryPoints = vi
      .fn()
      .mockResolvedValueOnce({
        backupRepoDir: '\\\\NAS\\Backups\\PersonalVault',
        repositoryId: 'repo-1',
        recoveryPoints: [
          {
            snapshotId: 'snap-from-nas',
            isComplete: true,
            reasons: [],
            repositoryId: 'repo-1',
            createdAtMs: 1000,
            completedAtMs: 2000,
            verificationScope: 'full_readback' as const,
            totalObjectCount: 4,
            totalLogicalBytes: 2048,
            totalStoredBytes: 2048,
            vaultName: 'NAS Vault',
            vaultCopyCount: 1
          }
        ]
      })
      .mockResolvedValueOnce({
        backupRepoDir: 'E:\\OtherBackup',
        repositoryId: 'repo-2',
        recoveryPoints: [
          {
            snapshotId: 'snap-from-usb',
            isComplete: true,
            reasons: [],
            repositoryId: 'repo-2',
            createdAtMs: 3000,
            completedAtMs: 4000,
            verificationScope: 'full_readback' as const,
            totalObjectCount: 6,
            totalLogicalBytes: 4096,
            totalStoredBytes: 4096,
            vaultName: 'USB Vault',
            vaultCopyCount: 3
          }
        ]
      })

    const restoreRecoveryPoint = vi.fn().mockResolvedValue({
      restoreJobId: 'restore-usb',
      repositoryId: 'repo-2',
      snapshotId: 'snap-from-usb',
      restoredProfilePath: 'D:\\Restores\\USB\\profile',
      restoredVaultPath: 'D:\\Restores\\USB\\vault',
      catalogSha256: 'c'.repeat(64),
      verifiedFileCount: 6,
      restoredAtMs: 5000
    })

    Object.defineProperty(window, 'api', {
      value: {
        listBackupDestinations: vi.fn().mockResolvedValue([baseDest]),
        listBackupJobs: vi.fn().mockResolvedValue({ items: [], total: 0, limit: 20, offset: 0 }),
        getActiveBackupJob: vi.fn().mockResolvedValue(null),
        onBackupProgress: vi.fn().mockReturnValue(() => {}),
        listRecoveryPoints,
        restoreRecoveryPoint
      },
      configurable: true
    })

    render(<BackupRestorePanel />)

    fireEvent.click(await screen.findByRole('button', { name: /Recover my library/i }))
    await screen.findAllByText(/NAS Vault/i)

    // Switch to custom folder via Can't find your backup? and edit path without clicking Load backups -> blocks Continue until loaded
    fireEvent.click(screen.getByRole('button', { name: /Can’t find your backup\?/i }))
    fireEvent.click(screen.getByRole('button', { name: /Browse for another backup folder/i }))
    fireEvent.change(screen.getByLabelText(/^Backup folder$/i), {
      target: { value: 'E:\\OtherBackup' }
    })

    expect(
      screen.getByText(/Click Load backups to view backups in this folder\./i)
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^Continue$/i })).toBeDisabled()

    // Click Load backups -> loads from E:\OtherBackup and enables Continue -> Step 3 Restore
    fireEvent.click(screen.getByRole('button', { name: /Load backups/i }))
    await screen.findAllByText(/USB Vault/i)
    fireEvent.click(screen.getByRole('button', { name: /^Continue$/i }))
    fireEvent.click(await screen.findByRole('button', { name: /Choose a different folder/i }))
    fireEvent.change(screen.getByLabelText(/Restore Location/i), {
      target: { value: 'D:\\Restores\\USB' }
    })

    const restoreBtn = screen.getByRole('button', { name: /^Recover my library$/i })
    expect(restoreBtn).not.toBeDisabled()

    fireEvent.click(restoreBtn)
    await waitFor(() => {
      expect(restoreRecoveryPoint).toHaveBeenCalledWith({
        backupRepoDir: 'E:\\OtherBackup',
        snapshotId: 'snap-from-usb',
        targetProfileDir: 'D:\\Restores\\USB\\profile',
        targetVaultDir: 'D:\\Restores\\USB\\vault'
      })
    })
  })

  it('hides stale restore choices, disables restore while switching destinations, and ignores late responses from the previous folder', async () => {
    const destA = { ...baseDest, id: 'dest-a', name: 'Drive A', targetPath: 'E:\\BackupA' }
    const destB = { ...baseDest, id: 'dest-b', name: 'Drive B', targetPath: 'F:\\BackupB' }

    let resolveLateA!: (val: unknown) => void
    let resolveB!: (val: unknown) => void

    const listRecoveryPoints = vi.fn(({ backupRepoDir }: { backupRepoDir: string }) => {
      if (backupRepoDir === 'E:\\BackupA') {
        if (listRecoveryPoints.mock.calls.length === 1) {
          return Promise.resolve({
            backupRepoDir: 'E:\\BackupA',
            repositoryId: 'repo-a',
            recoveryPoints: [
              {
                snapshotId: 'snap-a',
                isComplete: true,
                reasons: [],
                repositoryId: 'repo-a',
                createdAtMs: 1000,
                completedAtMs: 2000,
                verificationScope: 'full_readback' as const,
                totalObjectCount: 3,
                totalLogicalBytes: 1024,
                totalStoredBytes: 1024,
                vaultName: 'Vault A',
                vaultCopyCount: 1
              }
            ]
          })
        }
        return new Promise((resolve) => {
          resolveLateA = resolve
        })
      }
      return new Promise((resolve) => {
        resolveB = resolve
      })
    })

    const restoreRecoveryPoint = vi.fn().mockResolvedValue({
      restoreJobId: 'restore-b',
      repositoryId: 'repo-b',
      snapshotId: 'snap-b',
      restoredProfilePath: 'D:\\Restores\\B\\profile',
      restoredVaultPath: 'D:\\Restores\\B\\vault',
      catalogSha256: 'd'.repeat(64),
      verifiedFileCount: 5,
      restoredAtMs: 5000
    })

    Object.defineProperty(window, 'api', {
      value: {
        listBackupDestinations: vi.fn().mockResolvedValue([destA, destB]),
        listBackupJobs: vi.fn().mockResolvedValue({ items: [], total: 0, limit: 20, offset: 0 }),
        getActiveBackupJob: vi.fn().mockResolvedValue(null),
        onBackupProgress: vi.fn().mockReturnValue(() => {}),
        listRecoveryPoints,
        restoreRecoveryPoint
      },
      configurable: true
    })

    render(<BackupRestorePanel />)

    fireEvent.click(await screen.findByRole('button', { name: /Recover my library/i }))
    await screen.findAllByText(/Vault A/i)
    expect(screen.getByRole('button', { name: /^Continue$/i })).not.toBeDisabled()

    // Switch to Backup mode -> Change backup location -> select Drive B in Backup -> switch back to Recover and View backups on Drive B while Drive B still loads
    fireEvent.click(screen.getByRole('button', { name: /Back up my library/i }))
    expect(screen.queryByRole('button', { name: /View backup history/i })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Change backup location/i }))
    const useThisBtns = await screen.findAllByRole('button', { name: /^Use this location$/i })
    fireEvent.click(useThisBtns[0]!)
    fireEvent.click(screen.getByRole('button', { name: /Recover my library/i }))
    const driveBLocationRadio = within(
      await screen.findByTestId('restore-location-card-dest-b')
    ).getByRole('radio')
    fireEvent.click(driveBLocationRadio)

    // Stale Drive A restore choices must be hidden immediately and Continue must be disabled while Drive B loads
    expect(screen.queryByText(/\(Vault A\)/i)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^Continue$/i })).toBeDisabled()

    // Late response from Drive A resolves after switching to Drive B -> must be ignored
    await act(async () => {
      resolveLateA({
        backupRepoDir: 'E:\\BackupA',
        repositoryId: 'repo-a',
        recoveryPoints: [
          {
            snapshotId: 'snap-a-late',
            isComplete: true,
            reasons: [],
            repositoryId: 'repo-a',
            createdAtMs: 1500,
            completedAtMs: 2500,
            verificationScope: 'full_readback' as const,
            totalObjectCount: 3,
            totalLogicalBytes: 1024,
            totalStoredBytes: 1024,
            vaultName: 'Vault A Late',
            vaultCopyCount: 1
          }
        ]
      })
    })
    expect(screen.queryByText(/Vault A Late/i)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^Continue$/i })).toBeDisabled()

    // Drive B finishes loading -> Drive B choices appear and Restore succeeds for Drive B
    await act(async () => {
      resolveB({
        backupRepoDir: 'F:\\BackupB',
        repositoryId: 'repo-b',
        recoveryPoints: [
          {
            snapshotId: 'snap-b',
            isComplete: true,
            reasons: [],
            repositoryId: 'repo-b',
            createdAtMs: 3000,
            completedAtMs: 4000,
            verificationScope: 'full_readback' as const,
            totalObjectCount: 5,
            totalLogicalBytes: 2048,
            totalStoredBytes: 2048,
            vaultName: 'Vault B',
            vaultCopyCount: 2
          }
        ]
      })
    })

    await screen.findAllByText(/Vault B/i)
    const continueBtn = screen.getByRole('button', { name: /^Continue$/i })
    expect(continueBtn).not.toBeDisabled()
    fireEvent.click(continueBtn)

    fireEvent.click(await screen.findByRole('button', { name: /Choose a different folder/i }))
    fireEvent.change(screen.getByLabelText(/Restore Location/i), {
      target: { value: 'D:\\Restores\\B' }
    })
    fireEvent.click(screen.getByRole('button', { name: /^Recover my library$/i }))
    await waitFor(() => {
      expect(restoreRecoveryPoint).toHaveBeenCalledWith({
        backupRepoDir: 'F:\\BackupB',
        snapshotId: 'snap-b',
        targetProfileDir: 'D:\\Restores\\B\\profile',
        targetVaultDir: 'D:\\Restores\\B\\vault'
      })
    })
  })

  it('recovers a catalog from an existing surviving vault and discloses full-restore scope', async () => {
    const recoverCatalogFromVault = vi.fn().mockResolvedValue({
      recoveryJobId: 'rec-job-1',
      vaultId: 'vault-uuid-1',
      vaultName: 'Surviving Vault',
      sourceVaultDir: 'E:\\SurvivingVault',
      targetProfileDir: 'D:\\RecoveredProfile',
      catalogPath: 'D:\\RecoveredProfile\\vault-catalog.db',
      catalogSha256: 'a'.repeat(64),
      recoveredVaultCopies: 2,
      recoveredSources: 1,
      recoveredFileLocations: 2,
      recoveredObservations: 2,
      historicalObservations: 0,
      recoveredAtMs: 5000,
      currentVersionSelectionNote: 'inferred_from_manifest_evidence',
      omittedDataCategories: ['photo_annotations', 'collections']
    })

    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: {
        listBackupDestinations: vi.fn().mockResolvedValue([]),
        listBackupJobs: vi.fn().mockResolvedValue({ items: [], total: 0, limit: 20, offset: 0 }),
        getActiveBackupJob: vi.fn().mockResolvedValue(null),
        listRecoveryPoints: vi.fn().mockResolvedValue({
          backupRepoDir: '',
          repositoryId: null,
          recoveryPoints: []
        }),
        selectBackupDirectory: vi.fn().mockResolvedValue({ canceled: true, directoryPath: null }),
        onBackupProgress: vi.fn().mockReturnValue(() => {}),
        recoverCatalogFromVault
      }
    })

    render(<BackupRestorePanel />)

    fireEvent.click(await screen.findByRole('button', { name: /Recover my library/i }))
    fireEvent.click(screen.getByRole('button', { name: /Recover from an existing folder/i }))
    const section = await screen.findByTestId('recover-from-vault-section')
    expect(section).toHaveTextContent(/Recover from an existing folder/i)
    expect(section).toHaveTextContent(/Ratings, tags, and collections/i)

    fireEvent.change(screen.getByTestId('recover-vault-dir-input'), {
      target: { value: 'E:\\SurvivingVault' }
    })
    fireEvent.change(screen.getByTestId('recover-profile-dir-input'), {
      target: { value: 'D:\\RecoveredProfile' }
    })

    fireEvent.click(screen.getByTestId('recover-catalog-submit-btn'))

    await waitFor(() => {
      expect(recoverCatalogFromVault).toHaveBeenCalledWith({
        sourceVaultDir: 'E:\\SurvivingVault',
        targetProfileDir: 'D:\\RecoveredProfile'
      })
    })

    const resultBox = await screen.findByTestId('recover-catalog-result')
    expect(resultBox).toHaveTextContent(/Recovered 2 saved copies/i)
    expect(resultBox).toHaveTextContent(/Surviving Vault/i)
  })

  it('supports Google Drive account connect/disconnect, folder creation, speed & rolling budget setup, budget-exhausted resume, and remote restore', async () => {
    const driveDest = {
      id: 'dest-gdrive-1',
      name: 'Google Drive Backup',
      kind: 'google_drive' as const,
      targetPath: 'folder-2',
      maxBytesPerSecond: 2 * 1024 * 1024,
      dailyBudgetBytes: 512 * 1024 * 1024,
      encryptionMode: 'aes-256-gcm-v1' as const,
      repositoryId: 'repo-gdrive-1',
      isEnabled: true,
      lastVerifiedSnapshotId: '2026-11-22T05-00-00Z_locked01',
      lastVerifiedAtMs: 2500,
      createdAtMs: 1000,
      updatedAtMs: 2000
    }

    const budgetPausedJob = {
      id: 'job-gdrive-1',
      destinationId: 'dest-gdrive-1',
      snapshotId: '2026-11-21T01-00-00Z_gdrive1',
      repositoryId: 'repo-gdrive-1',
      status: 'paused' as const,
      pauseReason: 'daily_budget_exhausted' as const,
      stagingDir: 'C:\\staging\\job-gdrive-1',
      verificationScope: null,
      totalObjectCount: 5,
      completedObjectCount: 2,
      writtenChunkCount: 2,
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
      completedAtMs: null
    }

    let authState: {
      status: 'disconnected' | 'connected' | 'expired'
      accountEmail: string | null
      accountDisplayName: string | null
      lastError: string | null
      isConfigured: boolean
      isFeatureEnabled: boolean
    } = {
      status: 'disconnected',
      accountEmail: null,
      accountDisplayName: null,
      lastError: null,
      isConfigured: true,
      isFeatureEnabled: true
    }
    const getGoogleDriveAuthStatus = vi.fn().mockImplementation(async () => authState)
    const connectGoogleDrive = vi.fn().mockImplementation(async () => {
      authState = {
        status: 'connected',
        accountEmail: 'user@example.com',
        accountDisplayName: 'Test User',
        lastError: null,
        isConfigured: true,
        isFeatureEnabled: true
      }
      return authState
    })
    const disconnectGoogleDrive = vi.fn().mockImplementation(async () => {
      authState = {
        status: 'disconnected',
        accountEmail: null,
        accountDisplayName: null,
        lastError: null,
        isConfigured: true,
        isFeatureEnabled: true
      }
      return authState
    })
    const listGoogleDriveFolders = vi
      .fn()
      .mockResolvedValue([{ id: 'folder-1', name: 'Existing Backups' }])
    const createGoogleDriveFolder = vi.fn().mockResolvedValue({
      id: 'folder-2',
      name: 'Vault Cloud'
    })
    let configuredDestinations: Array<typeof driveDest> = []
    const configureBackupDestination = vi.fn().mockImplementation(async () => {
      configuredDestinations = [driveDest]
      return driveDest
    })
    const listBackupDestinations = vi.fn().mockImplementation(async () => configuredDestinations)
    const listBackupJobs = vi
      .fn()
      .mockResolvedValue({ items: [budgetPausedJob], total: 1, limit: 25, offset: 0 })
    const resumeBackup = vi
      .fn()
      .mockResolvedValue({ ...budgetPausedJob, status: 'completed', pauseReason: null })
    const listRecoveryPoints = vi.fn().mockResolvedValue({
      destinationId: 'dest-gdrive-1',
      backupRepoDir: 'gdrive://folder/folder-2',
      repositoryId: 'repo-gdrive-1',
      recoveryPoints: [
        {
          snapshotId: '2026-11-21T01-00-00Z_gdrive1',
          isComplete: true,
          reasons: [],
          repositoryId: 'repo-gdrive-1',
          encryptionMode: 'aes-256-gcm-v1' as const,
          createdAtMs: 1000,
          completedAtMs: 2000,
          verificationScope: 'full_readback' as const,
          totalObjectCount: 5,
          totalLogicalBytes: 4096,
          totalStoredBytes: 4096,
          vaultName: 'Cloud Vault',
          vaultCopyCount: 3
        }
      ]
    })
    const verifyRecoveryPoint = vi.fn().mockResolvedValue({
      repositoryId: 'repo-gdrive-1',
      snapshotId: '2026-11-21T01-00-00Z_gdrive1',
      verifiedFileCount: 5,
      verifiedObjectCount: 5,
      hasVault: true,
      verificationScope: 'full_readback' as const
    })
    const restoreRecoveryPoint = vi.fn().mockResolvedValue({
      repositoryId: 'repo-gdrive-1',
      snapshotId: '2026-11-21T01-00-00Z_gdrive1',
      restoredProfilePath: 'D:\\Restores\\Cloud\\profile',
      restoredVaultPath: 'D:\\Restores\\Cloud\\vault',
      verifiedFileCount: 5,
      verificationScope: 'full_readback' as const
    })

    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: {
        listBackupDestinations,
        listBackupJobs,
        getActiveBackupJob: vi.fn().mockResolvedValue(null),
        getGoogleDriveAuthStatus,
        connectGoogleDrive,
        disconnectGoogleDrive,
        listGoogleDriveFolders,
        createGoogleDriveFolder,
        configureBackupDestination,
        resumeBackup,
        listRecoveryPoints,
        verifyRecoveryPoint,
        restoreRecoveryPoint,
        selectBackupDirectory: vi.fn().mockResolvedValue({ canceled: true, directoryPath: null }),
        onBackupProgress: vi.fn().mockReturnValue(() => {})
      }
    })

    render(<BackupRestorePanel />)

    // First-time screen Step 1: click Backup settings -> Google Drive folder
    fireEvent.click(await screen.findByRole('button', { name: /Backup settings/i }))
    const gdriveRadio = await screen.findByRole('radio', { name: /Google Drive folder/i })
    fireEvent.click(gdriveRadio)

    const connectBtn = await screen.findByRole('button', {
      name: /^Google Drive$/i
    })
    fireEvent.click(connectBtn)

    await screen.findByText(/Google Drive connected/i)
    expect(screen.getByText(/user@example\.com/i)).toBeInTheDocument()
    const gdriveRadioAfter = await screen.findByRole('radio', { name: /Google Drive folder/i })
    fireEvent.click(gdriveRadioAfter)
    expect(listGoogleDriveFolders).toHaveBeenCalled()

    fireEvent.change(screen.getByLabelText(/Or create a new folder/i), {
      target: { value: 'Vault Cloud' }
    })
    fireEvent.click(screen.getByRole('button', { name: /Create folder/i }))
    await waitFor(() => {
      expect(createGoogleDriveFolder).toHaveBeenCalledWith({ name: 'Vault Cloud' })
    })

    fireEvent.change(screen.getByLabelText(/Upload speed limit/i), {
      target: { value: '2' }
    })
    fireEvent.change(screen.getByLabelText(/Daily upload limit/i), {
      target: { value: '512' }
    })

    fireEvent.click(screen.getByRole('button', { name: /Save location/i }))

    await waitFor(() => {
      expect(configureBackupDestination).toHaveBeenCalledWith({
        name: 'Vault Cloud',
        kind: 'google_drive',
        targetPath: 'folder-2',
        encryptionMode: 'aes-256-gcm-v1',
        maxBytesPerSecond: 2 * 1024 * 1024,
        dailyBudgetBytes: 512 * 1024 * 1024
      })
    })

    // Step 1 Continue -> Step 2 Recovery key -> enter secret -> Step 3 Review -> budget-exhausted Resume
    fireEvent.click(await screen.findByRole('button', { name: /^Continue to recovery key$/i }))
    const secretInput = (await screen.findByTestId(
      'backup-recovery-secret-input'
    )) as HTMLInputElement
    fireEvent.change(secretInput, { target: { value: 'my-drive-secret' } })
    fireEvent.click(screen.getByRole('button', { name: /^Continue to review$/i }))

    await screen.findByText(/Backup paused — daily upload limit reached/i)
    await screen.findByText(/24-hour upload limit was reached/i)

    const summaryResumeBtn = screen.getAllByRole('button', { name: /^Resume$/i })[0]!
    fireEvent.click(summaryResumeBtn)

    await waitFor(() => {
      expect(resumeBackup).toHaveBeenCalledWith('job-gdrive-1', 'my-drive-secret')
    })

    // Remote backup appears in Recover section: Step 1 Continue -> Step 2 Enter key -> Continue -> Step 3 custom path -> Recover
    fireEvent.click(screen.getByRole('button', { name: /Recover my library/i }))
    await screen.findByText(/3 backed-up (?:copies|files) \(Cloud Vault\)/i)
    fireEvent.click(screen.getByRole('button', { name: /^Continue$/i }))
    const restoreSecretInput = (await screen.findByTestId(
      'restore-recovery-secret-input'
    )) as HTMLInputElement
    fireEvent.change(restoreSecretInput, { target: { value: 'my-drive-secret' } })
    fireEvent.click(screen.getByRole('button', { name: /^Check key and continue$/i }))
    fireEvent.click(await screen.findByRole('button', { name: /Choose a different folder/i }))
    fireEvent.change(screen.getByLabelText(/^Restore Location$/i), {
      target: { value: 'D:\\Restores\\Cloud' }
    })
    fireEvent.click(screen.getByRole('button', { name: /^Recover my library$/i }))

    await waitFor(() => {
      expect(restoreRecoveryPoint).toHaveBeenCalledWith({
        destinationKind: 'google_drive',
        driveFolderId: 'folder-2',
        snapshotId: '2026-11-21T01-00-00Z_gdrive1',
        targetProfileDir: 'D:\\Restores\\Cloud\\profile',
        targetVaultDir: 'D:\\Restores\\Cloud\\vault',
        recoverySecret: 'my-drive-secret'
      })
    })
    expect(screen.queryByTestId('restore-recovery-secret-input')).not.toBeInTheDocument()
    await screen.findByText(/Restore complete — 5 files restored/i)
  })

  it('preserves locked-snapshot uncertainty for encrypted Google Drive summaries, avoids disconnected message, and passes targetVaultDir to restore', async () => {
    const driveDest = {
      id: 'dest-gdrive-locked',
      name: 'Google Drive Backup',
      kind: 'google_drive' as const,
      targetPath: 'folder-live-smoke',
      maxBytesPerSecond: null,
      dailyBudgetBytes: 1024 * 1024 * 1024,
      encryptionMode: 'aes-256-gcm-v1' as const,
      repositoryId: 'repo-gdrive-locked',
      isEnabled: true,
      lastVerifiedSnapshotId: '2026-11-22T05-00-00Z_locked01',
      lastVerifiedAtMs: 2500,
      createdAtMs: 1000,
      updatedAtMs: 2000
    }

    const completedJob = {
      id: 'job-gdrive-locked',
      destinationId: 'dest-gdrive-locked',
      snapshotId: '2026-11-22T05-00-00Z_locked01',
      repositoryId: 'repo-gdrive-locked',
      status: 'completed' as const,
      pauseReason: null,
      stagingDir: null,
      verificationScope: 'full_readback' as const,
      totalObjectCount: 6,
      completedObjectCount: 6,
      writtenChunkCount: 6,
      reusedChunkCount: 0,
      totalLogicalBytes: 8192,
      totalStoredBytes: 8400,
      transferredBytes: 8400,
      manifestSha256: 'a'.repeat(64),
      abandonedFromJobId: null,
      errorCode: null,
      errorMessage: null,
      createdAtMs: 1000,
      startedAtMs: 1000,
      updatedAtMs: 2000,
      completedAtMs: 2000
    }

    // Exact locked summary shape returned by listRemoteRecoveryPoints() for encrypted Drive snapshots
    const listRecoveryPoints = vi.fn().mockResolvedValue({
      backupRepoDir: 'google-drive://folder-live-smoke',
      repositoryId: 'repo-gdrive-locked',
      recoveryPoints: [
        {
          snapshotId: '2026-11-22T05-00-00Z_locked01',
          isComplete: true,
          integrityStatus: 'sealed_unverified' as const,
          reasons: [],
          repositoryId: 'repo-gdrive-locked',
          createdAtMs: null,
          completedAtMs: 2000,
          verificationScope: 'full_readback' as const,
          totalObjectCount: 6,
          totalLogicalBytes: 8192,
          totalStoredBytes: 8400,
          vaultName: null,
          vaultCopyCount: null
        }
      ]
    })

    const restoreRecoveryPoint = vi.fn().mockResolvedValue({
      restoreJobId: 'restore-locked-1',
      repositoryId: 'repo-gdrive-locked',
      snapshotId: '2026-11-22T05-00-00Z_locked01',
      restoredProfilePath: 'D:\\Restores\\LockedCloud\\profile',
      restoredVaultPath: 'D:\\Restores\\LockedCloud\\vault',
      catalogSha256: 'e'.repeat(64),
      verifiedFileCount: 6,
      restoredAtMs: 3000
    })

    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: {
        listBackupDestinations: vi.fn().mockResolvedValue([driveDest]),
        listBackupJobs: vi
          .fn()
          .mockResolvedValue({ items: [completedJob], total: 1, limit: 25, offset: 0 }),
        getActiveBackupJob: vi.fn().mockResolvedValue(null),
        getGoogleDriveAuthStatus: vi.fn().mockResolvedValue({
          status: 'connected',
          accountEmail: 'smoke@example.com',
          accountDisplayName: 'Smoke User',
          lastError: null,
          isConfigured: true,
          isFeatureEnabled: true
        }),
        onBackupProgress: vi.fn().mockReturnValue(() => {}),
        selectBackupDirectory: vi.fn().mockResolvedValue({ canceled: true, directoryPath: null }),
        listRecoveryPoints,
        restoreRecoveryPoint
      }
    })

    render(<BackupRestorePanel />)

    // Return visit starts on Overview; open Backup History to verify locked snapshot copy uncertainty
    await screen.findByText(/Latest verified backup saved/i)
    await waitFor(() => {
      expect(listRecoveryPoints).toHaveBeenCalledWith({
        destinationKind: 'google_drive',
        driveFolderId: 'folder-live-smoke'
      })
    })
    fireEvent.click(screen.getByRole('button', { name: /View backup history/i }))
    expect(
      (await screen.findAllByText(/Item count will appear after the key is checked\./i)).length
    ).toBeGreaterThan(0)
    expect(screen.queryByText(/File count unavailable/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/Destination is disconnected/i)).not.toBeInTheDocument()

    // Switch to Recover my library -> Step 1 Continue -> Step 2 Enter key -> Step 3 Custom location -> Recover
    fireEvent.click(screen.getByRole('button', { name: /Recover my library/i }))
    await screen.findAllByText(/Item count will appear after the key is checked\./i)
    fireEvent.click(screen.getByRole('button', { name: /^Continue$/i }))

    const restoreSecretInput = (await screen.findByTestId(
      'restore-recovery-secret-input'
    )) as HTMLInputElement
    fireEvent.change(restoreSecretInput, { target: { value: 'live-recovery-secret' } })
    fireEvent.click(screen.getByRole('button', { name: /^Check key and continue$/i }))

    fireEvent.click(await screen.findByRole('button', { name: /Choose a different folder/i }))
    fireEvent.change(screen.getByLabelText(/^Restore Location$/i), {
      target: { value: 'D:\\Restores\\LockedCloud' }
    })
    expect(screen.getByText('D:\\Restores\\LockedCloud\\profile')).toBeInTheDocument()
    expect(screen.getByText('D:\\Restores\\LockedCloud\\vault')).toBeInTheDocument()
    expect(
      screen.queryByText(/No vault subfolder needed \(this backup contains catalog data only\)/i)
    ).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /^Recover my library$/i }))

    await waitFor(() => {
      expect(restoreRecoveryPoint).toHaveBeenCalledWith({
        destinationKind: 'google_drive',
        driveFolderId: 'folder-live-smoke',
        snapshotId: '2026-11-22T05-00-00Z_locked01',
        targetProfileDir: 'D:\\Restores\\LockedCloud\\profile',
        targetVaultDir: 'D:\\Restores\\LockedCloud\\vault',
        recoverySecret: 'live-recovery-secret'
      })
    })
    expect(screen.queryByTestId('restore-recovery-secret-input')).not.toBeInTheDocument()
    await screen.findByText(/Restore complete — 6 files restored/i)
  })

  it('shows pre-backup destination, file count, approximate size, and catalog-only warning before starting backup', async () => {
    const populatedSummary = {
      hasActiveVault: true,
      activeVaultName: 'Family Vault',
      activeVaultPath: 'D:\\PV\\Vault',
      vaultFileCount: 3,
      vaultLogicalBytes: 3 * 1024 * 1024,
      catalogedFileCount: 4,
      excludedScannedOnlyCount: 1,
      catalogApproxBytes: 512 * 1024,
      annotationsApproxBytes: 4096,
      estimatedTotalBytes: 3 * 1024 * 1024 + 512 * 1024 + 4096,
      isCatalogOnly: false
    }
    const catalogOnlySummary = {
      hasActiveVault: true,
      activeVaultName: 'Family Vault',
      activeVaultPath: 'D:\\PV\\Vault',
      vaultFileCount: 0,
      vaultLogicalBytes: 0,
      catalogedFileCount: 4,
      excludedScannedOnlyCount: 4,
      catalogApproxBytes: 256 * 1024,
      annotationsApproxBytes: 1024,
      estimatedTotalBytes: 256 * 1024 + 1024,
      isCatalogOnly: true
    }

    const getBackupSummary = vi.fn().mockResolvedValue(catalogOnlySummary)
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        listBackupDestinations: vi.fn().mockResolvedValue([
          {
            ...baseDest,
            id: 'dest-d',
            name: 'D Drive Backup',
            targetPath: 'D:\\Backups\\PV',
            maxBytesPerSecond: null
          }
        ]),
        listBackupJobs: vi.fn().mockResolvedValue({ items: [], total: 0, limit: 25, offset: 0 }),
        getActiveBackupJob: vi.fn().mockResolvedValue(null),
        getBackupSummary,
        listRecoveryPoints: vi.fn().mockResolvedValue({
          backupRepoDir: 'D:\\Backups\\PV',
          repositoryId: 'repo-1',
          recoveryPoints: []
        }),
        onBackupProgress: vi.fn().mockReturnValue(() => {})
      }
    })

    const { unmount } = render(<BackupRestorePanel />)

    fireEvent.click(await screen.findByRole('button', { name: /Back up now/i }))
    const prestart = await screen.findByTestId('backup-prestart-summary')
    expect(prestart).toHaveTextContent('D Drive Backup')
    expect(screen.getByTestId('backup-prestart-files')).toHaveTextContent(
      /4 photos will be backed up to D Drive Backup \(D:\\Backups\\PV\)\. Your originals stay where they are\./i
    )
    expect(screen.getByTestId('backup-prestart-size')).toHaveTextContent(/\bMB\b/i)

    unmount()

    getBackupSummary.mockResolvedValue(populatedSummary)
    render(<BackupRestorePanel />)

    fireEvent.click(await screen.findByRole('button', { name: /Back up now/i }))
    await screen.findByTestId('backup-prestart-summary')
    expect(screen.getByTestId('backup-prestart-destination')).toHaveTextContent('D Drive Backup')
    expect(screen.getByTestId('backup-prestart-files')).toHaveTextContent(
      /4 photos will be backed up to D Drive Backup \(D:\\Backups\\PV\)\. Your originals stay where they are\./i
    )
    expect(screen.getByTestId('backup-prestart-size')).toHaveTextContent(/3\.5 MB/i)
  })

  it('browses folders on C: and D:, remembers selected destination across restart, and prefers a newer external destination', async () => {
    const destC = {
      ...baseDest,
      id: 'dest-c',
      name: 'C Drive Backup',
      targetPath: 'C:\\Temp\\BackupC',
      maxBytesPerSecond: null,
      createdAtMs: 1000,
      updatedAtMs: 1000
    }
    const destD = {
      ...baseDest,
      id: 'dest-d',
      name: 'D Drive Backup',
      targetPath: 'D:\\Backups\\BackupD',
      maxBytesPerSecond: null,
      createdAtMs: 2000,
      updatedAtMs: 3000
    }
    const destNewer = {
      ...baseDest,
      id: 'dest-e',
      name: 'External Drive E',
      targetPath: 'E:\\BackupE',
      maxBytesPerSecond: null,
      createdAtMs: Date.now() + 60_000,
      updatedAtMs: Date.now() + 60_000
    }

    let currentDests: Array<typeof destC> = []
    const selectBackupDirectory = vi
      .fn()
      .mockResolvedValueOnce({ canceled: false, directoryPath: 'C:\\Temp\\BackupC' })
      .mockResolvedValueOnce({ canceled: false, directoryPath: 'D:\\Backups\\BackupD' })
    const configureBackupDestination = vi.fn().mockImplementation(async ({ targetPath }) => {
      if (targetPath === 'C:\\Temp\\BackupC') {
        currentDests = [destC]
        return destC
      }
      currentDests = [destD, destC]
      return destD
    })
    const listBackupDestinations = vi.fn().mockImplementation(async () => currentDests)

    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        listBackupDestinations,
        listBackupJobs: vi.fn().mockResolvedValue({ items: [], total: 0, limit: 25, offset: 0 }),
        getActiveBackupJob: vi.fn().mockResolvedValue(null),
        getBackupSummary: vi.fn().mockResolvedValue({
          hasActiveVault: false,
          activeVaultName: null,
          activeVaultPath: null,
          vaultFileCount: 0,
          vaultLogicalBytes: 0,
          catalogedFileCount: 0,
          excludedScannedOnlyCount: 0,
          catalogApproxBytes: 1024,
          annotationsApproxBytes: 0,
          estimatedTotalBytes: 1024,
          isCatalogOnly: true
        }),
        selectBackupDirectory,
        configureBackupDestination,
        listRecoveryPoints: vi.fn().mockResolvedValue({
          backupRepoDir: 'C:\\Temp\\BackupC',
          repositoryId: null,
          recoveryPoints: []
        }),
        onBackupProgress: vi.fn().mockReturnValue(() => {})
      }
    })

    const { unmount } = render(<BackupRestorePanel />)

    fireEvent.click(await screen.findByRole('button', { name: /Backup settings/i }))
    await screen.findByText(/Choose a USB drive/i)
    fireEvent.click(screen.getAllByRole('button', { name: /Browse…/i })[0]!)
    await waitFor(() => {
      expect((screen.getByLabelText(/USB drive folder path/i) as HTMLInputElement).value).toBe(
        'C:\\Temp\\BackupC'
      )
    })
    fireEvent.change(screen.getByLabelText(/Location name/i), {
      target: { value: 'C Drive Backup' }
    })
    fireEvent.click(screen.getByRole('button', { name: /Save location/i }))
    await screen.findAllByText(/C Drive Backup \(C:\\Temp\\BackupC\)/i)

    // Add D: destination, then explicitly switch selected location back to C: and confirm C: is remembered on restart
    fireEvent.click(screen.getByRole('button', { name: /Backup settings/i }))
    fireEvent.click(screen.getAllByRole('button', { name: /Browse…/i })[0]!)
    await waitFor(() => {
      expect((screen.getByLabelText(/USB drive folder path/i) as HTMLInputElement).value).toBe(
        'D:\\Backups\\BackupD'
      )
    })
    fireEvent.change(screen.getByLabelText(/Location name/i), {
      target: { value: 'D Drive Backup' }
    })
    fireEvent.click(screen.getByRole('button', { name: /Save location/i }))
    await screen.findAllByText(/D Drive Backup \(D:\\Backups\\BackupD\)/i)

    const useThisBtns = screen.getAllByRole('button', { name: /^Use this location$/i })
    fireEvent.click(useThisBtns[0]!)
    await screen.findByTestId('backup-prestart-destination')
    expect(screen.getByTestId('backup-prestart-destination')).toHaveTextContent('C Drive Backup')

    // Remount (simulate app restart) -> C Drive Backup stays focused even though destD is first in list
    unmount()
    const view2 = render(<BackupRestorePanel />)
    await waitFor(() => {
      expect(screen.getByText(/Latest verified backup saved to/i)).toHaveTextContent(
        'C Drive Backup'
      )
    })
    view2.unmount()

    // Remount when a newer destination was added externally -> falls back to newer destination
    currentDests = [destNewer, destD, destC]
    render(<BackupRestorePanel />)
    await waitFor(() => {
      expect(screen.getByText(/Latest verified backup saved to/i)).toHaveTextContent(
        'External Drive E'
      )
    })
  })
})
