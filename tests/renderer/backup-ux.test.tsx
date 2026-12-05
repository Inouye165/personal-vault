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
  BackupVerifyProgressEvent,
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
        expect(screen.getByRole('button', { name: 'Use this folder' })).toBeInTheDocument()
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

  it('chooses an empty Drive folder on first sign-in, saves a new key, and backs up the library', async () => {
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
    const defaultDriveDest = {
      ...driveDest,
      id: 'dest-drive-older',
      name: 'Earlier Drive backup',
      targetPath: 'folder-older'
    }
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
      destinations = [defaultDriveDest]
      return {
        destination: defaultDriveDest,
        folderName: defaultDriveDest.name,
        reusedExisting: true,
        writeCheckPassed: true
      }
    })
    const configureBackupDestination = vi.fn().mockImplementation(async () => {
      destinations = [defaultDriveDest, driveDest]
      return driveDest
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
        configureBackupDestination,
        listGoogleDriveFolders: vi
          .fn()
          .mockResolvedValue([{ id: defaultDriveDest.targetPath, name: defaultDriveDest.name }]),
        createGoogleDriveFolder: vi.fn().mockResolvedValue({
          id: driveDest.targetPath,
          name: driveDest.name
        }),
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
        listRecoveryPoints: vi.fn().mockImplementation(async ({ driveFolderId }) => ({
          backupRepoDir: `google-drive://${driveFolderId}`,
          repositoryId: driveFolderId === defaultDriveDest.targetPath ? 'repo-older' : null,
          recoveryPoints:
            driveFolderId === defaultDriveDest.targetPath
              ? [{ ...completedJob, snapshotId: 'snap-older', isComplete: true }]
              : []
        })),
        onBackupProgress: vi.fn((cb) => {
          progressListener = cb
          return () => {}
        })
      }
    })

    render(<BackupRestorePanel />)

    // Start signed out, then choose a fresh folder even though Drive already has a backup location.
    fireEvent.click(await screen.findByRole('button', { name: /^Google Drive$/i }))
    await waitFor(() => {
      expect(prepareDefaultGoogleDriveDestination).toHaveBeenCalled()
    })
    expect(await screen.findByText(/Google Drive connected/i)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Choose a different Google Drive folder/i }))
    expect(await screen.findByRole('option', { name: defaultDriveDest.name })).toBeInTheDocument()
    fireEvent.change(screen.getByRole('textbox', { name: /Or create a new folder/i }), {
      target: { value: driveDest.name }
    })
    fireEvent.click(screen.getByRole('button', { name: /^Create folder$/i }))
    await screen.findByRole('option', { name: driveDest.name })
    fireEvent.click(screen.getByRole('button', { name: /^Use this folder$/i }))
    await waitFor(() =>
      expect(configureBackupDestination).toHaveBeenCalledWith(
        expect.objectContaining({ targetPath: driveDest.targetPath })
      )
    )
    fireEvent.click(await screen.findByRole('button', { name: /^Continue to recovery key$/i }))
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByRole('heading', { name: /Recovery key/i }))
    })

    // Step 2: Generated recovery key with Save as a file and Print actions, plus I've saved this key confirmation
    const generatedKeyField = await screen.findByTestId('generated-recovery-key-display')
    expect(screen.queryByText(/An older backup/i)).not.toBeInTheDocument()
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

    const savedKeyCheckbox = screen.getByRole('checkbox', {
      name: /I’ve saved a copy I can access without this computer/i
    })
    expect(savedKeyCheckbox).not.toBeChecked()
    fireEvent.click(savedKeyCheckbox)
    expect(savedKeyCheckbox).toBeChecked()
    fireEvent.click(screen.getByRole('button', { name: /^Continue to review$/i }))
    await waitFor(() => {
      expect(document.activeElement).toBe(
        screen.getByRole('heading', { name: /Review and back up/i })
      )
    })

    // Step 3: Single primary action prepares copies automatically + starts backup -> Preparing/Saving/Checking -> Step 4 Verified
    expect(
      screen.getByText(
        /3 photos will be backed up to Google Drive · Personal Vault Backup\. Your originals stay where they are\./i
      )
    ).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Back up 3 photos/i }))
    await waitFor(() => {
      expect(startImport).toHaveBeenCalledWith({
        vaultId: 'vault-1',
        selection: 'all_unimported'
      })
    })
    expect(await screen.findByText(/1\. Preparing copies/i)).toBeInTheDocument()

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
      expect(screen.getByText(/2\. Saving backup/i)).toBeInTheDocument()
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
    expect(notice.getByText(/Upload complete\./i)).toBeInTheDocument()
    expect(notice.getAllByText(/Google Drive · Personal Vault Backup/i).length).toBeGreaterThan(0)
    expect(notice.getByText(/Checking your backup:/i)).toBeInTheDocument()
    expect(
      notice.getByText(/You can browse your photos.*Keep Personal Vault open/i)
    ).toBeInTheDocument()
    expect(screen.queryByText(/Checked on /i)).not.toBeInTheDocument()
    expect(screen.queryByText(/SHA-256 checksum/i)).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Show details/i }))
    expect(screen.getByText(/SHA-256 checksum/i)).toBeInTheDocument()
    await act(async () => finishVerification(verifyResult))

    await waitFor(() => {
      expect(screen.getByText(/All set\./i)).toBeInTheDocument()
      expect(screen.getAllByText(/Checked on /i).length).toBeGreaterThan(0)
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
        listBackupJobs: vi.fn().mockResolvedValue({ items: [], total: 0, limit: 25, offset: 0 }),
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

    // Unverified remote snapshot MUST stay out of backup history, while Switch/Recover still handles locked uncertainty cleanly
    expect(screen.queryByRole('button', { name: /View backup history/i })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Recover my library/i }))
    await waitFor(() => {
      expect(
        screen.getAllByText(/Item count will appear after the key is checked\./i).length
      ).toBeGreaterThan(0)
    })
    expect(screen.queryByText(/File count unavailable/i)).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Back up my library/i }))

    // Older backup found -> Choose Use my existing recovery key -> enter phrase -> Continue -> Back up -> fail verification -> Retry check
    fireEvent.click(screen.getByRole('radio', { name: /Use my existing recovery key/i }))
    const secretInput = await screen.findByTestId('backup-recovery-secret-input')
    fireEvent.change(secretInput, { target: { value: 'original-dummy-phrase' } })
    fireEvent.click(screen.getByRole('button', { name: /^Continue to review$/i }))
    fireEvent.click(await screen.findByRole('button', { name: /Back up 2 photos/i }))

    await act(async () => {
      progressListener?.({ job: completedJob })
    })

    expect(await screen.findByText(/Verification check failed/i)).toBeInTheDocument()
    expect(screen.queryByText(/Checked on /i)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /View backup history/i })).not.toBeInTheDocument()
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
    expect(
      notice.getByText(/Checking your backup:.*Google Drive · Personal Vault Backup/i)
    ).toBeInTheDocument()
    expect(notice.queryByText(/Your backup was saved to/i)).not.toBeInTheDocument()
    await act(async () => finishVerification(verifyResult))

    await waitFor(() => {
      expect(screen.getByText(/All set\./i)).toBeInTheDocument()
      expect(screen.getAllByText(/Checked on /i).length).toBeGreaterThan(0)
    })
    expect(screen.getByRole('button', { name: /View backup history \(1\)/i })).toBeInTheDocument()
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

    // Paused rate-limited job stays out of backup history
    expect(screen.queryByRole('button', { name: /View backup history/i })).not.toBeInTheDocument()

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
    expect(localBtn).toHaveClass('btn-secondary')
    expect(screen.queryByText(/^Recommended$/i)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^Another location$/i })).toBeInTheDocument()

    // Unavailable Google Drive card and test-build notice are hidden
    expect(screen.queryByRole('button', { name: /Google Drive/i })).not.toBeInTheDocument()
    expect(screen.queryByText(/not configured/i)).not.toBeInTheDocument()

    expect(within(screen.getByLabelText('Upcoming steps')).queryByText(/^Next$/i)).toBeNull()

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
    expect(await screen.findByText(/Google Drive connected/i)).toBeInTheDocument()
    expect(screen.getByText(/ron@example\.com/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^Disconnect$/i })).toBeInTheDocument()
    expect(screen.getAllByText(/Personal Vault Backup/i).length).toBeGreaterThan(0)
    expect(screen.getByText(/Folder in your Google Drive/i)).toBeInTheDocument()
    expect(
      screen.getByText(/No backup here yet\. You’ll create a recovery key in the next step\./i)
    ).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /^Continue to recovery key$/i }))

    // Required key explanation visible and checkbox sits directly above disabled Continue to review
    expect(
      await screen.findByText(/You’ll need this recovery key to unlock your backup later/i)
    ).toBeInTheDocument()
    const savedConfirmCheckbox = screen.getByRole('checkbox', {
      name: /I’ve saved a copy I can access without this computer/i
    })
    expect(savedConfirmCheckbox).not.toBeChecked()
    expect(screen.getByRole('button', { name: /^Continue to review$/i })).toBeDisabled()

    // Legacy phrase toggle lives under Advanced key options
    expect(
      screen.queryByRole('button', { name: /Use my own recovery phrase instead/i })
    ).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /^Advanced key options$/i }))
    expect(
      screen.getByRole('button', { name: /Use my own recovery phrase instead/i })
    ).toBeInTheDocument()

    // Canceling Save as a file leaves Key file saved hidden and Save as a file primary
    fireEvent.click(screen.getByRole('button', { name: /Save as a file/i }))
    await waitFor(() => expect(saveRecoveryKeyFile).toHaveBeenCalledTimes(1))
    expect(screen.queryByText(/Key file saved/i)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Save as a file/i })).toHaveClass('btn-primary')
    expect(savedConfirmCheckbox).not.toBeChecked()

    // Succeeding Save as a file shows Key file saved + PC warning + photo-library warning + Show me the file, and makes Save secondary
    fireEvent.click(screen.getByRole('button', { name: /Save as a file/i }))
    await waitFor(() => {
      expect(screen.getByText(/Key file saved/i)).toBeInTheDocument()
    })
    expect(screen.getByRole('button', { name: /Save as a file/i })).toHaveClass('btn-secondary')
    expect(
      screen.getByText(/you also keep a copy you can reach without this computer/i)
    ).toBeInTheDocument()
    expect(screen.getByText(/included in your photo library/i)).toBeInTheDocument()
    expect(savedConfirmCheckbox).not.toBeChecked()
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
    fireEvent.click(screen.getByRole('button', { name: /^Continue to recovery key$/i }))

    // Multi-destination setup reaches Step 2 Recovery key -> enter key -> Continue to Step 3 Review
    const secretInput = await screen.findByTestId('backup-recovery-secret-input')
    fireEvent.change(secretInput, {
      target: { value: 'dummy-multi-phrase' }
    })
    fireEvent.click(screen.getByRole('button', { name: /^Continue to review$/i }))

    // Step 3 hides working copy folder setup from the default review screen; Show details reveals path, space check & custom picker
    expect(
      screen.queryByText(/Choose where Personal Vault should keep its photo copies/i)
    ).not.toBeInTheDocument()
    expect(screen.queryByText(/Available:/i)).not.toBeInTheDocument()
    fireEvent.click(screen.getAllByRole('button', { name: /Show details/i })[0]!)
    expect(await screen.findByText(/Available:/i)).toBeInTheDocument()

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

    // Use recommended folder -> copies photos with Preparing copies (X of N)… then continues into both destinations
    fireEvent.click(screen.getByRole('button', { name: /Use recommended folder/i }))
    await waitFor(() => expect(startImport).toHaveBeenCalled())
    expect(screen.getByText(/Preparing copies \(4 of 13\)…/i)).toBeInTheDocument()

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
    expect(await screen.findByText(/An older backup.*already in/i)).toBeInTheDocument()
    expect(screen.getByRole('radio', { name: /Use my existing recovery key/i })).toBeChecked()
    expect(screen.getByRole('radio', { name: /Start a new backup/i })).not.toBeChecked()

    // Key field shows message when typed; wrong key jumps back to Step 2 with inline error & Action needed
    fireEvent.change(screen.getByTestId('backup-recovery-secret-input'), {
      target: { value: 'wrong-dummy-phrase' }
    })
    fireEvent.click(screen.getByRole('button', { name: /^Continue to review$/i }))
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
    fireEvent.click(screen.getByRole('radio', { name: /Start a new backup/i }))
    expect(screen.queryByTestId('backup-recovery-secret-input')).not.toBeInTheDocument()
    fireEvent.click(await screen.findByRole('button', { name: /^Change name$/i }))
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
      /13 photos and 1 document will be backed up to USB Backup Drive \(E:\\Backup\)\. Your originals stay where they are\./i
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

    expect(await screen.findByText(/^Recovered 13 photos$/i)).toBeInTheDocument()
    expect(screen.queryByTestId('restore-recovery-secret-input')).not.toBeInTheDocument()
    expect(screen.queryByText(/32 files restored/i)).not.toBeInTheDocument()

    const openBtn = screen.getByRole('button', { name: /^Open recovered library$/i })
    expect(openBtn).toHaveClass('btn-primary')
    expect(
      screen.getByText(/You can open the recovered copy in its own window/i)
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

    // Invalid saved local destination lands on Step 1 with overlap warning + Choose a different folder
    expect(
      await screen.findByText(/overlaps where Personal Vault keeps its photo copies/i)
    ).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Choose a different folder/i }))

    // Picking an overlapping subfolder via Browse immediately rejects it and keeps Use this folder disabled
    fireEvent.click(screen.getByRole('button', { name: /Browse…/i }))
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Use this folder/i })).toBeDisabled()
    })
    expect(configureBackupDestination).not.toHaveBeenCalled()

    // Clicking Choose a different folder inside the error callout and picking E:\SafeUSBBackup validates & saves immediately
    const retryChooseBtns = screen.getAllByRole('button', { name: /Choose a different folder/i })
    fireEvent.click(retryChooseBtns[retryChooseBtns.length - 1]!)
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

    // While Drive Folder A check is still pending: shows "Checking this folder…" and MUST NOT offer new key creation
    expect(await screen.findByText(/Checking this folder…/i)).toBeInTheDocument()
    expect(screen.queryByTestId('generated-recovery-key-display')).not.toBeInTheDocument()

    // Switch to Drive Folder B before Folder A settles (Use this location advances directly to recovery key)
    fireEvent.click(screen.getByRole('button', { name: /^Back$/i }))
    const useThisBtns = await screen.findAllByRole('button', { name: /^Use this location$/i })
    fireEvent.click(useThisBtns[0]!)
    expect(await screen.findByText(/Checking this folder…/i)).toBeInTheDocument()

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
    expect(await screen.findByText(/An older backup.*already in/i)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Where do I find my key\?/i }))
    expect(screen.getByText(/personal-vault-recovery-key\.txt/i)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('radio', { name: /Start a new backup/i }))
    expect(screen.getByText(/Your older backup stays in Google Drive\./i)).toBeInTheDocument()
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
    // Plain-language summary appears in the alert and raw error sits behind Show details
    expect(await screen.findByText(/Action needed/i)).toBeInTheDocument()
    expect(
      screen
        .getAllByRole('alert')
        .some((el) => /backup failed|disk space|not enough space/i.test(el.textContent ?? ''))
    ).toBe(true)
    const showDetailsBtns = screen.getAllByRole('button', { name: /Show details/i })
    fireEvent.click(showDetailsBtns[showDetailsBtns.length - 1]!)
    expect(await screen.findByText(/Not enough space on backup drive\./i)).toBeInTheDocument()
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
        /All set\. 11 photos were backed up and checked \(2 unreachable files were left out\)\./i
      )
    ).toBeInTheDocument()
    expect(screen.getAllByText(/USB Drive E \(E:\\PartialBackup\)/i).length).toBeGreaterThan(0)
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

    // Return-visit Overview sees Up to date + Back up again -> clicking Back up again opens the chooser directly
    expect(await screen.findByText(/Google Drive · Personal Vault Backup/i)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Back up again/i }))

    expect(await screen.findByText(/Your backup location/i)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Add another location \(optional\)/i }))
    expect(
      screen.getByRole('button', { name: /Choose another Google Drive folder/i })
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^USB drive$/i })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^Another location$/i })).toBeInTheDocument()

    // Click USB drive -> Use this folder E:\Personal Vault Backup -> lands straight on Review (skips extra Review button)
    fireEvent.click(screen.getByRole('button', { name: /^USB drive$/i }))
    fireEvent.change(screen.getByLabelText(/USB drive folder path/i), {
      target: { value: 'E:\\Personal Vault Backup' }
    })
    fireEvent.click(screen.getByRole('button', { name: /Use this folder/i }))

    // Review shows USB destination and concrete verification wording is used after backup finishes
    await waitFor(() => {
      expect(screen.getByTestId('backup-prestart-destination')).toHaveTextContent(
        'USB drive (E: MYUSB) · Personal Vault Backup'
      )
    })
    fireEvent.click(screen.getByRole('button', { name: /Back up 5 photos/i }))

    expect(
      await screen.findByText(/All set\. Your 5 photos were backed up and checked\./i)
    ).toBeInTheDocument()
    expect(
      screen.getAllByText(/USB drive \(E: MYUSB\) · Personal Vault Backup/i).length
    ).toBeGreaterThan(0)
    expect(container.textContent).not.toMatch(/SHA-256 checksum/i)
    fireEvent.click(screen.getByRole('button', { name: /Show details/i }))
    expect(
      screen.getByText(
        /compares every saved photo, document, and sidecar file against its recorded SHA-256 checksum/i
      )
    ).toBeInTheDocument()

    // Expand More options -> Receipt chooser displays BOTH saved locations with separate verification times + fresh choices
    const fmtOpts: Intl.DateTimeFormatOptions = {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      hour: 'numeric',
      minute: '2-digit'
    }
    fireEvent.click(screen.getByRole('button', { name: /More options/i }))
    const receiptChooser = screen.getByTestId('backup-receipt-chooser')
    expect(receiptChooser).toHaveTextContent('Personal Vault Backup')
    expect(receiptChooser).toHaveTextContent('Folder in your Google Drive')
    expect(receiptChooser).toHaveTextContent('USB drive (E: MYUSB) · Personal Vault Backup')
    expect(receiptChooser).toHaveTextContent(
      new Date(driveTimeMs).toLocaleString(undefined, fmtOpts)
    )
    expect(receiptChooser).toHaveTextContent(new Date(usbTimeMs).toLocaleString(undefined, fmtOpts))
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
    expect(document.getElementById(popoverId)).toHaveTextContent(/PVK-ABCD-EFGH-JKLM-NPQR-STUV/i)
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
    fireEvent.click(
      screen.getByRole('checkbox', {
        name: /I’ve saved a copy I can access without this computer/i
      })
    )
    fireEvent.click(screen.getByRole('button', { name: /^Continue to review$/i }))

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
    fireEvent.click(
      screen.getByRole('checkbox', {
        name: /I’ve saved a copy I can access without this computer/i
      })
    )
    fireEvent.click(screen.getByRole('button', { name: /^Continue to review$/i }))
    fireEvent.click(await screen.findByRole('button', { name: /Back up 13 photos/i }))

    await act(async () => {
      progressListener?.({ job: job13 })
    })

    // During verification: indeterminate progressbar shown, NEVER Step 4 "All set." or "Checked on"
    const verifBox = await screen.findByTestId('backup-verification-progress')
    expect(within(verifBox).getByRole('progressbar')).toBeInTheDocument()
    expect(verifBox).toHaveTextContent(/You can browse your photos/i)
    expect(screen.queryByRole('heading', { name: /Backup complete/i })).not.toBeInTheDocument()
    expect(screen.queryByText(/All set\./i)).not.toBeInTheDocument()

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

    expect(
      await screen.findByText(/All set\. Your 13 photos were backed up and checked\./i)
    ).toBeInTheDocument()
    expect(screen.getAllByText(/Google Drive · Personal Vault Backup/i).length).toBeGreaterThan(0)
    expect(screen.getAllByText(/Checked on /i).length).toBeGreaterThan(0)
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

    // While loading: shows Checking this folder… (never Ready) and distinguishes duplicate labels + No verification recorded
    expect(await screen.findAllByText(/Checking this folder…/i)).not.toHaveLength(0)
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
      /Could not reach this backup location/i
    )
    expect(screen.getByText(/This drive isn’t connected right now\./i)).toBeInTheDocument()

    // Failed search -> plain message without raw gaxios error, raw error behind Show details
    fireEvent.click(
      within(screen.getByTestId('restore-location-card-dest-drive-b')).getByRole('radio')
    )
    expect(await screen.findByTestId('restore-search-status')).toHaveTextContent(
      /Could not check this folder/i
    )
    expect(screen.queryByText(/gaxios 500 internal server detail/i)).not.toBeInTheDocument()
    const detailBtns = screen.getAllByRole('button', { name: /Show details/i })
    fireEvent.click(detailBtns[detailBtns.length - 1]!)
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

    // Step 1 shows single-backup fast card ("We found your backup") and Can't find your backup? hides rebuild section
    expect(await screen.findByTestId('recover-single-backup-card')).toHaveTextContent(
      /We found your backup/i
    )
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
    expect(screen.getByRole('heading', { name: /We found your backup/i })).toBeInTheDocument()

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
    expect(await screen.findByRole('heading', { name: /Recovered 13 photos/i })).toBeInTheDocument()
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

  it('enforces strict verified-only backup history across running/paused/failed/canceled/unverified states, keeps verified count during next run, and syncs verifiedAtMs across Step 4, More options, History, and reload', async () => {
    const dest = {
      id: 'dest-strict-1',
      name: 'USB Strict Drive',
      kind: 'local_fs' as const,
      targetPath: 'E:\\StrictBackup',
      maxBytesPerSecond: null,
      dailyBudgetBytes: null,
      encryptionMode: 'none' as const,
      repositoryId: 'repo-strict',
      isEnabled: true,
      lastVerifiedSnapshotId: null as string | null,
      lastVerifiedAtMs: null as number | null,
      createdAtMs: 1000,
      updatedAtMs: 1000
    }
    const unusedOlderDest = {
      id: 'dest-unused-old',
      name: 'Unused Older Folder',
      kind: 'local_fs' as const,
      targetPath: 'D:\\UnusedOlder',
      maxBytesPerSecond: null,
      dailyBudgetBytes: null,
      encryptionMode: 'none' as const,
      repositoryId: null,
      isEnabled: true,
      lastVerifiedSnapshotId: null,
      lastVerifiedAtMs: null,
      createdAtMs: 500,
      updatedAtMs: 500
    }
    const verifiedAt1 = new Date(2026, 11, 2, 9, 15, 42).getTime()
    let currentJobs: Array<Record<string, unknown>> = [
      {
        id: 'job-prior-canceled',
        destinationId: dest.id,
        snapshotId: 'snap-prior-canceled',
        repositoryId: 'repo-strict',
        status: 'canceled',
        pauseReason: null,
        stagingDir: null,
        verificationScope: null,
        totalObjectCount: 12,
        completedObjectCount: 3,
        writtenChunkCount: 0,
        reusedChunkCount: 0,
        totalLogicalBytes: 5 * 1024 * 1024,
        totalStoredBytes: 5 * 1024 * 1024,
        transferredBytes: 1024,
        manifestSha256: null,
        abandonedFromJobId: null,
        errorCode: null,
        errorMessage: null,
        createdAtMs: 500,
        startedAtMs: 500,
        updatedAtMs: 600,
        completedAtMs: null
      },
      {
        id: 'job-prior-failed',
        destinationId: dest.id,
        snapshotId: 'snap-prior-failed',
        repositoryId: 'repo-strict',
        status: 'failed',
        pauseReason: null,
        stagingDir: null,
        verificationScope: null,
        totalObjectCount: 12,
        completedObjectCount: 3,
        writtenChunkCount: 0,
        reusedChunkCount: 0,
        totalLogicalBytes: 5 * 1024 * 1024,
        totalStoredBytes: 5 * 1024 * 1024,
        transferredBytes: 1024,
        manifestSha256: null,
        abandonedFromJobId: null,
        errorCode: null,
        errorMessage: 'Network hiccup',
        createdAtMs: 400,
        startedAtMs: 400,
        updatedAtMs: 450,
        completedAtMs: null
      }
    ]
    let progressListener: ((evt: BackupProgressEvent) => void) | null = null
    let resolveVerify!: (val: unknown) => void

    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: {
        listBackupDestinations: vi.fn(async () => [{ ...dest }, { ...unusedOlderDest }]),
        getBackupDestinationStatuses: vi.fn(async () => [
          {
            destinationId: dest.id,
            name: dest.name,
            kind: dest.kind,
            targetPath: dest.targetPath,
            encryptionMode: dest.encryptionMode,
            locationType: 'usb_drive' as const,
            displayLabel: 'USB drive (E:) · StrictBackup',
            folderName: 'StrictBackup',
            driveLetter: 'E:',
            driveLabel: null,
            isConnected: true,
            freshnessStatus: dest.lastVerifiedSnapshotId
              ? ('up_to_date' as const)
              : ('never_backed_up' as const),
            lastVerifiedSnapshotId: dest.lastVerifiedSnapshotId,
            lastVerifiedAtMs: dest.lastVerifiedAtMs,
            latestJobId: null,
            latestJobStatus: null,
            latestJobErrorCode: null,
            latestJobErrorMessage: null
          },
          {
            destinationId: unusedOlderDest.id,
            name: unusedOlderDest.name,
            kind: unusedOlderDest.kind,
            targetPath: unusedOlderDest.targetPath,
            encryptionMode: unusedOlderDest.encryptionMode,
            locationType: 'local_folder' as const,
            displayLabel: 'Folder on this PC · UnusedOlder',
            folderName: 'UnusedOlder',
            driveLetter: 'D:',
            driveLabel: null,
            isConnected: true,
            freshnessStatus: 'never_backed_up' as const,
            lastVerifiedSnapshotId: null,
            lastVerifiedAtMs: null,
            latestJobId: null,
            latestJobStatus: null,
            latestJobErrorCode: null,
            latestJobErrorMessage: null
          }
        ]),
        listBackupJobs: vi.fn(async () => ({
          items: currentJobs,
          total: currentJobs.length,
          limit: 25,
          offset: 0
        })),
        getActiveBackupJob: vi.fn(
          async () =>
            currentJobs.find((j) => j.status === 'running' || j.status === 'capturing') ?? null
        ),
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
          estimatedTotalBytes: 5 * 1024 * 1024 + 1536,
          isCatalogOnly: false,
          photoCount: 5,
          videoCount: 0,
          documentCount: 0,
          unavailableCount: 0
        }),
        listRecoveryPoints: vi.fn(async () => ({
          backupRepoDir: dest.targetPath,
          repositoryId: 'repo-strict',
          recoveryPoints: dest.lastVerifiedSnapshotId
            ? [
                {
                  snapshotId: dest.lastVerifiedSnapshotId,
                  isComplete: true,
                  reasons: [],
                  repositoryId: 'repo-strict',
                  createdAtMs: 1000,
                  completedAtMs: 2000,
                  verificationScope: 'full_readback' as const,
                  totalObjectCount: 12,
                  totalLogicalBytes: 5 * 1024 * 1024,
                  totalStoredBytes: 5 * 1024 * 1024,
                  vaultName: 'Personal Vault',
                  vaultCopyCount: 5
                }
              ]
            : []
        })),
        startBackup: vi.fn(async () => {
          const j = {
            id: 'job-strict-1',
            destinationId: dest.id,
            snapshotId: 'snap-strict-1',
            repositoryId: 'repo-strict',
            status: 'capturing',
            pauseReason: null,
            stagingDir: 'C:\\staging\\1',
            verificationScope: null,
            totalObjectCount: 12,
            completedObjectCount: 0,
            writtenChunkCount: 0,
            reusedChunkCount: 0,
            totalLogicalBytes: 5 * 1024 * 1024,
            totalStoredBytes: 5 * 1024 * 1024,
            transferredBytes: 0,
            manifestSha256: null,
            abandonedFromJobId: null,
            errorCode: null,
            errorMessage: null,
            createdAtMs: 1000,
            startedAtMs: 1000,
            updatedAtMs: 1000,
            completedAtMs: null
          }
          currentJobs = [j, ...currentJobs]
          return j
        }),
        resumeBackup: vi.fn(async () => {
          const resumed = { ...currentJobs[0], status: 'running', pauseReason: null }
          currentJobs = [resumed, ...currentJobs.slice(1)]
          return resumed
        }),
        verifyRecoveryPoint: vi.fn(
          () =>
            new Promise((resolve) => {
              resolveVerify = resolve
            })
        ),
        onBackupProgress: vi.fn((cb) => {
          progressListener = cb
          return () => {}
        })
      }
    })

    const { unmount } = render(<BackupRestorePanel />)

    // Before first backup completes: View backup history stays hidden
    expect(await screen.findByRole('button', { name: /Back up 5 photos/i })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /View backup history/i })).not.toBeInTheDocument()
    expect(screen.getByTestId('backup-prestart-files')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /Back up 5 photos/i }))
    await waitFor(() => {
      expect(currentJobs.length).toBeGreaterThan(0)
    })

    // During running: prestart "ready" banner is hidden, unified stage tracker & supporting-files label shown, history still hidden
    const runningJob = {
      ...currentJobs[0],
      status: 'running',
      completedObjectCount: 6,
      totalObjectCount: 12,
      transferredBytes: 2 * 1024 * 1024,
      totalLogicalBytes: 5 * 1024 * 1024
    }
    currentJobs = [runningJob]
    await act(async () => {
      progressListener?.({
        job: runningJob as BackupProgressEvent['job']
      })
    })
    expect(screen.queryByTestId('backup-prestart-files')).not.toBeInTheDocument()
    expect(
      await screen.findByText(
        /6 of 12 backup files saved \(includes your library database and supporting files\)/i
      )
    ).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /View backup history/i })).not.toBeInTheDocument()

    // Pause current attempt -> stays OUT of history, Resume brings it back to running
    const pausedJob = {
      ...runningJob,
      status: 'paused',
      pauseReason: 'user_requested'
    }
    currentJobs = [pausedJob, ...currentJobs.slice(1)]
    await act(async () => {
      progressListener?.({ job: pausedJob as BackupProgressEvent['job'] })
    })
    expect(screen.queryByRole('button', { name: /View backup history/i })).not.toBeInTheDocument()
    fireEvent.click(await screen.findByRole('button', { name: /^Resume$/i }))
    await waitFor(() => {
      expect(currentJobs[0]?.status).toBe('running')
    })

    // Finish snap-strict-1 as completed (saved-but-unverified) -> STILL stays out of history
    const completedJob1 = {
      ...runningJob,
      status: 'completed',
      completedObjectCount: 12,
      completedAtMs: 2000
    }
    currentJobs = [completedJob1, ...currentJobs.slice(1)]
    await act(async () => {
      progressListener?.({ job: completedJob1 as BackupProgressEvent['job'] })
    })
    expect(await screen.findByTestId('backup-verification-progress')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /View backup history/i })).not.toBeInTheDocument()

    // Verification completes with verifiedAtMs -> enters history ONCE, Step 4 + More options + History share exact timestamp,
    // and unused older destination stays hidden until More options is opened
    dest.lastVerifiedSnapshotId = 'snap-strict-1'
    dest.lastVerifiedAtMs = verifiedAt1
    await act(async () => {
      resolveVerify({
        repositoryId: 'repo-strict',
        snapshotId: 'snap-strict-1',
        schemaVersion: 24,
        verifiedObjectCount: 12,
        verifiedFileCount: 12,
        hasVault: true,
        hasAnnotations: true,
        verifiedPhotoCount: 5,
        verifiedVideoCount: 0,
        verifiedDocumentCount: 0,
        verifiedAtMs: verifiedAt1
      })
    })

    const expectedTimeText = new Date(verifiedAt1).toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      hour: 'numeric',
      minute: '2-digit'
    })
    expect(
      await screen.findByText(/All set\. Your 5 photos were backed up and checked\./i)
    ).toBeInTheDocument()
    expect(
      screen.getByText(
        new RegExp(`Checked on ${expectedTimeText.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`)
      )
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /View backup history \(1\)/i })).toBeInTheDocument()
    expect(screen.queryByText(/UnusedOlder/i)).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /More options/i }))
    expect(screen.getByTestId('backup-receipt-chooser')).toHaveTextContent(expectedTimeText)
    expect(screen.getByTestId('backup-receipt-chooser')).not.toHaveTextContent(/UnusedOlder/i)

    fireEvent.click(screen.getByRole('button', { name: /View backup history \(1\)/i }))
    const historyItems = screen.getAllByTestId('backup-job-status-job-strict-1')
    expect(historyItems).toHaveLength(1)

    // Reload -> verified history remains (1) with exact verifiedAtMs, and running a 2nd job keeps history (1) visible
    unmount()
    currentJobs = [
      {
        ...completedJob1,
        id: 'job-strict-2',
        snapshotId: 'snap-strict-2',
        status: 'running',
        completedObjectCount: 2,
        completedAtMs: null
      },
      completedJob1
    ]
    render(<BackupRestorePanel />)
    expect(
      await screen.findByRole('button', { name: /View backup history \(1\)/i })
    ).toBeInTheDocument()
  })

  it('shows Checking this folder… during fresh Drive folder inspection, surfaces older unknown-verification backups cleanly, and uses plain language across location chooser and key gates', async () => {
    const existingDrive = {
      id: 'dest-drive-old',
      name: 'Personal Vault Backup',
      kind: 'google_drive' as const,
      targetPath: 'folder-old-1',
      maxBytesPerSecond: null,
      dailyBudgetBytes: null,
      encryptionMode: 'aes-256-gcm-v1' as const,
      repositoryId: 'repo-old',
      isEnabled: true,
      lastVerifiedSnapshotId: null,
      lastVerifiedAtMs: null,
      createdAtMs: 1000,
      updatedAtMs: 1000
    }
    const olderDateMs = new Date(2026, 9, 10, 14, 30, 0).getTime()
    let resolveFolderCheck!: (val: unknown) => void

    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: {
        listBackupDestinations: vi.fn().mockResolvedValue([existingDrive]),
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
          vaultFileCount: 2,
          vaultLogicalBytes: 2048,
          catalogedFileCount: 2,
          excludedScannedOnlyCount: 0,
          catalogApproxBytes: 512,
          annotationsApproxBytes: 128,
          estimatedTotalBytes: 2688,
          isCatalogOnly: false,
          photoCount: 2,
          videoCount: 0,
          documentCount: 0,
          unavailableCount: 0
        }),
        listRecoveryPoints: vi.fn(
          () =>
            new Promise((resolve) => {
              resolveFolderCheck = resolve
            })
        ),
        onBackupProgress: vi.fn().mockReturnValue(() => {})
      }
    })

    const { container } = render(<BackupRestorePanel />)

    // While folder check runs: Checking this folder…, never "No backups found"
    expect(await screen.findByText(/Checking this folder…/i)).toBeInTheDocument()
    expect(screen.queryByText(/No backups found/i)).not.toBeInTheDocument()
    await waitFor(() => expect(resolveFolderCheck).toBeTypeOf('function'))

    await act(async () => {
      resolveFolderCheck({
        backupRepoDir: 'google-drive://folder-old-1',
        repositoryId: 'repo-old',
        recoveryPoints: [
          {
            snapshotId: 'snap-older-1',
            isComplete: true,
            integrityStatus: 'sealed_unverified',
            reasons: [],
            repositoryId: 'repo-old',
            createdAtMs: olderDateMs,
            completedAtMs: olderDateMs,
            verificationScope: 'full_readback',
            totalObjectCount: 6,
            totalLogicalBytes: 2048,
            totalStoredBytes: 2048,
            vaultName: null,
            vaultCopyCount: null
          }
        ]
      })
    })

    // Found older backup: shows date, verification note behind Show details, two distinct paths, and no raw "unencrypted"/"encrypted" in main flow
    expect(await screen.findByText(/An older backup.*already in/i)).toBeInTheDocument()
    expect(
      screen.queryByText(
        /Verification status hasn’t been checked in this copy of Personal Vault yet\./i
      )
    ).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Show details/i }))
    expect(
      screen.getByText(
        /Verification status hasn’t been checked in this copy of Personal Vault yet\./i
      )
    ).toBeInTheDocument()
    expect(screen.getByRole('radio', { name: /Use my existing recovery key/i })).toBeInTheDocument()
    expect(screen.getByRole('radio', { name: /Start a new backup/i })).toBeInTheDocument()
    expect(container.textContent).not.toMatch(/\bunencrypted\b/i)

    // Back to Step 1 -> Your backup location + Add another location (optional)
    fireEvent.click(screen.getByRole('button', { name: /^Back$/i }))
    expect(
      await screen.findByRole('heading', { name: /Your backup location/i })
    ).toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: /Add another location \(optional\)/i })
    ).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^USB drive$/i })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Add another location \(optional\)/i }))
    expect(screen.getByRole('button', { name: /^USB drive$/i })).toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: /Choose another Google Drive folder/i })
    ).toBeInTheDocument()
  })

  it('requires Step 2 key verification before enabling Recover my library, locks navigation while restoring, and clears key at Step 4', async () => {
    const driveDest = {
      id: 'dest-recover-lock',
      name: 'Personal Vault Backup',
      kind: 'google_drive' as const,
      targetPath: 'folder-rec-1',
      maxBytesPerSecond: null,
      dailyBudgetBytes: null,
      encryptionMode: 'aes-256-gcm-v1' as const,
      repositoryId: 'repo-rec',
      isEnabled: true,
      lastVerifiedSnapshotId: 'snap-rec-1',
      lastVerifiedAtMs: 5000,
      createdAtMs: 1000,
      updatedAtMs: 5000
    }
    let resolveRestore!: (val: unknown) => void
    const checkBackupRecoveryKey = vi.fn().mockResolvedValue({
      valid: true,
      encryptionMode: 'aes-256-gcm-v1',
      vaultName: 'Family Vault',
      vaultCopyCount: 4,
      reasonCode: 'ok',
      message: null
    })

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
          backupRepoDir: 'google-drive://folder-rec-1',
          repositoryId: 'repo-rec',
          recoveryPoints: [
            {
              snapshotId: 'snap-rec-1',
              isComplete: true,
              integrityStatus: 'sealed_unverified',
              reasons: [],
              repositoryId: 'repo-rec',
              createdAtMs: 1000,
              completedAtMs: 5000,
              verificationScope: 'full_readback',
              totalObjectCount: 10,
              totalLogicalBytes: 4096,
              totalStoredBytes: 4096,
              vaultName: null,
              vaultCopyCount: null
            }
          ]
        }),
        checkBackupRecoveryKey,
        restoreRecoveryPoint: vi.fn(
          () =>
            new Promise((resolve) => {
              resolveRestore = resolve
            })
        ),
        openRecoveredLibrary: vi.fn().mockResolvedValue({ launched: true }),
        onBackupProgress: vi.fn().mockReturnValue(() => {})
      }
    })

    render(<BackupRestorePanel initialMode="recover" />)

    await screen.findByRole('heading', { name: /Choose a backup/i })
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /^Continue$/i })).not.toBeDisabled()
    })
    fireEvent.click(screen.getByRole('button', { name: /^Continue$/i }))

    // Key field has clear Show text label, Continue requires checkBackupRecoveryKey first
    expect(screen.getByRole('button', { name: /Show recovery key/i })).toHaveTextContent(/Show/i)
    fireEvent.change(screen.getByTestId('restore-recovery-secret-input'), {
      target: { value: 'PVK-ABCD-EFGH-JKLM-NPQR-STUV' }
    })
    fireEvent.click(screen.getByRole('button', { name: /^Check key and continue$/i }))
    await waitFor(() => expect(checkBackupRecoveryKey).toHaveBeenCalled())

    // Step 3: Start restore -> hides pre-click instructions and locks Back, Change, and mode switcher
    const recoverBtn = await screen.findByRole('button', { name: /^Recover my library$/i })
    expect(recoverBtn).not.toBeDisabled()
    fireEvent.click(recoverBtn)

    expect(await screen.findByTestId('restore-progress-strip')).toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: /Advanced: Choose a custom restore location/i })
    ).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^Back$/i })).toBeDisabled()
    expect(screen.getByRole('button', { name: /Back up my library/i })).toBeDisabled()
    expect(screen.queryByRole('button', { name: /^Cancel$/i })).not.toBeInTheDocument()

    // Complete restore -> Step 4 primary Open recovered library + secret cleared
    await act(async () => {
      resolveRestore({
        restoreJobId: 'rest-1',
        repositoryId: 'repo-rec',
        snapshotId: 'snap-rec-1',
        restoredProfilePath: 'D:\\Restored\\Profile',
        restoredVaultPath: 'D:\\Restored\\Vault',
        catalogSha256: 'a'.repeat(64),
        verifiedFileCount: 4,
        verifiedPhotoCount: 4,
        verifiedVideoCount: 0,
        verifiedDocumentCount: 0,
        restoredAtMs: 9000
      })
    })
    const openBtn = await screen.findByRole('button', { name: /^Open recovered library$/i })
    expect(openBtn).toHaveClass('btn-primary')
    fireEvent.click(screen.getByRole('button', { name: /Back to Backup & Restore/i }))
    expect(screen.getByRole('button', { name: /Back up my library/i })).not.toBeDisabled()
  })

  it('persists verified history across reload without inferring verification for older unchecked backups and keeps destinations isolated', async () => {
    const destA = {
      id: 'dest-hist-a',
      name: 'Drive A',
      kind: 'local_fs' as const,
      targetPath: 'E:\\HistA',
      maxBytesPerSecond: null,
      dailyBudgetBytes: null,
      encryptionMode: 'none' as const,
      repositoryId: 'repo-a',
      isEnabled: true,
      lastVerifiedSnapshotId: null as string | null,
      lastVerifiedAtMs: null as number | null,
      verifiedSnapshots: {} as Record<string, number>,
      createdAtMs: 1000,
      updatedAtMs: 1000
    }
    const destB = {
      id: 'dest-hist-b',
      name: 'Drive B',
      kind: 'local_fs' as const,
      targetPath: 'F:\\HistB',
      maxBytesPerSecond: null,
      dailyBudgetBytes: null,
      encryptionMode: 'none' as const,
      repositoryId: 'repo-b',
      isEnabled: true,
      lastVerifiedSnapshotId: null as string | null,
      lastVerifiedAtMs: null as number | null,
      verifiedSnapshots: {} as Record<string, number>,
      createdAtMs: 2000,
      updatedAtMs: 2000
    }
    const t1 = new Date(2026, 11, 1, 10, 0, 0).getTime()
    const t3 = new Date(2026, 11, 3, 12, 30, 0).getTime()

    // Scenario A: Saved backup stopped BEFORE final verification check -> reopen app -> MUST stay absent from history and show Verify backup
    let jobsList: Array<Record<string, unknown>> = [
      {
        id: 'job-unverified-1',
        destinationId: destA.id,
        snapshotId: 'snap-unverified-1',
        repositoryId: 'repo-a',
        status: 'completed',
        pauseReason: null,
        stagingDir: null,
        verificationScope: 'full_readback',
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
        createdAtMs: t1 - 5000,
        startedAtMs: t1 - 4000,
        updatedAtMs: t1 - 1000,
        completedAtMs: t1 - 1000,
        verifiedAtMs: null
      }
    ]

    const verifyRecoveryPoint = vi
      .fn()
      .mockRejectedValueOnce(new Error('Read error on first check'))
    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: {
        listBackupDestinations: vi.fn(async () => [{ ...destA }, { ...destB }]),
        getBackupDestinationStatuses: vi.fn(async () => [
          {
            destinationId: destA.id,
            name: destA.name,
            kind: destA.kind,
            targetPath: destA.targetPath,
            encryptionMode: destA.encryptionMode,
            locationType: 'usb_drive' as const,
            displayLabel: 'USB drive (E:) · HistA',
            folderName: 'HistA',
            driveLetter: 'E:',
            driveLabel: null,
            isConnected: true,
            freshnessStatus: destA.lastVerifiedSnapshotId
              ? ('up_to_date' as const)
              : ('never_backed_up' as const),
            lastVerifiedSnapshotId: destA.lastVerifiedSnapshotId,
            lastVerifiedAtMs: destA.lastVerifiedAtMs,
            latestJobId: jobsList[0]?.id ?? null,
            latestJobStatus: jobsList[0]?.status ?? null,
            latestJobErrorCode: null,
            latestJobErrorMessage: null
          },
          {
            destinationId: destB.id,
            name: destB.name,
            kind: destB.kind,
            targetPath: destB.targetPath,
            encryptionMode: destB.encryptionMode,
            locationType: 'usb_drive' as const,
            displayLabel: 'USB drive (F:) · HistB',
            folderName: 'HistB',
            driveLetter: 'F:',
            driveLabel: null,
            isConnected: true,
            freshnessStatus: 'never_backed_up' as const,
            lastVerifiedSnapshotId: null,
            lastVerifiedAtMs: null,
            latestJobId: null,
            latestJobStatus: null,
            latestJobErrorCode: null,
            latestJobErrorMessage: null
          }
        ]),
        listBackupJobs: vi.fn(async () => ({
          items: jobsList,
          total: jobsList.length,
          limit: 25,
          offset: 0
        })),
        getActiveBackupJob: vi.fn().mockResolvedValue(null),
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
        listRecoveryPoints: vi.fn(async ({ backupRepoDir }: { backupRepoDir: string }) => ({
          backupRepoDir,
          repositoryId: backupRepoDir === destA.targetPath ? 'repo-a' : 'repo-b',
          recoveryPoints:
            backupRepoDir === destA.targetPath
              ? jobsList
                  .filter((j) => j.status === 'completed')
                  .map((j) => ({
                    snapshotId: j.snapshotId,
                    isComplete: true,
                    reasons: [],
                    repositoryId: 'repo-a',
                    createdAtMs: j.createdAtMs,
                    completedAtMs: j.completedAtMs,
                    verificationScope: 'full_readback',
                    totalObjectCount: 5,
                    totalLogicalBytes: 4096,
                    totalStoredBytes: 4096,
                    vaultName: 'Personal Vault',
                    vaultCopyCount: 5
                  }))
              : []
        })),
        verifyRecoveryPoint,
        onBackupProgress: vi.fn().mockReturnValue(() => {})
      }
    })

    const v1 = render(<BackupRestorePanel />)
    // After restart before final check: lands on Step 3 with "Backup saved, not checked yet" and NO View backup history!
    expect(await screen.findByText(/Backup saved, not checked yet\./i)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /View backup history/i })).not.toBeInTheDocument()

    // Failing verification keeps it out of history and offers Retry check
    fireEvent.click(screen.getByRole('button', { name: /^Verify backup$/i }))
    expect(await screen.findByRole('button', { name: /Retry check/i })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /View backup history/i })).not.toBeInTheDocument()

    // Retry succeeds -> records persisted verification -> remount confirms (1) entry & destB still Never backed up
    verifyRecoveryPoint.mockImplementationOnce(async () => {
      jobsList[0] = { ...jobsList[0], verifiedAtMs: t1 }
      destA.lastVerifiedSnapshotId = 'snap-unverified-1'
      destA.lastVerifiedAtMs = t1
      destA.verifiedSnapshots = { 'snap-unverified-1': t1 }
      return {
        repositoryId: 'repo-a',
        snapshotId: 'snap-unverified-1',
        schemaVersion: 25,
        verifiedObjectCount: 5,
        verifiedFileCount: 5,
        hasVault: true,
        hasAnnotations: true,
        verifiedPhotoCount: 5,
        verifiedVideoCount: 0,
        verifiedDocumentCount: 0,
        verifiedAtMs: t1
      }
    })
    fireEvent.click(screen.getByRole('button', { name: /Retry check/i }))
    expect(
      await screen.findByText(/All set\. Your 5 photos were backed up and checked\./i)
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /View backup history \(1\)/i })).toBeInTheDocument()
    v1.unmount()

    // Scenario B: Verify newer snap-3 while older snap-2 was completed BEFORE snap-3's verification timestamp (t2 < t3) ->
    // snap-1 (verified at t1) + snap-3 (verified at t3) enter history (2), while snap-2 (verifiedAtMs: null) stays EXCLUDED!
    const t2 = t1 + 60_000
    jobsList = [
      {
        ...jobsList[0],
        id: 'job-verified-3',
        snapshotId: 'snap-verified-3',
        completedAtMs: t3 - 2000,
        verifiedAtMs: t3
      },
      {
        ...jobsList[0],
        id: 'job-unchecked-2',
        snapshotId: 'snap-unchecked-2',
        completedAtMs: t2,
        verifiedAtMs: null
      },
      {
        ...jobsList[0],
        id: 'job-verified-1',
        snapshotId: 'snap-unverified-1',
        completedAtMs: t1 - 1000,
        verifiedAtMs: t1
      }
    ]
    destA.lastVerifiedSnapshotId = 'snap-verified-3'
    destA.lastVerifiedAtMs = t3
    destA.verifiedSnapshots = { 'snap-unverified-1': t1, 'snap-verified-3': t3 }

    const v2 = render(<BackupRestorePanel />)
    const histBtn = await screen.findByRole('button', { name: /View backup history \(2\)/i })
    fireEvent.click(histBtn)
    expect(screen.getByTestId('backup-job-status-job-verified-3')).toBeInTheDocument()
    expect(screen.getByTestId('backup-job-status-job-verified-1')).toBeInTheDocument()
    expect(screen.queryByTestId('backup-job-status-job-unchecked-2')).not.toBeInTheDocument()

    // Confirm destB stayed unverified ("No backup here yet") in location chooser
    fireEvent.click(screen.getByRole('button', { name: /Change backup location/i }))
    expect(screen.getByText(/No backup here yet/i)).toBeInTheDocument()
    v2.unmount()
  })

  it('uses chosen USB label consistently, renumbers steps to 1/2/3 without recovery key, hides working-copy heading unless blocked, and preserves Google Drive 4-step flow', async () => {
    let savedDest: BackupDestinationRecordDto | null = null
    let jobsList: BackupProgressEvent['job'][] = []
    let blockingReason: string | null = null
    let driveMode = false

    const usbDisplayLabel = 'USB drive (E: ESD-USB) · photo backup'
    const usbTargetPath = 'E:\\photo backup'

    const buildStatus = () => {
      if (!savedDest) return []
      if (savedDest.kind === 'google_drive') {
        return [
          {
            destinationId: savedDest.id,
            name: savedDest.name,
            kind: 'google_drive' as const,
            targetPath: savedDest.targetPath,
            encryptionMode: 'aes-256-gcm-v1' as const,
            locationType: 'google_drive' as const,
            displayLabel: 'Google Drive · Drive Folder',
            folderName: 'Drive Folder',
            driveLetter: null,
            driveLabel: null,
            isConnected: true,
            freshnessStatus: 'never_backed_up' as const,
            lastVerifiedSnapshotId: null,
            lastVerifiedAtMs: null,
            latestJobId: null,
            latestJobStatus: null,
            latestJobErrorCode: null,
            latestJobErrorMessage: null
          }
        ]
      }
      const verifiedJob = jobsList.find((j) => j.verifiedAtMs != null)
      return [
        {
          destinationId: savedDest.id,
          name: savedDest.name,
          kind: 'local_fs' as const,
          targetPath: savedDest.targetPath,
          encryptionMode: 'none' as const,
          locationType: 'usb_drive' as const,
          displayLabel: usbDisplayLabel,
          folderName: 'photo backup',
          driveLetter: 'E:',
          driveLabel: 'ESD-USB',
          isConnected: true,
          freshnessStatus: verifiedJob ? ('up_to_date' as const) : ('never_backed_up' as const),
          lastVerifiedSnapshotId: verifiedJob?.snapshotId ?? null,
          lastVerifiedAtMs: verifiedJob?.verifiedAtMs ?? null,
          latestJobId: jobsList[0]?.id ?? null,
          latestJobStatus: jobsList[0]?.status ?? null,
          latestJobErrorCode: null,
          latestJobErrorMessage: null
        }
      ]
    }

    vi.stubGlobal('api', {
      ...window.api,
      getBackupSummary: vi.fn(async () => ({
        hasActiveVault: savedDest ? jobsList.length > 0 : false,
        activeVaultName: savedDest && jobsList.length > 0 ? 'Working Copies' : null,
        activeVaultPath: savedDest && jobsList.length > 0 ? 'D:\\PV\\WorkingCopies' : null,
        vaultFileCount: jobsList.length > 0 ? 13 : 0,
        vaultLogicalBytes: jobsList.length > 0 ? 1024 * 1024 : 0,
        catalogedFileCount: 13,
        excludedScannedOnlyCount: jobsList.length > 0 ? 0 : 13,
        catalogApproxBytes: 1024,
        annotationsApproxBytes: 256,
        estimatedTotalBytes: 1024 * 1024 + 1280,
        unimportedLogicalBytes: jobsList.length > 0 ? 0 : 1024 * 1024,
        isCatalogOnly: false,
        photoCount: 13,
        videoCount: 0,
        documentCount: 0,
        unavailableCount: 0
      })),
      inspectPhotoCopyFolder: vi.fn(async () => ({
        recommendedFolderPath: 'D:\\PV\\WorkingCopies',
        estimatedBytes: 1024 * 1024,
        availableBytes: blockingReason ? 1024 : 50 * 1024 * 1024 * 1024,
        hasEnoughSpace: !blockingReason,
        driveLabel: 'Local Disk (D:)',
        physicalDriveDetail: 'Local drive D:',
        blockingReason
      })),
      listVaults: vi.fn(async () => ({ vaults: [], activeVaultId: null })),
      initializeVault: vi.fn(async ({ vaultPath }: { vaultPath: string }) => ({
        vault: {
          vaultId: 'vault-1',
          vaultName: 'Working Copies',
          vaultPath,
          createdAtMs: 1_000,
          updatedAtMs: 1_000
        }
      })),
      setActiveVault: vi.fn(async ({ vaultPath }: { vaultPath: string }) => ({
        vault: {
          vaultId: 'vault-1',
          vaultName: 'Working Copies',
          vaultPath,
          createdAtMs: 1_000,
          updatedAtMs: 1_000
        }
      })),
      listBackupDestinations: vi.fn(async () => (savedDest ? [savedDest] : [])),
      getBackupDestinationStatuses: vi.fn(async () => buildStatus()),
      listBackupJobs: vi.fn(async () => ({
        items: jobsList,
        total: jobsList.length,
        limit: 25,
        offset: 0
      })),
      getActiveBackupJob: vi.fn().mockResolvedValue(null),
      getGoogleDriveAuthStatus: vi.fn(async () => ({
        status: driveMode ? 'connected' : 'signed_out',
        accountEmail: driveMode ? 'ron@example.com' : null,
        accountDisplayName: driveMode ? 'Ron' : null,
        lastError: null,
        isConfigured: true,
        isFeatureEnabled: true
      })),
      configureBackupDestination: vi.fn(async () => {
        savedDest = {
          id: 'dest-usb-photo-backup',
          name: 'Personal Vault Backup',
          kind: 'local_fs',
          targetPath: usbTargetPath,
          maxBytesPerSecond: null,
          dailyBudgetBytes: null,
          encryptionMode: 'none',
          repositoryId: 'repo-usb-pb',
          isEnabled: true,
          lastVerifiedSnapshotId: null,
          lastVerifiedAtMs: null,
          createdAtMs: 1_000,
          updatedAtMs: 1_000
        }
        return savedDest
      }),
      listRecoveryPoints: vi.fn(async () => ({
        backupRepoDir: usbTargetPath,
        repositoryId: jobsList.some((j) => j.verifiedAtMs != null) ? 'repo-usb-pb' : null,
        recoveryPoints: jobsList
          .filter((j) => j.status === 'completed')
          .map((j) => ({
            snapshotId: j.snapshotId,
            createdAtMs: j.startedAtMs,
            completedAtMs: j.completedAtMs ?? j.startedAtMs,
            verifiedAtMs: j.verifiedAtMs ?? null,
            schemaVersion: 17,
            sourceVaultId: 'vault-1',
            vaultName: 'Working Copies',
            vaultCopyCount: 13,
            totalLogicalBytes: 1024 * 1024,
            fileCount: 13,
            objectCount: 13,
            isComplete: true
          }))
      })),
      startImport: vi.fn(async () => ({
        job: {
          id: 'imp-13',
          vaultId: 'vault-1',
          status: 'completed' as const,
          totalFiles: 13,
          totalBytes: 1024 * 1024,
          copiedFiles: 13,
          copiedBytes: 1024 * 1024,
          verifiedFiles: 13,
          failedFiles: 0
        }
      })),
      startBackup: vi.fn(async () => {
        const job: BackupProgressEvent['job'] = {
          id: 'job-usb-13',
          destinationId: 'dest-usb-photo-backup',
          repositoryId: 'repo-usb-pb',
          snapshotId: 'snap-usb-13',
          status: 'completed',
          pauseReason: null,
          stagingDir: null,
          verificationScope: 'full_readback',
          totalObjectCount: 15,
          completedObjectCount: 15,
          writtenChunkCount: 15,
          reusedChunkCount: 0,
          totalLogicalBytes: 1024 * 1024,
          totalStoredBytes: 1024 * 1024,
          transferredBytes: 1024 * 1024,
          manifestSha256: 'a'.repeat(64),
          abandonedFromJobId: null,
          verifiedAtMs: null,
          errorCode: null,
          errorMessage: null,
          createdAtMs: 10_000,
          startedAtMs: 10_000,
          updatedAtMs: 11_000,
          completedAtMs: 11_000
        }
        jobsList = [job]
        return job
      }),
      verifyRecoveryPoint: vi.fn(async () => {
        const verifiedAtMs = 12_000
        jobsList = jobsList.map((j) => ({ ...j, verifiedAtMs }))
        return {
          repositoryId: 'repo-usb-pb',
          snapshotId: 'snap-usb-13',
          schemaVersion: 17,
          verifiedObjectCount: 15,
          verifiedFileCount: 13,
          verifiedAtMs,
          hasVault: true,
          hasAnnotations: true
        }
      }),
      onImportProgress: vi.fn().mockReturnValue(() => {}),
      onBackupProgress: vi.fn().mockReturnValue(() => {})
    })

    // 1. Fresh USB selection: step numbers 1 / 2 / 3 (no recovery key), single "Use this folder" lands directly on Step 2 Review
    const view1 = render(<BackupRestorePanel />)
    fireEvent.click(await screen.findByRole('button', { name: /^USB drive$/i }))
    expect(screen.getByText(/^2\. Review and back up$/i)).toBeInTheDocument()
    expect(screen.getByText(/^3\. Backup complete$/i)).toBeInTheDocument()
    expect(screen.queryByText(/2\. Recovery key/i)).not.toBeInTheDocument()
    fireEvent.change(screen.getByLabelText(/USB drive folder path/i), {
      target: { value: usbTargetPath }
    })
    fireEvent.click(screen.getByRole('button', { name: /Use this folder/i }))

    // 2. Review screen: badge 2, plain destination copy, no copy-folder heading on default screen, details inside Show details
    const reviewHeading = await screen.findByRole('heading', { name: /Review and back up/i })
    expect(reviewHeading.parentElement?.querySelector('.backup-step-badge')).toHaveTextContent('2')
    expect(
      screen.getByText(
        /13 photos will be backed up to USB drive \(E: ESD-USB\) · photo backup\. Your originals stay where they are\./i
      )
    ).toBeInTheDocument()
    expect(screen.getByTestId('backup-prestart-destination')).toHaveTextContent(usbDisplayLabel)
    expect(
      screen.queryByText(/Choose where Personal Vault should keep its photo copies/i)
    ).not.toBeInTheDocument()
    expect(screen.queryByText(/Personal Vault Backup/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/Skipped \(not needed/i)).not.toBeInTheDocument()

    fireEvent.click(screen.getAllByRole('button', { name: /Show details/i })[0]!)
    expect(await screen.findByText(/Photo-copy folder:/i)).toBeInTheDocument()
    expect(screen.getByText('D:\\PV\\WorkingCopies')).toBeInTheDocument()
    fireEvent.click(screen.getAllByRole('button', { name: /Show details/i })[0]!)

    // History button hidden before first verified backup
    expect(screen.queryByRole('button', { name: /View backup history/i })).not.toBeInTheDocument()

    // 3. Complete backup + verification -> Step 3 Backup complete with consistent label, no skipped key row, History (1)
    fireEvent.click(screen.getByRole('button', { name: /Back up 13 photos/i }))

    expect(
      await screen.findByText(/All set\. Your 13 photos were backed up and checked\./i)
    ).toBeInTheDocument()
    expect(
      screen.getByText(/Saved to USB drive \(E: ESD-USB\) · photo backup\./i)
    ).toBeInTheDocument()
    expect(screen.getByText(/^1\. Choose a backup location:$/i)).toBeInTheDocument()
    expect(screen.getByText(/^2\. Backed up:$/i)).toBeInTheDocument()
    expect(screen.queryByText(/2\. Recovery key/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/Personal Vault Backup/i)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /View backup history \(1\)/i })).toBeInTheDocument()
    view1.unmount()

    // 4. Genuine blocking storage problem stays visible with Choose a different folder
    savedDest = {
      id: 'dest-usb-photo-backup',
      name: 'Personal Vault Backup',
      kind: 'local_fs',
      targetPath: usbTargetPath,
      maxBytesPerSecond: null,
      dailyBudgetBytes: null,
      encryptionMode: 'none',
      repositoryId: 'repo-usb-pb',
      isEnabled: true,
      lastVerifiedSnapshotId: null,
      lastVerifiedAtMs: null,
      createdAtMs: 1_000,
      updatedAtMs: 1_000
    }
    jobsList = []
    blockingReason = 'Drive D: needs at least 50 MB free for working copies.'
    const viewBlocked = render(<BackupRestorePanel />)
    expect(await screen.findByText(/Storage folder needs attention/i)).toBeInTheDocument()
    expect(screen.getByText(blockingReason)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Choose a different folder/i })).toBeInTheDocument()
    viewBlocked.unmount()

    // 5. Google Drive destination still shows Recovery key step and 4-step numbering
    blockingReason = null
    driveMode = true
    savedDest = {
      id: 'dest-drive-4step',
      name: 'Drive Folder',
      kind: 'google_drive',
      targetPath: 'gd-4step',
      maxBytesPerSecond: null,
      dailyBudgetBytes: null,
      encryptionMode: 'aes-256-gcm-v1',
      repositoryId: 'repo-drive-4step',
      isEnabled: true,
      lastVerifiedSnapshotId: null,
      lastVerifiedAtMs: null,
      createdAtMs: 1_000,
      updatedAtMs: 1_000
    }
    const viewDrive = render(<BackupRestorePanel />)
    fireEvent.click(await screen.findByRole('button', { name: /^Change$/i }))
    expect(
      await screen.findByRole('button', { name: /^Continue to recovery key$/i })
    ).toBeInTheDocument()
    expect(screen.getByText(/2\. Recovery key/i)).toBeInTheDocument()
    expect(screen.getByText(/^3\. Review and back up$/i)).toBeInTheDocument()
    expect(screen.getByText(/^4\. Backup complete$/i)).toBeInTheDocument()
    viewDrive.unmount()
  })

  it('gives Google Drive equal weight with 0 USB drives, handles 0/1/2+ USB auto-detection cleanly, simplifies common restore with Folder: test1 + clean result card + Explorer, and distinguishes Header recovered label', async () => {
    let attachedDrives: Array<{
      driveLetter: string
      volumeLabel: string | null
      friendlyName: string
      busType: 'Removable' | 'USB' | 'Unknown'
      availableBytes: number | null
      totalBytes: number | null
      volumeSerial: string | null
      suggestedFolderPath: string
      suggestedFolderExists: boolean
    }> = []
    const configureBackupDestination = vi.fn().mockImplementation(async (input) => ({
      id: 'dest-usb-auto',
      name: input.name,
      kind: input.kind,
      targetPath: input.targetPath,
      maxBytesPerSecond: null,
      dailyBudgetBytes: null,
      encryptionMode: 'none' as const,
      repositoryId: 'repo-usb-auto',
      isEnabled: true,
      lastVerifiedSnapshotId: null,
      lastVerifiedAtMs: null,
      createdAtMs: 1_000,
      updatedAtMs: 1_000
    }))
    const listUsbDrives = vi.fn(async () => ({ drives: attachedDrives }))

    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: {
        listBackupDestinations: vi.fn().mockResolvedValue([]),
        listBackupJobs: vi.fn().mockResolvedValue({ items: [], total: 0, limit: 25, offset: 0 }),
        getActiveBackupJob: vi.fn().mockResolvedValue(null),
        getActiveVault: vi.fn().mockResolvedValue({
          vault: { vaultId: 'v-usb', vaultPath: 'D:\\Trial\\vault', name: 'Personal Vault' }
        }),
        getGoogleDriveAuthStatus: vi.fn().mockResolvedValue({
          status: 'disconnected',
          accountEmail: null,
          accountDisplayName: null,
          lastError: null,
          isConfigured: true,
          isFeatureEnabled: true
        }),
        getBackupSummary: vi.fn().mockResolvedValue({
          hasActiveVault: true,
          activeVaultName: 'Personal Vault',
          activeVaultPath: 'D:\\Trial\\vault',
          vaultFileCount: 13,
          vaultLogicalBytes: 13 * 1024 * 1024,
          catalogedFileCount: 13,
          excludedScannedOnlyCount: 0,
          catalogApproxBytes: 1024,
          annotationsApproxBytes: 512,
          estimatedTotalBytes: 13 * 1024 * 1024 + 1536,
          isCatalogOnly: false,
          photoCount: 13,
          videoCount: 0,
          documentCount: 0,
          unimportedPhotoCount: 0,
          unavailableCount: 0
        }),
        listUsbDrives,
        configureBackupDestination,
        listRecoveryPoints: vi.fn().mockResolvedValue({
          backupRepoDir: 'E:\\Personal Vault Backup',
          repositoryId: null,
          recoveryPoints: []
        }),
        onBackupProgress: vi.fn().mockReturnValue(() => {})
      }
    })

    // 1. Fresh chooser with Google Drive configured + 0 USB attached: Google Drive equal alongside USB drive and Another location
    const viewFresh = render(<BackupRestorePanel />)
    const driveBtn = await screen.findByRole('button', { name: /^Google Drive$/i })
    const usbBtn = screen.getByRole('button', { name: /^USB drive$/i })
    const anotherBtn = screen.getByRole('button', { name: /^Another location$/i })
    expect(driveBtn).toHaveClass('btn-secondary')
    expect(usbBtn).toHaveClass('btn-secondary')
    expect(anotherBtn).toHaveClass('btn-secondary')
    expect(screen.queryByText(/^Recommended$/i)).not.toBeInTheDocument()

    // 0 USB attached -> shows "Plug in a USB drive", reachable Google Drive / Another location
    fireEvent.click(usbBtn)
    expect(await screen.findByText(/Plug in a USB drive/i)).toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: /Google Drive/i }).length).toBeGreaterThanOrEqual(
      2
    )
    expect(
      screen.getAllByRole('button', { name: /Another location/i }).length
    ).toBeGreaterThanOrEqual(2)

    // Attach 2 USB drives (flash drive + external USB HDD) -> lets user choose one
    attachedDrives = [
      {
        driveLetter: 'E:',
        volumeLabel: 'ESD-USB',
        friendlyName: 'USB drive (E: ESD-USB)',
        busType: 'Removable',
        volumeSerial: 'SER-1',
        totalBytes: 32 * 1024 * 1024 * 1024,
        availableBytes: 24 * 1024 * 1024 * 1024,
        suggestedFolderPath: 'E:\\Personal Vault Backup',
        suggestedFolderExists: false
      },
      {
        driveLetter: 'F:',
        volumeLabel: 'My Passport',
        friendlyName: 'USB drive (F: My Passport)',
        busType: 'USB',
        volumeSerial: 'SER-2',
        totalBytes: 1024 * 1024 * 1024 * 1024,
        availableBytes: 500 * 1024 * 1024 * 1024,
        suggestedFolderPath: 'F:\\Personal Vault Backup',
        suggestedFolderExists: false
      }
    ]
    fireEvent.click(screen.getByRole('button', { name: /Check again/i }))
    expect(await screen.findByText('USB drive (E: ESD-USB)')).toBeInTheDocument()
    expect(screen.getByText('USB drive (F: My Passport)')).toBeInTheDocument()

    // 1 USB drive attached -> suggested "Personal Vault Backup" + single "Use this folder" goes straight to Review
    attachedDrives = [attachedDrives[0]!]
    fireEvent.click(screen.getByRole('button', { name: /^Close$/i }))
    fireEvent.click(screen.getByRole('button', { name: /^USB drive$/i }))
    await waitFor(() => {
      expect(screen.queryByText(/F: My Passport/i)).not.toBeInTheDocument()
    })
    fireEvent.click(screen.getByRole('button', { name: /^Use this folder$/i }))
    await waitFor(() => {
      expect(configureBackupDestination).toHaveBeenCalledWith(
        expect.objectContaining({
          targetPath: 'E:\\Personal Vault Backup',
          createFolderIfMissing: true,
          expectedVolumeSerial: 'SER-1'
        })
      )
    })
    expect(await screen.findByRole('button', { name: /Back up 13 photos/i })).toBeInTheDocument()
    expect(screen.queryByText(/Review what will be backed up/i)).not.toBeInTheDocument()
    viewFresh.unmount()

    // 2. Restore with 1 reachable destination (E:\test1) + 1 verified backup + previously recovered libraries + clean result card
    const test1Dest = {
      id: 'dest-test1',
      name: 'Personal Vault Backup',
      kind: 'local_fs' as const,
      targetPath: 'E:\\test1',
      maxBytesPerSecond: null,
      dailyBudgetBytes: null,
      encryptionMode: 'none' as const,
      repositoryId: 'repo-test1',
      isEnabled: true,
      lastVerifiedSnapshotId: 'snap-test1',
      lastVerifiedAtMs: new Date(2026, 11, 4, 9, 15, 0).getTime(),
      verifiedSnapshots: { 'snap-test1': new Date(2026, 11, 4, 9, 15, 0).getTime() },
      createdAtMs: 1000,
      updatedAtMs: 1000
    }
    const showItemInFolder = vi.fn().mockResolvedValue({ shown: true })
    const openRecoveredLibrary = vi.fn().mockResolvedValue({
      launched: true,
      restoredProfilePath: 'D:\\Restored\\Run2\\profile'
    })
    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: {
        listBackupDestinations: vi.fn().mockResolvedValue([test1Dest]),
        getBackupDestinationStatuses: vi.fn().mockResolvedValue([
          {
            destinationId: 'dest-test1',
            name: 'Personal Vault Backup',
            kind: 'local_fs',
            targetPath: 'E:\\test1',
            encryptionMode: 'none',
            locationType: 'usb_drive',
            displayLabel: 'USB drive (E: ESD-USB) · test1',
            folderName: 'test1',
            driveLetter: 'E:',
            driveLabel: 'ESD-USB',
            isConnected: true,
            deviceMismatchReason: null,
            freshnessStatus: 'up_to_date',
            lastVerifiedSnapshotId: 'snap-test1',
            lastVerifiedAtMs: test1Dest.lastVerifiedAtMs,
            latestJobId: null,
            latestJobStatus: null,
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
          lastError: null,
          isConfigured: false,
          isFeatureEnabled: false
        }),
        listRecoveredLibraries: vi.fn().mockResolvedValue({
          libraries: [
            {
              restoredProfilePath: 'D:\\Restores\\Older\\profile',
              restoredVaultPath: 'D:\\Restores\\Older\\vault',
              recoveredLibraryLabel: 'Recovered library · Dec 1 backup',
              sourceLabel: 'USB drive (E: ESD-USB) · test1',
              backupDateMs: new Date(2026, 11, 1, 10, 0, 0).getTime(),
              restoredAtMs: new Date(2026, 11, 1, 10, 5, 0).getTime(),
              verifiedFileCount: 13
            }
          ]
        }),
        listRecoveryPoints: vi.fn().mockResolvedValue({
          backupRepoDir: 'E:\\test1',
          repositoryId: 'repo-test1',
          recoveryPoints: [
            {
              snapshotId: 'snap-test1',
              isComplete: true,
              integrityStatus: 'full_verified',
              reasons: [],
              repositoryId: 'repo-test1',
              createdAtMs: test1Dest.lastVerifiedAtMs!,
              completedAtMs: test1Dest.lastVerifiedAtMs!,
              verificationScope: 'full_readback',
              totalObjectCount: 15,
              totalLogicalBytes: 4096,
              totalStoredBytes: 4096,
              vaultName: 'Personal Vault',
              vaultCopyCount: 13
            }
          ]
        }),
        restoreRecoveryPoint: vi.fn().mockResolvedValue({
          restoreJobId: 'rest-test1',
          repositoryId: 'repo-test1',
          snapshotId: 'snap-test1',
          restoredProfilePath: 'D:\\Restored\\Run2\\profile',
          restoredVaultPath: 'D:\\Restored\\Run2\\vault',
          catalogSha256: 'e'.repeat(64),
          verifiedFileCount: 15,
          recoveredPhotoCount: 13,
          recoveredVideoCount: 0,
          recoveredDocumentCount: 0,
          sourceLabel: 'USB drive (E: ESD-USB) · test1',
          backupDateMs: test1Dest.lastVerifiedAtMs!,
          restoredAtMs: Date.now()
        }),
        openRecoveredLibrary,
        showItemInFolder,
        onBackupProgress: vi.fn().mockReturnValue(() => {})
      }
    })

    const viewRecover = render(<BackupRestorePanel initialMode="recover" />)
    expect(await screen.findByTestId('recover-single-backup-card')).toHaveTextContent(
      /We found your backup/i
    )
    expect(
      screen.getByText(/Your recovered files will be saved in a new folder on this computer\./i)
    ).toBeInTheDocument()
    expect(screen.queryByText(/separate automatic folder/i)).not.toBeInTheDocument()
    expect(screen.getByTestId('previously-recovered-libraries')).toHaveTextContent(
      'Recovered library · Dec 1 backup'
    )

    // Expanding all locations shows "Folder: test1" instead of "Folder: Personal Vault Backup"
    fireEvent.click(screen.getByRole('button', { name: /Choose a different backup or location/i }))
    expect(await screen.findByTestId('restore-location-card-dest-test1')).toHaveTextContent(
      /Folder:\s*test1/i
    )
    expect(screen.getByTestId('restore-location-card-dest-test1')).not.toHaveTextContent(
      /Folder:\s*Personal Vault Backup/i
    )

    fireEvent.click(screen.getByRole('button', { name: /^Continue$/i }))
    expect(screen.queryByText(/Skipped \(not needed/i)).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /^Recover my library$/i }))

    expect(
      await screen.findByRole('heading', { name: /^Recovered 13 photos$/i })
    ).toBeInTheDocument()
    expect(
      screen.queryByRole('group', { name: /Choose Backup or Recover/i })
    ).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Show recovered files in File Explorer/i }))
    expect(showItemInFolder).toHaveBeenCalledWith({ filePath: 'D:\\Restored\\Run2\\vault' })

    fireEvent.click(screen.getByRole('button', { name: /Show details/i }))
    expect(screen.getByText(/Source backup:/i)).toBeInTheDocument()
    expect(screen.getByText('D:\\Restored\\Run2\\vault')).toBeInTheDocument()
    viewRecover.unmount()

    // 3. Header shows distinct recovered library label ("Recovered library · Dec 4 backup")
    render(
      <Header
        searchQuery=""
        onSearchChange={() => {}}
        currentTab="all"
        state={{
          phase: 'ready',
          appInfo: {
            name: 'Personal Vault',
            version: '0.1.0',
            platform: 'win32',
            isPackaged: false,
            isRecoveredLibrary: true,
            recoveredLibraryLabel: 'Recovered library · Dec 4 backup'
          },
          vaultStatus: { sourceCount: 1, itemCount: 13, isReady: true }
        }}
      />
    )
    expect(screen.getByTestId('recovered-library-badge')).toHaveTextContent(
      'Recovered library · Dec 4 backup'
    )
  })

  it('simplifies Step 2 older-backup choices, verifies existing key inline before review, isolates Start a new backup, and confirms saved key file cleanly', async () => {
    const existingDriveDest: BackupDestinationRecordDto = {
      id: 'dest-step2-inline',
      name: 'Personal Vault Backup',
      kind: 'google_drive',
      targetPath: 'folder-existing-step2',
      maxBytesPerSecond: null,
      dailyBudgetBytes: null,
      encryptionMode: 'aes-256-gcm-v1',
      repositoryId: 'repo-existing-step2',
      isEnabled: true,
      lastVerifiedSnapshotId: null,
      lastVerifiedAtMs: null,
      createdAtMs: 1000,
      updatedAtMs: 1000
    }
    let resolveKeyCheck!: (val: {
      valid: boolean
      encryptionMode: 'aes-256-gcm-v1'
      vaultName: string | null
      vaultCopyCount: number | null
      reasonCode: 'ok' | 'wrong_key' | 'corrupt_backup' | 'repository_unavailable'
      message: string | null
    }) => void
    let rejectKeyCheck!: (err: Error) => void

    const checkBackupRecoveryKey = vi.fn().mockImplementation(
      () =>
        new Promise((res, rej) => {
          resolveKeyCheck = res
          rejectKeyCheck = rej
        })
    )
    const createGoogleDriveFolder = vi.fn().mockResolvedValue({
      id: 'folder-new-isolated',
      name: 'Personal Vault Backup 2',
      createdTimeMs: 6000
    })
    const configureBackupDestination = vi.fn().mockResolvedValue({
      id: 'dest-new-isolated',
      name: 'Personal Vault Backup 2',
      kind: 'google_drive',
      targetPath: 'folder-new-isolated',
      maxBytesPerSecond: null,
      dailyBudgetBytes: null,
      encryptionMode: 'aes-256-gcm-v1',
      repositoryId: null,
      isEnabled: true,
      lastVerifiedSnapshotId: null,
      lastVerifiedAtMs: null,
      createdAtMs: 6000,
      updatedAtMs: 6000
    })
    const saveRecoveryKeyFile = vi.fn().mockResolvedValue({
      canceled: false,
      filePath: 'C:\\Users\\Ron\\Documents\\personal-vault-recovery-key.txt',
      warnings: ['same_computer']
    })
    const showItemInFolder = vi.fn().mockResolvedValue({ shown: true })
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn().mockResolvedValue(undefined) }
    })

    let currentDestinations = [existingDriveDest]
    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: {
        listBackupDestinations: vi.fn().mockImplementation(async () => currentDestinations),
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
        getBackupSummary: vi.fn().mockResolvedValue({
          hasActiveVault: true,
          activeVaultName: 'Main Vault',
          activeVaultPath: 'D:\\Vault',
          vaultFileCount: 13,
          vaultLogicalBytes: 1024 * 1024,
          catalogedFileCount: 13,
          excludedScannedOnlyCount: 0,
          catalogApproxBytes: 1024,
          annotationsApproxBytes: 512,
          estimatedTotalBytes: 1024 * 1024,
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
        listGoogleDriveFolders: vi
          .fn()
          .mockResolvedValue([{ id: 'folder-existing-step2', name: 'Personal Vault Backup' }]),
        listRecoveryPoints: vi.fn().mockImplementation(async ({ driveFolderId }) => ({
          backupRepoDir: `google-drive://${driveFolderId}`,
          repositoryId: driveFolderId === 'folder-existing-step2' ? 'repo-existing-step2' : null,
          recoveryPoints:
            driveFolderId === 'folder-existing-step2'
              ? [
                  {
                    snapshotId: 'snap-older-c',
                    isComplete: true,
                    integrityStatus: 'sealed_unverified' as const,
                    reasons: [],
                    repositoryId: 'repo-existing-step2',
                    createdAtMs: 1700000000000,
                    completedAtMs: 1700000000000,
                    verificationScope: 'full_readback' as const,
                    totalObjectCount: 13,
                    totalLogicalBytes: 1024 * 1024,
                    totalStoredBytes: 1024 * 1024,
                    vaultName: null,
                    vaultCopyCount: null
                  }
                ]
              : []
        })),
        checkBackupRecoveryKey,
        createGoogleDriveFolder,
        configureBackupDestination: vi.fn().mockImplementation(async (input) => {
          const next = await configureBackupDestination(input)
          currentDestinations = [...currentDestinations, next]
          return next
        }),
        saveRecoveryKeyFile,
        showItemInFolder,
        onBackupProgress: vi.fn().mockReturnValue(() => {})
      }
    })

    render(<BackupRestorePanel />)

    // Short older-backup date banner; technical verification note hidden behind Show details
    expect(await screen.findByText(/An older backup from .* is already in/i)).toBeInTheDocument()
    expect(
      screen.queryByText(/Verification status hasn’t been checked in this copy/i)
    ).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Show details/i }))
    expect(
      screen.getByText(/Verification status hasn’t been checked in this copy/i)
    ).toBeInTheDocument()

    // Choice 1: Use my existing recovery key -> Where do I find my key? + Check recovery key inline states
    expect(screen.getByRole('button', { name: /Where do I find my key\?/i })).toBeInTheDocument()
    const continueBtn = screen.getByRole('button', { name: /^Continue to review$/i })
    expect(continueBtn).toBeDisabled()

    fireEvent.change(screen.getByTestId('backup-recovery-secret-input'), {
      target: { value: 'wrong-key-value' }
    })
    expect(continueBtn).toBeDisabled()

    // Checking state
    fireEvent.click(screen.getByRole('button', { name: /^Check recovery key$/i }))
    expect(screen.getByText(/Checking recovery key…/i)).toBeInTheDocument()
    expect(continueBtn).toBeDisabled()

    // Wrong key response
    await act(async () => {
      resolveKeyCheck({
        valid: false,
        encryptionMode: 'aes-256-gcm-v1',
        vaultName: null,
        vaultCopyCount: null,
        reasonCode: 'wrong_key',
        message: 'Wrong recovery key.'
      })
    })
    expect(
      await screen.findByText(/That recovery key doesn’t match this backup\./i)
    ).toBeInTheDocument()
    expect(continueBtn).toBeDisabled()

    // Network/connection failure is distinct from wrong key
    fireEvent.change(screen.getByTestId('backup-recovery-secret-input'), {
      target: { value: 'good-key-value' }
    })
    fireEvent.click(screen.getByRole('button', { name: /^Check recovery key$/i }))
    await act(async () => {
      rejectKeyCheck(new Error('ECONNRESET while contacting Google Drive'))
    })
    expect(
      await screen.findByText(/Could not reach Google Drive to check your key right now\./i)
    ).toBeInTheDocument()
    expect(
      screen.queryByText(/That recovery key doesn’t match this backup\./i)
    ).not.toBeInTheDocument()
    expect(continueBtn).toBeDisabled()

    // Valid key verifies in Step 2 and enables Continue to review
    fireEvent.click(screen.getByRole('button', { name: /^Check recovery key$/i }))
    await act(async () => {
      resolveKeyCheck({
        valid: true,
        encryptionMode: 'aes-256-gcm-v1',
        vaultName: 'Main Vault',
        vaultCopyCount: 13,
        reasonCode: 'ok',
        message: null
      })
    })
    expect(await screen.findByText(/Recovery key verified\./i)).toBeInTheDocument()
    expect(continueBtn).not.toBeDisabled()

    // Choice 2: Start a new backup hides key field & Continue to review, leaving Create folder & new key as single primary action
    fireEvent.click(screen.getByRole('radio', { name: /Start a new backup/i }))
    expect(screen.queryByTestId('backup-recovery-secret-input')).not.toBeInTheDocument()
    expect(screen.getByText(/Your older backup stays in Google Drive\./i)).toBeInTheDocument()
    expect(await screen.findByRole('button', { name: /^Change name$/i })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Continue to review$/i })).not.toBeInTheDocument()

    const createBtn = screen.getByRole('button', { name: /^Create folder & new key$/i })
    fireEvent.click(createBtn)
    await screen.findByTestId('generated-recovery-key-display')

    // State D: Save as a file -> Key file saved + Show me the file + single concise off-PC reminder + Copy feedback + collapsed Advanced
    expect(
      screen.queryByRole('button', { name: /Use my own recovery phrase instead/i })
    ).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /^Save as a file$/i }))
    expect(await screen.findByText(/Key file saved/i)).toBeInTheDocument()
    expect(
      screen.getByText(/you also keep a copy you can reach without this computer/i)
    ).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Show me the file/i }))
    expect(showItemInFolder).toHaveBeenCalledWith({
      filePath: 'C:\\Users\\Ron\\Documents\\personal-vault-recovery-key.txt'
    })

    fireEvent.click(screen.getByRole('button', { name: /^Copy$/i }))
    expect(await screen.findByText(/Copied to clipboard\./i)).toBeInTheDocument()
    fireEvent.click(
      screen.getByRole('checkbox', {
        name: /I’ve saved a copy I can access without this computer/i
      })
    )
    expect(screen.getByRole('button', { name: /^Continue to review$/i })).not.toBeDisabled()
  })

  it('preserves Drive sign-in and destination across interrupted setup, reuses empty Drive folders without duplicates, keeps secrets out of localStorage, and blocks encrypted start without a key', async () => {
    const emptyFolderDest: BackupDestinationRecordDto = {
      id: 'dest-resume-empty',
      name: 'Personal Vault Backup 2',
      kind: 'google_drive',
      targetPath: 'folder-reused-empty',
      maxBytesPerSecond: null,
      dailyBudgetBytes: null,
      encryptionMode: 'aes-256-gcm-v1',
      repositoryId: null,
      isEnabled: true,
      lastVerifiedSnapshotId: null,
      lastVerifiedAtMs: null,
      createdAtMs: 5000,
      updatedAtMs: 5000
    }
    const existingOldDest: BackupDestinationRecordDto = {
      id: 'dest-old-nonempty',
      name: 'Personal Vault Backup',
      kind: 'google_drive',
      targetPath: 'folder-old-nonempty',
      maxBytesPerSecond: null,
      dailyBudgetBytes: null,
      encryptionMode: 'aes-256-gcm-v1',
      repositoryId: 'repo-old',
      isEnabled: true,
      lastVerifiedSnapshotId: null,
      lastVerifiedAtMs: null,
      createdAtMs: 1000,
      updatedAtMs: 1000
    }

    const createGoogleDriveFolder = vi.fn().mockResolvedValue({
      id: 'folder-newly-created',
      name: 'Personal Vault Backup 2',
      createdTimeMs: 6000
    })
    const startBackup = vi.fn()
    const listGoogleDriveFolders = vi.fn().mockResolvedValue([
      { id: 'folder-old-nonempty', name: 'Personal Vault Backup' },
      { id: 'folder-reused-empty', name: 'Personal Vault Backup 2' }
    ])
    let destinationsList: BackupDestinationRecordDto[] = [existingOldDest]

    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: {
        listBackupDestinations: vi.fn().mockImplementation(async () => destinationsList),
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
        getBackupSummary: vi.fn().mockResolvedValue({
          hasActiveVault: true,
          activeVaultName: 'Main Vault',
          activeVaultPath: 'D:\\Vault',
          vaultFileCount: 13,
          vaultLogicalBytes: 1024,
          catalogedFileCount: 13,
          excludedScannedOnlyCount: 0,
          catalogApproxBytes: 128,
          annotationsApproxBytes: 64,
          estimatedTotalBytes: 1024,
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
        listGoogleDriveFolders,
        listRecoveryPoints: vi.fn().mockImplementation(async ({ driveFolderId }) => ({
          backupRepoDir: `google-drive://${driveFolderId}`,
          repositoryId: driveFolderId === 'folder-old-nonempty' ? 'repo-old' : null,
          recoveryPoints:
            driveFolderId === 'folder-old-nonempty'
              ? [
                  {
                    snapshotId: 'snap-old-1',
                    isComplete: true,
                    integrityStatus: 'sealed_unverified' as const,
                    reasons: [],
                    repositoryId: 'repo-old',
                    createdAtMs: 1700000000000,
                    completedAtMs: 1700000000000,
                    verificationScope: 'full_readback' as const,
                    totalObjectCount: 13,
                    totalLogicalBytes: 1024,
                    totalStoredBytes: 1024,
                    vaultName: null,
                    vaultCopyCount: null
                  }
                ]
              : []
        })),
        createGoogleDriveFolder,
        configureBackupDestination: vi.fn().mockImplementation(async (input) => {
          const added: BackupDestinationRecordDto = {
            ...emptyFolderDest,
            name: input.name,
            targetPath: input.targetPath ?? 'folder-reused-empty'
          }
          destinationsList = [...destinationsList, added]
          return added
        }),
        saveRecoveryKeyFile: vi.fn().mockResolvedValue({
          canceled: false,
          filePath: 'C:\\Users\\Ron\\Documents\\pv-key.txt',
          warnings: ['same_computer']
        }),
        startBackup,
        onBackupProgress: vi.fn().mockReturnValue(() => {})
      }
    })

    // 1. Retrying folder creation when 'Personal Vault Backup 2' already exists EMPTY reuses it without duplicate folder creation
    const firstMount = render(<BackupRestorePanel />)
    fireEvent.click(await screen.findByRole('radio', { name: /Start a new backup/i }))
    fireEvent.click(await screen.findByRole('button', { name: /^Change name$/i }))
    fireEvent.change(screen.getByTestId('new-drive-folder-name-input'), {
      target: { value: 'Personal Vault Backup 2' }
    })
    fireEvent.click(screen.getByRole('button', { name: /^Create folder & new key$/i }))

    expect(
      await screen.findByText(/Using existing empty folder ‘Personal Vault Backup 2’/i)
    ).toBeInTheDocument()
    expect(createGoogleDriveFolder).not.toHaveBeenCalled()

    // Non-secret setup state persisted cleanly without leaking any PVK recovery key
    const displayedKey = screen.getByTestId('generated-recovery-key-display').textContent ?? ''
    expect(displayedKey).toMatch(/^PVK-/)
    const rawStored = window.localStorage.getItem('pv.backup.setupState.v1') ?? ''
    expect(rawStored).toContain('"stage":"folder_created"')
    expect(rawStored).not.toContain(displayedKey)
    expect(JSON.stringify(window.localStorage)).not.toContain('PVK-')

    // Save recovery key file -> updates non-secret stage to 'key_saved' with file path only (no secret)
    fireEvent.click(screen.getByRole('button', { name: /^Save as a file$/i }))
    await screen.findByText(/Key file saved/i)
    const afterSaveRaw = window.localStorage.getItem('pv.backup.setupState.v1') ?? ''
    expect(afterSaveRaw).toContain('"stage":"key_saved"')
    expect(afterSaveRaw).not.toContain(displayedKey)

    // 2. Simulate app close / reopen after saving key -> returns to Step 2 with resume guidance & blocks encrypted backup without key
    firstMount.unmount()
    render(<BackupRestorePanel />)
    expect(
      await screen.findByText(/Setup was interrupted before backup review\./i)
    ).toBeInTheDocument()
    expect(screen.getByText(/Google Drive is still signed in and/i)).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: /Recovery key/i })).toBeInTheDocument()
    expect(startBackup).not.toHaveBeenCalled()
    expect(
      screen.getByRole('button', { name: /^Enter the key I already saved$/i })
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Show saved key file/i })).toBeInTheDocument()
  })

  it('shows real Upload complete, named pre-index verification state, determinate & retrying photo progress, hides stale key banner, and Continue to photos navigates <App /> to Photos', async () => {
    const driveDest: BackupDestinationRecordDto = {
      id: 'dest-app-exit',
      name: 'Personal Vault Backup',
      kind: 'google_drive',
      targetPath: 'folder-app-exit',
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
    const completedJob = {
      id: 'job-app-exit',
      destinationId: 'dest-app-exit',
      snapshotId: 'snap-app-exit',
      repositoryId: 'repo-app-exit',
      status: 'completed' as const,
      pauseReason: null,
      stagingDir: null,
      verificationScope: 'full_readback' as const,
      totalObjectCount: 15,
      completedObjectCount: 15,
      writtenChunkCount: 15,
      reusedChunkCount: 0,
      totalLogicalBytes: 1024 * 1024,
      totalStoredBytes: 1024 * 1024,
      transferredBytes: 1024 * 1024,
      manifestSha256: 'e'.repeat(64),
      abandonedFromJobId: null,
      errorCode: null,
      errorMessage: null,
      createdAtMs: 2000,
      startedAtMs: 2000,
      updatedAtMs: 3000,
      completedAtMs: 3000
    }

    let progressListener: ((evt: BackupProgressEvent) => void) | null = null
    let verifyProgressListener: ((evt: BackupVerifyProgressEvent) => void) | null = null
    let verifyAttempt = 0
    let resolveSecondVerify!: (res: BackupVerifyRecoveryPointResponse) => void
    let rejectFirstVerify!: (err: Error) => void

    const verifyRecoveryPoint = vi.fn().mockImplementation(
      () =>
        new Promise<BackupVerifyRecoveryPointResponse>((res, rej) => {
          verifyAttempt += 1
          if (verifyAttempt === 1) {
            rejectFirstVerify = rej
          } else {
            resolveSecondVerify = res
          }
        })
    )

    let currentDestinations = [driveDest]
    let currentJobs: (typeof completedJob)[] = []

    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn().mockResolvedValue(undefined) }
    })

    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: {
        getAppInfo: vi.fn().mockResolvedValue({
          name: 'Personal Vault',
          version: '0.1.0',
          platform: 'win32',
          isPackaged: false,
          isRecoveredLibrary: false
        }),
        getVaultStatus: vi.fn().mockResolvedValue({ sourceCount: 1, itemCount: 13, isReady: true }),
        setTab: vi.fn().mockResolvedValue(true),
        getActiveScanJob: vi.fn().mockResolvedValue({ job: null }),
        getLatestScanJob: vi.fn().mockResolvedValue({ job: null }),
        onScanProgress: vi.fn(() => () => {}),
        getUpdateState: vi.fn().mockResolvedValue({ status: 'idle', updateAvailable: false }),
        onUpdateState: vi.fn(() => () => {}),
        getPhotosPage: vi
          .fn()
          .mockResolvedValue({ items: [], totalCount: 0, offset: 0, limit: 60 }),
        listSavedEvents: vi.fn().mockResolvedValue([]),
        listSavedPlaces: vi.fn().mockResolvedValue([]),
        listCameraLabels: vi.fn().mockResolvedValue([]),
        getSemanticModelStatus: vi
          .fn()
          .mockResolvedValue({ status: 'not_installed', modelId: null, detail: null }),
        onSemanticModelStatus: vi.fn(() => () => {}),
        getThumbnailPrepProgress: vi.fn().mockResolvedValue(null),
        onThumbnailPrepProgress: vi.fn(() => () => {}),
        onMediaLibraryUpdated: vi.fn(() => () => {}),
        listBackupDestinations: vi.fn().mockImplementation(async () => currentDestinations),
        listBackupJobs: vi.fn().mockImplementation(async () => ({
          items: currentJobs,
          total: currentJobs.length,
          limit: 25,
          offset: 0
        })),
        getActiveBackupJob: vi.fn().mockResolvedValue(null),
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
          activeVaultName: 'Main Vault',
          activeVaultPath: 'D:\\Vault',
          vaultFileCount: 13,
          vaultLogicalBytes: 1024 * 1024,
          catalogedFileCount: 13,
          excludedScannedOnlyCount: 0,
          catalogApproxBytes: 128,
          annotationsApproxBytes: 64,
          estimatedTotalBytes: 1024 * 1024,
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
        listGoogleDriveFolders: vi
          .fn()
          .mockResolvedValue([{ id: 'folder-app-exit', name: 'Personal Vault Backup' }]),
        listRecoveryPoints: vi.fn().mockResolvedValue({
          backupRepoDir: 'google-drive://folder-app-exit',
          repositoryId: null,
          recoveryPoints: []
        }),
        startBackup: vi.fn().mockResolvedValue({
          ...completedJob,
          status: 'running',
          completedAtMs: null
        }),
        verifyRecoveryPoint,
        onBackupProgress: vi.fn().mockImplementation((cb) => {
          progressListener = cb
          return () => {
            progressListener = null
          }
        }),
        onBackupVerifyProgress: vi.fn().mockImplementation((cb) => {
          verifyProgressListener = cb
          return () => {
            verifyProgressListener = null
          }
        })
      }
    })

    await act(async () => {
      render(<App />)
    })

    // Open Backup & Restore via Sidebar
    fireEvent.click(await screen.findByRole('button', { name: /Backup & Restore/i }))
    await screen.findByTestId('generated-recovery-key-display')

    fireEvent.click(screen.getByRole('button', { name: /^Copy$/i }))
    await screen.findByText(/Copied to clipboard\./i)
    fireEvent.click(
      screen.getByRole('checkbox', {
        name: /I’ve saved a copy I can access without this computer/i
      })
    )
    fireEvent.click(screen.getByRole('button', { name: /^Continue to review$/i }))
    fireEvent.click(await screen.findByRole('button', { name: /Back up 13 photos/i }))

    currentJobs = [completedJob]
    await act(async () => {
      progressListener?.({ job: completedJob })
    })

    // Upload complete + named pre-index verification state + indeterminate progressbar
    const verifBox = await screen.findByTestId('backup-verification-progress')
    expect(within(verifBox).getByText(/Upload complete\./i)).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: /Checking your backup/i })).toBeInTheDocument()
    expect(screen.getByTestId('backup-prestart-destination')).toHaveTextContent('Saved to')
    expect(screen.queryByTestId('backup-prestart-size')).not.toBeInTheDocument()
    expect(within(screen.getByLabelText('Upcoming steps')).queryByText('Next')).toBeNull()
    expect(
      within(verifBox).getByText(/You can browse your photos.*stay online/i)
    ).toBeInTheDocument()
    await act(async () => {
      verifyProgressListener?.({
        snapshotId: 'snap-app-exit',
        phase: 'reading_index',
        statusText: 'Reading backup index…',
        unit: 'unknown',
        completedCount: 0,
        totalCount: 0,
        verifiedBytes: 0,
        totalBytes: 0
      })
    })
    expect(
      within(verifBox).getByText(/Checking your backup: Reading backup index…/i)
    ).toBeInTheDocument()
    const indeterminateBar = within(verifBox).getByRole('progressbar', {
      name: /Checking your backup/i
    })
    expect(indeterminateBar).not.toHaveAttribute('aria-valuenow')
    expect(screen.queryByRole('heading', { name: /Backup complete/i })).not.toBeInTheDocument()

    // Real determinate photo count progress + retrying retains measured values
    await act(async () => {
      verifyProgressListener?.({
        snapshotId: 'snap-app-exit',
        phase: 'checking_files',
        statusText: '6 of 13 photos verified',
        unit: 'photos',
        completedCount: 6,
        totalCount: 13,
        verifiedBytes: 512 * 1024,
        totalBytes: 1024 * 1024
      })
    })
    expect(within(verifBox).getByText(/6 of 13 photos verified/i)).toBeInTheDocument()
    expect(
      within(verifBox).getByRole('progressbar', { name: /Checking your backup/i })
    ).toHaveAttribute('aria-valuenow', '46')

    await act(async () => {
      verifyProgressListener?.({
        snapshotId: 'snap-app-exit',
        phase: 'retrying',
        statusText: 'Temporary Google Drive hiccup — retrying (attempt 1)… 6 of 13 photos verified',
        unit: 'photos',
        completedCount: 6,
        totalCount: 13,
        verifiedBytes: 512 * 1024,
        totalBytes: 1024 * 1024,
        retryAttempt: 1,
        retryDelayMs: 2000
      })
    })
    expect(within(verifBox).getByText(/retrying \(attempt 1\)/i)).toBeInTheDocument()
    expect(
      within(verifBox).getByRole('progressbar', { name: /Checking your backup/i })
    ).toHaveAttribute('aria-valuenow', '46')

    // First verify fails -> hides Backup verified, offers Retry check
    await act(async () => {
      rejectFirstVerify(new Error('Temporary read failure'))
    })
    expect(await screen.findByText(/Verification check failed:/i)).toBeInTheDocument()
    expect(screen.queryByText(/Backup verified/i)).not.toBeInTheDocument()

    // Retry check -> succeeds
    fireEvent.click(screen.getByRole('button', { name: /Retry check/i }))
    currentDestinations = [
      {
        ...driveDest,
        repositoryId: 'repo-app-exit',
        lastVerifiedSnapshotId: 'snap-app-exit',
        lastVerifiedAtMs: 5000
      }
    ]
    await act(async () => {
      resolveSecondVerify({
        repositoryId: 'repo-app-exit',
        snapshotId: 'snap-app-exit',
        schemaVersion: 25,
        verifiedObjectCount: 15,
        verifiedFileCount: 15,
        hasVault: true,
        hasAnnotations: true,
        verifiedPhotoCount: 13,
        verifiedVideoCount: 0,
        verifiedDocumentCount: 0,
        verifiedAtMs: 5000
      })
    })

    // Clear post-success exit: primary Continue to photos, secondary More options & History, stale key banner removed
    expect(
      await screen.findByText(/All set\. Your 13 photos were backed up and checked\./i)
    ).toBeInTheDocument()
    expect(
      screen.queryByText(/Key entered — will be checked when backup starts/i)
    ).not.toBeInTheDocument()
    expect(screen.getByText(/Recovery key verified/i)).toBeInTheDocument()

    const continueToPhotosBtn = screen.getByRole('button', { name: /^Continue to photos$/i })
    expect(continueToPhotosBtn).toHaveClass('btn-primary')
    expect(screen.getByRole('button', { name: /View backup history \(1\)/i })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /More options/i })).toBeInTheDocument()

    fireEvent.click(continueToPhotosBtn)
    await waitFor(() => {
      expect(screen.queryByRole('heading', { name: /Backup & Restore/i })).not.toBeInTheDocument()
    })
    const photosNavBtn = within(screen.getByRole('navigation', { name: /Views/i })).getByRole(
      'button',
      { name: /^Photos$/i }
    )
    expect(photosNavBtn).toHaveAttribute('aria-current', 'page')
  })

  it('gives Step 1 Google Drive destinations one readable title and state-driven status, removes single Selected badge and duplicate account text, and distinguishes checking/unable/empty/existing/unverified/verified', async () => {
    const singleDriveDest: BackupDestinationRecordDto = {
      id: 'dest-gd-single',
      name: 'Personal Vault Photos 2026',
      kind: 'google_drive',
      targetPath: 'gd-folder-single',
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
    const secondUsbDest: BackupDestinationRecordDto = {
      id: 'dest-usb-second',
      name: 'Travel USB',
      kind: 'local_fs',
      targetPath: 'E:\\TravelBackup',
      maxBytesPerSecond: null,
      dailyBudgetBytes: null,
      encryptionMode: 'none',
      repositoryId: null,
      isEnabled: true,
      lastVerifiedSnapshotId: null,
      lastVerifiedAtMs: null,
      createdAtMs: 900,
      updatedAtMs: 900
    }

    let resolveCheck!: (res: unknown) => void
    let rejectCheck!: (err: Error) => void
    const listRecoveryPoints = vi.fn().mockImplementation(
      () =>
        new Promise((res, rej) => {
          resolveCheck = res
          rejectCheck = rej
        })
    )

    let currentDestinations: BackupDestinationRecordDto[] = [singleDriveDest]
    let currentJobs: BackupProgressEvent['job'][] = []

    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: {
        listBackupDestinations: vi.fn().mockImplementation(async () => currentDestinations),
        listBackupJobs: vi.fn().mockImplementation(async () => ({
          items: currentJobs,
          total: currentJobs.length,
          limit: 25,
          offset: 0
        })),
        getActiveBackupJob: vi.fn().mockResolvedValue(null),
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
          activeVaultName: 'Main Vault',
          activeVaultPath: 'D:\\Vault',
          vaultFileCount: 13,
          vaultLogicalBytes: 1024 * 1024,
          catalogedFileCount: 13,
          excludedScannedOnlyCount: 0,
          catalogApproxBytes: 128,
          annotationsApproxBytes: 64,
          estimatedTotalBytes: 1024 * 1024,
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
        listGoogleDriveFolders: vi
          .fn()
          .mockResolvedValue([{ id: 'gd-folder-single', name: 'Personal Vault Photos 2026' }]),
        listRecoveryPoints,
        onBackupProgress: vi.fn().mockReturnValue(() => {})
      }
    })

    // 1. Checking state: single dest opens Step 1 if unverified? Open Step 1 via Back or start in Step 1 if unconfirmed
    const view = render(<BackupRestorePanel />)
    const backBtn = await screen.findByRole('button', { name: /^Back$/i })
    fireEvent.click(backBtn)

    // Account banner must not repeat the folder name sentence; single card has NO Selected button
    expect(await screen.findByText(/Google Drive connected/i)).toBeInTheDocument()
    expect(
      screen.queryByText(/Your protected backup goes into a folder called/i)
    ).not.toBeInTheDocument()
    const card = screen.getByTestId('backup-location-card-dest-gd-single')
    expect(within(card).queryByRole('button', { name: /^Selected$/i })).not.toBeInTheDocument()
    expect(within(card).getByText('Folder in your Google Drive')).toBeInTheDocument()

    // While checking: shows Checking this folder…, NEVER No backup here yet, Continue disabled
    expect(within(card).getByText(/Checking this folder…/i)).toBeInTheDocument()
    expect(within(card).queryByText(/No backup here yet/i)).not.toBeInTheDocument()
    const continueBtn = screen.getByRole('button', { name: /^Continue to recovery key$/i })
    expect(continueBtn).toHaveClass('btn-primary')
    expect(continueBtn).toBeDisabled()

    // Choose a different Google Drive folder is a quieter secondary link button (not btn-primary)
    const changeFolderBtn = screen.getByRole('button', {
      name: /^Choose a different Google Drive folder$/i
    })
    expect(changeFolderBtn).toHaveClass('backup-link-btn')
    expect(changeFolderBtn).not.toHaveClass('btn-primary')

    // 2. Timeout / access error -> unable_to_check (never shows No backup here yet, offers Try again)
    await act(async () => {
      rejectCheck(new Error('Request timed out contacting Google Drive'))
    })
    expect(await within(card).findByText(/Could not check this folder/i)).toBeInTheDocument()
    expect(within(card).queryByText(/No backup here yet/i)).not.toBeInTheDocument()
    expect(continueBtn).toBeDisabled()
    fireEvent.click(within(card).getByRole('button', { name: /^Try again$/i }))

    // 3. Confirmed empty -> No backup here yet. You'll create a recovery key in the next step.
    await act(async () => {
      resolveCheck({
        backupRepoDir: 'google-drive://gd-folder-single',
        repositoryId: null,
        recoveryPoints: []
      })
    })
    expect(
      within(card).getByText(
        /No backup here yet\. You’ll create a recovery key in the next step\./i
      )
    ).toBeInTheDocument()
    expect(continueBtn).not.toBeDisabled()

    // 4. Existing backup found -> distinct status, never No backup here yet
    view.unmount()
    const vExisting = render(<BackupRestorePanel />)
    fireEvent.click(await screen.findByRole('button', { name: /^Back$/i }))
    await act(async () => {
      resolveCheck({
        backupRepoDir: 'google-drive://gd-folder-single',
        repositoryId: 'repo-existing-1',
        recoveryPoints: [
          {
            snapshotId: 'snap-old-gd',
            isComplete: true,
            integrityStatus: 'sealed_unverified',
            reasons: [],
            repositoryId: 'repo-existing-1',
            createdAtMs: 1700000000000,
            completedAtMs: 1700000000000,
            verificationScope: 'full_readback',
            totalObjectCount: 13,
            totalLogicalBytes: 1024,
            totalStoredBytes: 1024,
            vaultName: null,
            vaultCopyCount: null
          }
        ]
      })
    })
    const existingCard = screen.getByTestId('backup-location-card-dest-gd-single')
    expect(within(existingCard).getByText(/Older backup found/i)).toBeInTheDocument()
    expect(within(existingCard).queryByText(/No backup here yet/i)).not.toBeInTheDocument()
    vExisting.unmount()

    // 5. Saved & awaiting verification -> never No backup here yet or Verified
    currentJobs = [
      {
        id: 'job-saved-unv',
        destinationId: 'dest-gd-single',
        snapshotId: 'snap-saved-unv',
        repositoryId: 'repo-saved-unv',
        status: 'completed',
        pauseReason: null,
        stagingDir: null,
        verificationScope: 'full_readback',
        totalObjectCount: 13,
        completedObjectCount: 13,
        writtenChunkCount: 13,
        reusedChunkCount: 0,
        totalLogicalBytes: 1024,
        totalStoredBytes: 1024,
        transferredBytes: 1024,
        manifestSha256: 'a'.repeat(64),
        abandonedFromJobId: null,
        errorCode: null,
        errorMessage: null,
        createdAtMs: 2000,
        startedAtMs: 2000,
        updatedAtMs: 3000,
        completedAtMs: 3000,
        verifiedAtMs: null
      }
    ]
    const vSaved = render(<BackupRestorePanel />)
    fireEvent.click((await screen.findAllByRole('button', { name: /^Change$/i }))[0]!)
    await act(async () => {
      resolveCheck({
        backupRepoDir: 'google-drive://gd-folder-single',
        repositoryId: 'repo-saved-unv',
        recoveryPoints: [
          {
            snapshotId: 'snap-saved-unv',
            isComplete: true,
            integrityStatus: 'sealed_unverified',
            reasons: [],
            repositoryId: 'repo-saved-unv',
            createdAtMs: 2000,
            completedAtMs: 3000,
            verificationScope: 'full_readback',
            totalObjectCount: 13,
            totalLogicalBytes: 1024,
            totalStoredBytes: 1024,
            vaultName: null,
            vaultCopyCount: null
          }
        ]
      })
    })
    const savedCard = screen.getByTestId('backup-location-card-dest-gd-single')
    expect(within(savedCard).getByText(/Backup saved, waiting to be checked/i)).toBeInTheDocument()
    expect(within(savedCard).queryByText(/No backup here yet/i)).not.toBeInTheDocument()
    vSaved.unmount()

    // 6. Multi-destination list uses accessible radio selection control (no button-like Selected)
    currentJobs = []
    currentDestinations = [singleDriveDest, secondUsbDest]
    render(<BackupRestorePanel />)
    fireEvent.click((await screen.findAllByRole('button', { name: /^Change$/i }))[0]!)
    const radios = screen.getAllByRole('radio', { name: /Select /i })
    expect(radios.length).toBeGreaterThanOrEqual(2)
    expect(screen.queryByRole('button', { name: /^Selected$/i })).not.toBeInTheDocument()
  })

  it('replaces the saved-key button with a real gating checkbox above Continue to review, demotes Save after file write, and never auto-confirms on Print or Copy', async () => {
    const driveDest: BackupDestinationRecordDto = {
      id: 'dest-checkbox-step2',
      name: 'Personal Vault Backup Clean',
      kind: 'google_drive',
      targetPath: 'gd-clean-checkbox',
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
    const saveRecoveryKeyFile = vi.fn().mockResolvedValue({
      canceled: false,
      filePath: 'C:\\Keys\\pv-recovery-key.txt',
      warnings: ['same_computer']
    })
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn().mockResolvedValue(undefined) }
    })
    vi.spyOn(window, 'print').mockImplementation(() => {})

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
        getBackupSummary: vi.fn().mockResolvedValue({
          hasActiveVault: true,
          activeVaultName: 'Main Vault',
          activeVaultPath: 'D:\\Vault',
          vaultFileCount: 13,
          vaultLogicalBytes: 1024,
          catalogedFileCount: 13,
          excludedScannedOnlyCount: 0,
          catalogApproxBytes: 128,
          annotationsApproxBytes: 64,
          estimatedTotalBytes: 1024,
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
        listGoogleDriveFolders: vi
          .fn()
          .mockResolvedValue([{ id: 'gd-clean-checkbox', name: 'Personal Vault Backup Clean' }]),
        listRecoveryPoints: vi.fn().mockResolvedValue({
          backupRepoDir: 'google-drive://gd-clean-checkbox',
          repositoryId: null,
          recoveryPoints: []
        }),
        saveRecoveryKeyFile,
        onBackupProgress: vi.fn().mockReturnValue(() => {})
      }
    })

    render(<BackupRestorePanel />)
    await screen.findByTestId('generated-recovery-key-display')

    // Old button must be gone; real checkbox sits directly above Continue to review
    expect(
      screen.queryByRole('button', { name: /I saved a copy of this recovery key/i })
    ).not.toBeInTheDocument()
    const checkbox = screen.getByRole('checkbox', {
      name: /I’ve saved a copy I can access without this computer/i
    })
    expect(checkbox).not.toBeChecked()
    const continueBtn = screen.getByRole('button', { name: /^Continue to review$/i })
    expect(continueBtn).toBeDisabled()

    // Print and Copy show feedback but MUST NEVER check the checkbox or enable Continue
    fireEvent.click(screen.getByRole('button', { name: /^Print$/i }))
    expect(checkbox).not.toBeChecked()
    expect(continueBtn).toBeDisabled()

    fireEvent.click(screen.getByRole('button', { name: /^Copy$/i }))
    await screen.findByText(/Copied to clipboard/i)
    expect(checkbox).not.toBeChecked()
    expect(continueBtn).toBeDisabled()

    // Save as a file starts as primary -> after saving, shows Key file saved + off-PC reminder, becomes secondary, checkbox still unchecked
    const saveBtn = screen.getByRole('button', { name: /^Save as a file$/i })
    expect(saveBtn).toHaveClass('btn-primary')
    fireEvent.click(saveBtn)
    await screen.findByText(/Key file saved/i)
    expect(
      screen.getByText(/you also keep a copy you can reach without this computer/i)
    ).toBeInTheDocument()
    expect(saveBtn).toHaveClass('btn-secondary')
    expect(checkbox).not.toBeChecked()
    expect(continueBtn).toBeDisabled()

    // Checking enables Continue to review; unchecking re-disables it
    fireEvent.click(checkbox)
    expect(checkbox).toBeChecked()
    expect(continueBtn).not.toBeDisabled()

    fireEvent.click(checkbox)
    expect(checkbox).not.toBeChecked()
    expect(continueBtn).toBeDisabled()
  })

  it('prevents Start a new backup folder collisions at the source, handles failed lookups safely, and recovers from live collisions without touching older backups', async () => {
    const existingDriveDest: BackupDestinationRecordDto = {
      id: 'dest-collision-base',
      name: 'Personal Vault Backup',
      kind: 'google_drive',
      targetPath: 'folder-base-1',
      maxBytesPerSecond: null,
      dailyBudgetBytes: null,
      encryptionMode: 'aes-256-gcm-v1',
      repositoryId: 'repo-base-1',
      isEnabled: true,
      lastVerifiedSnapshotId: 'snap-base-1',
      lastVerifiedAtMs: 5000,
      createdAtMs: 1000,
      updatedAtMs: 5000
    }

    let folderListMode: 'fail_first' | 'has_2_only' | 'has_2_and_3' = 'fail_first'
    const listGoogleDriveFolders = vi.fn().mockImplementation(async () => {
      if (folderListMode === 'fail_first') {
        throw new Error('Temporary Google Drive outage')
      }
      if (folderListMode === 'has_2_only') {
        return [
          { id: 'folder-base-1', name: 'Personal Vault Backup' },
          { id: 'folder-existing-2', name: 'Personal Vault Backup 2' }
        ]
      }
      return [
        { id: 'folder-base-1', name: 'Personal Vault Backup' },
        { id: 'folder-existing-2', name: 'Personal Vault Backup 2' },
        { id: 'folder-existing-3', name: 'Personal Vault Backup 3' }
      ]
    })
    const createGoogleDriveFolder = vi.fn().mockResolvedValue({
      id: 'folder-new-4',
      name: 'Personal Vault Backup 4',
      createdTimeMs: 9000
    })

    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: {
        listBackupDestinations: vi.fn().mockResolvedValue([existingDriveDest]),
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
        getBackupSummary: vi.fn().mockResolvedValue({
          hasActiveVault: true,
          activeVaultName: 'Main Vault',
          activeVaultPath: 'D:\\Vault',
          vaultFileCount: 13,
          vaultLogicalBytes: 1024,
          catalogedFileCount: 13,
          excludedScannedOnlyCount: 0,
          catalogApproxBytes: 128,
          annotationsApproxBytes: 64,
          estimatedTotalBytes: 1024,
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
        listGoogleDriveFolders,
        listRecoveryPoints: vi.fn().mockImplementation(async ({ driveFolderId }) => ({
          backupRepoDir: `google-drive://${driveFolderId}`,
          repositoryId:
            driveFolderId === 'folder-base-1' || driveFolderId === 'folder-existing-3'
              ? 'repo-nonempty'
              : null,
          recoveryPoints:
            driveFolderId === 'folder-base-1' || driveFolderId === 'folder-existing-3'
              ? [
                  {
                    snapshotId: 'snap-existing-1',
                    isComplete: true,
                    integrityStatus: 'sealed_unverified' as const,
                    reasons: [],
                    repositoryId: 'repo-nonempty',
                    createdAtMs: 1700000000000,
                    completedAtMs: 1700000000000,
                    verificationScope: 'full_readback' as const,
                    totalObjectCount: 13,
                    totalLogicalBytes: 1024,
                    totalStoredBytes: 1024,
                    vaultName: null,
                    vaultCopyCount: null
                  }
                ]
              : []
        })),
        createGoogleDriveFolder,
        configureBackupDestination: vi.fn().mockResolvedValue({
          ...existingDriveDest,
          id: 'dest-new-4',
          name: 'Personal Vault Backup 4',
          targetPath: 'folder-new-4',
          lastVerifiedSnapshotId: null,
          lastVerifiedAtMs: null
        }),
        onBackupProgress: vi.fn().mockReturnValue(() => {})
      }
    })

    render(<BackupRestorePanel />)
    fireEvent.click(await screen.findByRole('button', { name: /Back up now/i }))
    fireEvent.click(await screen.findByRole('radio', { name: /Start a new backup/i }))

    // 1. Failed folder listing MUST NOT guess a folder name is available
    expect(
      await screen.findByText(/Could not check your Google Drive folders/i)
    ).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Create folder & new key$/i })).toBeDisabled()

    // 2. Refresh when Drive already has "Personal Vault Backup 2" -> immediately suggests "Personal Vault Backup 3"
    folderListMode = 'has_2_only'
    fireEvent.click(screen.getByRole('button', { name: /^Try again$/i }))
    expect(await screen.findByText('Personal Vault Backup 3')).toBeInTheDocument()

    // 3. Simulate late collision: folder 3 becomes occupied before clicking Create folder & new key
    folderListMode = 'has_2_and_3'
    fireEvent.click(screen.getByRole('button', { name: /^Create folder & new key$/i }))
    const useAltBtn = await screen.findByRole('button', {
      name: /Use “Personal Vault Backup 4” instead/i
    })
    expect(createGoogleDriveFolder).not.toHaveBeenCalled()
    fireEvent.click(useAltBtn)
    fireEvent.click(screen.getByRole('button', { name: /^Create folder & new key$/i }))
    await waitFor(() => {
      expect(createGoogleDriveFolder).toHaveBeenCalledTimes(1)
      expect(createGoogleDriveFolder).toHaveBeenCalledWith({ name: 'Personal Vault Backup 4' })
    })
  })
})
