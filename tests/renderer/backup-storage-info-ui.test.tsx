// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BackupRestorePanel } from '../../src/renderer/src/components/BackupRestorePanel'

afterEach(() => {
  window.localStorage.clear()
  cleanup()
  vi.restoreAllMocks()
})

describe('BackupRestorePanel storage overview UX', () => {
  it('shows plain-language recovery points, storage used, free space, and schedule status with no jargon in normal view', async () => {
    const dest = {
      id: 'dest-1',
      name: 'Family USB Drive',
      kind: 'local_fs' as const,
      targetPath: 'E:\\PersonalVaultBackup',
      maxBytesPerSecond: null,
      dailyBudgetBytes: null,
      encryptionMode: 'none' as const,
      repositoryId: '11111111-1111-4111-8111-111111111111',
      isEnabled: true,
      lastVerifiedSnapshotId: '2026-12-28T08-00-00Z_abc12345',
      lastVerifiedAtMs: 1_750_000_000_000,
      createdAtMs: 1_750_000_000_000,
      updatedAtMs: 1_750_000_000_000
    }

    const previewBackupRetention = vi.fn().mockResolvedValue({
      backupRepoDir: 'E:\\PersonalVaultBackup',
      policy: {
        mode: 'gfs_tiered',
        keepRecentCount: 5,
        keepDailyDays: 30,
        keepWeeklyWeeks: 12,
        keepMonthlyMonths: 12,
        protectedSnapshotIds: []
      },
      recoveryPointCount: 3,
      totalPhysicalBytes: 18_874_368,
      estimatedReclaimableBytes: 4_194_304,
      reclaimableUncertain: false,
      canSafelyPrune: true,
      blockingReason: null,
      retainedCount: 2,
      proposedRemovalCount: 1,
      retainedSnapshots: [],
      proposedRemovalSnapshots: []
    })

    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: {
        listBackupDestinations: vi.fn().mockResolvedValue([dest]),
        getBackupDestinationStatuses: vi.fn().mockResolvedValue([
          {
            destinationId: dest.id,
            name: dest.name,
            kind: dest.kind,
            targetPath: dest.targetPath,
            encryptionMode: dest.encryptionMode,
            locationType: 'usb',
            displayLabel: 'Family USB Drive',
            folderName: 'PersonalVaultBackup',
            driveLetter: 'E:',
            driveLabel: 'USB',
            isConnected: true,
            freshnessStatus: 'up_to_date',
            lastVerifiedSnapshotId: dest.lastVerifiedSnapshotId,
            lastVerifiedAtMs: dest.lastVerifiedAtMs,
            latestJobId: null,
            latestJobStatus: 'completed',
            latestJobErrorCode: null,
            latestJobErrorMessage: null
          }
        ]),
        listBackupJobs: vi.fn().mockResolvedValue({ items: [], total: 0, limit: 25, offset: 0 }),
        getActiveBackupJob: vi.fn().mockResolvedValue(null),
        getGoogleDriveAuthStatus: vi.fn().mockResolvedValue({
          status: 'disconnected',
          accountEmail: null,
          accountDisplayName: null,
          lastError: null
        }),
        getBackupSummary: vi.fn().mockResolvedValue({
          hasActiveVault: true,
          activeVaultName: 'Family Vault',
          activeVaultPath: 'D:\\SafeVault',
          vaultFileCount: 10,
          vaultLogicalBytes: 10_485_760,
          catalogedFileCount: 10,
          excludedScannedOnlyCount: 0,
          catalogApproxBytes: 1024,
          annotationsApproxBytes: 256,
          estimatedTotalBytes: 10_487_040,
          isCatalogOnly: false
        }),
        getBackupStorageOverview: vi.fn().mockResolvedValue({
          destinationId: dest.id,
          freshnessStatus: 'up_to_date',
          lastSuccessfulBackupAtMs: 1_750_000_000_000,
          lastVerifiedAtMs: 1_750_000_000_000,
          recoveryPointCount: 3,
          repositoryPhysicalBytes: 18_874_368,
          destinationFreeBytes: 107_374_182_400,
          destinationTotalBytes: 214_748_364_800,
          scheduleState: 'idle_protected',
          nextScheduledAtMs: null,
          needsAttention: false,
          attentionMessage: null,
          retentionMode: 'keep_all',
          isEncrypted: false
        }),
        previewBackupRetention,
        listRecoveryPoints: vi.fn().mockResolvedValue({
          backupRepoDir: dest.targetPath,
          repositoryId: dest.repositoryId,
          recoveryPoints: []
        }),
        listRecoveredLibraries: vi.fn().mockResolvedValue({
          defaultRestoreBaseDir: 'E:\\RestoredLibraries',
          libraries: []
        }),
        onBackupProgress: vi.fn().mockReturnValue(() => {}),
        onBackupVerifyProgress: vi.fn().mockReturnValue(() => {}),
        onBackupRestoreProgress: vi.fn().mockReturnValue(() => {}),
        onCatalogRecoveryProgress: vi.fn().mockReturnValue(() => {}),
        getAppInfo: vi.fn().mockResolvedValue({ version: '0.1.4', testMode: { enabled: false } })
      }
    })

    render(<BackupRestorePanel />)

    await waitFor(() => {
      expect(screen.getByTestId('backup-storage-overview')).toHaveTextContent('3 recovery points')
    })

    const overview = screen.getByTestId('backup-storage-overview')
    expect(overview).toHaveTextContent(/18(\.0)? MB used/i)
    expect(overview).toHaveTextContent(/100(\.0)? GB free/i)
    expect(screen.getByTestId('backup-schedule-status')).toHaveTextContent(
      'All recent changes are protected'
    )

    // Ensure normal consumer view contains no internal jargon.
    const text = overview.textContent ?? ''
    expect(text).not.toMatch(/chunk|job unit|sqlite|garbage collection/i)

    // Advanced details starts collapsed and exposes read-only preview on demand.
    const details = screen.getByTestId('backup-advanced-retention') as HTMLDetailsElement
    expect(details.open).toBe(false)
    fireEvent.click(screen.getByText('Storage & retention details'))
    fireEvent.click(screen.getByRole('button', { name: /Preview space-saving options/i }))
    await waitFor(() => {
      expect(previewBackupRetention).toHaveBeenCalledTimes(1)
      expect(screen.getByTestId('backup-retention-preview')).toHaveTextContent(
        'Available: 3 · Would keep: 2 · Could remove: 1'
      )
    })
  })
})
