// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BackupRestorePanel } from '../../src/renderer/src/components/BackupRestorePanel'
import { GuidedRestoreWizard } from '../../src/renderer/src/components/backup/GuidedRestoreWizard'
import { RecoveryKeySetupCard } from '../../src/renderer/src/components/backup/RecoveryKeySetupCard'
import type { BackupVerifyProgressEvent } from '../../src/shared/validation/backup-ipc-schemas'

afterEach(() => {
  window.localStorage.clear()
  cleanup()
  vi.restoreAllMocks()
})

function setWindowApi(api: Record<string, unknown>): void {
  Object.defineProperty(window, 'api', {
    configurable: true,
    writable: true,
    value: api
  })
}

function RecoveryKeyHarness({
  onSavedFile,
  onError
}: {
  onSavedFile?: (path: string) => void
  onError?: (msg: string) => void
}) {
  const [secret, setSecret] = useState('')
  const [confirm, setConfirm] = useState('')
  const [ack, setAck] = useState(false)
  return (
    <RecoveryKeySetupCard
      isFirstTime
      destinationName="Personal Vault Backup"
      recoverySecret={secret}
      recoverySecretConfirm={confirm}
      keySavedAck={ack}
      isBusy={false}
      onChangeSecret={setSecret}
      onChangeConfirm={setConfirm}
      onChangeSavedAck={setAck}
      onSavedFile={onSavedFile}
      onError={onError}
    />
  )
}

describe('RecoveryKeySetupCard UX', () => {
  it('explains key purpose, generates readable key, shows typo hint, saves key file, and handles HelpPill Escape', async () => {
    const saveBackupRecoveryKeyFile = vi
      .fn()
      .mockResolvedValueOnce({
        canceled: true,
        filePath: null,
        warnings: ['scanned_folder']
      })
      .mockResolvedValueOnce({
        canceled: false,
        filePath: 'E:\\Keys\\pv-recovery-key.txt',
        warnings: ['same_computer']
      })
    setWindowApi({ saveBackupRecoveryKeyFile })
    const onSavedFile = vi.fn()

    render(<RecoveryKeyHarness onSavedFile={onSavedFile} />)

    expect(screen.getByText(/Why you need it:/i)).toBeInTheDocument()
    expect(screen.getByText(/When you will need it:/i)).toBeInTheDocument()
    expect(screen.getByText(/If it is lost:/i)).toBeInTheDocument()
    expect(screen.getByText(/Where to keep it:/i)).toBeInTheDocument()

    // HelpPill toggle and Escape dismissal
    const helpBtn = screen.getByRole('button', { name: /Learn about recovery key/i })
    fireEvent.click(helpBtn)
    expect(screen.getByRole('region', { name: /recovery key explanation/i })).toBeInTheDocument()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(
      screen.queryByRole('region', { name: /recovery key explanation/i })
    ).not.toBeInTheDocument()

    // Generate readable key
    fireEvent.click(screen.getByTestId('backup-generate-key-btn'))
    const secretInput = screen.getByTestId('backup-recovery-secret-input') as HTMLInputElement
    const confirmInput = screen.getByTestId(
      'backup-recovery-secret-confirm-input'
    ) as HTMLInputElement
    expect(secretInput.value).toMatch(
      /^PVK-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/
    )
    expect(confirmInput.value).toBe(secretInput.value)

    // First save warns when inside a scanned folder
    fireEvent.click(screen.getByTestId('backup-save-key-file-btn'))
    expect(
      await screen.findByText(/outside your scanned photo and document folders/i)
    ).toBeInTheDocument()

    // Second save succeeds with same_computer advisory
    fireEvent.click(screen.getByTestId('backup-save-key-file-btn'))
    expect(await screen.findByTestId('backup-key-saved-path')).toHaveTextContent(
      'E:\\Keys\\pv-recovery-key.txt'
    )
    expect(onSavedFile).toHaveBeenCalledWith('E:\\Keys\\pv-recovery-key.txt')
    expect(screen.getByText(/keep a copy somewhere separate/i)).toBeInTheDocument()

    // Typing ambiguous chars on a PVK- key shows friendly typo hint
    fireEvent.change(secretInput, { target: { value: 'PVK-ABCD-10IO-EFGH-JKLM-NPQR' } })
    expect(screen.getByText(/never use the letters I or O/i)).toBeInTheDocument()

    // Confirm checkbox toggles cleanly
    const ackCheckbox = screen.getByTestId('backup-recovery-key-saved-checkbox') as HTMLInputElement
    expect(ackCheckbox.checked).toBe(false)
    fireEvent.click(ackCheckbox)
    expect(ackCheckbox.checked).toBe(true)
  })
})

