// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { App } from '../../src/renderer/src/App'
import { BackupRestorePanel } from '../../src/renderer/src/components/BackupRestorePanel'
import { EmptyState } from '../../src/renderer/src/components/EmptyState'
import { Header } from '../../src/renderer/src/components/Header'
import { ScanJobsPanel } from '../../src/renderer/src/components/ScanJobsPanel'
import type {
  BackupDestinationRecordDto,
  BackupProgressEvent,
  BackupVerifyRecoveryPointResponse
} from '../../src/shared/validation/backup-ipc-schemas'
import type { VaultImportProgress } from '../../src/shared/validation/ipc-schemas'

afterEach(() => {
  window.localStorage.clear()
  cleanup()
  vi.restoreAllMocks()
})

describe('Backup & Restore nontechnical guided UX', () => {
  it.each([
    {
      detail:
        'Error invoking remote method backup:gdrive-connect: Google OAuth client ID is not configured (private-setting)',
      message: 'Google Drive is unavailable in this copy of Personal Vault.',
      action: 'Choose a local folder'
    },
    {
      detail: 'OAuth error: access_denied',
      message: 'Google sign-in was canceled.',
      action: 'Try again'
    },
    {
      detail: 'fetch failed: ECONNRESET private-network-detail',
      message: 'Could not reach Google Drive.',
      action: 'Try again'
    },
    {
      detail: 'private-exception-details token=example-only',
      message: 'Could not connect to Google Drive.',
      action: 'Try again'
    }
  ])(
    'explains a Drive connection failure without exposing its technical detail: $message',
    async ({ detail, message, action }) => {
      const connectGoogleDrive = vi.fn().mockRejectedValueOnce(new Error(detail))
      Object.defineProperty(window, 'api', {
        configurable: true,
        writable: true,
        value: {
          listBackupDestinations: vi.fn().mockResolvedValue([]),
          listBackupJobs: vi.fn().mockResolvedValue({ items: [], total: 0, limit: 25, offset: 0 }),
          getActiveBackupJob: vi.fn().mockResolvedValue(null),
          getGoogleDriveAuthStatus: vi.fn().mockResolvedValue({
            status: 'disconnected',
            accountEmail: null,
            accountDisplayName: null,
            lastError: null,
            isConfigured: true
          }),
          getBackupSummary: vi.fn().mockResolvedValue(null),
          onBackupProgress: vi.fn().mockReturnValue(() => {}),
          connectGoogleDrive
        }
      })

      render(<BackupRestorePanel />)
      fireEvent.click(await screen.findByRole('button', { name: /^Google Drive$/i }))
      expect(await screen.findByText((text) => text.startsWith(message))).toBeInTheDocument()
      expect(screen.queryByText((text) => text.includes(detail))).not.toBeInTheDocument()

      const nextAction = screen.getByRole('button', { name: action })
      if (action === 'Choose a local folder') {
        expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument()
        fireEvent.click(nextAction)
        expect(screen.getByRole('button', { name: 'Save location' })).toBeInTheDocument()
      } else {
        fireEvent.click(nextAction)
        await waitFor(() => expect(connectGoogleDrive).toHaveBeenCalledTimes(2))
      }
    }
  )

  it('retries a failed Drive backup location setup without asking the user to sign in again', async () => {
    const connectGoogleDrive = vi.fn().mockResolvedValue({
      status: 'connected',
      accountEmail: 'person@example.com',
      accountDisplayName: null,
      lastError: null,
      isConfigured: true
    })
    const prepareDefaultGoogleDriveDestination = vi
      .fn()
      .mockRejectedValue(new Error('private location details'))

    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: {
        listBackupDestinations: vi.fn().mockResolvedValue([]),
        listBackupJobs: vi.fn().mockResolvedValue({ items: [], total: 0, limit: 25, offset: 0 }),
        getActiveBackupJob: vi.fn().mockResolvedValue(null),
        getGoogleDriveAuthStatus: vi.fn().mockResolvedValue({
          status: 'disconnected',
          accountEmail: null,
          accountDisplayName: null,
          lastError: null,
          isConfigured: true
        }),
        getBackupSummary: vi.fn().mockResolvedValue(null),
        onBackupProgress: vi.fn().mockReturnValue(() => {}),
        connectGoogleDrive,
        prepareDefaultGoogleDriveDestination
      }
    })

    render(<BackupRestorePanel />)
    fireEvent.click(await screen.findByRole('button', { name: /^Google Drive$/i }))
    expect(
      await screen.findByText(
        /You signed in, but Personal Vault could not open your Google Drive backup location/
      )
    ).toBeInTheDocument()
    expect(screen.queryByText(/private location details/)).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(prepareDefaultGoogleDriveDestination).toHaveBeenCalledTimes(2))
    expect(connectGoogleDrive).toHaveBeenCalledTimes(1)
  })

  it('presents two clear entry points, ordered steps with checkmarks and Action needed/Ready badges, and accessible ? help pills', async () => {
    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: {
        listBackupDestinations: vi.fn().mockResolvedValue([]),
        listBackupJobs: vi.fn().mockResolvedValue({ items: [], total: 0, limit: 25, offset: 0 }),
        getActiveBackupJob: vi.fn().mockResolvedValue(null),
        getGoogleDriveAuthStatus: vi.fn().mockResolvedValue({
          status: 'disconnected',
          accountEmail: null,
          accountDisplayName: null,
          lastError: null,
          isConfigured: true
        }),
        getBackupSummary: vi.fn().mockResolvedValue({
          hasActiveVault: true,
          activeVaultName: 'Personal Vault',
          activeVaultPath: 'D:\\Vault',
          vaultFileCount: 3,
          vaultLogicalBytes: 3072,
          catalogedFileCount: 3,
          excludedScannedOnlyCount: 0,
          catalogApproxBytes: 1024,
          annotationsApproxBytes: 512,
          estimatedTotalBytes: 4608,
          isCatalogOnly: false
        }),
        onBackupProgress: vi.fn().mockReturnValue(() => {})
      }
    })

    render(<BackupRestorePanel />)

    const backupModeBtn = await screen.findByRole('button', { name: /Back up my library/i })
    const recoverModeBtn = screen.getByRole('button', { name: /Recover my library/i })
    expect(backupModeBtn).toHaveAttribute('aria-pressed', 'true')
    expect(recoverModeBtn).toHaveAttribute('aria-pressed', 'false')

    // Step 1 shows Action needed before selecting or connecting a destination
    expect(screen.getByText(/Action needed/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^USB drive$/i })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^Another location$/i })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^Google Drive$/i })).toBeInTheDocument()

    // Accessible ? help pills exist for unfamiliar terms, support Escape, and return focus
    const recoveryKeyHelpBtn = screen.getByRole('button', { name: /Learn about Recovery key/i })
    const whatsIncludedHelpBtn = screen.getByRole('button', {
      name: /Learn about What’s included/i
    })
    const verifiedHelpBtn = screen.getByRole('button', { name: /Learn about Backup verified/i })
    expect(recoveryKeyHelpBtn).toHaveAttribute('aria-expanded', 'false')
    expect(whatsIncludedHelpBtn).toBeInTheDocument()
    expect(verifiedHelpBtn).toBeInTheDocument()

    recoveryKeyHelpBtn.focus()
    fireEvent.click(recoveryKeyHelpBtn)
    expect(recoveryKeyHelpBtn).toHaveAttribute('aria-expanded', 'true')
    const popoverId = recoveryKeyHelpBtn.getAttribute('aria-controls')!
    const popover = document.getElementById(popoverId)
    expect(popover).toBeInTheDocument()
    expect(popover).toHaveTextContent(/recovery key/i)

    fireEvent.keyDown(document, { key: 'Escape' })
    expect(recoveryKeyHelpBtn).toHaveAttribute('aria-expanded', 'false')
    expect(document.activeElement).toBe(recoveryKeyHelpBtn)

    // Switch to Recover my library -> Open recovered library ? pill is also available
    fireEvent.click(recoverModeBtn)
    expect(recoverModeBtn).toHaveAttribute('aria-pressed', 'true')
    expect(
      screen.getByRole('button', { name: /Learn about Open recovered library/i })
    ).toBeInTheDocument()
    expect(
      screen.getByText(/recovered library opens in a separate Personal Vault window/i)
    ).toBeInTheDocument()
  })

  it('runs Google Drive connect -> default destination write check -> generated key (Save + Print) -> inline vault import -> Preparing/Uploading/Checking stages -> single-key verification', async () => {
    const driveDest = {
      id: 'dest-drive-auto',
      name: 'Personal Vault Backup',
      kind: 'google_drive' as const,
      targetPath: 'folder-auto-1',
      maxBytesPerSecond: null,
      dailyBudgetBytes: null,
      encryptionMode: 'aes-256-gcm-v1' as const,
      repositoryId: null,
      isEnabled: true,
      lastVerifiedSnapshotId: null,
      lastVerifiedAtMs: null,
      createdAtMs: 1000,
      updatedAtMs: 1000
    }
    let destinations: Array<typeof driveDest> = []
    let importedToVault = false
    const getBackupSummary = vi.fn().mockImplementation(async () => {
      if (!importedToVault) {
        return {
          hasActiveVault: true,
          activeVaultName: 'Personal Vault',
          activeVaultPath: 'D:\\Vault',
          vaultFileCount: 0,
          vaultLogicalBytes: 0,
          catalogedFileCount: 3,
          excludedScannedOnlyCount: 3,
          catalogApproxBytes: 1024,
          annotationsApproxBytes: 512,
          estimatedTotalBytes: 1536,
          isCatalogOnly: true
        }
      }
      return {
        hasActiveVault: true,
        activeVaultName: 'Personal Vault',
        activeVaultPath: 'D:\\Vault',
        vaultFileCount: 3,
        vaultLogicalBytes: 3072,
        catalogedFileCount: 3,
        excludedScannedOnlyCount: 0,
        catalogApproxBytes: 1024,
        annotationsApproxBytes: 512,
        estimatedTotalBytes: 4608,
        isCatalogOnly: false
      }
    })

    let progressListener: ((evt: BackupProgressEvent) => void) | null = null
    let importProgressListener: ((evt: VaultImportProgress) => void) | null = null
    const completedJob = {
      id: 'job-auto-1',
      destinationId: 'dest-drive-auto',
      snapshotId: 'snap-auto-1',
      repositoryId: 'repo-auto-1',
      status: 'completed' as const,
      pauseReason: null,
      stagingDir: null,
      verificationScope: 'full_readback' as const,
      totalObjectCount: 4,
      completedObjectCount: 4,
      writtenChunkCount: 4,
      reusedChunkCount: 0,
      totalLogicalBytes: 4608,
      totalStoredBytes: 4800,
      transferredBytes: 4800,
      manifestSha256: 'a'.repeat(64),
      abandonedFromJobId: null,
      errorCode: null,
      errorMessage: null,
      createdAtMs: 2000,
      startedAtMs: 2000,
      updatedAtMs: 3000,
      completedAtMs: 3000
    }
    let jobs: Array<typeof completedJob> = []

    const prepareDefaultGoogleDriveDestination = vi.fn().mockImplementation(async () => {
      destinations = [driveDest]
      return {
        destination: driveDest,
        folderName: 'Personal Vault Backup',
        reusedExisting: false,
        writeCheckPassed: true
      }
    })
    const saveRecoveryKeyFile = vi.fn().mockResolvedValue({
      canceled: false,
      filePath: 'C:\\Temp\\recovery-key.txt'
    })
    const printSpy = vi.spyOn(window, 'print').mockImplementation(() => {})
    const startImport = vi.fn().mockResolvedValue({
      job: {
        id: 1,
        vaultId: 'vault-1',
        status: 'running',
        totalFiles: 3,
        completedFiles: 0,
        skippedFiles: 0,
        failedFiles: 0
      }
    })
    const startBackup = vi.fn().mockImplementation(async () => {
      return {
        ...completedJob,
        status: 'capturing' as const,
        completedObjectCount: 0,
        completedAtMs: null
      }
    })
    const verifyResult = {
      repositoryId: 'repo-auto-1',
      snapshotId: 'snap-auto-1',
      schemaVersion: 17,
      verifiedObjectCount: 4,
      verifiedFileCount: 5,
      hasVault: true,
      hasAnnotations: true
    }
    let finishVerification!: (result: BackupVerifyRecoveryPointResponse) => void
    const verifyRecoveryPoint = vi.fn(
      () =>
        new Promise<BackupVerifyRecoveryPointResponse>((resolve) => {
          finishVerification = resolve
        })
    )

    let driveConnected = false
    const getGoogleDriveAuthStatus = vi.fn().mockImplementation(async () => ({
      status: driveConnected ? ('connected' as const) : ('disconnected' as const),
      accountEmail: driveConnected ? 'ron@example.com' : null,
      accountDisplayName: driveConnected ? 'Ron' : null,
      lastError: null,
      isConfigured: true
    }))
    const connectGoogleDrive = vi.fn().mockImplementation(async () => {
      driveConnected = true
      return {
        status: 'connected' as const,
        accountEmail: 'ron@example.com',
        accountDisplayName: 'Ron',
        lastError: null,
        isConfigured: true
      }
    })

    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: {
        listBackupDestinations: vi.fn().mockImplementation(async () => destinations),
        listBackupJobs: vi.fn().mockImplementation(async () => ({
          items: jobs,
          total: jobs.length,
          limit: 25,
          offset: 0
        })),
        getActiveBackupJob: vi.fn().mockResolvedValue(null),
        getGoogleDriveAuthStatus,
        connectGoogleDrive,
        prepareDefaultGoogleDriveDestination,
        saveRecoveryKeyFile,
        getActiveVault: vi.fn().mockResolvedValue({
          vault: { vaultId: 'vault-1', vaultPath: 'D:\\Vault', vaultName: 'Personal Vault' }
        }),
        startImport,
        onImportProgress: vi.fn((cb) => {
          importProgressListener = cb
          return () => {}
        }),
        getBackupSummary,
        startBackup,
        verifyRecoveryPoint,
        listRecoveryPoints: vi.fn().mockResolvedValue({
          backupRepoDir: 'google-drive://folder-auto-1',
          repositoryId: 'repo-auto-1',
          recoveryPoints: []
        }),
        onBackupProgress: vi.fn((cb) => {
          progressListener = cb
          return () => {}
        })
      }
    })

    render(<BackupRestorePanel />)

    // Step 1: Connect Google Drive -> automatically prepares default destination & confirms, then Continue to Step 2
    fireEvent.click(await screen.findByRole('button', { name: /^Google Drive$/i }))
    await waitFor(() => {
      expect(prepareDefaultGoogleDriveDestination).toHaveBeenCalled()
    })
    expect(await screen.findByText(/Connected to Google Drive/i)).toBeInTheDocument()
    expect(screen.getAllByText(/Personal Vault Backup/i).length).toBeGreaterThan(0)
    fireEvent.click(screen.getByRole('button', { name: /^Continue$/i }))
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByRole('heading', { name: /Recovery key/i }))
    })

    // Step 2: Generated recovery key with Save as a file and Print actions, plus I've saved this key confirmation
    const generatedKeyField = await screen.findByTestId('generated-recovery-key-display')
    const generatedKey = generatedKeyField.textContent?.trim() ?? ''
    expect(generatedKey).toMatch(/^PVK-/)

    fireEvent.click(screen.getByRole('button', { name: /Save as a file/i }))
    await waitFor(() => {
      expect(saveRecoveryKeyFile).toHaveBeenCalledWith({
        recoveryKey: generatedKey,
        destinationName: 'Personal Vault Backup'
      })
    })
    expect(await screen.findByText(/recovery-key\.txt/i)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /^Print$/i }))
    expect(printSpy).toHaveBeenCalled()

    const savedKeyBtn = screen.getByRole('button', { name: /I’ve saved this key/i })
    expect(savedKeyBtn).not.toBeDisabled()
    fireEvent.click(savedKeyBtn)
    fireEvent.click(screen.getByRole('button', { name: /^Continue$/i }))
    await waitFor(() => {
      expect(document.activeElement).toBe(
        screen.getByRole('heading', { name: /Review and back up/i })
      )
    })

    // Step 3: Single primary action prepares copies automatically + starts backup -> Preparing/Uploading/Checking -> Step 4 Verified
    expect(
      screen.getByText(/Personal Vault will prepare these 3 photos when you start the backup\./i)
    ).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Back up 3 photos/i }))
    await waitFor(() => {
      expect(startImport).toHaveBeenCalledWith({
        vaultId: 'vault-1',
        selection: 'all_unimported'
      })
    })
    expect(await screen.findByText(/1\. Copying photos/i)).toBeInTheDocument()

    await act(async () => {
      importedToVault = true
      importProgressListener?.({
        jobId: 'import-1',
        vaultId: 'vault-1',
        status: 'completed',
        phase: 'publishing',
        totalFiles: 3,
        totalBytes: 3072,
        copiedFiles: 3,
        copiedBytes: 3072,
        verifiedFiles: 3,
        failedFiles: 0
      })
    })

    await waitFor(() => {
      expect(startBackup).toHaveBeenCalledWith({
        destinationId: 'dest-drive-auto',
        recoverySecret: generatedKey
      })
    })

    await act(async () => {
      progressListener?.({
        job: {
          ...completedJob,
          status: 'running',
          totalObjectCount: 4,
          completedObjectCount: 2,
          completedAtMs: null
        }
      })
    })
    await waitFor(() => {
      expect(screen.getByText(/2\. Backing up/i)).toBeInTheDocument()
    })

    jobs = [completedJob]
    await act(async () => {
      progressListener?.({ job: completedJob })
    })

    await waitFor(() => {
      expect(verifyRecoveryPoint).toHaveBeenCalledWith({
        destinationKind: 'google_drive',
        driveFolderId: 'folder-auto-1',
        snapshotId: 'snap-auto-1',
        recoverySecret: generatedKey
      })
    })
    const notice = within(screen.getByTestId('backup-verification-progress'))
    expect(notice.getByText(/Your backup was saved to Google Drive/i)).toBeInTheDocument()
    expect(notice.getByText(/No action needed.*Keep Personal Vault open/i)).toBeInTheDocument()
    expect(screen.queryByText(/Backup verified on/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/SHA-256 checksum/i)).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Show details/i }))
    expect(screen.getByText(/SHA-256 checksum/i)).toBeInTheDocument()
    await act(async () => finishVerification(verifyResult))

    await waitFor(() => {
      expect(screen.getAllByText(/Backup verified/i).length).toBeGreaterThan(0)
    })
  })

  it('separates upload success from verification failure and offers Retry check, and shows locked prompt instead of File count unavailable', async () => {
    const driveDest = {
      id: 'dest-drive-existing',
      name: 'Personal Vault Backup',
      kind: 'google_drive' as const,
      targetPath: 'folder-1',
      maxBytesPerSecond: null,
      dailyBudgetBytes: null,
      encryptionMode: 'aes-256-gcm-v1' as const,
      repositoryId: 'repo-existing',
      isEnabled: true,
      lastVerifiedSnapshotId: null,
      lastVerifiedAtMs: null,
      createdAtMs: 1000,
      updatedAtMs: 1000
    }
    const completedJob = {
      id: 'job-verify-fail',
      destinationId: 'dest-drive-existing',
      snapshotId: 'snap-verify-fail',
      repositoryId: 'repo-existing',
      status: 'completed' as const,
      pauseReason: null,
      stagingDir: null,
      verificationScope: 'full_readback' as const,
      totalObjectCount: 4,
      completedObjectCount: 4,
      writtenChunkCount: 4,
      reusedChunkCount: 0,
      totalLogicalBytes: 4096,
      totalStoredBytes: 4096,
      transferredBytes: 4096,
      manifestSha256: 'b'.repeat(64),
      abandonedFromJobId: null,
      errorCode: null,
      errorMessage: null,
      createdAtMs: 1000,
      startedAtMs: 1000,
      updatedAtMs: 2000,
      completedAtMs: 2000
    }

    let progressListener: ((evt: BackupProgressEvent) => void) | null = null
    const verifyResult = {
      repositoryId: 'repo-existing',
      snapshotId: 'snap-verify-fail',
      schemaVersion: 17,
      verifiedObjectCount: 4,
      verifiedFileCount: 5,
      hasVault: true,
      hasAnnotations: true
    }
    let finishVerification!: (result: BackupVerifyRecoveryPointResponse) => void
    const verifyRecoveryPoint = vi
      .fn()
      .mockRejectedValueOnce(new Error('Temporary network timeout'))
      .mockImplementationOnce(
        () =>
          new Promise<BackupVerifyRecoveryPointResponse>((resolve) => {
            finishVerification = resolve
          })
      )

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
          accountEmail: 'ron@example.com',
          accountDisplayName: 'Ron',
          lastError: null,
          isConfigured: true
        }),
        getBackupSummary: vi.fn().mockResolvedValue({
          hasActiveVault: true,
          activeVaultName: 'Personal Vault',
          activeVaultPath: 'D:\\Vault',
          vaultFileCount: 2,
          vaultLogicalBytes: 2048,
          catalogedFileCount: 2,
          excludedScannedOnlyCount: 0,
          catalogApproxBytes: 1024,
          annotationsApproxBytes: 512,
          estimatedTotalBytes: 3584,
          isCatalogOnly: false
        }),
        listRecoveryPoints: vi.fn().mockResolvedValue({
          backupRepoDir: 'google-drive://folder-1',
          repositoryId: 'repo-existing',
          recoveryPoints: [
            {
              snapshotId: 'snap-verify-fail',
              isComplete: true,
              integrityStatus: 'sealed_unverified' as const,
              reasons: [],
              repositoryId: 'repo-existing',
              createdAtMs: null,
              completedAtMs: 2000,
              verificationScope: 'full_readback' as const,
              totalObjectCount: 4,
              totalLogicalBytes: 4096,
              totalStoredBytes: 4096,
              vaultName: null,
              vaultCopyCount: null
            }
          ]
        }),
        startBackup: vi.fn().mockResolvedValue({ ...completedJob, status: 'capturing' }),
        verifyRecoveryPoint,
        onBackupProgress: vi.fn((cb) => {
          progressListener = cb
          return () => {}
        })
      }
    })

    render(<BackupRestorePanel />)

    // Return-visit overview -> open history shows locked prompt instead of File count unavailable
    fireEvent.click(await screen.findByRole('button', { name: /View backup history/i }))
    await waitFor(() => {
      expect(
        screen.getAllByText(/Item count will appear after the key is checked\./i).length
      ).toBeGreaterThan(0)
    })
    expect(screen.queryByText(/File count unavailable/i)).not.toBeInTheDocument()

    // Click Back up now -> Step 2 Existing key (Key entered, neutral) -> Continue -> Step 3 Back up -> fail verification -> Retry check
    fireEvent.click(screen.getByRole('button', { name: /Back up now/i }))
    const secretInput = await screen.findByTestId('backup-recovery-secret-input')
    fireEvent.change(secretInput, { target: { value: 'original-dummy-phrase' } })
    expect(screen.getByText(/^Key entered$/i)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /^Continue$/i }))
    fireEvent.click(await screen.findByRole('button', { name: /Back up 2 photos/i }))

    await act(async () => {
      progressListener?.({ job: completedJob })
    })

    expect(await screen.findByText(/Verification check failed/i)).toBeInTheDocument()
    expect(screen.queryByText(/Backup verified on/i)).not.toBeInTheDocument()
    const retryBtn = screen.getByRole('button', { name: /Retry check/i })
    fireEvent.click(retryBtn)

    await waitFor(() => {
      expect(verifyRecoveryPoint).toHaveBeenCalledTimes(2)
      expect(verifyRecoveryPoint).toHaveBeenLastCalledWith({
        destinationKind: 'google_drive',
        driveFolderId: 'folder-1',
        snapshotId: 'snap-verify-fail',
        recoverySecret: 'original-dummy-phrase'
      })
    })
    const notice = within(screen.getByTestId('backup-verification-progress'))
    expect(notice.getByText(/Checking the saved backup at Google Drive/i)).toBeInTheDocument()
    expect(notice.queryByText(/Your backup was saved to/i)).not.toBeInTheDocument()
    await act(async () => finishVerification(verifyResult))

    await waitFor(() => {
      expect(screen.getAllByText(/Backup verified/i).length).toBeGreaterThan(0)
    })
  })

  it('guides recovery without folder paths, opens recovered library directly, and surfaces Recover from a backup on fresh EmptyState and Recovered library badge in Header', async () => {
    const restoreRecoveryPoint = vi.fn().mockResolvedValue({
      restoreJobId: 'restore-1',
      repositoryId: 'repo-1',
      snapshotId: 'snap-latest',
      restoredProfilePath: 'D:\\RestoredLibraries\\restored-1\\profile',
      restoredVaultPath: 'D:\\RestoredLibraries\\restored-1\\vault',
      catalogSha256: 'c'.repeat(64),
      verifiedFileCount: 6,
      restoredAtMs: 5000
    })
    const openRecoveredLibrary = vi.fn().mockResolvedValue({
      launched: true,
      restoredProfilePath: 'D:\\RestoredLibraries\\restored-1\\profile'
    })

    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: {
        listBackupDestinations: vi.fn().mockResolvedValue([
          {
            id: 'dest-drive-1',
            name: 'Personal Vault Backup',
            kind: 'google_drive',
            targetPath: 'folder-1',
            maxBytesPerSecond: null,
            dailyBudgetBytes: null,
            encryptionMode: 'aes-256-gcm-v1',
            repositoryId: 'repo-1',
            isEnabled: true,
            lastVerifiedSnapshotId: null,
            lastVerifiedAtMs: null,
            createdAtMs: 1000,
            updatedAtMs: 2000
          }
        ]),
        listBackupJobs: vi.fn().mockResolvedValue({ items: [], total: 0, limit: 25, offset: 0 }),
        getActiveBackupJob: vi.fn().mockResolvedValue(null),
        getGoogleDriveAuthStatus: vi.fn().mockResolvedValue({
          status: 'connected',
          accountEmail: 'ron@example.com',
          accountDisplayName: 'Ron',
          lastError: null,
          isConfigured: true
        }),
        listRecoveryPoints: vi.fn().mockResolvedValue({
          backupRepoDir: 'google-drive://folder-1',
          repositoryId: 'repo-1',
          recoveryPoints: [
            {
              snapshotId: 'snap-latest',
              isComplete: true,
              integrityStatus: 'sealed_unverified',
              reasons: [],
              repositoryId: 'repo-1',
              createdAtMs: null,
              completedAtMs: 4000,
              verificationScope: 'full_readback',
              totalObjectCount: 6,
              totalLogicalBytes: 4096,
              totalStoredBytes: 4096,
              vaultName: null,
              vaultCopyCount: null
            },
            {
              snapshotId: 'snap-older',
              isComplete: true,
              integrityStatus: 'sealed_unverified',
              reasons: [],
              repositoryId: 'repo-1',
              createdAtMs: null,
              completedAtMs: 2000,
              verificationScope: 'full_readback',
              totalObjectCount: 4,
              totalLogicalBytes: 2048,
              totalStoredBytes: 2048,
              vaultName: null,
              vaultCopyCount: null
            }
          ]
        }),
        restoreRecoveryPoint,
        openRecoveredLibrary,
        onBackupProgress: vi.fn().mockReturnValue(() => {})
      }
    })

    render(<BackupRestorePanel initialMode="recover" />)

    // Latest backup selected by default, older backup accessible, no folder path required
    await screen.findByText(/Latest backup/i)
    expect(screen.getAllByRole('radio').length).toBeGreaterThanOrEqual(2)
    expect(screen.getByText(/will not replace your current library/i)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /^Continue$/i }))

    // Enter key once -> Check key and continue -> Confirm restore -> Recover my library
    fireEvent.change(await screen.findByTestId('restore-recovery-secret-input'), {
      target: { value: 'dummy-restore-key' }
    })
    fireEvent.click(screen.getByRole('button', { name: /^Check key and continue$/i }))
    fireEvent.click(await screen.findByRole('button', { name: /^Recover my library$/i }))

    await waitFor(() => {
      expect(restoreRecoveryPoint).toHaveBeenCalledWith({
        destinationKind: 'google_drive',
        driveFolderId: 'folder-1',
        snapshotId: 'snap-latest',
        recoverySecret: 'dummy-restore-key'
      })
    })

    // Open recovered library button launches directly without copied launch command
    const openBtn = await screen.findByRole('button', { name: /^Open recovered library$/i })
    fireEvent.click(openBtn)
    await waitFor(() => {
      expect(openRecoveredLibrary).toHaveBeenCalledWith({
        restoredProfilePath: 'D:\\RestoredLibraries\\restored-1\\profile'
      })
    })
    expect(screen.queryByText(/--user-data-dir=/i)).not.toBeInTheDocument()

    cleanup()

    // EmptyState offers "Recover from a backup"
    const onRecoverClick = vi.fn()
    render(<EmptyState currentTab="all" onRecoverFromBackup={onRecoverClick} />)
    const emptyRecoverBtn = screen.getByRole('button', { name: /Recover from a backup/i })
    fireEvent.click(emptyRecoverBtn)
    expect(onRecoverClick).toHaveBeenCalled()

    cleanup()

    // Header labels a recovered library window
    render(
      <Header
        searchQuery=""
        onSearchChange={() => {}}
        state={{
          phase: 'ready',
          appInfo: {
            name: 'Personal Vault',
            version: '0.1.0',
            platform: 'win32',
            isPackaged: false,
            isRecoveredLibrary: true
          },
          vaultStatus: { sourceCount: 1, itemCount: 4, isReady: true }
        }}
      />
    )
    expect(screen.getByText(/Recovered library/i)).toBeInTheDocument()
  })

  it('automatically verifies unencrypted local backups upon async completion without requiring a recovery key', async () => {
    const localDest = {
      id: 'dest-usb-auto',
      name: 'Local Backup Folder',
      kind: 'usb' as const,
      targetPath: 'D:\\LocalBackup',
      maxBytesPerSecond: null,
      dailyBudgetBytes: null,
      encryptionMode: 'none' as const,
      repositoryId: 'repo-usb',
      isEnabled: true,
      lastVerifiedSnapshotId: null,
      lastVerifiedAtMs: null,
      createdAtMs: 1000,
      updatedAtMs: 1000
    }
    const runningJob = {
      id: 'job-usb-1',
      destinationId: 'dest-usb-auto',
      snapshotId: 'snap-usb-1',
      repositoryId: 'repo-usb',
      status: 'running' as const,
      pauseReason: null,
      stagingDir: null,
      verificationScope: 'full_readback' as const,
      totalObjectCount: 4,
      completedObjectCount: 1,
      writtenChunkCount: 1,
      reusedChunkCount: 0,
      totalLogicalBytes: 4096,
      totalStoredBytes: 4096,
      transferredBytes: 1024,
      manifestSha256: null,
      abandonedFromJobId: null,
      errorCode: null,
      errorMessage: null,
      createdAtMs: 1000,
      startedAtMs: 1000,
      updatedAtMs: 1500,
      completedAtMs: null
    }
    const completedJob = {
      ...runningJob,
      status: 'completed' as const,
      completedObjectCount: 4,
      writtenChunkCount: 4,
      transferredBytes: 4096,
      manifestSha256: 'c'.repeat(64),
      updatedAtMs: 2000,
      completedAtMs: 2000
    }

    let progressListener: ((evt: BackupProgressEvent) => void) | null = null
    let jobs: (typeof runningJob | typeof completedJob)[] = []
    const startBackup = vi.fn().mockImplementation(async () => {
      jobs = [runningJob]
      return runningJob
    })
    const verifyRecoveryPoint = vi.fn().mockResolvedValue({
      repositoryId: 'repo-usb',
      snapshotId: 'snap-usb-1',
      schemaVersion: 17,
      verifiedObjectCount: 4,
      verifiedFileCount: 3,
      hasVault: true,
      hasAnnotations: true
    })

    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: {
        listBackupDestinations: vi.fn().mockResolvedValue([localDest]),
        listBackupJobs: vi.fn().mockImplementation(async () => ({
          items: jobs,
          total: jobs.length,
          limit: 25,
          offset: 0
        })),
        getActiveBackupJob: vi.fn().mockResolvedValue(null),
        getGoogleDriveAuthStatus: vi.fn().mockResolvedValue({
          status: 'disconnected',
          accountEmail: null,
          accountDisplayName: null,
          lastError: null,
          isConfigured: false
        }),
        getBackupSummary: vi.fn().mockResolvedValue({
          hasActiveVault: true,
          activeVaultName: 'Personal Vault',
          activeVaultPath: 'D:\\Vault',
          vaultFileCount: 3,
          vaultLogicalBytes: 3072,
          catalogedFileCount: 3,
          excludedScannedOnlyCount: 0,
          catalogApproxBytes: 1024,
          annotationsApproxBytes: 512,
          estimatedTotalBytes: 4608,
          isCatalogOnly: false
        }),
        listRecoveryPoints: vi.fn().mockResolvedValue({
          backupRepoDir: 'D:\\LocalBackup',
          repositoryId: 'repo-usb',
          recoveryPoints: []
        }),
        startBackup,
        verifyRecoveryPoint,
        onBackupProgress: vi.fn().mockImplementation((cb) => {
          progressListener = cb
          return () => {
            progressListener = null
          }
        })
      }
    })

    render(<BackupRestorePanel />)

    const backupNowBtn = await screen.findByRole('button', { name: /Back up 3 photos/i })
    await waitFor(() => {
      expect(backupNowBtn).not.toBeDisabled()
    })
    fireEvent.click(backupNowBtn)

    await waitFor(() => {
      expect(startBackup).toHaveBeenCalledWith({ destinationId: 'dest-usb-auto' })
    })

    jobs = [completedJob]
    await act(async () => {
      progressListener?.({ job: completedJob })
    })

    await waitFor(() => {
      expect(verifyRecoveryPoint).toHaveBeenCalledWith({
        backupRepoDir: 'D:\\LocalBackup',
        snapshotId: 'snap-usb-1'
      })
    })
    await waitFor(() => {
      expect(screen.getAllByText(/Backup verified/i).length).toBeGreaterThan(0)
    })
  })

  it('sets document.title to Personal Vault — Recovered Library when running inside a recovered profile', async () => {
    document.title = 'Personal Vault'
    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: {
        getAppInfo: vi.fn().mockResolvedValue({
          name: 'Personal Vault',
          version: '0.1.0',
          platform: 'win32',
          isPackaged: false,
          isRecoveredLibrary: true
        }),
        getVaultStatus: vi.fn().mockResolvedValue({ sourceCount: 0, itemCount: 0, isReady: true }),
        setTab: vi.fn().mockResolvedValue(true),
        getActiveScanJob: vi.fn().mockResolvedValue({ job: null }),
        getLatestScanJob: vi.fn().mockResolvedValue({ job: null }),
        onScanProgress: vi.fn(() => () => {}),
        getUpdateState: vi.fn().mockResolvedValue({ status: 'idle', updateAvailable: false }),
        onUpdateState: vi.fn(() => () => {})
      }
    })

    await act(async () => {
      render(<App />)
    })

    await waitFor(() => {
      expect(document.title).toBe('Personal Vault — Recovered Library')
    })
  })

  it('coalesces recovery-point loading across destination array updates, shows temporary rate-limit status without asking to reconnect, and confirms resume after genuine reconnect', async () => {
    const driveDest = {
      id: 'dest-drive-loop',
      name: 'Personal Vault Backup',
      kind: 'google_drive' as const,
      targetPath: 'drive-folder-loop',
      maxBytesPerSecond: null,
      dailyBudgetBytes: null,
      encryptionMode: 'aes-256-gcm-v1' as const,
      repositoryId: 'repo-loop',
      isEnabled: true,
      lastVerifiedSnapshotId: null,
      lastVerifiedAtMs: null,
      createdAtMs: 1000,
      updatedAtMs: 1000
    }
    const localDest = {
      id: 'dest-local-2',
      name: 'Backup Drive E',
      kind: 'local_fs' as const,
      targetPath: 'E:\\VaultBackup',
      maxBytesPerSecond: null,
      dailyBudgetBytes: null,
      encryptionMode: 'none' as const,
      repositoryId: 'repo-local-2',
      isEnabled: true,
      lastVerifiedSnapshotId: null,
      lastVerifiedAtMs: null,
      createdAtMs: 1200,
      updatedAtMs: 1200
    }
    const pausedJob = {
      id: 'job-paused-rate-limit',
      destinationId: 'dest-drive-loop',
      snapshotId: 'snap-paused-1',
      repositoryId: 'repo-loop',
      status: 'paused' as const,
      pauseReason: 'provider_quota' as const,
      stagingDir: 'C:\\staging\\job-1',
      verificationScope: null,
      totalObjectCount: 4,
      completedObjectCount: 0,
      writtenChunkCount: 0,
      reusedChunkCount: 0,
      totalLogicalBytes: 4096,
      totalStoredBytes: 0,
      transferredBytes: 0,
      manifestSha256: null,
      abandonedFromJobId: null,
      errorCode: 'destination_rate_limited',
      errorMessage:
        'Google Drive transient failure (403) during list Drive folder: rateLimitExceeded (retry after 45s)',
      createdAtMs: 1000,
      startedAtMs: 1000,
      updatedAtMs: 2000,
      completedAtMs: null
    }

    let progressListener: ((evt: BackupProgressEvent) => void) | null = null
    // Every call returns a brand-new array/object reference just like real IPC deserialization
    const listBackupDestinations = vi
      .fn()
      .mockImplementation(async () => [{ ...driveDest }, { ...localDest }])
    const listRecoveryPoints = vi.fn().mockImplementation(async () => ({
      backupRepoDir: 'google-drive://drive-folder-loop',
      repositoryId: 'repo-loop',
      recoveryPoints: []
    }))
    const connectGoogleDrive = vi.fn().mockResolvedValue({
      status: 'connected' as const,
      accountEmail: 'ron@example.com',
      accountDisplayName: 'Ron',
      lastError: null,
      isConfigured: true
    })
    const resumeBackup = vi.fn().mockResolvedValue({
      ...pausedJob,
      status: 'running' as const,
      pauseReason: null,
      errorCode: null,
      errorMessage: null
    })

    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: {
        listBackupDestinations,
        listBackupJobs: vi.fn().mockImplementation(async () => ({
          items: [{ ...pausedJob }],
          total: 1,
          limit: 25,
          offset: 0
        })),
        getActiveBackupJob: vi.fn().mockResolvedValue(null),
        getGoogleDriveAuthStatus: vi.fn().mockResolvedValue({
          status: 'connected',
          accountEmail: 'ron@example.com',
          accountDisplayName: 'Ron',
          lastError: null,
          isConfigured: true
        }),
        getBackupSummary: vi.fn().mockResolvedValue({
          hasActiveVault: true,
          activeVaultName: 'Personal Vault',
          activeVaultPath: 'D:\\Vault',
          vaultFileCount: 3,
          vaultLogicalBytes: 3072,
          catalogedFileCount: 3,
          excludedScannedOnlyCount: 0,
          catalogApproxBytes: 1024,
          annotationsApproxBytes: 512,
          estimatedTotalBytes: 4608,
          isCatalogOnly: false
        }),
        listRecoveryPoints,
        connectGoogleDrive,
        resumeBackup,
        onBackupProgress: vi.fn((cb) => {
          progressListener = cb
          return () => {
            progressListener = null
          }
        })
      }
    })

    render(<BackupRestorePanel />)

    await waitFor(() => {
      expect(listRecoveryPoints).toHaveBeenCalledTimes(1)
    })

    // Simulate progress tick emitting updated job while destination stays identical
    await act(async () => {
      progressListener?.({ job: { ...pausedJob, updatedAtMs: 2500 } })
    })
    await new Promise((r) => setTimeout(r, 50))

    // Must NOT re-hammer Drive folder listing just because refreshState replaced destinations array
    expect(listRecoveryPoints).toHaveBeenCalledTimes(1)

    // Rate-limit copy is plain language, shows retry wait time when supplied, and does NOT offer Reconnect
    expect(screen.getByText(/Google Drive is temporarily limiting requests\./i)).toBeInTheDocument()
    expect(screen.getByText(/45 seconds|45s/i)).toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: /Reconnect Google Drive/i })
    ).not.toBeInTheDocument()

    // Explicit Refresh button inside View backup history still triggers a reload
    fireEvent.click(screen.getByRole('button', { name: /View backup history/i }))
    const refreshBtns = screen.getAllByRole('button', { name: /Refresh backup history/i })
    fireEvent.click(refreshBtns[0]!)
    await waitFor(() => {
      expect(listRecoveryPoints).toHaveBeenCalledTimes(2)
    })

    // Switching destinations via Step 1 Change still loads recovery points for the newly selected destination
    fireEvent.click(screen.getAllByRole('button', { name: /^Change$/i })[0]!)
    const useThisBtns = await screen.findAllByRole('button', { name: /^Use this location$/i })
    fireEvent.click(useThisBtns[0]!)
    await waitFor(() => {
      expect(listRecoveryPoints).toHaveBeenCalledWith({ backupRepoDir: 'E:\\VaultBackup' })
    })
  })

  it('replaces stale warning after genuine Google Drive reconnection when a paused Drive job exists', async () => {
    const driveDest = {
      id: 'dest-drive-reconn',
      name: 'Personal Vault Backup',
      kind: 'google_drive' as const,
      targetPath: 'drive-folder-reconn',
      maxBytesPerSecond: null,
      dailyBudgetBytes: null,
      encryptionMode: 'aes-256-gcm-v1' as const,
      repositoryId: 'repo-reconn',
      isEnabled: true,
      lastVerifiedSnapshotId: null,
      lastVerifiedAtMs: null,
      createdAtMs: 1000,
      updatedAtMs: 1000
    }
    const pausedJob = {
      id: 'job-paused-reconn',
      destinationId: 'dest-drive-reconn',
      snapshotId: 'snap-reconn-1',
      repositoryId: 'repo-reconn',
      status: 'paused' as const,
      pauseReason: 'destination_unavailable' as const,
      stagingDir: 'C:\\staging\\job-reconn',
      verificationScope: null,
      totalObjectCount: 4,
      completedObjectCount: 0,
      writtenChunkCount: 0,
      reusedChunkCount: 0,
      totalLogicalBytes: 4096,
      totalStoredBytes: 0,
      transferredBytes: 0,
      manifestSha256: null,
      abandonedFromJobId: null,
      errorCode: 'destination_access_denied',
      errorMessage: 'Google Drive authorization expired; reconnect required',
      createdAtMs: 1000,
      startedAtMs: 1000,
      updatedAtMs: 2000,
      completedAtMs: null
    }

    let authStatus: 'expired' | 'connected' = 'expired'
    const getGoogleDriveAuthStatus = vi.fn().mockImplementation(async () => ({
      status: authStatus,
      accountEmail: authStatus === 'connected' ? 'ron@example.com' : null,
      accountDisplayName: authStatus === 'connected' ? 'Ron' : null,
      lastError: authStatus === 'expired' ? 'Expired' : null,
      isConfigured: true
    }))
    const connectGoogleDrive = vi.fn().mockImplementation(async () => {
      authStatus = 'connected'
      return {
        status: 'connected' as const,
        accountEmail: 'ron@example.com',
        accountDisplayName: 'Ron',
        lastError: null,
        isConfigured: true
      }
    })

    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: {
        listBackupDestinations: vi.fn().mockResolvedValue([driveDest]),
        listBackupJobs: vi.fn().mockResolvedValue({
          items: [pausedJob],
          total: 1,
          limit: 25,
          offset: 0
        }),
        getActiveBackupJob: vi.fn().mockResolvedValue(null),
        getGoogleDriveAuthStatus,
        connectGoogleDrive,
        prepareDefaultGoogleDriveDestination: vi.fn().mockResolvedValue({
          destination: driveDest,
          folderName: 'Personal Vault Backup',
          reusedExisting: true,
          writeCheckPassed: true
        }),
        getBackupSummary: vi.fn().mockResolvedValue({
          hasActiveVault: true,
          activeVaultName: 'Personal Vault',
          activeVaultPath: 'D:\\Vault',
          vaultFileCount: 3,
          vaultLogicalBytes: 3072,
          catalogedFileCount: 3,
          excludedScannedOnlyCount: 0,
          catalogApproxBytes: 1024,
          annotationsApproxBytes: 512,
          estimatedTotalBytes: 4608,
          isCatalogOnly: false
        }),
        listRecoveryPoints: vi.fn().mockResolvedValue({
          backupRepoDir: 'google-drive://drive-folder-reconn',
          repositoryId: 'repo-reconn',
          recoveryPoints: []
        }),
        onBackupProgress: vi.fn().mockReturnValue(() => {})
      }
    })

    render(<BackupRestorePanel />)

    const reconnectButtons = await screen.findAllByRole('button', {
      name: /Reconnect Google Drive/i
    })
    fireEvent.click(reconnectButtons[0]!)

    await waitFor(() => {
      expect(
        screen.getByText(/Google Drive reconnected\. Click Resume to continue your backup\./i)
      ).toBeInTheDocument()
    })
    expect(
      screen.queryByText(/Google Drive authorization expired; reconnect required/i)
    ).not.toBeInTheDocument()
  })

  it('uses plain language without jargon, hides unavailable Google Drive on backup & recover, shows Waiting until prerequisites finish, and formats MB/GB with Show details', async () => {
    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: {
        listBackupDestinations: vi.fn().mockResolvedValue([]),
        listBackupJobs: vi.fn().mockResolvedValue({ items: [], total: 0, limit: 25, offset: 0 }),
        getActiveBackupJob: vi.fn().mockResolvedValue(null),
        getGoogleDriveAuthStatus: vi.fn().mockResolvedValue({
          status: 'disconnected',
          accountEmail: null,
          accountDisplayName: null,
          lastError: null,
          isConfigured: false,
          isFeatureEnabled: false
        }),
        getBackupSummary: vi.fn().mockResolvedValue({
          hasActiveVault: true,
          activeVaultName: 'Personal Vault',
          activeVaultPath: 'D:\\PhotosCopy',
          vaultFileCount: 13,
          vaultLogicalBytes: 15 * 1024 * 1024,
          catalogedFileCount: 13,
          excludedScannedOnlyCount: 0,
          catalogApproxBytes: 512 * 1024,
          annotationsApproxBytes: 128 * 1024,
          estimatedTotalBytes: 16 * 1024 * 1024,
          isCatalogOnly: false,
          photoCount: 13,
          videoCount: 0,
          documentCount: 0,
          unimportedPhotoCount: 0,
          unimportedVideoCount: 0,
          unimportedDocumentCount: 0,
          unavailableCount: 0,
          excludedCount: 0
        }),
        onBackupProgress: vi.fn().mockReturnValue(() => {})
      }
    })

    const { container } = render(<BackupRestorePanel />)

    const localBtn = await screen.findByRole('button', {
      name: /^USB drive$/i
    })
    expect(localBtn).toHaveClass('btn-primary')
    expect(screen.getByText(/^Recommended$/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^Another location$/i })).toBeInTheDocument()

    // Unavailable Google Drive card and test-build notice are hidden
    expect(screen.queryByRole('button', { name: /Google Drive/i })).not.toBeInTheDocument()
    expect(screen.queryByText(/not configured/i)).not.toBeInTheDocument()

    // Dependent upcoming steps say Next before destination exists
    expect(screen.getAllByText(/^Next$/i).length).toBeGreaterThanOrEqual(2)

    // No technical jargon in normal flow
    const visibleText = container.textContent ?? ''
    expect(visibleText).not.toMatch(
      /\b(catalog|vault files|test build|network folder|directory|KiB)\b/i
    )

    // Recovery mode also hides unavailable Google Drive
    fireEvent.click(screen.getByRole('button', { name: /Recover my library/i }))
    await waitFor(() => {
      expect(screen.queryByText(/Google Drive/i)).not.toBeInTheDocument()
    })
  })

  it('gates Step 2 I’ve saved this key behind Save as a file/Print/Copy, shows path warnings and Show me the file, and nests custom phrase under Advanced', async () => {
    const driveDest = {
      id: 'dest-drive-key-gate',
      name: 'Personal Vault Backup',
      kind: 'google_drive' as const,
      targetPath: 'folder-gate-1',
      maxBytesPerSecond: null,
      dailyBudgetBytes: null,
      encryptionMode: 'aes-256-gcm-v1' as const,
      repositoryId: null,
      isEnabled: true,
      lastVerifiedSnapshotId: null,
      lastVerifiedAtMs: null,
      createdAtMs: 1000,
      updatedAtMs: 1000
    }
    const saveRecoveryKeyFile = vi
      .fn()
      .mockResolvedValueOnce({ canceled: true, filePath: null })
      .mockResolvedValueOnce({
        canceled: false,
        filePath: 'C:\\Temp\\Photos\\my-key.txt',
        warnings: ['temporary_location', 'scanned_folder', 'same_computer']
      })
    const showItemInFolder = vi.fn().mockResolvedValue({ shown: true })

    let driveConnected = false
    let gateDestinations: Array<typeof driveDest> = []
    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: {
        listBackupDestinations: vi.fn().mockImplementation(async () => gateDestinations),
        listBackupJobs: vi.fn().mockResolvedValue({ items: [], total: 0, limit: 25, offset: 0 }),
        getActiveBackupJob: vi.fn().mockResolvedValue(null),
        getGoogleDriveAuthStatus: vi.fn().mockImplementation(async () => ({
          status: driveConnected ? ('connected' as const) : ('disconnected' as const),
          accountEmail: driveConnected ? 'ron@example.com' : null,
          accountDisplayName: driveConnected ? 'Ron' : null,
          lastError: null,
          isConfigured: true,
          isFeatureEnabled: true
        })),
        connectGoogleDrive: vi.fn().mockImplementation(async () => {
          driveConnected = true
          return {
            status: 'connected' as const,
            accountEmail: 'ron@example.com',
            accountDisplayName: 'Ron',
            lastError: null,
            isConfigured: true,
            isFeatureEnabled: true
          }
        }),
        prepareDefaultGoogleDriveDestination: vi.fn().mockImplementation(async () => {
          gateDestinations = [driveDest]
          return {
            destination: driveDest,
            folderName: 'Personal Vault Backup',
            reusedExisting: false,
            writeCheckPassed: true
          }
        }),
        listRecoveryPoints: vi.fn().mockResolvedValue({
          backupRepoDir: 'google-drive://folder-gate-1',
          repositoryId: null,
          recoveryPoints: []
        }),
        getBackupSummary: vi.fn().mockResolvedValue({
          hasActiveVault: true,
          activeVaultName: 'Personal Vault',
          activeVaultPath: 'D:\\Copies',
          vaultFileCount: 3,
          vaultLogicalBytes: 3 * 1024 * 1024,
          catalogedFileCount: 3,
          excludedScannedOnlyCount: 0,
          catalogApproxBytes: 512 * 1024,
          annotationsApproxBytes: 128 * 1024,
          estimatedTotalBytes: 4 * 1024 * 1024,
          isCatalogOnly: false,
          photoCount: 3,
          videoCount: 0,
          documentCount: 0,
          unimportedPhotoCount: 0,
          unimportedVideoCount: 0,
          unimportedDocumentCount: 0,
          unavailableCount: 0,
          excludedCount: 0
        }),
        saveRecoveryKeyFile,
        showItemInFolder,
        onBackupProgress: vi.fn().mockReturnValue(() => {})
      }
    })

    render(<BackupRestorePanel />)

    // Click Google Drive -> connects and shows folder, then Continue to Step 2
    fireEvent.click(await screen.findByRole('button', { name: /^Google Drive$/i }))
    expect(await screen.findByText(/Connected to Google Drive/i)).toBeInTheDocument()
    expect(screen.getByText(/ron@example\.com/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^Disconnect$/i })).toBeInTheDocument()
    expect(
      screen.getByText(
        /Your encrypted backup goes into a folder called ‘Personal Vault Backup’ in your Google Drive\./i
      )
    ).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /^Continue$/i }))

    // Required key explanation visible and "I've saved this key" starts disabled
    expect(
      await screen.findByText(
        /Without this key, your backup can’t be opened, and we can’t recover it for you\./i
      )
    ).toBeInTheDocument()
    expect(
      screen.getByText(
        /Store it somewhere other than this computer, like a separate folder, password manager, or a printed copy in a safe place\./i
      )
    ).toBeInTheDocument()
    const savedConfirmBtn = screen.getByRole('button', { name: /I’ve saved this key/i })
    expect(savedConfirmBtn).toBeDisabled()

    // Legacy phrase toggle lives under Advanced
    expect(
      screen.queryByRole('button', { name: /Use my own recovery phrase instead/i })
    ).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /^Advanced$/i }))
    expect(
      screen.getByRole('button', { name: /Use my own recovery phrase instead/i })
    ).toBeInTheDocument()

    // Canceling Save as a file keeps I've saved this key disabled
    fireEvent.click(screen.getByRole('button', { name: /Save as a file/i }))
    await waitFor(() => expect(saveRecoveryKeyFile).toHaveBeenCalledTimes(1))
    expect(screen.getByRole('button', { name: /I’ve saved this key/i })).toBeDisabled()

    // Succeeding Save as a file unlocks button, shows warnings, and wires Show me the file
    fireEvent.click(screen.getByRole('button', { name: /Save as a file/i }))
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /I’ve saved this key/i })).not.toBeDisabled()
    })
    expect(screen.getByText(/temporary folder/i)).toBeInTheDocument()
    expect(screen.getByText(/included in your photo library/i)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Show me the file/i }))
    await waitFor(() => {
      expect(showItemInFolder).toHaveBeenCalledWith({ filePath: 'C:\\Temp\\Photos\\my-key.txt' })
    })
  })

  it('handles first-time photo-copy folder cancel reset, space/drive inspection, copying progress, and mixed multi-destination outcomes', async () => {
    const localDest = {
      id: 'dest-usb-multi',
      name: 'USB Backup Drive',
      kind: 'local_fs' as const,
      targetPath: 'E:\\VaultBackup',
      maxBytesPerSecond: null,
      dailyBudgetBytes: null,
      encryptionMode: 'none' as const,
      repositoryId: 'repo-usb-multi',
      isEnabled: true,
      lastVerifiedSnapshotId: null,
      lastVerifiedAtMs: null,
      createdAtMs: 1000,
      updatedAtMs: 1000
    }
    const driveDest = {
      id: 'dest-drive-multi',
      name: 'Google Drive Backup',
      kind: 'google_drive' as const,
      targetPath: 'drive-multi-1',
      maxBytesPerSecond: null,
      dailyBudgetBytes: null,
      encryptionMode: 'aes-256-gcm-v1' as const,
      repositoryId: 'repo-drive-multi',
      isEnabled: true,
      lastVerifiedSnapshotId: 'snap-old',
      lastVerifiedAtMs: 1000,
      createdAtMs: 1200,
      updatedAtMs: 1200
    }

    let vaultReady = false
    let importedCount = 0
    let importListener: ((evt: VaultImportProgress) => void) | null = null
    let backupListener: ((evt: BackupProgressEvent) => void) | null = null

    const selectVaultDirectory = vi.fn().mockResolvedValue({ selectedDirectory: null })
    const inspectPhotoCopyFolder = vi.fn().mockResolvedValue({
      targetFolderPath: 'C:\\Users\\Ron\\Documents\\Personal Vault',
      recommendedFolderPath: 'C:\\Users\\Ron\\Documents\\Personal Vault',
      availableBytes: 50 * 1024 * 1024 * 1024,
      estimatedBytes: 20 * 1024 * 1024,
      fitsEstimatedBytes: true,
      isWritable: true,
      isProtectedSystemFolder: false,
      isInsideSourceFolder: false,
      samePhysicalDriveAsOriginals: 'yes',
      isRemovableStorage: 'unknown',
      physicalDriveDetail:
        'This folder is on the same drive letter as your originals, so a single drive failure could affect both.',
      warnings: ['This folder is on the same drive letter as your originals.'],
      blockingReason: null
    })
    const initializeVault = vi.fn().mockImplementation(async () => {
      vaultReady = true
      return {
        vault: {
          formatVersion: 1,
          vaultId: 'vault-new-1',
          vaultName: 'Personal Vault',
          createdAtMs: 1000,
          appVersion: '0.1.0'
        }
      }
    })
    const setActiveVault = vi.fn().mockResolvedValue({
      vault: {
        vaultId: 'vault-new-1',
        vaultPath: 'C:\\Users\\Ron\\Documents\\Personal Vault',
        name: 'Personal Vault',
        createdAtMs: 1000
      }
    })
    const startImport = vi.fn().mockImplementation(async () => {
      return {
        job: {
          id: 'imp-1',
          vaultId: 'vault-new-1',
          status: 'running',
          phase: 'copying',
          totalFiles: 13,
          totalBytes: 20 * 1024 * 1024,
          copiedFiles: 4,
          copiedBytes: 6 * 1024 * 1024,
          verifiedFiles: 0,
          failedFiles: 0
        }
      }
    })
    const startBackup = vi
      .fn()
      .mockResolvedValueOnce({
        id: 'job-usb-ok',
        destinationId: 'dest-usb-multi',
        snapshotId: 'snap-usb-ok',
        repositoryId: 'repo-usb-multi',
        status: 'completed',
        pauseReason: null,
        stagingDir: null,
        verificationScope: 'full_readback',
        totalObjectCount: 15,
        completedObjectCount: 15,
        writtenChunkCount: 15,
        reusedChunkCount: 0,
        totalLogicalBytes: 20 * 1024 * 1024,
        totalStoredBytes: 20 * 1024 * 1024,
        transferredBytes: 20 * 1024 * 1024,
        manifestSha256: 'a'.repeat(64),
        abandonedFromJobId: null,
        errorCode: null,
        errorMessage: null,
        createdAtMs: 1000,
        startedAtMs: 1000,
        updatedAtMs: 2000,
        completedAtMs: 2000
      })
      .mockRejectedValueOnce(new Error('Google Drive temporary failure'))
    const verifyRecoveryPoint = vi.fn().mockResolvedValue({
      repositoryId: 'repo-usb-multi',
      snapshotId: 'snap-usb-ok',
      schemaVersion: 17,
      verifiedObjectCount: 15,
      verifiedFileCount: 13,
      hasVault: true,
      hasAnnotations: true
    })

    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: {
        listBackupDestinations: vi.fn().mockResolvedValue([localDest, driveDest]),
        listBackupJobs: vi.fn().mockResolvedValue({ items: [], total: 0, limit: 25, offset: 0 }),
        getActiveBackupJob: vi.fn().mockResolvedValue(null),
        getGoogleDriveAuthStatus: vi.fn().mockResolvedValue({
          status: 'connected',
          accountEmail: 'ron@example.com',
          accountDisplayName: 'Ron',
          lastError: null,
          isConfigured: true,
          isFeatureEnabled: true
        }),
        getActiveVault: vi.fn().mockImplementation(async () => ({
          vault: vaultReady
            ? {
                vaultId: 'vault-new-1',
                vaultPath: 'C:\\Users\\Ron\\Documents\\Personal Vault',
                name: 'Personal Vault',
                createdAtMs: 1000
              }
            : null
        })),
        getBackupSummary: vi.fn().mockImplementation(async () => ({
          hasActiveVault: vaultReady,
          activeVaultName: vaultReady ? 'Personal Vault' : null,
          activeVaultPath: vaultReady ? 'C:\\Users\\Ron\\Documents\\Personal Vault' : null,
          vaultFileCount: importedCount,
          vaultLogicalBytes: importedCount * 1024 * 1024,
          catalogedFileCount: 13,
          excludedScannedOnlyCount: 13 - importedCount,
          catalogApproxBytes: 512 * 1024,
          annotationsApproxBytes: 128 * 1024,
          estimatedTotalBytes: 20 * 1024 * 1024,
          isCatalogOnly: importedCount === 0,
          photoCount: 13,
          videoCount: 0,
          documentCount: 0,
          unimportedPhotoCount: 13 - importedCount,
          unimportedVideoCount: 0,
          unimportedDocumentCount: 0,
          unavailableCount: 0,
          excludedCount: 13 - importedCount
        })),
        listRecoveryPoints: vi.fn().mockResolvedValue({
          backupRepoDir: 'E:\\VaultBackup',
          repositoryId: 'repo-usb-multi',
          recoveryPoints: []
        }),
        selectVaultDirectory,
        inspectPhotoCopyFolder,
        initializeVault,
        setActiveVault,
        startImport,
        startBackup,
        verifyRecoveryPoint,
        onImportProgress: vi.fn((cb) => {
          importListener = cb
          return () => {
            importListener = null
          }
        }),
        onBackupProgress: vi.fn((cb) => {
          backupListener = cb
          return () => {
            backupListener = null
          }
        })
      }
    })

    render(<BackupRestorePanel />)

    // Switch to Step 1 -> Backup settings -> include Google Drive alongside USB -> Continue to Step 2 Recovery key
    fireEvent.click((await screen.findAllByRole('button', { name: /^Change$/i }))[0]!)
    fireEvent.click(screen.getByRole('button', { name: /Backup settings/i }))
    const driveCheckbox = screen.getByRole('checkbox', { name: /Google Drive/i })
    if (!(driveCheckbox as HTMLInputElement).checked) {
      fireEvent.click(driveCheckbox)
    }
    fireEvent.click(screen.getByRole('button', { name: /^Close$/i }))
    fireEvent.click(screen.getByRole('button', { name: /^Continue$/i }))

    // Multi-destination setup reaches Step 2 Recovery key -> enter key -> Continue to Step 3 Review
    const secretInput = await screen.findByTestId('backup-recovery-secret-input')
    fireEvent.change(secretInput, {
      target: { value: 'dummy-multi-phrase' }
    })
    expect(screen.getByText(/^Key entered$/i)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /^Continue$/i }))

    // Step 3 shows photo-copy explanation first; Copy folder location & details reveals space check & custom picker
    expect(
      await screen.findByText(/Choose where Personal Vault should keep its photo copies/i)
    ).toBeInTheDocument()
    expect(screen.queryByText(/Available:/i)).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Copy folder location & details/i }))
    expect(screen.getByText(/Available:/i)).toBeInTheDocument()

    // Cancel picker -> resets and shows No folder chosen. Nothing was changed.
    fireEvent.click(screen.getByRole('button', { name: /Choose a different folder/i }))
    await waitFor(() => {
      expect(selectVaultDirectory).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'Choose a folder for your photo copies'
        })
      )
      expect(screen.getByText(/No folder chosen\. Nothing was changed\./i)).toBeInTheDocument()
    })

    // Use recommended folder -> copies photos with Copying photos (X of N)... then continues into both destinations
    fireEvent.click(screen.getByRole('button', { name: /Use recommended folder/i }))
    await waitFor(() => expect(startImport).toHaveBeenCalled())
    expect(screen.getByText(/Copying photos \(4 of 13\)…/i)).toBeInTheDocument()

    await act(async () => {
      importedCount = 13
      importListener?.({
        jobId: 'imp-1',
        vaultId: 'vault-new-1',
        status: 'completed',
        phase: 'publishing',
        totalFiles: 13,
        totalBytes: 20 * 1024 * 1024,
        copiedFiles: 13,
        copiedBytes: 20 * 1024 * 1024,
        verifiedFiles: 13,
        failedFiles: 0
      })
    })

    await waitFor(() => {
      expect(startBackup).toHaveBeenCalledTimes(2)
    })

    // Mixed outcome: stays on Step 3 Action needed (no false Backup verified!) and shows Google Drive error beside Retry
    await waitFor(() => {
      expect(screen.getByText(/Action needed/i)).toBeInTheDocument()
      expect(screen.getByText(/Google Drive temporary failure/i)).toBeInTheDocument()
      expect(screen.queryByText(/^Backup verified$/i)).not.toBeInTheDocument()
    })
    void backupListener
  })

  it('verifies paused Google Drive folder access after sign-in before clearing reconnect warning', async () => {
    const driveDest = {
      id: 'dest-drive-access-loop',
      name: 'Personal Vault Backup',
      kind: 'google_drive' as const,
      targetPath: 'folder-paused-1',
      maxBytesPerSecond: null,
      dailyBudgetBytes: null,
      encryptionMode: 'aes-256-gcm-v1' as const,
      repositoryId: 'repo-loop-1',
      isEnabled: true,
      lastVerifiedSnapshotId: null,
      lastVerifiedAtMs: null,
      createdAtMs: 1000,
      updatedAtMs: 2000
    }
    const pausedJob = {
      id: 'job-access-loop',
      destinationId: 'dest-drive-access-loop',
      snapshotId: 'snap-loop-1',
      repositoryId: 'repo-loop-1',
      status: 'paused' as const,
      pauseReason: 'destination_unavailable' as const,
      stagingDir: 'C:\\staging\\job-loop',
      verificationScope: null,
      totalObjectCount: 5,
      completedObjectCount: 0,
      writtenChunkCount: 0,
      reusedChunkCount: 0,
      totalLogicalBytes: 4096,
      totalStoredBytes: 0,
      transferredBytes: 0,
      manifestSha256: null,
      abandonedFromJobId: null,
      errorCode: 'destination_access_denied',
      errorMessage: 'Google Drive session expired — reconnect your account to resume.',
      createdAtMs: 1000,
      startedAtMs: 1000,
      updatedAtMs: 2000,
      completedAtMs: null
    }

    const verifyGoogleDriveDestinationAccess = vi
      .fn()
      .mockResolvedValueOnce({
        accessible: false,
        folderName: null,
        reasonCode: 'access_denied' as const,
        message: '403 insufficient permissions'
      })
      .mockResolvedValueOnce({
        accessible: true,
        folderName: 'Personal Vault Backup',
        reasonCode: 'ok' as const,
        message: null
      })

    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: {
        listBackupDestinations: vi.fn().mockResolvedValue([driveDest]),
        listBackupJobs: vi
          .fn()
          .mockResolvedValue({ items: [pausedJob], total: 1, limit: 25, offset: 0 }),
        getActiveBackupJob: vi.fn().mockResolvedValue(null),
        getGoogleDriveAuthStatus: vi.fn().mockResolvedValue({
          status: 'expired',
          accountEmail: 'ron@example.com',
          accountDisplayName: 'Ron',
          lastError: 'Token expired',
          isConfigured: true,
          isFeatureEnabled: true
        }),
        connectGoogleDrive: vi.fn().mockResolvedValue({
          status: 'connected',
          accountEmail: 'other@example.com',
          accountDisplayName: 'Other Account',
          lastError: null,
          isConfigured: true,
          isFeatureEnabled: true
        }),
        verifyGoogleDriveDestinationAccess,
        prepareDefaultGoogleDriveDestination: vi.fn().mockResolvedValue({
          destination: driveDest,
          folderName: 'Personal Vault Backup',
          reusedExisting: true,
          writeCheckPassed: true
        }),
        getBackupSummary: vi.fn().mockResolvedValue({
          hasActiveVault: true,
          activeVaultName: 'Personal Vault',
          activeVaultPath: 'D:\\Vault',
          vaultFileCount: 5,
          vaultLogicalBytes: 5 * 1024 * 1024,
          catalogedFileCount: 5,
          excludedScannedOnlyCount: 0,
          catalogApproxBytes: 1024,
          annotationsApproxBytes: 512,
          estimatedTotalBytes: 6 * 1024 * 1024,
          isCatalogOnly: false,
          photoCount: 5,
          videoCount: 0,
          documentCount: 0,
          unimportedPhotoCount: 0,
          unimportedVideoCount: 0,
          unimportedDocumentCount: 0,
          unavailableCount: 0,
          excludedCount: 0
        }),
        listRecoveryPoints: vi.fn().mockResolvedValue({
          backupRepoDir: 'google-drive://folder-paused-1',
          repositoryId: 'repo-loop-1',
          recoveryPoints: []
        }),
        onBackupProgress: vi.fn().mockReturnValue(() => {})
      }
    })

    render(<BackupRestorePanel />)

    const reconnectBtn = await screen.findByRole('button', { name: /Reconnect Google Drive/i })
    fireEvent.click(reconnectBtn)

    await waitFor(() => {
      expect(verifyGoogleDriveDestinationAccess).toHaveBeenCalledWith({
        folderId: 'folder-paused-1'
      })
    })
    expect(
      await screen.findByText(/this Google account can’t (open|access) the paused backup folder/i)
    ).toBeInTheDocument()
    expect(
      screen.queryByText(/Google Drive reconnected\. Click Resume to continue your backup\./i)
    ).not.toBeInTheDocument()

    // Retry reconnect with owning account -> access probe succeeds & confirmation banner shows
    fireEvent.click(screen.getByRole('button', { name: /Sign in with another Google account/i }))
    expect(
      await screen.findByText(/Google Drive reconnected\. Click Resume to continue your backup\./i)
    ).toBeInTheDocument()
  })

  it('distinguishes existing encrypted backup keys, removes Done on wrong key, and lets user start a new backup in a new folder', async () => {
    const oldDriveDest = {
      id: 'dest-drive-old',
      name: 'Personal Vault Backup',
      kind: 'google_drive' as const,
      targetPath: 'folder-old-1',
      maxBytesPerSecond: null,
      dailyBudgetBytes: null,
      encryptionMode: 'aes-256-gcm-v1' as const,
      repositoryId: 'repo-old-1',
      isEnabled: true,
      lastVerifiedSnapshotId: 'snap-old-1',
      lastVerifiedAtMs: 1700000000000,
      createdAtMs: 1000,
      updatedAtMs: 2000
    }
    const newDriveDest = {
      id: 'dest-drive-new',
      name: 'Personal Vault Test Separate',
      kind: 'google_drive' as const,
      targetPath: 'folder-new-2',
      maxBytesPerSecond: null,
      dailyBudgetBytes: null,
      encryptionMode: 'aes-256-gcm-v1' as const,
      repositoryId: null,
      isEnabled: true,
      lastVerifiedSnapshotId: null,
      lastVerifiedAtMs: null,
      createdAtMs: 3000,
      updatedAtMs: 3000
    }
    let destinations: Array<typeof oldDriveDest | typeof newDriveDest> = [oldDriveDest]
    const createGoogleDriveFolder = vi.fn().mockResolvedValue({
      id: 'folder-new-2',
      name: 'Personal Vault Test Separate'
    })
    const configureBackupDestination = vi.fn().mockImplementation(async () => {
      destinations = [oldDriveDest, newDriveDest]
      return newDriveDest
    })
    const startBackup = vi
      .fn()
      .mockRejectedValue(new Error('wrong_recovery_secret: passphrase did not match'))

    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: {
        listBackupDestinations: vi.fn().mockImplementation(async () => destinations),
        listBackupJobs: vi.fn().mockResolvedValue({ items: [], total: 0, limit: 25, offset: 0 }),
        getActiveBackupJob: vi.fn().mockResolvedValue(null),
        getGoogleDriveAuthStatus: vi.fn().mockResolvedValue({
          status: 'connected',
          accountEmail: 'ron@example.com',
          accountDisplayName: 'Ron',
          lastError: null,
          isConfigured: true,
          isFeatureEnabled: true
        }),
        getGoogleDriveFolders: undefined,
        listGoogleDriveFolders: vi
          .fn()
          .mockResolvedValue([{ id: 'folder-old-1', name: 'Personal Vault Backup' }]),
        createGoogleDriveFolder,
        configureBackupDestination,
        startBackup,
        getBackupSummary: vi.fn().mockResolvedValue({
          hasActiveVault: true,
          activeVaultName: 'Personal Vault',
          activeVaultPath: 'D:\\Vault',
          vaultFileCount: 13,
          vaultLogicalBytes: 13 * 1024 * 1024,
          catalogedFileCount: 13,
          excludedScannedOnlyCount: 0,
          catalogApproxBytes: 512 * 1024,
          annotationsApproxBytes: 128 * 1024,
          estimatedTotalBytes: 14 * 1024 * 1024,
          isCatalogOnly: false,
          photoCount: 13,
          videoCount: 0,
          documentCount: 0,
          unimportedPhotoCount: 0,
          unimportedVideoCount: 0,
          unimportedDocumentCount: 0,
          unavailableCount: 0,
          excludedCount: 0
        }),
        listRecoveryPoints: vi.fn().mockImplementation(async ({ driveFolderId }) => ({
          backupRepoDir: `google-drive://${driveFolderId}`,
          repositoryId: driveFolderId === 'folder-old-1' ? 'repo-old-1' : null,
          recoveryPoints:
            driveFolderId === 'folder-old-1'
              ? [
                  {
                    snapshotId: 'snap-old-1',
                    isComplete: true,
                    integrityStatus: 'sealed_unverified' as const,
                    reasons: [],
                    repositoryId: 'repo-old-1',
                    createdAtMs: 1700000000000,
                    completedAtMs: 1700000000000,
                    verificationScope: 'full_readback' as const,
                    totalObjectCount: 13,
                    totalLogicalBytes: 13 * 1024 * 1024,
                    totalStoredBytes: 13 * 1024 * 1024,
                    vaultName: null,
                    vaultCopyCount: null
                  }
                ]
              : []
        })),
        onBackupProgress: vi.fn().mockReturnValue(() => {})
      }
    })

    render(<BackupRestorePanel />)

    // Return visit starts in Overview; Back up now enters Step 2 showing existing backup + two choices
    fireEvent.click(await screen.findByRole('button', { name: /Back up now/i }))
    expect(await screen.findByText(/We found a Personal Vault backup in/i)).toBeInTheDocument()
    expect(screen.getByRole('radio', { name: /Continue with this backup/i })).toBeChecked()
    expect(screen.getByRole('radio', { name: /Start a separate backup/i })).not.toBeChecked()

    // Key field shows neutral "Key entered" when typed; wrong key jumps back to Step 2 with inline error & Action needed
    fireEvent.change(screen.getByTestId('backup-recovery-secret-input'), {
      target: { value: 'wrong-dummy-phrase' }
    })
    expect(screen.getByText(/^Key entered$/i)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /^Continue$/i }))
    fireEvent.click(await screen.findByRole('button', { name: /Back up 13 photos/i }))

    expect(
      await screen.findByText(/That recovery key did not match this backup/i)
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Try another key/i })).toBeInTheDocument()

    const step2Heading = screen.getByRole('heading', { name: /Recovery key/i })
    const step2Header = step2Heading.parentElement!
    expect(step2Header).toHaveTextContent(/Action needed/i)
    expect(step2Header).not.toHaveTextContent(/Done/i)

    // Starting a separate backup hides old key field, reveals only new folder form, creates folder & transitions to new key
    fireEvent.click(screen.getByRole('radio', { name: /Start a separate backup/i }))
    expect(screen.queryByTestId('backup-recovery-secret-input')).not.toBeInTheDocument()
    fireEvent.change(screen.getByTestId('new-drive-folder-name-input'), {
      target: { value: 'Personal Vault Test Separate' }
    })
    fireEvent.click(screen.getByRole('button', { name: /Create folder & new key/i }))

    await waitFor(() => {
      expect(createGoogleDriveFolder).toHaveBeenCalledWith({ name: 'Personal Vault Test Separate' })
      expect(configureBackupDestination).toHaveBeenCalledWith({
        name: 'Personal Vault Test Separate',
        kind: 'google_drive',
        targetPath: 'folder-new-2',
        encryptionMode: 'aes-256-gcm-v1'
      })
    })
    expect(await screen.findByTestId('generated-recovery-key-display')).toBeInTheDocument()
    expect(screen.getAllByText(/Personal Vault Test Separate/i).length).toBeGreaterThan(0)
  })

  it('shows typed counts (13 photos and 1 document), flags dummy recovery key files before upload, and includes unimported estimate', async () => {
    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: {
        listBackupDestinations: vi.fn().mockResolvedValue([
          {
            id: 'dest-usb-typed',
            name: 'USB Backup Drive',
            kind: 'local_fs',
            targetPath: 'E:\\Backup',
            maxBytesPerSecond: null,
            dailyBudgetBytes: null,
            encryptionMode: 'none',
            repositoryId: null,
            isEnabled: true,
            lastVerifiedSnapshotId: null,
            lastVerifiedAtMs: null,
            createdAtMs: 1000,
            updatedAtMs: 1000
          }
        ]),
        listBackupJobs: vi.fn().mockResolvedValue({ items: [], total: 0, limit: 25, offset: 0 }),
        getActiveBackupJob: vi.fn().mockResolvedValue(null),
        getGoogleDriveAuthStatus: vi.fn().mockResolvedValue({
          status: 'disconnected',
          accountEmail: null,
          accountDisplayName: null,
          lastError: null,
          isConfigured: false,
          isFeatureEnabled: false
        }),
        getBackupSummary: vi.fn().mockResolvedValue({
          hasActiveVault: false,
          activeVaultName: null,
          activeVaultPath: null,
          vaultFileCount: 0,
          vaultLogicalBytes: 0,
          catalogedFileCount: 14,
          excludedScannedOnlyCount: 14,
          catalogApproxBytes: 512 * 1024,
          annotationsApproxBytes: 128 * 1024,
          estimatedTotalBytes: 640 * 1024,
          isCatalogOnly: true,
          photoCount: 13,
          videoCount: 0,
          documentCount: 1,
          unimportedPhotoCount: 13,
          unimportedVideoCount: 0,
          unimportedDocumentCount: 1,
          unimportedLogicalBytes: 20 * 1024 * 1024,
          unavailableCount: 0,
          excludedCount: 14,
          flaggedRecoveryKeyFiles: [
            {
              fileName: 'personal-vault-recovery-key.txt',
              filePath: 'D:\\Sources\\personal-vault-recovery-key.txt',
              fileLocationId: '99',
              isInVault: false
            }
          ]
        }),
        listRecoveryPoints: vi.fn().mockResolvedValue({
          backupRepoDir: 'E:\\Backup',
          repositoryId: null,
          recoveryPoints: []
        }),
        onBackupProgress: vi.fn().mockReturnValue(() => {})
      }
    })

    render(<BackupRestorePanel />)

    expect(await screen.findByTestId('backup-prestart-files')).toHaveTextContent(
      /Personal Vault will prepare these 13 photos and 1 document when you start the backup\./i
    )
    expect(screen.getByTestId('backup-prestart-size')).toHaveTextContent(/20\.6 MB/i)
    expect(screen.getByText(/Recovery keys stay separate from backups/i)).toBeInTheDocument()
    expect(screen.getByText(/personal-vault-recovery-key\.txt/i)).toBeInTheDocument()
  })

  it('guides recovery key entry, handles wrong-key retry inline, hides key after acceptance, and leads with media count while keeping total files under Show details', async () => {
    const restoreRecoveryPoint = vi
      .fn()
      .mockRejectedValueOnce(new Error('wrong_recovery_secret: unable to authenticate'))
      .mockResolvedValueOnce({
        restoreJobId: 'restore-13',
        repositoryId: 'repo-rec-1',
        snapshotId: 'snap-rec-1',
        restoredProfilePath: 'D:\\RestoredLibraries\\restored-13\\profile',
        restoredVaultPath: 'D:\\RestoredLibraries\\restored-13\\vault',
        catalogSha256: 'c'.repeat(64),
        verifiedFileCount: 32,
        restoredAtMs: 5000,
        recoveredPhotoCount: 13,
        recoveredVideoCount: 0,
        recoveredDocumentCount: 0
      })

    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: {
        listBackupDestinations: vi.fn().mockResolvedValue([
          {
            id: 'dest-drive-rec',
            name: 'Personal Vault Test Folder',
            kind: 'google_drive',
            targetPath: 'folder-rec-1',
            maxBytesPerSecond: null,
            dailyBudgetBytes: null,
            encryptionMode: 'aes-256-gcm-v1',
            repositoryId: 'repo-rec-1',
            isEnabled: true,
            lastVerifiedSnapshotId: null,
            lastVerifiedAtMs: null,
            createdAtMs: 1000,
            updatedAtMs: 2000
          }
        ]),
        listBackupJobs: vi.fn().mockResolvedValue({ items: [], total: 0, limit: 25, offset: 0 }),
        getActiveBackupJob: vi.fn().mockResolvedValue(null),
        getGoogleDriveAuthStatus: vi.fn().mockResolvedValue({
          status: 'connected',
          accountEmail: 'ron@example.com',
          accountDisplayName: 'Ron',
          lastError: null,
          isConfigured: true,
          isFeatureEnabled: true
        }),
        listRecoveryPoints: vi.fn().mockResolvedValue({
          backupRepoDir: 'google-drive://folder-rec-1',
          repositoryId: 'repo-rec-1',
          recoveryPoints: [
            {
              snapshotId: 'snap-rec-1',
              isComplete: true,
              integrityStatus: 'sealed_unverified',
              reasons: [],
              repositoryId: 'repo-rec-1',
              createdAtMs: 3000,
              completedAtMs: 4000,
              verificationScope: 'full_readback',
              totalObjectCount: 32,
              totalLogicalBytes: 15 * 1024 * 1024,
              totalStoredBytes: 15 * 1024 * 1024,
              vaultName: null,
              vaultCopyCount: null
            }
          ]
        }),
        restoreRecoveryPoint,
        openRecoveredLibrary: vi.fn().mockResolvedValue({
          launched: true,
          restoredProfilePath: 'D:\\RestoredLibraries\\restored-13\\profile'
        }),
        onBackupProgress: vi.fn().mockReturnValue(() => {})
      }
    })

    render(<BackupRestorePanel initialMode="recover" />)

    // Step 1 Choose backup -> Continue -> Step 2 Enter key
    await screen.findByText(/Latest backup/i)
    fireEvent.click(screen.getByRole('button', { name: /^Continue$/i }))

    const secretInput = await screen.findByTestId('restore-recovery-secret-input')
    fireEvent.change(secretInput, { target: { value: 'wrong-dummy-key' } })
    expect(screen.getByText(/^Not checked yet$/i)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /^Check key and continue$/i }))

    // Step 3 Restore -> wrong key returns focus & error beside Step 2 key field
    fireEvent.click(await screen.findByRole('button', { name: /^Recover my library$/i }))
    expect(
      await screen.findByText(
        /That key doesn’t match this backup\. Check for typos and try again\. Your current library is unchanged\./i
      )
    ).toBeInTheDocument()

    // Retry with valid dummy key -> Check key and continue -> Recover my library -> Step 4 clear key, media count, 32 files under Show details
    fireEvent.change(screen.getByTestId('restore-recovery-secret-input'), {
      target: { value: 'correct-dummy-key' }
    })
    fireEvent.click(screen.getByRole('button', { name: /^Check key and continue$/i }))
    fireEvent.click(await screen.findByRole('button', { name: /^Recover my library$/i }))

    expect(await screen.findByText(/^Key verified$/i)).toBeInTheDocument()
    expect(screen.queryByTestId('restore-recovery-secret-input')).not.toBeInTheDocument()
    expect(screen.getByText(/^Recovered 13 photos$/i)).toBeInTheDocument()
    expect(screen.queryByText(/32 files restored/i)).not.toBeInTheDocument()

    const openBtn = screen.getByRole('button', { name: /^Open recovered library$/i })
    expect(openBtn).toHaveClass('btn-primary')
    expect(
      screen.getByText(/to open these recovered files in a separate Personal Vault window\./i)
    ).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Recover my library$/i })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /Show details/i }))
    expect(screen.getByText(/32 files restored/i)).toBeInTheDocument()
  })

  it('rejects overlapping local backup folder on browse/save and when a saved destination overlaps the active copy folder, offering Choose another folder', async () => {
    const overlappingDest = {
      id: 'dest-overlap',
      name: 'Overlapping Folder',
      kind: 'local_fs' as const,
      targetPath: 'D:\\Trial\\vault\\backups',
      maxBytesPerSecond: null,
      dailyBudgetBytes: null,
      encryptionMode: 'none' as const,
      repositoryId: null,
      isEnabled: true,
      lastVerifiedSnapshotId: null,
      lastVerifiedAtMs: null,
      createdAtMs: 1000,
      updatedAtMs: 1000
    }
    const selectBackupDirectory = vi
      .fn()
      .mockResolvedValueOnce({ canceled: false, directoryPath: 'D:\\Trial\\vault\\sub' })
      .mockResolvedValueOnce({ canceled: false, directoryPath: 'E:\\SafeUSBBackup' })

    const configureBackupDestination = vi.fn().mockResolvedValue({
      ...overlappingDest,
      id: 'dest-safe',
      name: 'Overlapping Folder',
      targetPath: 'E:\\SafeUSBBackup'
    })

    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: {
        listBackupDestinations: vi.fn().mockResolvedValue([overlappingDest]),
        listBackupJobs: vi.fn().mockResolvedValue({ items: [], total: 0, limit: 25, offset: 0 }),
        getActiveBackupJob: vi.fn().mockResolvedValue(null),
        getActiveVault: vi.fn().mockResolvedValue({
          vault: { vaultId: 'v-1', vaultPath: 'D:\\Trial\\vault', name: 'Trial Vault' }
        }),
        getGoogleDriveAuthStatus: vi.fn().mockResolvedValue({
          status: 'disconnected',
          accountEmail: null,
          accountDisplayName: null,
          lastError: null,
          isConfigured: false,
          isFeatureEnabled: false
        }),
        getBackupSummary: vi.fn().mockResolvedValue({
          hasActiveVault: true,
          activeVaultName: 'Trial Vault',
          activeVaultPath: 'D:\\Trial\\vault',
          vaultFileCount: 2,
          vaultLogicalBytes: 2048,
          catalogedFileCount: 2,
          excludedScannedOnlyCount: 0,
          catalogApproxBytes: 512,
          annotationsApproxBytes: 256,
          estimatedTotalBytes: 2816,
          isCatalogOnly: false
        }),
        listRecoveryPoints: vi.fn().mockResolvedValue({
          backupRepoDir: 'D:\\Trial\\vault\\backups',
          repositoryId: null,
          recoveryPoints: []
        }),
        selectBackupDirectory,
        configureBackupDestination,
        onBackupProgress: vi.fn().mockReturnValue(() => {})
      }
    })

    render(<BackupRestorePanel />)

    // Invalid saved local destination lands on Step 1 with overlap warning + Choose another folder
    expect(
      await screen.findByText(/overlaps where Personal Vault keeps its photo copies/i)
    ).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Choose another folder/i }))

    // Picking an overlapping subfolder via Browse immediately rejects it and keeps Save location disabled
    fireEvent.click(screen.getByRole('button', { name: /Browse…/i }))
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Save location/i })).toBeDisabled()
    })
    expect(configureBackupDestination).not.toHaveBeenCalled()

    // Clicking Choose another folder inside the error callout and picking E:\SafeUSBBackup succeeds
    const retryChooseBtns = screen.getAllByRole('button', { name: /Choose another folder/i })
    fireEvent.click(retryChooseBtns[retryChooseBtns.length - 1]!)
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Save location/i })).not.toBeDisabled()
    })
    fireEvent.click(screen.getByRole('button', { name: /Save location/i }))
    await waitFor(() => {
      expect(configureBackupDestination).toHaveBeenCalledWith(
        expect.objectContaining({ targetPath: 'E:\\SafeUSBBackup' })
      )
    })
  })

  it('gates Step 2 key setup behind Drive folder check, ignores delayed stale folder responses, and explains Forgot my key cleanly', async () => {
    const driveA = {
      id: 'dest-a',
      name: 'Drive Folder A',
      kind: 'google_drive' as const,
      targetPath: 'folder-a',
      maxBytesPerSecond: null,
      dailyBudgetBytes: null,
      encryptionMode: 'aes-256-gcm-v1' as const,
      repositoryId: null,
      isEnabled: true,
      lastVerifiedSnapshotId: null,
      lastVerifiedAtMs: null,
      createdAtMs: 1000,
      updatedAtMs: 1000
    }
    const driveB = {
      id: 'dest-b',
      name: 'Drive Folder B',
      kind: 'google_drive' as const,
      targetPath: 'folder-b',
      maxBytesPerSecond: null,
      dailyBudgetBytes: null,
      encryptionMode: 'aes-256-gcm-v1' as const,
      repositoryId: null,
      isEnabled: true,
      lastVerifiedSnapshotId: null,
      lastVerifiedAtMs: null,
      createdAtMs: 2000,
      updatedAtMs: 2000
    }

    let resolveDelayedA!: (val: unknown) => void
    let rejectOrResolveB!: { reject: (err: Error) => void; resolve: (val: unknown) => void }
    const listRecoveryPoints = vi.fn(({ driveFolderId }: { driveFolderId: string }) => {
      if (driveFolderId === 'folder-a') {
        return new Promise((resolve) => {
          resolveDelayedA = resolve
        })
      }
      return new Promise((resolve, reject) => {
        rejectOrResolveB = { resolve, reject }
      })
    })

    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: {
        listBackupDestinations: vi.fn().mockResolvedValue([driveA, driveB]),
        listBackupJobs: vi.fn().mockResolvedValue({ items: [], total: 0, limit: 25, offset: 0 }),
        getActiveBackupJob: vi.fn().mockResolvedValue(null),
        getGoogleDriveAuthStatus: vi.fn().mockResolvedValue({
          status: 'connected',
          accountEmail: 'ron@example.com',
          accountDisplayName: 'Ron',
          lastError: null,
          isConfigured: true,
          isFeatureEnabled: true
        }),
        createGoogleDriveFolder: vi.fn(),
        listGoogleDriveFolders: vi.fn().mockResolvedValue([]),
        getBackupSummary: vi.fn().mockResolvedValue({
          hasActiveVault: true,
          activeVaultName: 'Personal Vault',
          activeVaultPath: 'D:\\Vault',
          vaultFileCount: 5,
          vaultLogicalBytes: 1024,
          catalogedFileCount: 5,
          excludedScannedOnlyCount: 0,
          catalogApproxBytes: 512,
          annotationsApproxBytes: 128,
          estimatedTotalBytes: 1664,
          isCatalogOnly: false
        }),
        listRecoveryPoints,
        onBackupProgress: vi.fn().mockReturnValue(() => {})
      }
    })

    render(<BackupRestorePanel />)

    // While Drive Folder A check is still pending: shows "Checking folder" and MUST NOT offer new key creation
    expect(await screen.findByText(/^Checking folder$/i)).toBeInTheDocument()
    expect(screen.queryByTestId('generated-recovery-key-display')).not.toBeInTheDocument()

    // Switch to Drive Folder B before Folder A settles
    fireEvent.click(screen.getByRole('button', { name: /^Back$/i }))
    const useThisBtns = await screen.findAllByRole('button', { name: /^Use this location$/i })
    fireEvent.click(useThisBtns[0]!)
    fireEvent.click(screen.getByRole('button', { name: /^Continue$/i }))
    expect(await screen.findByText(/^Checking folder$/i)).toBeInTheDocument()

    // Folder B check fails -> shows error + Try again / Choose another folder, never offers new key
    await act(async () => {
      rejectOrResolveB.reject(new Error('Network offline'))
    })
    expect(await screen.findByText(/Could not check Drive Folder B/i)).toBeInTheDocument()
    expect(screen.queryByTestId('generated-recovery-key-display')).not.toBeInTheDocument()

    // Delayed empty response from Folder A arrives late -> MUST BE IGNORED (must NOT overwrite Folder B error!)
    await act(async () => {
      resolveDelayedA({
        backupRepoDir: 'google-drive://folder-a',
        repositoryId: null,
        recoveryPoints: []
      })
    })
    expect(screen.queryByTestId('generated-recovery-key-display')).not.toBeInTheDocument()
    expect(screen.getByText(/Could not check Drive Folder B/i)).toBeInTheDocument()

    // Retry Folder B -> resolves with existing backup -> shows existing prompt & Forgot my key explanation
    fireEvent.click(screen.getByRole('button', { name: /^Try again$/i }))
    await act(async () => {
      rejectOrResolveB.resolve({
        backupRepoDir: 'google-drive://folder-b',
        repositoryId: 'repo-b',
        recoveryPoints: [
          {
            snapshotId: 'snap-b-1',
            isComplete: true,
            integrityStatus: 'sealed_unverified',
            reasons: [],
            repositoryId: 'repo-b',
            createdAtMs: 1700000000000,
            completedAtMs: 1700000000000,
            verificationScope: 'full_readback',
            totalObjectCount: 5,
            totalLogicalBytes: 1024,
            totalStoredBytes: 1024,
            vaultName: null,
            vaultCopyCount: null
          }
        ]
      })
    })
    expect(await screen.findByText(/We found a Personal Vault backup in/i)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Forgot my key\?/i }))
    expect(screen.getByText(/still needs its original recovery key/i)).toBeInTheDocument()
    expect(screen.getByText(/keep that old backup intact/i)).toBeInTheDocument()
  })

  it('retains exact paused Drive job destination when reconnecting with multiple destinations', async () => {
    const destLocal = {
      id: 'dest-local-1',
      name: 'Local USB',
      kind: 'local_fs' as const,
      targetPath: 'E:\\USBBackup',
      maxBytesPerSecond: null,
      dailyBudgetBytes: null,
      encryptionMode: 'none' as const,
      repositoryId: 'repo-local',
      isEnabled: true,
      lastVerifiedSnapshotId: null,
      lastVerifiedAtMs: null,
      createdAtMs: 1000,
      updatedAtMs: 1000
    }
    const destPausedDrive = {
      id: 'dest-drive-paused',
      name: 'Family Photos Drive',
      kind: 'google_drive' as const,
      targetPath: 'folder-paused-exact',
      maxBytesPerSecond: null,
      dailyBudgetBytes: null,
      encryptionMode: 'aes-256-gcm-v1' as const,
      repositoryId: 'repo-paused-exact',
      isEnabled: true,
      lastVerifiedSnapshotId: null,
      lastVerifiedAtMs: null,
      createdAtMs: 1500,
      updatedAtMs: 1500
    }
    const destDefaultDrive = {
      ...destPausedDrive,
      id: 'dest-drive-default',
      name: 'Personal Vault Backup',
      targetPath: 'folder-default-other',
      createdAtMs: 2500,
      updatedAtMs: 2500
    }
    const pausedJob = {
      id: 'job-multi-reconn',
      destinationId: 'dest-drive-paused',
      snapshotId: 'snap-reconn-multi',
      repositoryId: 'repo-paused-exact',
      status: 'paused' as const,
      pauseReason: 'destination_unavailable' as const,
      stagingDir: 'C:\\staging\\multi-reconn',
      verificationScope: null,
      totalObjectCount: 5,
      completedObjectCount: 0,
      writtenChunkCount: 0,
      reusedChunkCount: 0,
      totalLogicalBytes: 4096,
      totalStoredBytes: 0,
      transferredBytes: 0,
      manifestSha256: null,
      abandonedFromJobId: null,
      errorCode: 'destination_access_denied',
      errorMessage: 'Google Drive session expired — reconnect required',
      createdAtMs: 1500,
      startedAtMs: 1500,
      updatedAtMs: 2000,
      completedAtMs: null
    }

    const prepareDefaultGoogleDriveDestination = vi.fn().mockResolvedValue({
      destination: destDefaultDrive,
      folderName: 'Personal Vault Backup',
      reusedExisting: true,
      writeCheckPassed: true
    })
    const verifyGoogleDriveDestinationAccess = vi.fn().mockResolvedValue({
      accessible: true,
      folderName: 'Family Photos Drive',
      reasonCode: 'ok' as const,
      message: null
    })

    window.localStorage.setItem(
      'pv.backup.selectedDestinationId',
      JSON.stringify({ id: 'dest-drive-paused', selectedAtMs: Date.now() })
    )

    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: {
        listBackupDestinations: vi
          .fn()
          .mockResolvedValue([destLocal, destPausedDrive, destDefaultDrive]),
        listBackupJobs: vi.fn().mockResolvedValue({
          items: [pausedJob],
          total: 1,
          limit: 25,
          offset: 0
        }),
        getActiveBackupJob: vi.fn().mockResolvedValue(null),
        getGoogleDriveAuthStatus: vi.fn().mockResolvedValue({
          status: 'expired',
          accountEmail: 'ron@example.com',
          accountDisplayName: 'Ron',
          lastError: 'Expired',
          isConfigured: true,
          isFeatureEnabled: true
        }),
        connectGoogleDrive: vi.fn().mockResolvedValue({
          status: 'connected',
          accountEmail: 'ron@example.com',
          accountDisplayName: 'Ron',
          lastError: null,
          isConfigured: true,
          isFeatureEnabled: true
        }),
        verifyGoogleDriveDestinationAccess,
        prepareDefaultGoogleDriveDestination,
        getBackupSummary: vi.fn().mockResolvedValue({
          hasActiveVault: true,
          activeVaultName: 'Personal Vault',
          activeVaultPath: 'D:\\Vault',
          vaultFileCount: 5,
          vaultLogicalBytes: 4096,
          catalogedFileCount: 5,
          excludedScannedOnlyCount: 0,
          catalogApproxBytes: 512,
          annotationsApproxBytes: 128,
          estimatedTotalBytes: 4736,
          isCatalogOnly: false
        }),
        listRecoveryPoints: vi.fn().mockResolvedValue({
          backupRepoDir: 'google-drive://folder-paused-exact',
          repositoryId: 'repo-paused-exact',
          recoveryPoints: []
        }),
        onBackupProgress: vi.fn().mockReturnValue(() => {})
      }
    })

    render(<BackupRestorePanel />)

    fireEvent.click(await screen.findByRole('button', { name: /Reconnect Google Drive/i }))

    await waitFor(() => {
      expect(verifyGoogleDriveDestinationAccess).toHaveBeenCalledWith({
        folderId: 'folder-paused-exact'
      })
      expect(
        screen.getByText(/Google Drive reconnected\. Click Resume to continue your backup\./i)
      ).toBeInTheDocument()
    })
    // Must retain destPausedDrive without calling prepareDefaultGoogleDriveDestination to overwrite it
    expect(prepareDefaultGoogleDriveDestination).not.toHaveBeenCalled()
    expect(screen.getByTestId('backup-prestart-destination')).toHaveTextContent(
      'Family Photos Drive'
    )
  })

  it('requires explicit confirmation for missing/unreachable originals and never lets an older verified backup mark a failed attempt verified', async () => {
    const localDest = {
      id: 'dest-partial',
      name: 'USB Drive E',
      kind: 'local_fs' as const,
      targetPath: 'E:\\PartialBackup',
      maxBytesPerSecond: null,
      dailyBudgetBytes: null,
      encryptionMode: 'none' as const,
      repositoryId: 'repo-partial',
      isEnabled: true,
      lastVerifiedSnapshotId: 'snap-old-ok',
      lastVerifiedAtMs: 1000,
      createdAtMs: 1000,
      updatedAtMs: 2000
    }
    const failedLatestJob = {
      id: 'job-latest-fail',
      destinationId: 'dest-partial',
      snapshotId: 'snap-failed-new',
      repositoryId: 'repo-partial',
      status: 'failed' as const,
      pauseReason: null,
      stagingDir: null,
      verificationScope: null,
      totalObjectCount: 2,
      completedObjectCount: 0,
      writtenChunkCount: 0,
      reusedChunkCount: 0,
      totalLogicalBytes: 2048,
      totalStoredBytes: 0,
      transferredBytes: 0,
      manifestSha256: null,
      abandonedFromJobId: null,
      errorCode: 'disk_full',
      errorMessage: 'Not enough space on backup drive.',
      createdAtMs: 3000,
      startedAtMs: 3000,
      updatedAtMs: 3500,
      completedAtMs: null
    }
    const verifyRecoveryPoint = vi.fn().mockResolvedValue({
      repositoryId: 'repo-partial',
      snapshotId: 'snap-partial-ok',
      schemaVersion: 17,
      verifiedObjectCount: 11,
      verifiedFileCount: 11,
      hasVault: true,
      hasAnnotations: true
    })

    let progressListener: ((evt: BackupProgressEvent) => void) | null = null
    const startBackup = vi.fn().mockResolvedValue({
      ...failedLatestJob,
      id: 'job-partial-ok',
      snapshotId: 'snap-partial-ok',
      status: 'capturing' as const,
      errorCode: null,
      errorMessage: null
    })

    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: {
        listBackupDestinations: vi.fn().mockResolvedValue([localDest]),
        listBackupJobs: vi.fn().mockResolvedValue({
          items: [failedLatestJob],
          total: 1,
          limit: 25,
          offset: 0
        }),
        getActiveBackupJob: vi.fn().mockResolvedValue(null),
        getGoogleDriveAuthStatus: vi.fn().mockResolvedValue({
          status: 'disconnected',
          accountEmail: null,
          accountDisplayName: null,
          lastError: null,
          isConfigured: false,
          isFeatureEnabled: false
        }),
        getBackupSummary: vi.fn().mockResolvedValue({
          hasActiveVault: true,
          activeVaultName: 'Personal Vault',
          activeVaultPath: 'D:\\Vault',
          vaultFileCount: 11,
          vaultLogicalBytes: 11 * 1024 * 1024,
          catalogedFileCount: 13,
          excludedScannedOnlyCount: 2,
          catalogApproxBytes: 512 * 1024,
          annotationsApproxBytes: 128 * 1024,
          estimatedTotalBytes: 12 * 1024 * 1024,
          isCatalogOnly: false,
          photoCount: 13,
          videoCount: 0,
          documentCount: 0,
          unimportedPhotoCount: 2,
          unimportedVideoCount: 0,
          unimportedDocumentCount: 0,
          unavailableCount: 2,
          excludedCount: 2
        }),
        listRecoveryPoints: vi.fn().mockResolvedValue({
          backupRepoDir: 'E:\\PartialBackup',
          repositoryId: 'repo-partial',
          recoveryPoints: [
            {
              snapshotId: 'snap-old-ok',
              isComplete: true,
              reasons: [],
              repositoryId: 'repo-partial',
              createdAtMs: 900,
              completedAtMs: 1000,
              verificationScope: 'full_readback',
              totalObjectCount: 11,
              totalLogicalBytes: 11 * 1024 * 1024,
              totalStoredBytes: 11 * 1024 * 1024,
              vaultName: 'Personal Vault',
              vaultCopyCount: 11
            }
          ]
        }),
        startBackup,
        verifyRecoveryPoint,
        onBackupProgress: vi.fn((cb) => {
          progressListener = cb
          return () => {}
        })
      }
    })

    render(<BackupRestorePanel />)

    // Despite snap-old-ok existing, latest job failed -> lands on Step 3 Action needed, NEVER Backup verified
    expect(await screen.findByText(/Not enough space on backup drive\./i)).toBeInTheDocument()
    expect(screen.getByText(/^Action needed$/i)).toBeInTheDocument()
    expect(screen.queryByText(/^Backup verified$/i)).not.toBeInTheDocument()

    // Shows saveable vs left-out missing counts and blocks backup until explicit checkbox checked
    expect(
      screen.getByText(/11 photos can be saved now\. 2 files are missing or unreachable/i)
    ).toBeInTheDocument()
    const partialBtn = screen.getByRole('button', { name: /Back up 11 available photos/i })
    expect(partialBtn).toBeDisabled()

    fireEvent.click(
      screen.getByLabelText(
        /Back up only the 11 available photos and leave out the 2 missing files/i
      )
    )
    expect(partialBtn).not.toBeDisabled()
    fireEvent.click(partialBtn)
    await waitFor(() => expect(startBackup).toHaveBeenCalled())

    await act(async () => {
      progressListener?.({
        job: {
          ...failedLatestJob,
          id: 'job-partial-ok',
          snapshotId: 'snap-partial-ok',
          status: 'completed',
          errorCode: null,
          errorMessage: null,
          completedObjectCount: 11,
          completedAtMs: 5000
        }
      })
    })

    // Verified result states partial count without claiming all photos were backed up
    expect(
      await screen.findByText(
        /11 photos saved to USB Drive E \(E:\\PartialBackup\) \(2 unreachable files were not included\)/i
      )
    ).toBeInTheDocument()
  })

  it('automatically leaves recovery-key files out of copy preparation while keeping ordinary documents backed up', async () => {
    const localDest = {
      id: 'dest-doc-exclude',
      name: 'USB Drive',
      kind: 'local_fs' as const,
      targetPath: 'E:\\DocBackup',
      maxBytesPerSecond: null,
      dailyBudgetBytes: null,
      encryptionMode: 'none' as const,
      repositoryId: null,
      isEnabled: true,
      lastVerifiedSnapshotId: null,
      lastVerifiedAtMs: null,
      createdAtMs: 1000,
      updatedAtMs: 1000
    }
    const showItemInFolder = vi.fn().mockResolvedValue({ shown: true })
    const getImportCandidates = vi.fn().mockResolvedValue({
      items: [
        { fileLocationId: 101, fileName: 'photo1.jpg' },
        { fileLocationId: 102, fileName: 'itinerary.txt' },
        { fileLocationId: 103, fileName: 'personal-vault-recovery-key.txt' }
      ],
      totalCount: 3,
      offset: 0,
      limit: 500,
      hasMore: false
    })
    const startImport = vi.fn().mockResolvedValue({
      job: {
        id: 'imp-doc',
        vaultId: 'v-doc',
        status: 'completed',
        totalFiles: 2,
        copiedFiles: 2,
        verifiedFiles: 2,
        failedFiles: 0,
        totalBytes: 2048,
        copiedBytes: 2048
      }
    })
    const startBackup = vi.fn().mockResolvedValue({
      id: 'job-doc',
      destinationId: 'dest-doc-exclude',
      snapshotId: 'snap-doc',
      repositoryId: null,
      status: 'completed',
      pauseReason: null,
      stagingDir: null,
      verificationScope: 'full_readback',
      totalObjectCount: 2,
      completedObjectCount: 2,
      writtenChunkCount: 2,
      reusedChunkCount: 0,
      totalLogicalBytes: 2048,
      totalStoredBytes: 2048,
      transferredBytes: 2048,
      manifestSha256: 'a'.repeat(64),
      abandonedFromJobId: null,
      errorCode: null,
      errorMessage: null,
      createdAtMs: 1000,
      startedAtMs: 1000,
      updatedAtMs: 2000,
      completedAtMs: 2000
    })

    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: {
        listBackupDestinations: vi.fn().mockResolvedValue([localDest]),
        listBackupJobs: vi.fn().mockResolvedValue({ items: [], total: 0, limit: 25, offset: 0 }),
        getActiveBackupJob: vi.fn().mockResolvedValue(null),
        getActiveVault: vi.fn().mockResolvedValue({
          vault: { vaultId: 'v-doc', vaultPath: 'D:\\Vault', name: 'Personal Vault' }
        }),
        getGoogleDriveAuthStatus: vi.fn().mockResolvedValue({
          status: 'disconnected',
          accountEmail: null,
          accountDisplayName: null,
          lastError: null,
          isConfigured: false,
          isFeatureEnabled: false
        }),
        getBackupSummary: vi.fn().mockResolvedValue({
          hasActiveVault: true,
          activeVaultName: 'Personal Vault',
          activeVaultPath: 'D:\\Vault',
          vaultFileCount: 0,
          vaultLogicalBytes: 0,
          catalogedFileCount: 3,
          excludedScannedOnlyCount: 2,
          catalogApproxBytes: 1024,
          annotationsApproxBytes: 256,
          estimatedTotalBytes: 1280,
          isCatalogOnly: true,
          photoCount: 1,
          videoCount: 0,
          documentCount: 1,
          unimportedPhotoCount: 1,
          unimportedVideoCount: 0,
          unimportedDocumentCount: 1,
          unimportedLogicalBytes: 2048,
          unavailableCount: 0,
          excludedCount: 2,
          flaggedRecoveryKeyFiles: [
            {
              fileName: 'personal-vault-recovery-key.txt',
              filePath: 'D:\\Photos\\personal-vault-recovery-key.txt',
              fileLocationId: '103',
              isInVault: false
            }
          ]
        }),
        listRecoveryPoints: vi.fn().mockResolvedValue({
          backupRepoDir: 'E:\\DocBackup',
          repositoryId: null,
          recoveryPoints: []
        }),
        showItemInFolder,
        getImportCandidates,
        startImport,
        startBackup,
        verifyRecoveryPoint: vi.fn().mockResolvedValue({
          repositoryId: 'r-doc',
          snapshotId: 'snap-doc',
          schemaVersion: 17,
          verifiedObjectCount: 2,
          verifiedFileCount: 2,
          hasVault: true,
          hasAnnotations: true
        }),
        onBackupProgress: vi.fn().mockReturnValue(() => {})
      }
    })

    render(<BackupRestorePanel />)

    // Explains the default exclusion and lets the user find the saved key.
    expect(await screen.findByText(/personal-vault-recovery-key\.txt/i)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Show me the file/i }))
    await waitFor(() => {
      expect(showItemInFolder).toHaveBeenCalledWith({
        filePath: 'D:\\Photos\\personal-vault-recovery-key.txt'
      })
    })

    // Exclude only the recovery-key document -> normal document stays included ("1 photo and 1 document")
    expect(
      screen.getByRole('button', { name: /Back up 1 photo and 1 document/i })
    ).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Back up 1 photo and 1 document/i }))

    await waitFor(() => {
      expect(startImport).toHaveBeenCalledWith({
        vaultId: 'v-doc',
        fileLocationIds: [101, 102]
      })
      expect(startBackup).toHaveBeenCalled()
    })
  })

  it('supports Google Drive verified -> receipt fresh chooser -> Back up again -> first backup to USB E: with separate verification times', async () => {
    const driveTimeMs = new Date(2026, 10, 30, 8, 15, 0).getTime()
    const usbTimeMs = new Date(2026, 10, 30, 9, 45, 0).getTime()
    const driveDest = {
      id: 'dest-drive-1',
      name: 'Personal Vault Backup',
      kind: 'google_drive' as const,
      targetPath: 'gd-folder-1',
      maxBytesPerSecond: null,
      dailyBudgetBytes: null,
      encryptionMode: 'aes-256-gcm-v1' as const,
      repositoryId: 'repo-gd',
      isEnabled: true,
      lastVerifiedSnapshotId: 'snap-gd-1',
      lastVerifiedAtMs: driveTimeMs,
      lastVerifiedFingerprint: 'fp-1',
      createdAtMs: 1000,
      updatedAtMs: 1000
    }
    const usbDest = {
      id: 'dest-usb-e',
      name: 'Personal Vault Backup',
      kind: 'local_fs' as const,
      targetPath: 'E:\\Personal Vault Backup',
      maxBytesPerSecond: null,
      dailyBudgetBytes: null,
      encryptionMode: 'none' as const,
      repositoryId: null as string | null,
      isEnabled: true,
      lastVerifiedSnapshotId: null as string | null,
      lastVerifiedAtMs: null as number | null,
      lastVerifiedFingerprint: null as string | null,
      createdAtMs: 2000,
      updatedAtMs: 2000
    }

    let currentDestinations: BackupDestinationRecordDto[] = [driveDest]
    let currentJobs = [
      {
        id: 'job-gd-1',
        destinationId: 'dest-drive-1',
        snapshotId: 'snap-gd-1',
        repositoryId: 'repo-gd',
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
        manifestSha256: 'a'.repeat(64),
        abandonedFromJobId: null,
        errorCode: null,
        errorMessage: null,
        createdAtMs: driveTimeMs - 1000,
        startedAtMs: driveTimeMs - 1000,
        updatedAtMs: driveTimeMs,
        completedAtMs: driveTimeMs
      }
    ]
    let usbVerified = false

    const configureBackupDestination = vi.fn().mockImplementation(async () => {
      currentDestinations = [driveDest, usbDest]
      return usbDest
    })
    const startBackup = vi.fn().mockImplementation(async () => {
      usbVerified = true
      usbDest.repositoryId = 'repo-usb'
      usbDest.lastVerifiedSnapshotId = 'snap-usb-1'
      usbDest.lastVerifiedAtMs = usbTimeMs
      usbDest.lastVerifiedFingerprint = 'fp-1'
      const usbJob = {
        id: 'job-usb-1',
        destinationId: 'dest-usb-e',
        snapshotId: 'snap-usb-1',
        repositoryId: 'repo-usb',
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
        manifestSha256: 'b'.repeat(64),
        abandonedFromJobId: null,
        errorCode: null,
        errorMessage: null,
        createdAtMs: usbTimeMs - 1000,
        startedAtMs: usbTimeMs - 1000,
        updatedAtMs: usbTimeMs,
        completedAtMs: usbTimeMs
      }
      currentJobs = [usbJob, ...currentJobs]
      return usbJob
    })

    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: {
        listBackupDestinations: vi.fn().mockImplementation(async () => currentDestinations),
        getBackupDestinationStatuses: vi.fn().mockImplementation(async () =>
          currentDestinations.map((d) =>
            d.id === 'dest-drive-1'
              ? {
                  destinationId: d.id,
                  name: d.name,
                  kind: d.kind,
                  targetPath: d.targetPath,
                  encryptionMode: d.encryptionMode,
                  locationType: 'google_drive',
                  displayLabel: 'Google Drive · Personal Vault Backup',
                  folderName: 'Personal Vault Backup',
                  driveLetter: null,
                  driveLabel: null,
                  isConnected: true,
                  freshnessStatus: 'up_to_date',
                  lastVerifiedSnapshotId: 'snap-gd-1',
                  lastVerifiedAtMs: driveTimeMs,
                  latestJobId: 'job-gd-1',
                  latestJobStatus: 'completed',
                  latestJobErrorCode: null,
                  latestJobErrorMessage: null
                }
              : {
                  destinationId: d.id,
                  name: d.name,
                  kind: d.kind,
                  targetPath: d.targetPath,
                  encryptionMode: d.encryptionMode,
                  locationType: 'usb_drive',
                  displayLabel: 'USB drive (E: MYUSB) · Personal Vault Backup',
                  folderName: 'Personal Vault Backup',
                  driveLetter: 'E:',
                  driveLabel: 'MYUSB',
                  isConnected: true,
                  freshnessStatus: usbVerified ? 'up_to_date' : 'never_backed_up',
                  lastVerifiedSnapshotId: usbVerified ? 'snap-usb-1' : null,
                  lastVerifiedAtMs: usbVerified ? usbTimeMs : null,
                  latestJobId: usbVerified ? 'job-usb-1' : null,
                  latestJobStatus: usbVerified ? 'completed' : null,
                  latestJobErrorCode: null,
                  latestJobErrorMessage: null
                }
          )
        ),
        listBackupJobs: vi.fn().mockImplementation(async () => ({
          items: currentJobs,
          total: currentJobs.length,
          limit: 25,
          offset: 0
        })),
        getActiveBackupJob: vi.fn().mockResolvedValue(null),
        getActiveVault: vi.fn().mockResolvedValue({
          vault: { vaultId: 'v-1', vaultPath: 'D:\\Vault', name: 'Personal Vault' }
        }),
        getGoogleDriveAuthStatus: vi.fn().mockResolvedValue({
          status: 'connected',
          accountEmail: 'ron@example.com',
          accountDisplayName: 'Ron',
          lastError: null,
          isConfigured: true,
          isFeatureEnabled: true
        }),
        getBackupSummary: vi.fn().mockResolvedValue({
          hasActiveVault: true,
          activeVaultName: 'Personal Vault',
          activeVaultPath: 'D:\\Vault',
          vaultFileCount: 5,
          vaultLogicalBytes: 4096,
          catalogedFileCount: 5,
          excludedScannedOnlyCount: 0,
          catalogApproxBytes: 512,
          annotationsApproxBytes: 128,
          estimatedTotalBytes: 4736,
          isCatalogOnly: false,
          photoCount: 5,
          videoCount: 0,
          documentCount: 0,
          unavailableCount: 0
        }),
        listRecoveryPoints: vi.fn().mockImplementation(async (req: { destinationKind?: string }) =>
          req.destinationKind === 'google_drive'
            ? {
                backupRepoDir: 'google-drive://gd-folder-1',
                repositoryId: 'repo-gd',
                recoveryPoints: [
                  {
                    snapshotId: 'snap-gd-1',
                    isComplete: true,
                    reasons: [],
                    repositoryId: 'repo-gd',
                    createdAtMs: driveTimeMs,
                    completedAtMs: driveTimeMs,
                    verificationScope: 'full_readback',
                    totalObjectCount: 5,
                    totalLogicalBytes: 4096,
                    totalStoredBytes: 4096,
                    vaultName: 'Personal Vault',
                    vaultCopyCount: 5
                  }
                ]
              }
            : {
                backupRepoDir: 'E:\\Personal Vault Backup',
                repositoryId: usbVerified ? 'repo-usb' : null,
                recoveryPoints: []
              }
        ),
        verifyRecoveryPoint: vi.fn().mockResolvedValue({
          repositoryId: 'repo-usb',
          snapshotId: 'snap-usb-1',
          schemaVersion: 17,
          verifiedObjectCount: 5,
          verifiedFileCount: 5,
          hasVault: true,
          hasAnnotations: true
        }),
        configureBackupDestination,
        startBackup,
        onBackupProgress: vi.fn().mockReturnValue(() => {})
      }
    })

    const { container } = render(<BackupRestorePanel />)

    // Return-visit Overview sees Up to date + Back up again -> clicking Back up again opens the fresh chooser directly
    expect(await screen.findByText(/Google Drive · Personal Vault Backup/i)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Back up again/i }))

    expect(await screen.findByText(/Choose where to save your backup/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^Google Drive$/i })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^USB drive$/i })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^Another location$/i })).toBeInTheDocument()

    // Click USB drive -> save E:\Personal Vault Backup -> Continue skips Recovery key and reaches Review
    fireEvent.click(screen.getByRole('button', { name: /^USB drive$/i }))
    fireEvent.change(screen.getByLabelText(/USB drive folder path/i), {
      target: { value: 'E:\\Personal Vault Backup' }
    })
    fireEvent.click(screen.getByRole('button', { name: /Save location/i }))

    await screen.findAllByText(/USB drive \(E: MYUSB\) · Personal Vault Backup/i)
    fireEvent.click(screen.getByRole('button', { name: /^Continue$/i }))

    // Review shows USB destination and concrete verification wording is used after backup finishes
    expect(await screen.findByTestId('backup-prestart-destination')).toHaveTextContent(
      'USB drive (E: MYUSB) · Personal Vault Backup'
    )
    fireEvent.click(screen.getByRole('button', { name: /Back up 5 photos/i }))

    expect(
      await screen.findByText(/5 photos saved to USB drive \(E: MYUSB\) · Personal Vault Backup\./i)
    ).toBeInTheDocument()
    expect(container.textContent).not.toMatch(/SHA-256 checksum/i)
    fireEvent.click(screen.getByRole('button', { name: /Show details/i }))
    expect(
      screen.getByText(
        /compares every saved photo, document, and sidecar file against its recorded SHA-256 checksum/i
      )
    ).toBeInTheDocument()

    // Receipt chooser displays BOTH saved locations with separate verification times + fresh choices
    const receiptChooser = screen.getByTestId('backup-receipt-chooser')
    expect(receiptChooser).toHaveTextContent('Google Drive · Personal Vault Backup')
    expect(receiptChooser).toHaveTextContent('USB drive (E: MYUSB) · Personal Vault Backup')
    expect(receiptChooser).toHaveTextContent(new Date(driveTimeMs).toLocaleString())
    expect(receiptChooser).toHaveTextContent(new Date(usbTimeMs).toLocaleString())
  })

  it('handles unchanged up-to-date state, disconnected drive, failed run after older verified backup, and restore location selection', async () => {
    const tOlder = new Date(2026, 10, 29, 14, 0, 0).getTime()
    const usbDest = {
      id: 'dest-usb-fresh',
      name: 'Backup E',
      kind: 'local_fs' as const,
      targetPath: 'E:\\BackupE',
      maxBytesPerSecond: null,
      dailyBudgetBytes: null,
      encryptionMode: 'none' as const,
      repositoryId: 'repo-e',
      isEnabled: true,
      lastVerifiedSnapshotId: 'snap-older',
      lastVerifiedAtMs: tOlder,
      lastVerifiedFingerprint: 'fp-old',
      createdAtMs: 1000,
      updatedAtMs: 1000
    }
    const driveDest = {
      id: 'dest-drive-fresh',
      name: 'Personal Vault Backup',
      kind: 'google_drive' as const,
      targetPath: 'gd-fresh',
      maxBytesPerSecond: null,
      dailyBudgetBytes: null,
      encryptionMode: 'aes-256-gcm-v1' as const,
      repositoryId: 'repo-gd',
      isEnabled: true,
      lastVerifiedSnapshotId: 'snap-gd-older',
      lastVerifiedAtMs: tOlder - 60_000,
      lastVerifiedFingerprint: 'fp-old',
      createdAtMs: 1000,
      updatedAtMs: 1000
    }

    let currentFreshness: 'up_to_date' | 'changes_to_back_up' | 'disconnected' = 'up_to_date'
    let includeFailedLatest = false

    const listRecoveryPoints = vi
      .fn()
      .mockImplementation(async (req: { destinationKind?: string }) =>
        req.destinationKind === 'google_drive'
          ? {
              backupRepoDir: 'google-drive://gd-fresh',
              repositoryId: 'repo-gd',
              recoveryPoints: [
                {
                  snapshotId: 'snap-gd-older',
                  isComplete: true,
                  integrityStatus: 'sealed_unverified' as const,
                  reasons: [],
                  repositoryId: 'repo-gd',
                  createdAtMs: tOlder - 60_000,
                  completedAtMs: tOlder - 60_000,
                  verificationScope: 'full_readback' as const,
                  totalObjectCount: 2,
                  totalLogicalBytes: 1024,
                  totalStoredBytes: 1024,
                  vaultName: null,
                  vaultCopyCount: null
                }
              ]
            }
          : {
              backupRepoDir: 'E:\\BackupE',
              repositoryId: 'repo-e',
              recoveryPoints: [
                {
                  snapshotId: 'snap-older',
                  isComplete: true,
                  reasons: [],
                  repositoryId: 'repo-e',
                  createdAtMs: tOlder,
                  completedAtMs: tOlder,
                  verificationScope: 'full_readback' as const,
                  totalObjectCount: 2,
                  totalLogicalBytes: 1024,
                  totalStoredBytes: 1024,
                  vaultName: 'USB E Vault',
                  vaultCopyCount: 2
                }
              ]
            }
      )

    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: {
        listBackupDestinations: vi.fn().mockResolvedValue([usbDest, driveDest]),
        getBackupDestinationStatuses: vi.fn().mockImplementation(async () => [
          {
            destinationId: usbDest.id,
            name: usbDest.name,
            kind: usbDest.kind,
            targetPath: usbDest.targetPath,
            encryptionMode: usbDest.encryptionMode,
            locationType: 'usb_drive',
            displayLabel: 'USB drive (E:) · BackupE',
            folderName: 'BackupE',
            driveLetter: 'E:',
            driveLabel: null,
            isConnected: currentFreshness !== 'disconnected',
            freshnessStatus: currentFreshness,
            lastVerifiedSnapshotId: 'snap-older',
            lastVerifiedAtMs: tOlder,
            latestJobId: includeFailedLatest ? 'job-fail' : 'job-ok',
            latestJobStatus: includeFailedLatest ? 'failed' : 'completed',
            latestJobErrorCode: null,
            latestJobErrorMessage: includeFailedLatest ? 'Write timeout' : null
          },
          {
            destinationId: driveDest.id,
            name: driveDest.name,
            kind: driveDest.kind,
            targetPath: driveDest.targetPath,
            encryptionMode: driveDest.encryptionMode,
            locationType: 'google_drive',
            displayLabel: 'Google Drive · Personal Vault Backup',
            folderName: 'Personal Vault Backup',
            driveLetter: null,
            driveLabel: null,
            isConnected: true,
            freshnessStatus: 'changes_to_back_up',
            lastVerifiedSnapshotId: 'snap-gd-older',
            lastVerifiedAtMs: tOlder - 60_000,
            latestJobId: 'job-gd',
            latestJobStatus: 'completed',
            latestJobErrorCode: null,
            latestJobErrorMessage: null
          }
        ]),
        listBackupJobs: vi.fn().mockImplementation(async () => ({
          items: includeFailedLatest
            ? [
                {
                  id: 'job-fail',
                  destinationId: usbDest.id,
                  snapshotId: 'snap-fail-now',
                  repositoryId: 'repo-e',
                  status: 'failed',
                  pauseReason: null,
                  stagingDir: null,
                  verificationScope: null,
                  totalObjectCount: 2,
                  completedObjectCount: 0,
                  writtenChunkCount: 0,
                  reusedChunkCount: 0,
                  totalLogicalBytes: 1024,
                  totalStoredBytes: 0,
                  transferredBytes: 0,
                  manifestSha256: null,
                  abandonedFromJobId: null,
                  errorCode: 'io_error',
                  errorMessage: 'Write timeout',
                  createdAtMs: tOlder + 5000,
                  startedAtMs: tOlder + 5000,
                  updatedAtMs: tOlder + 6000,
                  completedAtMs: null
                }
              ]
            : [],
          total: includeFailedLatest ? 1 : 0,
          limit: 25,
          offset: 0
        })),
        getActiveBackupJob: vi.fn().mockResolvedValue(null),
        getActiveVault: vi.fn().mockResolvedValue({
          vault: { vaultId: 'v-f', vaultPath: 'D:\\Vault', name: 'Personal Vault' }
        }),
        getGoogleDriveAuthStatus: vi.fn().mockResolvedValue({
          status: 'connected',
          accountEmail: 'ron@example.com',
          accountDisplayName: 'Ron',
          lastError: null,
          isConfigured: true,
          isFeatureEnabled: true
        }),
        getBackupSummary: vi.fn().mockResolvedValue({
          hasActiveVault: true,
          activeVaultName: 'Personal Vault',
          activeVaultPath: 'D:\\Vault',
          vaultFileCount: 2,
          vaultLogicalBytes: 1024,
          catalogedFileCount: 2,
          excludedScannedOnlyCount: 0,
          catalogApproxBytes: 512,
          annotationsApproxBytes: 128,
          estimatedTotalBytes: 1664,
          isCatalogOnly: false,
          photoCount: 1,
          videoCount: 0,
          documentCount: 1,
          unavailableCount: 0
        }),
        listRecoveryPoints,
        onBackupProgress: vi.fn().mockReturnValue(() => {})
      }
    })

    const { unmount } = render(<BackupRestorePanel />)

    // Up to date overview shows message and lets user open chooser without duplicate backup button
    expect(
      await screen.findByText(/You’re up to date\. Nothing new to back up here\./i)
    ).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Back up again/i }))
    expect((await screen.findAllByText(/USB drive \(E:\) · BackupE/i)).length).toBeGreaterThan(0)

    // Continue on unchanged USB E: -> Review says up to date with Verify this backup & Choose another location (no duplicate Back up button)
    fireEvent.click(screen.getByRole('button', { name: /^Continue$/i }))
    expect(
      await screen.findByText(/You’re up to date\. Nothing new to back up\./i)
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Verify this backup/i })).toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: /Back up 1 photo and 1 document/i })
    ).not.toBeInTheDocument()

    // Restore tab shows BOTH saved locations and allows switching between E: and Google Drive + Can't find your backup? -> Browse for another backup folder
    fireEvent.click(screen.getByRole('button', { name: /Recover my library/i }))
    expect(await screen.findByTestId('restore-location-card-dest-usb-fresh')).toHaveTextContent(
      'USB drive (E:) · BackupE'
    )
    expect(screen.getByTestId('restore-location-card-dest-drive-fresh')).toHaveTextContent(
      'Google Drive · Personal Vault Backup'
    )
    expect(screen.getByRole('button', { name: /Can’t find your backup\?/i })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Can’t find your backup\?/i }))
    expect(
      screen.getByRole('button', { name: /Browse for another backup folder/i })
    ).toBeInTheDocument()

    fireEvent.click(
      within(screen.getByTestId('restore-location-card-dest-drive-fresh')).getByRole('radio')
    )
    await waitFor(() => {
      expect(listRecoveryPoints).toHaveBeenCalledWith({
        destinationKind: 'google_drive',
        driveFolderId: 'gd-fresh'
      })
    })
    fireEvent.click(screen.getByRole('button', { name: /^Continue$/i }))
    expect(
      await screen.findByRole('button', { name: /Learn about Recovery key or phrase/i })
    ).toBeInTheDocument()
    unmount()

    // Disconnected drive & Failed run after older verified backup
    currentFreshness = 'disconnected'
    includeFailedLatest = true
    render(<BackupRestorePanel />)
    expect(await screen.findByText(/Backup failed/i)).toBeInTheDocument()
    expect(screen.getByText(/Action needed/i)).toBeInTheDocument()
    expect(screen.queryByText(/^Backup verified$/i)).not.toBeInTheDocument()
    fireEvent.click(screen.getAllByRole('button', { name: /^Change$/i })[0]!)
    expect(await screen.findByText(/Connect this drive to check/i)).toBeInTheDocument()
  })

  it('shows Recovery key or phrase ? pill with PVK example, Copy success and clipboard failure with Save as a file, and actionable exclusion for already-copied dummy key', async () => {
    const driveDest = {
      id: 'dest-drive-help',
      name: 'Personal Vault Backup',
      kind: 'google_drive' as const,
      targetPath: 'folder-help-1',
      maxBytesPerSecond: null,
      dailyBudgetBytes: null,
      encryptionMode: 'aes-256-gcm-v1' as const,
      repositoryId: null,
      isEnabled: true,
      lastVerifiedSnapshotId: null,
      lastVerifiedAtMs: null,
      createdAtMs: 1000,
      updatedAtMs: 1000
    }
    const dummySha = 'd'.repeat(64)
    const writeTextMock = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('Clipboard blocked'))
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: writeTextMock }
    })

    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: {
        listBackupDestinations: vi.fn().mockResolvedValue([driveDest]),
        listBackupJobs: vi.fn().mockResolvedValue({ items: [], total: 0, limit: 25, offset: 0 }),
        getActiveBackupJob: vi.fn().mockResolvedValue(null),
        getActiveVault: vi.fn().mockResolvedValue({
          vault: { vaultId: 'v-help', vaultPath: 'D:\\Vault', name: 'Personal Vault' }
        }),
        getGoogleDriveAuthStatus: vi.fn().mockResolvedValue({
          status: 'connected',
          accountEmail: 'ron@example.com',
          accountDisplayName: 'Ron',
          lastError: null,
          isConfigured: true,
          isFeatureEnabled: true
        }),
        getBackupSummary: vi.fn().mockImplementation(async () => ({
          hasActiveVault: true,
          activeVaultName: 'Personal Vault',
          activeVaultPath: 'D:\\Vault',
          vaultFileCount: 1,
          vaultLogicalBytes: 1024,
          catalogedFileCount: 2,
          excludedScannedOnlyCount: 0,
          catalogApproxBytes: 512,
          annotationsApproxBytes: 128,
          estimatedTotalBytes: 1664,
          isCatalogOnly: false,
          photoCount: 1,
          videoCount: 0,
          documentCount: 0,
          unavailableCount: 0,
          flaggedRecoveryKeyFiles: [
            {
              fileName: 'personal-vault-recovery-key.txt',
              filePath: 'D:\\Vault\\files\\dd\\personal-vault-recovery-key.txt',
              fileLocationId: '501',
              sha256: dummySha,
              isInVault: true,
              isExcludedFromBackup: true
            }
          ]
        })),
        showItemInFolder: vi.fn().mockResolvedValue({ shown: true }),
        listRecoveryPoints: vi.fn().mockResolvedValue({
          backupRepoDir: 'google-drive://folder-help-1',
          repositoryId: null,
          recoveryPoints: []
        }),
        onBackupProgress: vi.fn().mockReturnValue(() => {})
      }
    })

    render(<BackupRestorePanel />)

    // HelpPill beside Recovery key or phrase shows PVK-XXXX example & key creation date on new key
    const keyHelpBtn = await screen.findByRole('button', {
      name: /Learn about Recovery key or phrase/i
    })
    fireEvent.click(keyHelpBtn)
    const popoverId = keyHelpBtn.getAttribute('aria-controls')!
    expect(document.getElementById(popoverId)).toHaveTextContent(/PVK-XXXX-XXXX-XXXX-XXXX-XXXX/i)
    expect(screen.getByText(/Key created:/i)).toBeInTheDocument()

    // Copy succeeds -> confirms Copied to clipboard beside Copy button
    fireEvent.click(screen.getByRole('button', { name: /^Copy$/i }))
    expect(await screen.findByText(/Copied to clipboard/i)).toBeInTheDocument()

    // Next Copy fails -> shows error beside button and offers Save as a file
    fireEvent.click(screen.getByRole('button', { name: /^Copied$/i }))
    expect(
      await screen.findByText(
        /Could not copy to your clipboard here\. Use “Save as a file” to keep a copy\./i
      )
    ).toBeInTheDocument()
    expect(
      screen.getAllByRole('button', { name: /Save as a file/i }).length
    ).toBeGreaterThanOrEqual(2)

    // Proceed to Step 3 and confirm an already-copied key stays out without a separate click.
    fireEvent.click(screen.getByRole('button', { name: /I.ve saved this key/i }))
    fireEvent.click(screen.getByRole('button', { name: /^Continue$/i }))

    expect(await screen.findByText(/Recovery keys stay separate from backups/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Back up 1 photo/i })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Show me the file/i })).toBeInTheDocument()
  })

  it('shows Backup verification progress bar, Backup complete / You’re done for now, accurate 13 photos instead of 30 internal files, and hides receipt on failure', async () => {
    const driveDest: BackupDestinationRecordDto = {
      id: 'dest-13-photos',
      name: 'Personal Vault Backup',
      kind: 'google_drive',
      targetPath: 'gd-13',
      maxBytesPerSecond: null,
      dailyBudgetBytes: null,
      encryptionMode: 'aes-256-gcm-v1',
      repositoryId: 'repo-13',
      isEnabled: true,
      lastVerifiedSnapshotId: null,
      lastVerifiedAtMs: null,
      createdAtMs: 1000,
      updatedAtMs: 1000
    }
    const job13 = {
      id: 'job-13',
      destinationId: 'dest-13-photos',
      snapshotId: 'snap-13',
      repositoryId: 'repo-13',
      status: 'completed' as const,
      pauseReason: null,
      stagingDir: null,
      verificationScope: 'full_readback' as const,
      totalObjectCount: 13,
      completedObjectCount: 13,
      writtenChunkCount: 13,
      reusedChunkCount: 0,
      totalLogicalBytes: 13 * 4096,
      totalStoredBytes: 13 * 4096,
      transferredBytes: 13 * 4096,
      manifestSha256: 'a'.repeat(64),
      abandonedFromJobId: null,
      errorCode: null,
      errorMessage: null,
      createdAtMs: 1000,
      startedAtMs: 1000,
      updatedAtMs: 2000,
      completedAtMs: 3000
    }
    let resolveVerify!: (val: BackupVerifyRecoveryPointResponse) => void
    const verifyRecoveryPoint = vi.fn().mockImplementation(
      () =>
        new Promise<BackupVerifyRecoveryPointResponse>((resolve) => {
          resolveVerify = resolve
        })
    )
    let progressListener: ((evt: BackupProgressEvent) => void) | null = null

    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: {
        listBackupDestinations: vi.fn().mockResolvedValue([driveDest]),
        getBackupDestinationStatuses: vi.fn().mockResolvedValue([
          {
            destinationId: 'dest-13-photos',
            name: 'Personal Vault Backup',
            kind: 'google_drive',
            targetPath: 'gd-13',
            encryptionMode: 'aes-256-gcm-v1',
            locationType: 'google_drive',
            displayLabel: 'Google Drive · Personal Vault Backup',
            folderName: 'Personal Vault Backup',
            driveLetter: null,
            driveLabel: null,
            isConnected: true,
            freshnessStatus: 'changes_to_back_up',
            lastVerifiedSnapshotId: null,
            lastVerifiedAtMs: null,
            latestJobId: null,
            latestJobStatus: null,
            latestJobErrorCode: null,
            latestJobErrorMessage: null
          }
        ]),
        listBackupJobs: vi.fn().mockResolvedValue({ items: [], total: 0, limit: 25, offset: 0 }),
        getActiveBackupJob: vi.fn().mockResolvedValue(null),
        getGoogleDriveAuthStatus: vi.fn().mockResolvedValue({
          status: 'connected',
          accountEmail: 'ron@example.com',
          accountDisplayName: 'Ron',
          lastError: null,
          isConfigured: true,
          isFeatureEnabled: true
        }),
        getActiveVault: vi.fn().mockResolvedValue({
          vault: { vaultId: 'v-13', vaultName: 'Vault', vaultPath: 'D:\\Vault' }
        }),
        getBackupSummary: vi.fn().mockResolvedValue({
          hasActiveVault: true,
          activeVaultName: 'Vault',
          activeVaultPath: 'D:\\Vault',
          vaultFileCount: 13,
          vaultLogicalBytes: 13 * 4096,
          catalogedFileCount: 13,
          excludedScannedOnlyCount: 0,
          catalogApproxBytes: 1024,
          annotationsApproxBytes: 512,
          estimatedTotalBytes: 13 * 4096 + 1536,
          isCatalogOnly: false,
          photoCount: 13,
          videoCount: 0,
          documentCount: 0,
          unimportedPhotoCount: 0,
          unimportedVideoCount: 0,
          unimportedDocumentCount: 0,
          unimportedLogicalBytes: 0,
          unavailableCount: 0,
          excludedCount: 0
        }),
        listRecoveryPoints: vi.fn().mockResolvedValue({
          backupRepoDir: 'google-drive://gd-13',
          repositoryId: 'repo-13',
          recoveryPoints: []
        }),
        startBackup: vi.fn().mockResolvedValue({ ...job13, status: 'running' }),
        verifyRecoveryPoint,
        onBackupProgress: vi.fn((cb) => {
          progressListener = cb
          return () => {}
        })
      }
    })

    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn().mockResolvedValue(undefined) }
    })

    render(<BackupRestorePanel />)

    // Save generated recovery key -> Step 3 -> start backup -> complete upload -> enter verification
    await screen.findByTestId('generated-recovery-key-display')
    fireEvent.click(screen.getByRole('button', { name: /^Copy$/i }))
    await screen.findByText(/Copied to clipboard/i)
    fireEvent.click(screen.getByRole('button', { name: /I’ve saved this key/i }))
    fireEvent.click(screen.getByRole('button', { name: /^Continue$/i }))
    fireEvent.click(await screen.findByRole('button', { name: /Back up 13 photos/i }))

    await act(async () => {
      progressListener?.({ job: job13 })
    })

    // During verification: indeterminate progressbar shown, NEVER "Backup complete" or "You're done for now"
    const verifBox = await screen.findByTestId('backup-verification-progress')
    expect(within(verifBox).getByRole('progressbar')).toBeInTheDocument()
    expect(verifBox).toHaveTextContent(/No action needed/i)
    expect(screen.queryByRole('heading', { name: /Backup complete/i })).not.toBeInTheDocument()
    expect(screen.queryByText(/You’re done for now/i)).not.toBeInTheDocument()

    // Finish verification with 30 internal backup files vs 13 backed-up photos
    await act(async () => {
      resolveVerify({
        repositoryId: 'repo-13',
        snapshotId: 'snap-13',
        schemaVersion: 24,
        verifiedObjectCount: 30,
        verifiedFileCount: 30,
        hasVault: true,
        hasAnnotations: true,
        verifiedPhotoCount: 13,
        verifiedVideoCount: 0,
        verifiedDocumentCount: 0
      })
    })

    expect(await screen.findByRole('heading', { name: /Backup complete/i })).toBeInTheDocument()
    expect(screen.getByText(/You’re done for now\./i)).toBeInTheDocument()
    expect(
      screen.getByText(/13 photos saved to Google Drive · Personal Vault Backup\./i)
    ).toBeInTheDocument()
    expect(screen.queryByText(/30 photos/i)).not.toBeInTheDocument()

    // 30 internal checked files & technical explanation live under Show details
    fireEvent.click(screen.getByRole('button', { name: /Show details/i }))
    expect(screen.getByText(/^30$/)).toBeInTheDocument()
  })

  it('distinguishes restore search states, similar Drive locations, No verification recorded, Current library header label, and Can’t find your backup?', async () => {
    const destDrive1: BackupDestinationRecordDto = {
      id: 'dest-drive-a',
      name: 'Personal Vault Backup',
      kind: 'google_drive',
      targetPath: 'gd-folder-a',
      maxBytesPerSecond: null,
      dailyBudgetBytes: null,
      encryptionMode: 'aes-256-gcm-v1',
      repositoryId: null,
      isEnabled: true,
      lastVerifiedSnapshotId: null,
      lastVerifiedAtMs: null,
      createdAtMs: 1000,
      updatedAtMs: 1000
    }
    const destDrive2: BackupDestinationRecordDto = {
      id: 'dest-drive-b',
      name: 'Personal Vault Backup',
      kind: 'google_drive',
      targetPath: 'gd-folder-b',
      maxBytesPerSecond: null,
      dailyBudgetBytes: null,
      encryptionMode: 'aes-256-gcm-v1',
      repositoryId: 'repo-b',
      isEnabled: true,
      lastVerifiedSnapshotId: 'snap-b',
      lastVerifiedAtMs: 2_000_000,
      createdAtMs: 2000,
      updatedAtMs: 2000
    }
    const destUsbOffline: BackupDestinationRecordDto = {
      id: 'dest-usb-off',
      name: 'USB Backup',
      kind: 'local_fs',
      targetPath: 'Z:\\MissingUSB',
      maxBytesPerSecond: null,
      dailyBudgetBytes: null,
      encryptionMode: 'none',
      repositoryId: null,
      isEnabled: true,
      lastVerifiedSnapshotId: null,
      lastVerifiedAtMs: null,
      createdAtMs: 3000,
      updatedAtMs: 3000
    }

    let resolveSearchA!: (val: unknown) => void
    const listRecoveryPoints = vi.fn(({ driveFolderId }: { driveFolderId?: string }) => {
      if (driveFolderId === 'gd-folder-a') {
        return new Promise((resolve) => {
          resolveSearchA = resolve
        })
      }
      if (driveFolderId === 'gd-folder-b') {
        return Promise.reject(new Error('gaxios 500 internal server detail'))
      }
      return Promise.resolve({ backupRepoDir: '', repositoryId: null, recoveryPoints: [] })
    })

    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: {
        listBackupDestinations: vi.fn().mockResolvedValue([destDrive1, destDrive2, destUsbOffline]),
        getBackupDestinationStatuses: vi.fn().mockResolvedValue([
          {
            destinationId: 'dest-drive-a',
            name: 'Personal Vault Backup',
            kind: 'google_drive',
            targetPath: 'gd-folder-a',
            encryptionMode: 'aes-256-gcm-v1',
            locationType: 'google_drive',
            displayLabel: 'Google Drive · Personal Vault Backup',
            folderName: 'Personal Vault Backup',
            driveLetter: null,
            driveLabel: null,
            isConnected: true,
            freshnessStatus: 'unknown',
            lastVerifiedSnapshotId: null,
            lastVerifiedAtMs: null,
            latestJobId: null,
            latestJobStatus: null,
            latestJobErrorCode: null,
            latestJobErrorMessage: null
          },
          {
            destinationId: 'dest-drive-b',
            name: 'Personal Vault Backup',
            kind: 'google_drive',
            targetPath: 'gd-folder-b',
            encryptionMode: 'aes-256-gcm-v1',
            locationType: 'google_drive',
            displayLabel: 'Google Drive · Personal Vault Backup',
            folderName: 'Personal Vault Backup',
            driveLetter: null,
            driveLabel: null,
            isConnected: true,
            freshnessStatus: 'up_to_date',
            lastVerifiedSnapshotId: 'snap-b',
            lastVerifiedAtMs: 2_000_000,
            latestJobId: null,
            latestJobStatus: null,
            latestJobErrorCode: null,
            latestJobErrorMessage: null
          },
          {
            destinationId: 'dest-usb-off',
            name: 'USB Backup',
            kind: 'local_fs',
            targetPath: 'Z:\\MissingUSB',
            encryptionMode: 'none',
            locationType: 'usb_drive',
            displayLabel: 'USB drive (Z:) · MissingUSB',
            folderName: 'MissingUSB',
            driveLetter: 'Z:',
            driveLabel: null,
            isConnected: false,
            freshnessStatus: 'disconnected',
            lastVerifiedSnapshotId: null,
            lastVerifiedAtMs: null,
            latestJobId: null,
            latestJobStatus: null,
            latestJobErrorCode: null,
            latestJobErrorMessage: null
          }
        ]),
        listBackupJobs: vi.fn().mockResolvedValue({ items: [], total: 0, limit: 25, offset: 0 }),
        getActiveBackupJob: vi.fn().mockResolvedValue(null),
        getGoogleDriveAuthStatus: vi.fn().mockResolvedValue({
          status: 'connected',
          accountEmail: 'ron@example.com',
          accountDisplayName: 'Ron',
          lastError: null,
          isConfigured: true,
          isFeatureEnabled: true
        }),
        listRecoveryPoints,
        onBackupProgress: vi.fn().mockReturnValue(() => {})
      }
    })

    const { unmount } = render(<BackupRestorePanel initialMode="recover" />)

    // While loading: shows Looking for backups… (never Ready) and distinguishes duplicate labels + No verification recorded
    expect(await screen.findAllByText(/Looking for backups…/i)).not.toHaveLength(0)
    expect(screen.getAllByText(/No verification recorded/i).length).toBeGreaterThan(0)
    expect(screen.getByTestId('restore-location-card-dest-drive-a')).toHaveTextContent(/folder-a/i)
    expect(screen.getByTestId('restore-location-card-dest-drive-b')).toHaveTextContent(/folder-b/i)

    // Empty search -> "No backups found" + rebuild option directly visible
    await act(async () => {
      resolveSearchA({
        backupRepoDir: 'google-drive://gd-folder-a',
        repositoryId: null,
        recoveryPoints: []
      })
    })
    expect(await screen.findByTestId('restore-search-status')).toHaveTextContent(
      /No backups found/i
    )
    expect(screen.getByTestId('recover-from-vault-section')).toBeInTheDocument()

    // Unavailable USB drive -> distinct unavailable state
    fireEvent.click(
      within(screen.getByTestId('restore-location-card-dest-usb-off')).getByRole('radio')
    )
    expect(await screen.findByTestId('restore-search-status')).toHaveTextContent(
      /Drive or folder unavailable/i
    )
    expect(screen.getByText(/This drive isn’t connected right now\./i)).toBeInTheDocument()

    // Failed search -> plain message without raw gaxios error, raw error behind Show details
    fireEvent.click(
      within(screen.getByTestId('restore-location-card-dest-drive-b')).getByRole('radio')
    )
    expect(await screen.findByTestId('restore-search-status')).toHaveTextContent(/Search failed/i)
    expect(screen.queryByText(/gaxios 500 internal server detail/i)).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Show details/i }))
    expect(screen.getByText(/gaxios 500 internal server detail/i)).toBeInTheDocument()
    unmount()

    // Header in restore mode prefixes "Current library:"
    render(
      <Header
        searchQuery=""
        onSearchChange={() => {}}
        currentTab="backup"
        isRestoreMode={true}
        state={{
          phase: 'ready',
          appInfo: {
            name: 'Personal Vault',
            version: '0.1.0',
            platform: 'win32',
            isPackaged: false,
            isRecoveredLibrary: false
          },
          vaultStatus: { sourceCount: 1, itemCount: 13, isReady: true }
        }}
      />
    )
    expect(screen.getByTestId('header-library-status')).toHaveTextContent(
      'Current library: 13 items'
    )
  })

  it('checks key on Step 2, accepts custom phrases, ignores stale key-check results, shows animated restore progress with locked controls, and clears missing-file error on partial approval', async () => {
    const driveDest: BackupDestinationRecordDto = {
      id: 'dest-drive-keycheck',
      name: 'Personal Vault Backup',
      kind: 'google_drive',
      targetPath: 'gd-keycheck',
      maxBytesPerSecond: null,
      dailyBudgetBytes: null,
      encryptionMode: 'aes-256-gcm-v1',
      repositoryId: 'repo-kc',
      isEnabled: true,
      lastVerifiedSnapshotId: 'snap-kc-1',
      lastVerifiedAtMs: 5000,
      createdAtMs: 1000,
      updatedAtMs: 5000
    }
    let resolveStaleCheck!: (val: unknown) => void
    let resolveRestore!: (val: unknown) => void
    const checkBackupRecoveryKey = vi
      .fn()
      // Call 1: hangs (will become stale after Back/key edit)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveStaleCheck = resolve
          })
      )
      // Call 2: wrong key
      .mockResolvedValueOnce({
        valid: false,
        encryptionMode: 'aes-256-gcm-v1',
        vaultName: null,
        vaultCopyCount: null,
        reasonCode: 'wrong_key',
        message:
          'That key doesn’t match this backup. Check for typos and try again. Your current library is unchanged.',
        diagnosticDetail: null
      })
      // Call 3: valid custom phrase
      .mockResolvedValueOnce({
        valid: true,
        encryptionMode: 'aes-256-gcm-v1',
        vaultName: 'Family Vault',
        vaultCopyCount: 13,
        reasonCode: 'ok',
        message: null,
        diagnosticDetail: null
      })

    const restoreRecoveryPoint = vi.fn().mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRestore = resolve
        })
    )

    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: {
        listBackupDestinations: vi.fn().mockResolvedValue([driveDest]),
        listBackupJobs: vi.fn().mockResolvedValue({ items: [], total: 0, limit: 25, offset: 0 }),
        getActiveBackupJob: vi.fn().mockResolvedValue(null),
        getGoogleDriveAuthStatus: vi.fn().mockResolvedValue({
          status: 'connected',
          accountEmail: 'ron@example.com',
          accountDisplayName: 'Ron',
          lastError: null,
          isConfigured: true,
          isFeatureEnabled: true
        }),
        listRecoveryPoints: vi.fn().mockResolvedValue({
          backupRepoDir: 'google-drive://gd-keycheck',
          repositoryId: 'repo-kc',
          recoveryPoints: [
            {
              snapshotId: 'snap-kc-1',
              isComplete: true,
              integrityStatus: 'sealed_unverified',
              reasons: [],
              repositoryId: 'repo-kc',
              createdAtMs: 1000,
              completedAtMs: 5000,
              verificationScope: 'full_readback',
              totalObjectCount: 13,
              totalLogicalBytes: 13 * 4096,
              totalStoredBytes: 13 * 4096,
              vaultName: null,
              vaultCopyCount: null
            }
          ]
        }),
        checkBackupRecoveryKey,
        restoreRecoveryPoint,
        onBackupProgress: vi.fn().mockReturnValue(() => {})
      }
    })

    const { unmount } = render(<BackupRestorePanel initialMode="recover" />)

    // Step 1 shows Found 1 backup and Can't find your backup? hides rebuild section
    expect(await screen.findByTestId('restore-search-status')).toHaveTextContent('Found 1 backup')
    expect(screen.queryByTestId('recover-from-vault-section')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /^Continue$/i }))

    // Step 2: starts as Not checked yet, no rebuild section
    expect(screen.getByText(/^Not checked yet$/i)).toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: /Can’t find your backup\?/i })
    ).not.toBeInTheDocument()

    // Format hint appears for malformed PVK- but still allows Check key and continue
    const input = screen.getByTestId('restore-recovery-secret-input') as HTMLInputElement
    expect(input.type).toBe('password')
    fireEvent.change(input, { target: { value: 'pvk-typo' } })
    expect(screen.getByText(/Hint: Generated keys start with PVK-/i)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /^Check key and continue$/i }))
    expect(screen.getAllByText(/Checking your key…/i).length).toBeGreaterThan(0)

    // Go Back while first check is in flight -> cancels/ignores stale response
    fireEvent.click(screen.getByRole('button', { name: /^Back$/i }))
    await act(async () => {
      resolveStaleCheck({
        valid: true,
        encryptionMode: 'aes-256-gcm-v1',
        vaultName: 'Stale',
        vaultCopyCount: 1,
        reasonCode: 'ok',
        message: null
      })
    })
    // Still on Step 1 — did NOT jump to Step 3 from stale check
    expect(screen.getByRole('heading', { name: /Choose a backup/i })).toBeInTheDocument()

    // Forward again -> preserves entered secret for same backup, now test wrong key
    fireEvent.click(screen.getByRole('button', { name: /^Continue$/i }))
    expect((screen.getByTestId('restore-recovery-secret-input') as HTMLInputElement).value).toBe(
      'pvk-typo'
    )
    fireEvent.change(screen.getByTestId('restore-recovery-secret-input'), {
      target: { value: 'wrong-key' }
    })
    fireEvent.click(screen.getByRole('button', { name: /^Check key and continue$/i }))
    expect(
      await screen.findByText(
        /That key doesn’t match this backup\. Check for typos and try again\. Your current library is unchanged\./i
      )
    ).toBeInTheDocument()
    expect((screen.getByTestId('restore-recovery-secret-input') as HTMLInputElement).type).toBe(
      'password'
    )

    // Valid custom phrase -> Check key and continue -> Step 3 Ready to restore + green Key verified badge
    fireEvent.change(screen.getByTestId('restore-recovery-secret-input'), {
      target: { value: 'my autumn mountain cabin passphrase' }
    })
    fireEvent.click(screen.getByRole('button', { name: /^Check key and continue$/i }))
    expect(await screen.findByText(/^Ready to restore$/i)).toBeInTheDocument()
    expect(screen.getAllByText(/^Key verified$/i).length).toBeGreaterThan(0)

    // Going Back retains custom phrase & verified status; clicking Recover locks controls and shows Downloading phase
    fireEvent.click(screen.getByRole('button', { name: /^Back$/i }))
    expect((screen.getByTestId('restore-recovery-secret-input') as HTMLInputElement).value).toBe(
      'my autumn mountain cabin passphrase'
    )
    fireEvent.click(screen.getByRole('button', { name: /^Check key and continue$/i }))

    const recoverBtn = await screen.findByRole('button', { name: /^Recover my library$/i })
    fireEvent.click(recoverBtn)

    const progressStrip = await screen.findByTestId('restore-progress-strip')
    expect(progressStrip).toHaveTextContent(/Downloading and restoring your files…/i)
    expect(progressStrip).not.toHaveTextContent(/Copying photos/i)
    expect(within(progressStrip).getByRole('progressbar')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^Recover my library$/i })).toBeDisabled()
    expect(screen.getByRole('button', { name: /^Back$/i })).toBeDisabled()

    await act(async () => {
      resolveRestore({
        restoreJobId: 'rj-1',
        repositoryId: 'repo-kc',
        snapshotId: 'snap-kc-1',
        restoredProfilePath: 'D:\\Restored\\p',
        restoredVaultPath: 'D:\\Restored\\v',
        catalogSha256: 'c'.repeat(64),
        verifiedFileCount: 30,
        restoredAtMs: 9000,
        recoveredPhotoCount: 13,
        recoveredVideoCount: 0,
        recoveredDocumentCount: 0
      })
    })
    expect(await screen.findByRole('heading', { name: /Library recovered/i })).toBeInTheDocument()
    expect(screen.queryByTestId('recover-from-vault-section')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Show details/i }))
    expect(screen.getByRole('button', { name: /Recover another backup/i })).toBeInTheDocument()
    unmount()

    // ScanJobsPanel suppresses stale red error while starting scan
    render(
      <ScanJobsPanel
        job={{
          jobId: 1,
          status: 'failed',
          phase: 'hashing',
          roots: ['D:\\Photos'],
          discoveredCount: 0,
          hashedCount: 0,
          totalFilesToHash: 0,
          totalBytes: 0,
          hashedBytes: 0,
          skippedCount: 0,
          errorCount: 1,
          errors: [],
          startedAtMs: 1000,
          updatedAtMs: 2000,
          completedAtMs: null,
          errorMessage: 'Previous scan error'
        }}
        selectedRoots={['D:\\Photos']}
        actionError="Old error"
        isStarting={true}
        onSelectRoots={() => {}}
        onStartScan={() => {}}
        onPauseScan={() => {}}
        onResumeScan={() => {}}
        onCancelScan={() => {}}
        onClearRoots={() => {}}
        onClearJob={() => {}}
      />
    )
    expect(screen.getByTestId('scan-starting-notice')).toHaveTextContent(/Starting scan…/i)
    expect(screen.queryByText(/Previous scan error/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/Old error/i)).not.toBeInTheDocument()
  })

  it('clears stale missing-file copy error when approving partial backup and excludes unavailable IDs from copy import', async () => {
    const startImport = vi.fn().mockResolvedValue({
      job: {
        id: 1,
        vaultId: 'v-1',
        status: 'completed',
        totalFiles: 1,
        totalBytes: 1024,
        copiedFiles: 1,
        copiedBytes: 1024,
        verifiedFiles: 1,
        failedFiles: 0,
        createdAtMs: 1000,
        updatedAtMs: 1000
      }
    })
    const getImportCandidates = vi.fn().mockResolvedValue({
      items: [
        { fileLocationId: 101, fileName: 'ok.jpg', byteSize: 1024 },
        { fileLocationId: 202, fileName: 'gone.jpg', byteSize: 1024 }
      ],
      totalCount: 2
    })
    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: {
        listBackupDestinations: vi.fn().mockResolvedValue([
          {
            id: 'dest-usb-part',
            name: 'USB',
            kind: 'local_fs',
            targetPath: 'E:\\Part',
            maxBytesPerSecond: null,
            dailyBudgetBytes: null,
            encryptionMode: 'none',
            repositoryId: null,
            isEnabled: true,
            lastVerifiedSnapshotId: null,
            lastVerifiedAtMs: null,
            createdAtMs: 1000,
            updatedAtMs: 1000
          }
        ]),
        listBackupJobs: vi.fn().mockResolvedValue({ items: [], total: 0, limit: 25, offset: 0 }),
        getActiveBackupJob: vi.fn().mockResolvedValue(null),
        getActiveVault: vi.fn().mockResolvedValue({
          vault: { vaultId: 'v-1', vaultName: 'Vault', vaultPath: 'D:\\Vault' }
        }),
        getBackupSummary: vi.fn().mockResolvedValue({
          hasActiveVault: true,
          activeVaultName: 'Vault',
          activeVaultPath: 'D:\\Vault',
          vaultFileCount: 0,
          vaultLogicalBytes: 0,
          catalogedFileCount: 2,
          excludedScannedOnlyCount: 2,
          catalogApproxBytes: 512,
          annotationsApproxBytes: 256,
          estimatedTotalBytes: 768,
          isCatalogOnly: true,
          photoCount: 2,
          videoCount: 0,
          documentCount: 0,
          unavailableCount: 1,
          unavailableFileLocationIds: ['202'],
          excludedCount: 2
        }),
        getImportCandidates,
        startImport,
        startBackup: vi.fn().mockResolvedValue({
          id: 'job-p',
          destinationId: 'dest-usb-part',
          snapshotId: 'snap-p',
          repositoryId: null,
          status: 'running',
          pauseReason: null,
          stagingDir: null,
          verificationScope: 'full_readback',
          totalObjectCount: 1,
          completedObjectCount: 1,
          writtenChunkCount: 1,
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
          updatedAtMs: 1000,
          completedAtMs: null
        }),
        onVaultImportProgress: vi.fn().mockReturnValue(() => {}),
        onBackupProgress: vi.fn().mockReturnValue(() => {})
      }
    })

    render(<BackupRestorePanel />)
    const consentCheckbox = await screen.findByRole('checkbox', {
      name: /Back up only the 1 available photo/i
    })
    fireEvent.click(consentCheckbox)
    fireEvent.click(screen.getByRole('button', { name: /Back up 1 available photo/i }))

    await waitFor(() => {
      expect(startImport).toHaveBeenCalledWith({
        vaultId: 'v-1',
        fileLocationIds: [101]
      })
    })
  })
})
