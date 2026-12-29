// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BackupRestorePanel } from '../../src/renderer/src/components/BackupRestorePanel'
import { formatBackupError } from '../../src/renderer/src/components/backup/backup-utils'

afterEach(() => {
  window.localStorage.clear()
  cleanup()
  vi.restoreAllMocks()
})

const baseDest = {
  id: 'dest-1',
  name: 'Family USB Backup',
  kind: 'local_fs' as const,
  targetPath: 'E:\\PersonalVaultBackup',
  maxBytesPerSecond: null,
  dailyBudgetBytes: null,
  encryptionMode: 'none' as const,
  repositoryId: '11111111-1111-4111-8111-111111111111',
  isEnabled: true,
  lastVerifiedSnapshotId: null,
  lastVerifiedAtMs: null,
  createdAtMs: 1_700_000_000_000,
  updatedAtMs: 1_700_000_000_000
}

const baseRp = {
  snapshotId: '2026-12-28T08-00-00Z_abc12345',
  isComplete: true,
  reasons: [],
  repositoryId: '11111111-1111-4111-8111-111111111111',
  createdAtMs: 1_700_000_000_000,
  completedAtMs: 1_700_000_060_000,
  verificationScope: 'full_readback' as const,
  totalObjectCount: 5,
  totalLogicalBytes: 4096,
  totalStoredBytes: 4096,
  vaultName: 'Family Vault',
  vaultCopyCount: 3
}

const baseSummary = {
  hasActiveVault: true,
  activeVaultName: 'Family Vault',
  activeVaultPath: 'D:\\SafeVault',
  vaultFileCount: 3,
  vaultLogicalBytes: 4096,
  catalogedFileCount: 5,
  excludedScannedOnlyCount: 2,
  catalogApproxBytes: 1024,
  annotationsApproxBytes: 256,
  estimatedTotalBytes: 5376,
  isCatalogOnly: false,
  photoCount: 2,
  videoCount: 0,
  documentCount: 1,
  unimportedPhotoCount: 2,
  unimportedVideoCount: 0,
  unimportedDocumentCount: 0
}

function setApi(api: Record<string, unknown>): void {
  Object.defineProperty(window, 'api', {
    configurable: true,
    writable: true,
    value: api
  })
}

describe('formatBackupError plain-language POSIX code mapping', () => {
  it('maps ENOSPC, EACCES, ENOENT, EPERM, EROFS, and restore_cancelled without raw codes in ordinary message', () => {
    const enospc = formatBackupError(new Error('Write failed (ENOSPC): no space left on device'))
    expect(enospc.message).toMatch(/backup drive is full/i)
    expect(enospc.message).not.toMatch(/ENOSPC/)
    expect(enospc.technicalDetail).toMatch(/ENOSPC/)

    const eacces = formatBackupError(new Error('Cannot write file (EACCES)'))
    expect(eacces.message).toMatch(/permission/i)
    expect(eacces.message).not.toMatch(/EACCES/)
    expect(eacces.technicalDetail).toMatch(/EACCES/)

    const eperm = formatBackupError(new Error('Operation blocked (EPERM)'))
    expect(eperm.message).toMatch(/permission/i)
    expect(eperm.message).not.toMatch(/EPERM/)

    const enoent = formatBackupError(new Error('Folder missing (ENOENT)'))
    expect(enoent.message).toMatch(/unavailable|reconnect/i)
    expect(enoent.message).not.toMatch(/ENOENT/)

    const erofs = formatBackupError(new Error('Volume locked (EROFS)'))
    expect(erofs.message).toMatch(/read-only/i)
    expect(erofs.message).not.toMatch(/EROFS/)

    const cancelled = formatBackupError(new Error('restore_cancelled: Restore operation cancelled'))
    expect(cancelled.message).toMatch(/restore (was )?cancelled/i)
    expect(cancelled.message).not.toMatch(/restore_cancelled/)
  })

  it('strips unexpected parenthesized POSIX error tags from unknown errors', () => {
    const out = formatBackupError(new Error('Temporary transfer issue (EBUSY)'))
    expect(out.message).not.toMatch(/\(EBUSY\)/)
    expect(out.technicalDetail).toMatch(/EBUSY/)
  })
})