describe('GuidedRestoreWizard 8-step recovery flow', () => {
  it('guides from destination through wrong-key rejection to valid restore completion', async () => {
    const checkBackupRecoveryKey = vi
      .fn()
      .mockResolvedValueOnce({ valid: false, message: 'Incorrect recovery key.' })
      .mockResolvedValueOnce({
        valid: true,
        vaultFileCount: 12,
        totalBytes: 4096,
        catalogOnly: false
      })
    const restoreRecoveryPoint = vi.fn().mockResolvedValue({
      snapshotId: '2026-12-19T12-00-00Z_abcd1234',
      restoredProfilePath: 'D:\\Trial\\RestoredProfile',
      restoredVaultPath: 'D:\\Trial\\RestoredVault',
      verifiedFileCount: 12,
      recoveredPhotoCount: 8,
      recoveredVideoCount: 1,
      recoveredDocumentCount: 3
    })

    setWindowApi({
      listUsbDrives: vi.fn().mockResolvedValue({ drives: [] }),
      listRecoveryPoints: vi.fn().mockResolvedValue({
        backupRepoDir: 'D:\\Trial\\Backups\\PV',
        repositoryId: 'repo-1',
        recoveryPoints: [
          {
            snapshotId: '2026-12-19T12-00-00Z_abcd1234',
            isComplete: true,
            reasons: [],
            repositoryId: 'repo-1',
            createdAtMs: 1700000000000,
            completedAtMs: 1700000005000,
            vaultCopyCount: null,
            vaultName: null,
            totalLogicalBytes: 4096,
            integrityStatus: 'sealed_unverified'
          }
        ]
      }),
      checkBackupRecoveryKey,
      getDefaultRestoreDirectories: vi.fn().mockResolvedValue({
        targetProfileDir: 'D:\\Trial\\RestoredProfile',
        targetVaultDir: 'D:\\Trial\\RestoredVault'
      }),
      restoreRecoveryPoint,
      openRecoveredLibrary: vi.fn().mockResolvedValue({ launched: true }),
      showItemInFolder: vi.fn().mockResolvedValue({ ok: true })
    })

    const onClose = vi.fn()
    render(
      <GuidedRestoreWizard
        destinations={[
          {
            id: 'dest-local',
            name: 'External Backup',
            kind: 'local_fs',
            targetPath: 'D:\\Trial\\Backups\\PV',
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
        ]}
        destinationStatuses={[]}
        googleDriveAuth={null}
        testModeEnabled={false}
        onConnectGoogleDrive={vi.fn().mockResolvedValue(undefined)}
        onClose={onClose}
      />
    )

    // Step 1: pick saved destination (advances directly to connect)
    expect(screen.getByTestId('restore-step-find')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('restore-pick-dest-dest-local'))

    // Step 2: Connect / find backups
    expect(await screen.findByTestId('restore-step-connect')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('restore-find-points-btn'))

    // Step 3: Pick recovery point
    expect(await screen.findByTestId('restore-step-pick-point')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('restore-continue-to-key-btn'))

    // Step 4: Wrong recovery key rejected clearly (stays on key step)
    expect(screen.getByTestId('restore-step-key')).toBeInTheDocument()
    const keyInput = screen.getByTestId('guided-restore-key-input')
    fireEvent.change(keyInput, { target: { value: 'wrong-key' } })
    fireEvent.click(screen.getByTestId('guided-restore-check-key-btn'))
    expect(await screen.findByText(/Key could not unlock this backup/i)).toBeInTheDocument()
    expect(screen.getByTestId('guided-restore-error')).toHaveTextContent(/Incorrect recovery key/i)
    expect(screen.getByTestId('restore-step-key')).toBeInTheDocument()

    // Valid key unlocks and advances directly to location step
    fireEvent.change(keyInput, { target: { value: 'correct-key-123' } })
    fireEvent.click(screen.getByTestId('guided-restore-check-key-btn'))

    // Step 5: Safe restore location pre-populated
    expect(await screen.findByTestId('restore-step-location')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('guided-restore-to-review-btn'))

    // Step 6: Review & start
    expect(screen.getByTestId('restore-step-review')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('guided-restore-start-btn'))

    // Step 8: Done screen with clear folder paths and actions
    expect(await screen.findByTestId('restore-step-done')).toBeInTheDocument()
    expect(screen.getByText(/Your backup has been restored and verified/i)).toBeInTheDocument()
    expect(screen.getByText(/8 photos, 1 video and 3 documents/i)).toBeInTheDocument()
    expect(screen.getByText(/12 verified files/i)).toBeInTheDocument()
    expect(restoreRecoveryPoint).toHaveBeenCalledTimes(1)
    expect(screen.getByText('D:\\Trial\\RestoredProfile')).toBeInTheDocument()
    expect(screen.getByText('D:\\Trial\\RestoredVault')).toBeInTheDocument()
    expect(screen.getByTestId('guided-restore-show-folder-btn')).toBeInTheDocument()
    expect(screen.getByTestId('guided-restore-open-library-btn')).toBeInTheDocument()
  })
})

describe('BackupRestorePanel — verification progress & initialMode=restore', () => {
  it('opens GuidedRestoreWizard directly when initialMode="restore" and hides vault disclosure', async () => {
    setWindowApi({
      listBackupDestinations: vi.fn().mockResolvedValue([]),
      listBackupJobs: vi.fn().mockResolvedValue({ items: [], total: 0, limit: 20, offset: 0 }),
      getActiveBackupJob: vi.fn().mockResolvedValue(null),
      getBackupSummary: vi.fn().mockResolvedValue(null),
      getGoogleDriveAuthStatus: vi.fn().mockResolvedValue({
        status: 'disconnected',
        isConfigured: true,
        isFeatureEnabled: true,
        isSimulated: true,
        accountEmail: null,
        lastError: null
      }),
      getAppInfo: vi.fn().mockResolvedValue({
        version: '0.1.2',
        platform: 'win32',
        testMode: { enabled: true, rootDir: 'D:\\Trial' }
      }),
      getBackupDestinationStatuses: vi.fn().mockResolvedValue([]),
      listUsbDrives: vi.fn().mockResolvedValue({ drives: [] }),
      onBackupProgress: vi.fn().mockReturnValue(() => {}),
      onBackupVerifyProgress: vi.fn().mockReturnValue(() => {}),
      getTestModeStatus: vi.fn().mockResolvedValue({ enabled: true, rootDir: 'D:\\Trial' })
    })

    render(<BackupRestorePanel initialMode="restore" />)
    expect(await screen.findByTestId('restore-step-find')).toBeInTheDocument()
    expect(screen.queryByTestId('backup-vault-export-section')).not.toBeInTheDocument()
    expect(await screen.findByTestId('backup-test-mode-badge')).toBeInTheDocument()
  })

  it('shows live verification banner and hides green verified status while verification is running', async () => {
    let verifyListener: ((evt: BackupVerifyProgressEvent) => void) | null = null
    const completedDest = {
      id: 'dest-1',
      name: 'Local Backup',
      kind: 'local_fs' as const,
      targetPath: 'D:\\Trial\\Backups\\Local',
      maxBytesPerSecond: null,
      dailyBudgetBytes: null,
      encryptionMode: 'none' as const,
      repositoryId: 'repo-1',
      isEnabled: true,
      lastVerifiedSnapshotId: '2026-12-19T00-00-00Z_abc12345',
      lastVerifiedAtMs: 5000,
      createdAtMs: 1000,
      updatedAtMs: 5000
    }
    const completedJob = {
      id: 'job-1',
      destinationId: 'dest-1',
      snapshotId: '2026-12-19T00-00-00Z_abc12345',
      repositoryId: 'repo-1',
      status: 'completed' as const,
      pauseReason: null,
      stagingDir: 'D:\\Trial\\staging\\job-1',
      verificationScope: 'full' as const,
      totalObjectCount: 5,
      completedObjectCount: 5,
      writtenChunkCount: 5,
      reusedChunkCount: 0,
      totalLogicalBytes: 1024,
      totalStoredBytes: 1024,
      transferredBytes: 1024,
      manifestSha256: 'a'.repeat(64),
      abandonedFromJobId: null,
      errorCode: null,
      errorMessage: null,
      createdAtMs: 1000,
      startedAtMs: 1000,
      updatedAtMs: 5000,
      completedAtMs: 5000
    }

    setWindowApi({
      listBackupDestinations: vi.fn().mockResolvedValue([completedDest]),
      listBackupJobs: vi
        .fn()
        .mockResolvedValue({ items: [completedJob], total: 1, limit: 20, offset: 0 }),
      getActiveBackupJob: vi.fn().mockResolvedValue(null),
      getBackupSummary: vi.fn().mockResolvedValue({
        hasActiveVault: true,
        activeVaultName: 'Personal Vault',
        vaultFileCount: 5,
        catalogedFileCount: 5,
        excludedScannedOnlyCount: 0,
        isCatalogOnly: false,
        estimatedBackupBytes: 1024,
        photoCount: 4,
        videoCount: 0,
        documentCount: 1,
        unimportedPhotoCount: 0,
        unimportedVideoCount: 0,
        unimportedDocumentCount: 0,
        excludedRecoveryKeyFileCount: 0
      }),
      listRecoveryPoints: vi.fn().mockResolvedValue({
        backupRepoDir: 'D:\\Trial\\Backups\\Local',
        repositoryId: 'repo-1',
        recoveryPoints: [
          {
            snapshotId: '2026-12-19T00-00-00Z_abc12345',
            isComplete: true,
            reasons: [],
            repositoryId: 'repo-1',
            createdAtMs: 1000,
            completedAtMs: 5000,
            vaultCopyCount: 5,
            vaultName: 'Personal Vault',
            totalLogicalBytes: 1024,
            integrityStatus: 'verified'
          }
        ]
      }),
      getGoogleDriveAuthStatus: vi.fn().mockResolvedValue({
        status: 'disconnected',
        isConfigured: true,
        isFeatureEnabled: true,
        isSimulated: false,
        accountEmail: null,
        lastError: null
      }),
      getBackupDestinationStatuses: vi.fn().mockResolvedValue([
        {
          destinationId: 'dest-1',
          locationType: 'local_folder',
          displayLabel: 'Local Backup',
          folderName: 'Local',
          isConnected: true,
          deviceMismatchReason: null,
          freshnessStatus: 'up_to_date',
          lastVerifiedAtMs: 5000
        }
      ]),
      listUsbDrives: vi.fn().mockResolvedValue({ drives: [] }),
      onBackupProgress: vi.fn().mockReturnValue(() => {}),
      onBackupVerifyProgress: vi.fn((cb: (evt: BackupVerifyProgressEvent) => void) => {
        verifyListener = cb
        return () => {}
      }),
      getTestModeStatus: vi.fn().mockResolvedValue({ enabled: false, rootDir: null })
    })

    render(<BackupRestorePanel />)
    await screen.findByText('Backup completed successfully')
    expect(verifyListener).not.toBeNull()

    // While verifying, show banner and do NOT claim verified completion
    act(() => {
      verifyListener?.({
        snapshotId: '2026-12-19T00-00-00Z_abc12345',
        phase: 'checking_files',
        unit: 'items',
        completedCount: 2,
        totalCount: 5,
        verifiedBytes: 400,
        totalBytes: 1024,
        statusText: 'Checking backup file 2 of 5…'
      })
    })
    expect(screen.getByTestId('backup-verify-progress-banner')).toHaveTextContent(
      'Checking backup file 2 of 5…'
    )
    expect(screen.queryByTestId('backup-complete-verified-status')).not.toBeInTheDocument()

    // After verification finishes, banner clears
    act(() => {
      verifyListener?.({
        snapshotId: '2026-12-19T00-00-00Z_abc12345',
        phase: 'completed',
        unit: 'items',
        completedCount: 5,
        totalCount: 5,
        verifiedBytes: 1024,
        totalBytes: 1024,
        statusText: 'Backup verification complete.'
      })
    })
    expect(screen.queryByTestId('backup-verify-progress-banner')).not.toBeInTheDocument()
  })
})
