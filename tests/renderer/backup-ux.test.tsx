// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { App } from '../../src/renderer/src/App'
import { BackupRestorePanel } from '../../src/renderer/src/components/BackupRestorePanel'
import { EmptyState } from '../../src/renderer/src/components/EmptyState'
import { Header } from '../../src/renderer/src/components/Header'
import type { BackupProgressEvent } from '../../src/shared/validation/backup-ipc-schemas'
import type { VaultImportProgress } from '../../src/shared/validation/ipc-schemas'

afterEach(() => {
  window.localStorage.clear()
  cleanup()
  vi.restoreAllMocks()
})

describe('Backup & Restore nontechnical guided UX', () => {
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

    // Step 1 shows Action needed before connecting Drive
    expect(screen.getByText(/Action needed/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Connect Google Drive/i })).toBeInTheDocument()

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
    const verifyRecoveryPoint = vi.fn().mockResolvedValue({
      repositoryId: 'repo-auto-1',
      snapshotId: 'snap-auto-1',
      schemaVersion: 17,
      verifiedObjectCount: 4,
      verifiedFileCount: 5,
      hasVault: true,
      hasAnnotations: true
    })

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

    // Step 1: Connect Google Drive -> automatically prepares default destination & confirms beside button
    fireEvent.click(await screen.findByRole('button', { name: /Connect Google Drive/i }))
    await waitFor(() => {
      expect(prepareDefaultGoogleDriveDestination).toHaveBeenCalled()
    })
    expect(await screen.findByText(/Connected to Google Drive/i)).toBeInTheDocument()
    expect(screen.getAllByText(/Personal Vault Backup/i).length).toBeGreaterThan(0)

    // Step 2: Generated recovery key with Save and Print actions
    const generatedKeyField = screen.getByTestId('generated-recovery-key-display')
    const generatedKey = generatedKeyField.textContent?.trim() ?? ''
    expect(generatedKey).toMatch(/^PVK-/)

    fireEvent.click(screen.getByRole('button', { name: /Save key/i }))
    await waitFor(() => {
      expect(saveRecoveryKeyFile).toHaveBeenCalledWith({
        recoveryKey: generatedKey,
        destinationName: 'Personal Vault Backup'
      })
    })
    expect(await screen.findByText(/Recovery key saved/i)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /Print key/i }))
    expect(printSpy).toHaveBeenCalled()

    // Step 3: Shows 3 files still only in original folder -> Add those files to the vault -> refreshes counts
    expect(screen.getAllByText(/3 .* only in their original folder/i).length).toBeGreaterThan(0)
    fireEvent.click(screen.getByRole('button', { name: /Add those files to the vault/i }))
    await waitFor(() => {
      expect(startImport).toHaveBeenCalledWith({
        vaultId: 'vault-1',
        selection: 'all_unimported'
      })
    })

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
      expect(screen.getByTestId('backup-prestart-files')).toHaveTextContent(/3 vault files/i)
    })

    // Step 4: Start backup -> shows Preparing, then Uploading, then Checking your backup, then Backup verified
    fireEvent.click(screen.getByRole('button', { name: /Back up now/i }))
    await waitFor(() => {
      expect(screen.getByText(/^1\. Preparing$/i)).toBeInTheDocument()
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
      expect(screen.getByText(/^2\. Uploading$/i)).toBeInTheDocument()
    })

    jobs = [completedJob]
    await act(async () => {
      progressListener?.({ job: completedJob })
    })

    await waitFor(() => {
      expect(startBackup).toHaveBeenCalledWith({
        destinationId: 'dest-drive-auto',
        recoverySecret: generatedKey
      })
      expect(verifyRecoveryPoint).toHaveBeenCalledWith({
        destinationKind: 'google_drive',
        driveFolderId: 'folder-auto-1',
        snapshotId: 'snap-auto-1',
        recoverySecret: generatedKey
      })
    })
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
    const verifyRecoveryPoint = vi
      .fn()
      .mockRejectedValueOnce(new Error('Temporary network timeout'))
      .mockResolvedValueOnce({
        repositoryId: 'repo-existing',
        snapshotId: 'snap-verify-fail',
        schemaVersion: 17,
        verifiedObjectCount: 4,
        verifiedFileCount: 5,
        hasVault: true,
        hasAnnotations: true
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

    await waitFor(() => {
      expect(
        screen.getAllByText(/Enter your recovery key to see what’s inside\./i).length
      ).toBeGreaterThan(0)
    })
    expect(screen.queryByText(/File count unavailable/i)).not.toBeInTheDocument()

    // Existing encrypted destination accepts original recovery phrase
    const secretInput = screen.getByTestId('backup-recovery-secret-input')
    fireEvent.change(secretInput, { target: { value: 'original-dummy-phrase' } })
    fireEvent.click(screen.getByRole('button', { name: /Back up now/i }))

    await act(async () => {
      progressListener?.({ job: completedJob })
    })

    // Upload succeeded AND verification failed -> both outcomes shown + Retry check available
    expect(await screen.findByText(/Upload finished/i)).toBeInTheDocument()
    expect(screen.getByText(/Verification check failed/i)).toBeInTheDocument()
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

    // Enter key once -> click Recover my library
    fireEvent.change(screen.getByTestId('restore-recovery-secret-input'), {
      target: { value: 'dummy-restore-key' }
    })
    fireEvent.click(screen.getByRole('button', { name: /^Recover my library$/i }))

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

    const backupNowBtn = await screen.findByRole('button', { name: /Back up now/i })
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

    // Explicit Refresh button still triggers a reload
    const refreshBtns = screen.getAllByRole('button', { name: /Refresh backup history/i })
    fireEvent.click(refreshBtns[0]!)
    await waitFor(() => {
      expect(listRecoveryPoints).toHaveBeenCalledTimes(2)
    })

    // Switching destinations still loads recovery points for the newly selected destination
    fireEvent.click(screen.getByRole('button', { name: /Backup settings/i }))
    fireEvent.click(screen.getByLabelText(/Backup Drive E/i))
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
})