describe('BackupRestorePanel consumer UX & safe "Test my backup"', () => {
  it('never leaks raw (ENOSPC) in the summary banner or backup history when a backup fails', async () => {
    const failedJob = {
      id: 'job-enospc',
      destinationId: 'dest-1',
      snapshotId: baseRp.snapshotId,
      repositoryId: baseDest.repositoryId,
      status: 'failed' as const,
      pauseReason: null,
      stagingDir: null,
      verificationScope: null,
      totalObjectCount: 5,
      completedObjectCount: 1,
      writtenChunkCount: 1,
      reusedChunkCount: 0,
      totalLogicalBytes: 4096,
      totalStoredBytes: 4096,
      transferredBytes: 1024,
      manifestSha256: null,
      abandonedFromJobId: null,
      errorCode: 'destination_disk_full',
      errorMessage: 'Failed writing chunk (ENOSPC)',
      createdAtMs: 1_700_000_000_000,
      startedAtMs: 1_700_000_000_000,
      updatedAtMs: 1_700_000_010_000,
      completedAtMs: null
    }

    setApi({
      listBackupDestinations: vi.fn().mockResolvedValue([baseDest]),
      listBackupJobs: vi
        .fn()
        .mockResolvedValue({ items: [failedJob], total: 1, limit: 25, offset: 0 }),
      getActiveBackupJob: vi.fn().mockResolvedValue(null),
      getBackupSummary: vi.fn().mockResolvedValue(baseSummary),
      listRecoveryPoints: vi.fn().mockResolvedValue({
        backupRepoDir: baseDest.targetPath,
        repositoryId: baseDest.repositoryId,
        recoveryPoints: [baseRp]
      }),
      onBackupProgress: vi.fn().mockReturnValue(() => {})
    })

    render(<BackupRestorePanel />)

    const plainMessages = await screen.findAllByText(/Your backup drive is full/i)
    expect(plainMessages.length).toBeGreaterThan(0)

    // Raw (ENOSPC) must NOT be visible outside collapsed <details>
    const panel = screen.getByTestId('backup-restore-panel')
    const allDetails = Array.from(panel.querySelectorAll('details'))
    for (const d of allDetails) {
      expect(d.open).toBe(false)
    }
    const visibleText = panel.textContent ?? ''
    // History <details> is collapsed in DOM, so check the summary card specifically
    const summaryCard = panel.querySelector('.backup-summary-card')!
    expect(summaryCard.textContent).not.toMatch(/\(ENOSPC\)/)
    expect(summaryCard.textContent).toMatch(/Needs attention/i)
    expect(visibleText).toMatch(/Your backup drive is full/i)

    // Review issue action is visible when needs attention
    expect(screen.getByTestId('backup-review-problem-btn')).toHaveTextContent(/Review issue/i)
  })

  it('hides "Test my backup" when bridge does not expose testBackupRecoveryPoint', async () => {
    setApi({
      listBackupDestinations: vi.fn().mockResolvedValue([baseDest]),
      listBackupJobs: vi.fn().mockResolvedValue({ items: [], total: 0, limit: 25, offset: 0 }),
      getActiveBackupJob: vi.fn().mockResolvedValue(null),
      getBackupSummary: vi.fn().mockResolvedValue(baseSummary),
      listRecoveryPoints: vi.fn().mockResolvedValue({
        backupRepoDir: baseDest.targetPath,
        repositoryId: baseDest.repositoryId,
        recoveryPoints: [baseRp]
      }),
      onBackupProgress: vi.fn().mockReturnValue(() => {})
    })

    render(<BackupRestorePanel />)
    await screen.findByTestId('backup-at-a-glance')
    expect(screen.queryByTestId('backup-self-test-btn')).not.toBeInTheDocument()
  })

  it('runs "Test my backup" and reports passed+cleaned, passed+cleanup-failed, and failed states honestly', async () => {
    const testBackupRecoveryPoint = vi
      .fn()
      .mockResolvedValueOnce({
        passed: true,
        snapshotId: baseRp.snapshotId,
        repositoryId: baseDest.repositoryId,
        verifiedFileCount: 6,
        catalogOpenedReadOnly: true,
        catalogIntegrityOk: true,
        catalogTableCount: 12,
        catalogHashMatched: true,
        hasVault: true,
        hasAnnotations: true,
        durationMs: 420,
        cleanupVerified: true,
        cleanupError: null,
        failureCode: null,
        failureReason: null
      })
      .mockResolvedValueOnce({
        passed: true,
        snapshotId: baseRp.snapshotId,
        repositoryId: baseDest.repositoryId,
        verifiedFileCount: 6,
        catalogOpenedReadOnly: true,
        catalogIntegrityOk: true,
        catalogTableCount: 12,
        catalogHashMatched: true,
        hasVault: true,
        hasAnnotations: true,
        durationMs: 500,
        cleanupVerified: false,
        cleanupError: 'Temporary backup test files still remain after cleanup finished.',
        failureCode: null,
        failureReason: null
      })
      .mockResolvedValueOnce({
        passed: false,
        snapshotId: baseRp.snapshotId,
        repositoryId: baseDest.repositoryId,
        verifiedFileCount: 0,
        catalogOpenedReadOnly: false,
        catalogIntegrityOk: false,
        catalogTableCount: 0,
        catalogHashMatched: false,
        hasVault: false,
        hasAnnotations: false,
        durationMs: 120,
        cleanupVerified: true,
        cleanupError: null,
        failureCode: 'chunk_corrupt',
        failureReason: 'Some backup data could not be verified or looked damaged.'
      })

    setApi({
      listBackupDestinations: vi.fn().mockResolvedValue([baseDest]),
      listBackupJobs: vi.fn().mockResolvedValue({ items: [], total: 0, limit: 25, offset: 0 }),
      getActiveBackupJob: vi.fn().mockResolvedValue(null),
      getBackupSummary: vi.fn().mockResolvedValue(baseSummary),
      listRecoveryPoints: vi.fn().mockResolvedValue({
        backupRepoDir: baseDest.targetPath,
        repositoryId: baseDest.repositoryId,
        recoveryPoints: [baseRp]
      }),
      onBackupProgress: vi.fn().mockReturnValue(() => {}),
      testBackupRecoveryPoint
    })

    render(<BackupRestorePanel />)
    const testBtn = await screen.findByTestId('backup-self-test-btn')
    await waitFor(() => expect(testBtn).not.toBeDisabled())

    // 1. Passed + cleaned
    fireEvent.click(testBtn)
    const okBox = await screen.findByTestId('backup-self-test-result')
    expect(okBox).toHaveTextContent(/Your backup test passed/i)
    expect(okBox).toHaveTextContent(/6 files restored/i)
    expect(okBox).toHaveTextContent(/Temporary test files were removed/i)

    // 2. Passed + cleanup NOT verified (must report honestly!)
    fireEvent.click(testBtn)
    await waitFor(() => expect(testBackupRecoveryPoint).toHaveBeenCalledTimes(2))
    const warnBox = await screen.findByTestId('backup-self-test-result')
    expect(warnBox).toHaveTextContent(/still remain after cleanup finished/i)
    expect(warnBox).not.toHaveTextContent(/Temporary test files were removed/i)

    // 3. Failed + cleaned
    fireEvent.click(testBtn)
    await waitFor(() => expect(testBackupRecoveryPoint).toHaveBeenCalledTimes(3))
    const failBox = await screen.findByTestId('backup-self-test-result')
    expect(failBox).toHaveTextContent(/Backup test did not pass/i)
    expect(failBox).toHaveTextContent(/incomplete or damaged/i)
    expect(failBox).toHaveTextContent(/Temporary test files were removed/i)
  })

  it('shows clear at-a-glance metrics and plain-language labels with no contradictory setup banner', async () => {
    setApi({
      listBackupDestinations: vi.fn().mockResolvedValue([
        {
          ...baseDest,
          encryptionMode: 'aes-256-gcm-v1',
          lastVerifiedSnapshotId: baseRp.snapshotId,
          lastVerifiedAtMs: 1_700_000_120_000
        }
      ]),
      listBackupJobs: vi.fn().mockResolvedValue({ items: [], total: 0, limit: 25, offset: 0 }),
      getActiveBackupJob: vi.fn().mockResolvedValue(null),
      getBackupSummary: vi.fn().mockResolvedValue(baseSummary),
      listRecoveryPoints: vi.fn().mockResolvedValue({
        backupRepoDir: baseDest.targetPath,
        repositoryId: baseDest.repositoryId,
        recoveryPoints: [baseRp]
      }),
      onBackupProgress: vi.fn().mockReturnValue(() => {})
    })

    render(<BackupRestorePanel />)

    const strip = await screen.findByTestId('backup-at-a-glance')
    expect(strip).toHaveTextContent(/Protection status/i)
    expect(strip).toHaveTextContent(/Last successful backup/i)
    expect(strip).toHaveTextContent(/Last verified backup/i)
    expect(strip).toHaveTextContent(/Protected files/i)
    expect(strip).toHaveTextContent(/Waiting for backup:\s*2 files/i)
    expect(screen.getByTestId('backup-key-status')).toHaveTextContent(
      /Protected with a recovery key/i
    )

    // Must NOT repeat first-time key creation card or "set up a backup destination"
    expect(screen.queryByText(/Create your recovery key/i)).not.toBeInTheDocument()
    expect(
      screen.queryByText(/Set up a backup destination to get started/i)
    ).not.toBeInTheDocument()

    // Uses plain language in Restore subtitle
    expect(
      screen.getByText(/Recover your library details and saved copies into a separate folder/i)
    ).toBeInTheDocument()
  })

  it('distinguishes empty reachable destination from genuine disconnected destination', async () => {
    const completedJob = {
      id: 'job-ok-empty-rp',
      destinationId: 'dest-1',
      snapshotId: baseRp.snapshotId,
      repositoryId: baseDest.repositoryId,
      status: 'completed' as const,
      pauseReason: null,
      stagingDir: null,
      verificationScope: 'full_readback' as const,
      totalObjectCount: 5,
      completedObjectCount: 5,
      writtenChunkCount: 5,
      reusedChunkCount: 0,
      totalLogicalBytes: 4096,
      totalStoredBytes: 4096,
      transferredBytes: 4096,
      manifestSha256: null,
      abandonedFromJobId: null,
      errorCode: null,
      errorMessage: null,
      createdAtMs: 1_700_000_000_000,
      startedAtMs: 1_700_000_000_000,
      updatedAtMs: 1_700_000_060_000,
      completedAtMs: 1_700_000_060_000
    }

    // 1. Reachable repo (loaded) with empty recoveryPoints -> still shows completed, NOT disconnected warning
    setApi({
      listBackupDestinations: vi.fn().mockResolvedValue([baseDest]),
      listBackupJobs: vi
        .fn()
        .mockResolvedValue({ items: [completedJob], total: 1, limit: 25, offset: 0 }),
      getActiveBackupJob: vi.fn().mockResolvedValue(null),
      getBackupSummary: vi.fn().mockResolvedValue(baseSummary),
      listRecoveryPoints: vi.fn().mockResolvedValue({
        backupRepoDir: baseDest.targetPath,
        repositoryId: baseDest.repositoryId,
        recoveryPoints: []
      }),
      onBackupProgress: vi.fn().mockReturnValue(() => {})
    })

    render(<BackupRestorePanel />)
    expect(await screen.findByText('Backup completed successfully')).toBeInTheDocument()
    expect(screen.queryByTestId('backup-disconnected-warning')).not.toBeInTheDocument()

    // 2. Genuinely unreachable repo (error) -> shows reconnect warning
    cleanup()
    setApi({
      listBackupDestinations: vi.fn().mockResolvedValue([baseDest]),
      listBackupJobs: vi
        .fn()
        .mockResolvedValue({ items: [completedJob], total: 1, limit: 25, offset: 0 }),
      getActiveBackupJob: vi.fn().mockResolvedValue(null),
      getBackupSummary: vi.fn().mockResolvedValue(baseSummary),
      listRecoveryPoints: vi.fn().mockRejectedValue(new Error('ENOENT: drive disconnected')),
      onBackupProgress: vi.fn().mockReturnValue(() => {})
    })

    render(<BackupRestorePanel />)
    expect(await screen.findByTestId('backup-disconnected-warning')).toHaveTextContent(
      /Reconnect your backup drive/i
    )
  })

  it('shows clear one-click setup actions when no backup destination is configured', async () => {
    setApi({
      listBackupDestinations: vi.fn().mockResolvedValue([]),
      listBackupJobs: vi.fn().mockResolvedValue({ items: [], total: 0, limit: 25, offset: 0 }),
      getActiveBackupJob: vi.fn().mockResolvedValue(null),
      getBackupSummary: vi.fn().mockResolvedValue(null),
      onBackupProgress: vi.fn().mockReturnValue(() => {})
    })

    render(<BackupRestorePanel />)

    expect(await screen.findByTestId('backup-quick-setup-usb-btn')).toHaveTextContent(
      /Set up a USB backup/i
    )
    expect(screen.getByTestId('backup-quick-setup-gdrive-btn')).toHaveTextContent(
      /Set up Google Drive/i
    )
    expect(screen.getByTestId('open-guided-restore-btn')).toHaveTextContent(
      /Restore from a backup/i
    )
    expect(screen.queryByTestId('backup-at-a-glance')).not.toBeInTheDocument()
  })
})
