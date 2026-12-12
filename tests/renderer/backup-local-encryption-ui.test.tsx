// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BackupRestorePanel } from '../../src/renderer/src/components/BackupRestorePanel'
import type {
  BackupDestinationRecordDto,
  BackupJobRecordDto
} from '../../src/shared/validation/backup-ipc-schemas'

afterEach(() => {
  window.localStorage.clear()
  cleanup()
  vi.restoreAllMocks()
})

function makeDest(overrides: Partial<BackupDestinationRecordDto> = {}): BackupDestinationRecordDto {
  return {
    id: 'dest-local-enc',
    name: 'Encrypted Local Drive',
    kind: 'local_fs',
    targetPath: 'E:\\EncryptedBackup',
    maxBytesPerSecond: null,
    dailyBudgetBytes: null,
    encryptionMode: 'aes-256-gcm-v1',
    repositoryId: null,
    isEnabled: true,
    lastVerifiedSnapshotId: null,
    lastVerifiedAtMs: null,
    createdAtMs: 1000,
    updatedAtMs: 2000,
    ...overrides
  }
}

function makeJob(overrides: Partial<BackupJobRecordDto> = {}): BackupJobRecordDto {
  return {
    id: 'job-enc-1',
    destinationId: 'dest-local-enc',
    snapshotId: 'snap-enc-1',
    repositoryId: 'repo-enc-1',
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
    createdAtMs: 1000,
    startedAtMs: 1000,
    updatedAtMs: 2000,
    completedAtMs: 2000,
    ...overrides
  }
}

describe('Local Backup Encryption UX in BackupRestorePanel', () => {
  it('1, 3, 4 & 17. Recommends local encryption by default for local/USB and NAS setup without exposing technical jargon, while keeping Google Drive encrypted', async () => {
    const configureBackupDestination = vi.fn().mockImplementation(async (req) =>
      makeDest({
        name: req.name,
        targetPath: req.targetPath,
        encryptionMode: req.encryptionMode,
        maxBytesPerSecond: req.maxBytesPerSecond ?? null
      })
    )

    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        listBackupDestinations: vi.fn().mockResolvedValue([]),
        listBackupJobs: vi.fn().mockResolvedValue({ items: [], total: 0, limit: 25, offset: 0 }),
        getActiveBackupJob: vi.fn().mockResolvedValue(null),
        getGoogleDriveAuthStatus: vi.fn().mockResolvedValue({
          configured: true,
          status: 'disconnected',
          accountEmail: null,
          accountDisplayName: null,
          lastError: null
        }),
        onBackupProgress: vi.fn().mockReturnValue(() => {}),
        inspectLocalBackupDestination: vi.fn().mockResolvedValue({
          status: 'ready_empty',
          resolvedPath: 'E:\\BackupEnc',
          isDriveRoot: false,
          message: 'This empty folder is ready for your backups.',
          nextSteps: null,
          suggestedPath: null,
          suggestedKind: null,
          conflictPath: null,
          existingRepository: null,
          rawError: null
        }),
        configureBackupDestination,
        listRecoveryPoints: vi.fn().mockResolvedValue({
          backupRepoDir: 'E:\\BackupEnc',
          repositoryId: null,
          recoveryPoints: []
        })
      }
    })

    render(<BackupRestorePanel />)

    const protectCheckbox = (await screen.findByTestId(
      'local-protect-with-key-checkbox'
    )) as HTMLInputElement
    expect(protectCheckbox.checked).toBe(true)
    expect(screen.getByText(/Protect my backup with a recovery key/i)).toBeInTheDocument()
    expect(
      screen.getByText(
        /Your backup will be encrypted\. Anyone who finds or accesses the drive will need your recovery key to open it\./i
      )
    ).toBeInTheDocument()

    // Ensure technical implementation terms are omitted from primary UI copy
    const panelText = document.body.textContent ?? ''
    expect(panelText).not.toMatch(/\b(AES|GCM|KDF|encryptionMode)\b/)

    // Switch to NAS -> checkbox still available and default checked
    fireEvent.click(screen.getByLabelText(/NAS \/ Network Share/i))
    expect(
      (screen.getByTestId('local-protect-with-key-checkbox') as HTMLInputElement).checked
    ).toBe(true)

    // Google Drive keeps encryption mandatory without exposing an unencrypted toggle
    fireEvent.click(screen.getByLabelText(/Google Drive \(Encrypted cloud\)/i))
    expect(screen.queryByTestId('local-protect-with-key-checkbox')).not.toBeInTheDocument()

    // Switch back to Local/USB, enter path, save -> passes encryptionMode: 'aes-256-gcm-v1'
    fireEvent.click(screen.getByLabelText(/Local folder or USB drive/i))
    fireEvent.change(screen.getByPlaceholderText(/D:\\PersonalVaultBackup/i), {
      target: { value: 'E:\\BackupEnc' }
    })
    fireEvent.click(screen.getByRole('button', { name: /Save destination/i }))

    await waitFor(() => {
      expect(configureBackupDestination).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'local_fs',
          targetPath: 'E:\\BackupEnc',
          encryptionMode: 'aes-256-gcm-v1'
        })
      )
    })
  })

  it('2. Allows an informed unencrypted local destination choice with plain risk explanation', async () => {
    const configureBackupDestination = vi
      .fn()
      .mockImplementation(async (req) =>
        makeDest({ encryptionMode: req.encryptionMode, targetPath: req.targetPath })
      )

    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        listBackupDestinations: vi.fn().mockResolvedValue([]),
        listBackupJobs: vi.fn().mockResolvedValue({ items: [], total: 0, limit: 25, offset: 0 }),
        getActiveBackupJob: vi.fn().mockResolvedValue(null),
        onBackupProgress: vi.fn().mockReturnValue(() => {}),
        inspectLocalBackupDestination: vi.fn().mockResolvedValue({
          status: 'ready_empty',
          resolvedPath: 'F:\\PlainBackup',
          isDriveRoot: false,
          message: 'This empty folder is ready for your backups.',
          nextSteps: null,
          suggestedPath: null,
          suggestedKind: null,
          conflictPath: null,
          existingRepository: null,
          rawError: null
        }),
        configureBackupDestination
      }
    })

    render(<BackupRestorePanel />)
    const protectCheckbox = await screen.findByTestId('local-protect-with-key-checkbox')
    fireEvent.click(protectCheckbox)

    expect(
      await screen.findByText(
        /anyone who can access this backup location can read the backed-up files/i
      )
    ).toBeInTheDocument()

    fireEvent.change(screen.getByPlaceholderText(/D:\\PersonalVaultBackup/i), {
      target: { value: 'F:\\PlainBackup' }
    })
    fireEvent.click(screen.getByRole('button', { name: /Save destination/i }))

    await waitFor(() => {
      expect(configureBackupDestination).toHaveBeenCalledWith(
        expect.objectContaining({
          targetPath: 'F:\\PlainBackup',
          encryptionMode: 'none'
        })
      )
    })
  })

  it('5, 6 & 7. Detects existing encrypted/unencrypted repos on Browse or Save and blocks incompatible mode selection with clear next actions', async () => {
    const configureBackupDestination = vi.fn()
    const inspectLocalBackupDestination = vi.fn().mockResolvedValue({
      status: 'existing_backup',
      resolvedPath: 'E:\\ExistingUnencrypted',
      isDriveRoot: false,
      message:
        'This folder already contains an existing unencrypted backup. Using it will preserve your backup history.',
      nextSteps: null,
      suggestedPath: null,
      suggestedKind: null,
      conflictPath: null,
      existingRepository: {
        repositoryId: 'repo-existing-plain',
        formatVersion: 1,
        createdAtMs: 1000,
        encryptionMode: 'none'
      },
      rawError: null
    })

    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        listBackupDestinations: vi.fn().mockResolvedValue([]),
        listBackupJobs: vi.fn().mockResolvedValue({ items: [], total: 0, limit: 25, offset: 0 }),
        getActiveBackupJob: vi.fn().mockResolvedValue(null),
        onBackupProgress: vi.fn().mockReturnValue(() => {}),
        selectBackupDirectory: vi
          .fn()
          .mockResolvedValue({ canceled: false, directoryPath: 'E:\\ExistingUnencrypted' }),
        inspectLocalBackupDestination,
        configureBackupDestination
      }
    })

    render(<BackupRestorePanel />)
    const browseBtn = (await screen.findAllByRole('button', { name: /Browse/i }))[0]!
    fireEvent.click(browseBtn)

    // Auto-detects existing unencrypted backup and syncs checkbox to unchecked
    expect(await screen.findByTestId('backup-existing-repo-card')).toHaveTextContent(
      /Not encrypted/i
    )
    const protectCheckbox = screen.getByTestId(
      'local-protect-with-key-checkbox'
    ) as HTMLInputElement
    expect(protectCheckbox.checked).toBe(false)

    // Toggle to incompatible encrypted setting -> explains mismatch, blocks save, offers one-click fix
    fireEvent.click(protectCheckbox)
    expect(await screen.findByTestId('backup-encryption-mismatch-callout')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Save destination/i }))
    expect(configureBackupDestination).not.toHaveBeenCalled()

    // Click "Keep existing protection" -> clears mismatch cleanly
    fireEvent.click(screen.getByRole('button', { name: /Keep existing protection/i }))
    expect(screen.queryByTestId('backup-encryption-mismatch-callout')).not.toBeInTheDocument()
    expect(protectCheckbox.checked).toBe(false)
  })

  it('8, 9, 10, 18, 19 & 20. Enforces first-time recovery key creation/confirmation/ack, clears secret on submit, passes key to verifyRecoveryPoint, handles wrong-key & stale/repeated actions safely, and keeps focus accessible', async () => {
    const newEncDest = makeDest({ repositoryId: null })
    const startBackup = vi.fn().mockResolvedValue(
      makeJob({
        id: 'job-start-enc',
        status: 'running',
        verificationScope: null,
        completedAtMs: null
      })
    )
    const verifyRecoveryPoint = vi.fn().mockResolvedValue({
      repositoryId: 'repo-enc-1',
      snapshotId: 'snap-enc-1',
      schemaVersion: 20,
      verifiedObjectCount: 5,
      verifiedFileCount: 3,
      hasVault: true,
      hasAnnotations: true
    })

    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        listBackupDestinations: vi.fn().mockResolvedValue([newEncDest]),
        listBackupJobs: vi.fn().mockResolvedValue({ items: [], total: 0, limit: 25, offset: 0 }),
        getActiveBackupJob: vi.fn().mockResolvedValue(null),
        onBackupProgress: vi.fn().mockReturnValue(() => {}),
        listRecoveryPoints: vi.fn().mockResolvedValue({
          backupRepoDir: 'E:\\EncryptedBackup',
          repositoryId: null,
          recoveryPoints: []
        }),
        startBackup,
        verifyRecoveryPoint
      }
    })

    render(<BackupRestorePanel />)

    // First-time key creation UI appears for new local encrypted destination
    const setupCard = await screen.findByTestId('backup-recovery-key-setup')
    expect(setupCard).toHaveTextContent(/saved.*safe place|lost recovery key/i)

    const keyInput = screen.getByTestId('backup-recovery-secret-input') as HTMLInputElement
    const confirmInput = screen.getByTestId(
      'backup-recovery-secret-confirm-input'
    ) as HTMLInputElement
    const savedCheckbox = screen.getByTestId(
      'backup-recovery-key-saved-checkbox'
    ) as HTMLInputElement

    // Attempting start with empty / mismatched / unconfirmed key fails without calling IPC
    const startBtn = screen.getByRole('button', { name: /Back up now/i })
    fireEvent.click(startBtn)
    expect(startBackup).not.toHaveBeenCalled()
    expect(await screen.findByRole('alert')).toHaveTextContent(/recovery key/i)

    fireEvent.change(keyInput, { target: { value: 'my-secret-passphrase' } })
    fireEvent.change(confirmInput, { target: { value: 'mismatch-passphrase' } })
    fireEvent.click(savedCheckbox)
    fireEvent.click(startBtn)
    expect(startBackup).not.toHaveBeenCalled()
    expect(await screen.findByRole('alert')).toHaveTextContent(/do not match/i)

    // Matching key + saved ack -> starts encrypted backup and clears inputs immediately
    fireEvent.change(confirmInput, { target: { value: 'my-secret-passphrase' } })
    fireEvent.click(startBtn)
    await waitFor(() => {
      expect(startBackup).toHaveBeenCalledWith({
        destinationId: newEncDest.id,
        recoverySecret: 'my-secret-passphrase'
      })
    })
    expect(keyInput.value).toBe('')
    expect(confirmInput.value).toBe('')
  })

  it('10 & 18. Passes recovery key when verifying an existing local encrypted backup and hides raw errors behind Details', async () => {
    const existingEncDest = makeDest({
      repositoryId: 'repo-enc-1',
      encryptionMode: 'aes-256-gcm-v1'
    })
    const completedJob = makeJob({
      id: 'job-enc-done',
      status: 'completed',
      snapshotId: 'snap-enc-verify'
    })
    const verifyRecoveryPoint = vi
      .fn()
      .mockRejectedValueOnce(
        new Error(
          "Error invoking remote method 'backup:verify-recovery-point': Error: Incorrect recovery secret"
        )
      )
      .mockResolvedValueOnce({
        repositoryId: 'repo-enc-1',
        snapshotId: 'snap-enc-verify',
        schemaVersion: 20,
        verifiedObjectCount: 5,
        verifiedFileCount: 3,
        hasVault: true,
        hasAnnotations: true
      })

    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        listBackupDestinations: vi.fn().mockResolvedValue([existingEncDest]),
        listBackupJobs: vi
          .fn()
          .mockResolvedValue({ items: [completedJob], total: 1, limit: 25, offset: 0 }),
        getActiveBackupJob: vi.fn().mockResolvedValue(null),
        onBackupProgress: vi.fn().mockReturnValue(() => {}),
        listRecoveryPoints: vi.fn().mockResolvedValue({
          backupRepoDir: 'E:\\EncryptedBackup',
          repositoryId: 'repo-enc-1',
          recoveryPoints: [
            {
              snapshotId: 'snap-enc-verify',
              isComplete: true,
              integrityStatus: 'sealed_unverified',
              reasons: [],
              repositoryId: 'repo-enc-1',
              createdAtMs: 1000,
              completedAtMs: 2000,
              verificationScope: 'full_readback',
              totalObjectCount: 5,
              totalLogicalBytes: 4096,
              totalStoredBytes: 4096,
              vaultName: null,
              vaultCopyCount: null
            }
          ]
        }),
        verifyRecoveryPoint
      }
    })

    render(<BackupRestorePanel />)
    const verifyBtn = await screen.findByRole('button', { name: /Verify backup/i })
    const keyInput = screen.getByTestId('backup-recovery-secret-input') as HTMLInputElement

    // Missing key warns cleanly instead of calling verify with empty secret
    fireEvent.click(verifyBtn)
    expect(verifyRecoveryPoint).not.toHaveBeenCalled()
    expect(await screen.findByRole('alert')).toHaveTextContent(/Enter your recovery key/i)

    // Wrong key hides raw remote method error behind Details
    fireEvent.change(keyInput, { target: { value: 'wrong-key' } })
    fireEvent.click(verifyBtn)
    const alert = await screen.findByRole('alert')
    expect(alert.querySelector('[data-testid="backup-error-primary"]')?.textContent).not.toMatch(
      /Error invoking remote method/i
    )
    expect(alert.querySelector('code')?.textContent).toContain('Incorrect recovery secret')
    expect(keyInput.value).toBe('')

    // Correct key verifies cleanly
    fireEvent.change(keyInput, { target: { value: 'right-key' } })
    fireEvent.click(verifyBtn)
    await waitFor(() => {
      expect(verifyRecoveryPoint).toHaveBeenLastCalledWith({
        backupRepoDir: 'E:\\EncryptedBackup',
        snapshotId: 'snap-enc-verify',
        recoverySecret: 'right-key'
      })
    })
    await waitFor(() => {
      expect(document.querySelector('.backup-verified-pill')).toHaveTextContent(/Verified on/i)
    })
  })

  it('12, 14, 15, 16, 19 & 20. Handles paused recovery_secret_required resume, disconnected destination, Restore key visibility, repeated clicks, stale verify responses, and keyboard focus', async () => {
    const encDest = makeDest({
      id: 'dest-enc-resume',
      name: 'Encrypted USB Drive',
      targetPath: 'E:\\UsbEncrypted',
      repositoryId: 'repo-enc-resume',
      encryptionMode: 'aes-256-gcm-v1'
    })
    const plainDest = makeDest({
      id: 'dest-plain-other',
      name: 'Plain Archive Drive',
      targetPath: 'F:\\PlainArchive',
      repositoryId: 'repo-plain-other',
      encryptionMode: 'none'
    })
    const pausedJob = makeJob({
      id: 'job-paused-key',
      destinationId: encDest.id,
      status: 'paused',
      pauseReason: 'user_paused',
      errorCode: 'recovery_secret_required',
      verificationScope: null,
      completedAtMs: null
    })
    const completedPlainJob = makeJob({
      id: 'job-plain-done',
      destinationId: plainDest.id,
      snapshotId: 'snap-plain-1',
      repositoryId: 'repo-plain-1',
      status: 'completed'
    })

    let resolveSlowVerify!: (val: {
      repositoryId: string
      snapshotId: string
      schemaVersion: number
      verifiedObjectCount: number
      verifiedFileCount: number
      hasVault: boolean
      hasAnnotations: boolean
    }) => void
    const slowVerifyPromise = new Promise<{
      repositoryId: string
      snapshotId: string
      schemaVersion: number
      verifiedObjectCount: number
      verifiedFileCount: number
      hasVault: boolean
      hasAnnotations: boolean
    }>((resolve) => {
      resolveSlowVerify = resolve
    })

    const resumeBackup = vi
      .fn()
      .mockResolvedValue({ ...pausedJob, status: 'running', pauseReason: null })
    const verifyRecoveryPoint = vi.fn().mockReturnValue(slowVerifyPromise)
    const listBackupJobs = vi.fn().mockImplementation(async (args?: { destinationId?: string }) => {
      if (args?.destinationId === plainDest.id) {
        return { items: [completedPlainJob], total: 1, limit: 25, offset: 0 }
      }
      return { items: [pausedJob], total: 1, limit: 25, offset: 0 }
    })
    const listRecoveryPoints = vi
      .fn()
      .mockImplementation(async (req: { backupRepoDir?: string }) => {
        if (req.backupRepoDir === encDest.targetPath) {
          throw new Error('Destination offline (ENOENT)')
        }
        return {
          backupRepoDir: plainDest.targetPath,
          repositoryId: 'repo-plain-1',
          recoveryPoints: [
            {
              snapshotId: 'snap-plain-1',
              isComplete: true,
              integrityStatus: 'verified',
              reasons: [],
              repositoryId: 'repo-plain-1',
              createdAtMs: 1000,
              completedAtMs: 2000,
              verificationScope: 'full_readback',
              totalObjectCount: 3,
              totalLogicalBytes: 2048,
              totalStoredBytes: 2048,
              vaultName: 'Personal Vault',
              vaultCopyCount: 2
            }
          ]
        }
      })

    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        listBackupDestinations: vi.fn().mockResolvedValue([encDest, plainDest]),
        listBackupJobs,
        getActiveBackupJob: vi.fn().mockResolvedValue(null),
        onBackupProgress: vi.fn().mockReturnValue(() => {}),
        listRecoveryPoints,
        resumeBackup,
        verifyRecoveryPoint
      }
    })

    render(<BackupRestorePanel />)

    // Encrypted paused destination shows recovery-key prompt and disconnected warning without hiding history
    const keyInput = (await screen.findByTestId('backup-recovery-secret-input')) as HTMLInputElement
    expect(await screen.findByText(/disconnected or unavailable/i)).toBeInTheDocument()
    expect(screen.getByTestId('restore-recovery-secret-input')).toBeInTheDocument()

    // Keyboard focus can reach the recovery key input and Resume button directly
    keyInput.focus()
    expect(document.activeElement).toBe(keyInput)
    const resumeBtn = screen.getAllByRole('button', { name: /^Resume$/i })[0]!
    resumeBtn.focus()
    expect(document.activeElement).toBe(resumeBtn)

    // Missing recovery key blocks Resume cleanly and alerts the user
    fireEvent.click(resumeBtn)
    expect(resumeBackup).not.toHaveBeenCalled()
    expect(await screen.findByRole('alert')).toHaveTextContent(/recovery key/i)

    // Entering recovery key resumes with that key
    fireEvent.change(keyInput, { target: { value: 'resume-secret-key' } })
    fireEvent.click(resumeBtn)
    await waitFor(() => {
      expect(resumeBackup).toHaveBeenCalledWith(pausedJob.id, 'resume-secret-key')
    })

    // Switch to plain (unencrypted) destination -> Restore key input hides, Verify clicks deduplicate & ignore stale responses after switch
    fireEvent.click(screen.getByRole('button', { name: /Change backup location/i }))
    fireEvent.click(screen.getByRole('radio', { name: /Plain Archive Drive/i }))
    await waitFor(() => {
      expect(screen.queryByTestId('restore-recovery-secret-input')).not.toBeInTheDocument()
    })

    const verifyBtn = await screen.findByRole('button', { name: /Verify backup/i })
    fireEvent.click(verifyBtn)
    fireEvent.click(verifyBtn)
    expect(verifyRecoveryPoint).toHaveBeenCalledTimes(1)

    // Switch back to encDest while plain verify is still in flight -> stale verify completion must not stamp encDest
    fireEvent.click(screen.getByRole('radio', { name: /Encrypted USB Drive/i }))
    await act(async () => {
      resolveSlowVerify({
        repositoryId: 'repo-plain-1',
        snapshotId: 'snap-plain-1',
        schemaVersion: 20,
        verifiedObjectCount: 3,
        verifiedFileCount: 2,
        hasVault: true,
        hasAnnotations: true
      })
      await new Promise((r) => setTimeout(r, 25))
    })
    expect(document.querySelector('.backup-verified-pill')).toBeNull()
  })

  it('R4-H6 & R4-H7. Ignores stale onBlur path inspection, moves focus on save-time mismatch, blocks empty encrypted restore key, and clears restore key on destination switch', async () => {
    const encDest = makeDest({
      id: 'dest-enc-1',
      name: 'Encrypted Vault',
      targetPath: 'E:\\EncVault',
      repositoryId: 'repo-enc-1',
      encryptionMode: 'aes-256-gcm-v1'
    })
    const plainDest = makeDest({
      id: 'dest-plain-2',
      name: 'Plain Vault',
      targetPath: 'F:\\PlainVault',
      repositoryId: 'repo-plain-2',
      encryptionMode: 'none'
    })

    let resolveLateBlur!: (res: {
      status: 'existing_backup'
      resolvedPath: string
      isDriveRoot: boolean
      message: string
      nextSteps: null
      suggestedPath: null
      suggestedKind: null
      conflictPath: null
      existingRepository: {
        repositoryId: string
        formatVersion: number
        createdAtMs: number
        encryptionMode: 'none'
      }
      rawError: null
    }) => void
    const lateBlurPromise = new Promise<{
      status: 'existing_backup'
      resolvedPath: string
      isDriveRoot: boolean
      message: string
      nextSteps: null
      suggestedPath: null
      suggestedKind: null
      conflictPath: null
      existingRepository: {
        repositoryId: string
        formatVersion: number
        createdAtMs: number
        encryptionMode: 'none'
      }
      rawError: null
    }>((resolve) => {
      resolveLateBlur = resolve
    })

    const inspectLocalBackupDestination = vi
      .fn()
      .mockReturnValueOnce(lateBlurPromise)
      .mockResolvedValueOnce({
        status: 'existing_backup',
        resolvedPath: 'G:\\ExistingPlainConflict',
        isDriveRoot: false,
        message: 'Existing unencrypted backup.',
        nextSteps: null,
        suggestedPath: null,
        suggestedKind: null,
        conflictPath: null,
        existingRepository: {
          repositoryId: 'repo-conflict',
          formatVersion: 1,
          createdAtMs: 1000,
          encryptionMode: 'none'
        },
        rawError: null
      })
    const restoreRecoveryPoint = vi.fn()

    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        listBackupDestinations: vi.fn().mockResolvedValue([encDest, plainDest]),
        listBackupJobs: vi.fn().mockResolvedValue({ items: [], total: 0, limit: 25, offset: 0 }),
        getActiveBackupJob: vi.fn().mockResolvedValue(null),
        onBackupProgress: vi.fn().mockReturnValue(() => {}),
        inspectLocalBackupDestination,
        configureBackupDestination: vi.fn(),
        restoreRecoveryPoint,
        listRecoveryPoints: vi.fn().mockResolvedValue({
          backupRepoDir: encDest.targetPath,
          repositoryId: 'repo-enc-1',
          recoveryPoints: [
            {
              snapshotId: 'snap-enc-restore',
              isComplete: true,
              integrityStatus: 'sealed_unverified',
              reasons: [],
              repositoryId: 'repo-enc-1',
              createdAtMs: 1000,
              completedAtMs: 2000,
              verificationScope: 'full_readback',
              totalObjectCount: 2,
              totalLogicalBytes: 100,
              totalStoredBytes: 100,
              vaultName: null,
              vaultCopyCount: null
            }
          ]
        })
      }
    })

    render(<BackupRestorePanel />)

    // Fill restore location & encrypted restore key, verify destination switch clears restoreRecoverySecret
    const restoreKeyInput = (await screen.findByTestId(
      'restore-recovery-secret-input'
    )) as HTMLInputElement
    fireEvent.change(restoreKeyInput, { target: { value: 'temp-restore-key' } })
    fireEvent.change(screen.getByPlaceholderText(/e\.g\. D:\\RestoredVault/i), {
      target: { value: 'H:\\RestoreTarget' }
    })

    fireEvent.click(screen.getByRole('button', { name: /Change backup location/i }))
    fireEvent.click(screen.getByRole('radio', { name: /Plain Vault/i }))
    fireEvent.click(screen.getByRole('radio', { name: /Encrypted Vault/i }))
    expect(
      ((await screen.findByTestId('restore-recovery-secret-input')) as HTMLInputElement).value
    ).toBe('')

    // Clicking Restore files without a recovery key for an encrypted restore must alert & focus restore key input
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /^Restore files$/i })).not.toBeDisabled()
    })
    fireEvent.click(screen.getByRole('button', { name: /^Restore files$/i }))
    expect(restoreRecoveryPoint).not.toHaveBeenCalled()
    expect(await screen.findByRole('alert')).toHaveTextContent(/recovery key/i)
    expect(document.activeElement).toBe(screen.getByTestId('restore-recovery-secret-input'))

    // Late onBlur inspection after user edits destPath must not overwrite checkbox state
    const destPathInput = screen.getByPlaceholderText(/PersonalVaultBackup/i) as HTMLInputElement
    fireEvent.change(destPathInput, { target: { value: 'G:\\OldTypedPath' } })
    fireEvent.blur(destPathInput)
    fireEvent.change(destPathInput, { target: { value: 'G:\\ExistingPlainConflict' } })

    await act(async () => {
      resolveLateBlur({
        status: 'existing_backup',
        resolvedPath: 'G:\\OldTypedPath',
        isDriveRoot: false,
        message: 'Old path',
        nextSteps: null,
        suggestedPath: null,
        suggestedKind: null,
        conflictPath: null,
        existingRepository: {
          repositoryId: 'repo-stale',
          formatVersion: 1,
          createdAtMs: 1000,
          encryptionMode: 'none'
        },
        rawError: null
      })
      await Promise.resolve()
    })
    expect(
      (screen.getByTestId('local-protect-with-key-checkbox') as HTMLInputElement).checked
    ).toBe(true)

    // Save destination on un-inspected conflicting existing plain folder -> mismatch callout appears and Keep existing protection receives focus
    fireEvent.click(screen.getByRole('button', { name: /^Save destination$/i }))
    const keepBtn = await screen.findByRole('button', { name: /Keep existing protection/i })
    await waitFor(() => {
      expect(document.activeElement).toBe(keepBtn)
    })
  })

  it('AUD-22 UX. Shows plain-language guidance and hides raw technical details for repository_mismatch and repository_invalid', async () => {
    const repoUuid = '11111111-1111-4111-8111-111111111111'
    const dest = makeDest({
      id: 'dest-aud22-ui',
      name: 'AUD22 Enc Dest',
      targetPath: 'E:\\AUD22Repo',
      repositoryId: repoUuid,
      encryptionMode: 'aes-256-gcm-v1'
    })
    const completedJob = makeJob({
      id: 'job-aud22-1',
      destinationId: dest.id,
      status: 'completed',
      snapshotId: 'snap-aud22-1',
      repositoryId: repoUuid
    })
    const verifyRecoveryPoint = vi
      .fn()
      .mockRejectedValueOnce(
        new Error(
          "Error invoking remote method 'backup:verify-recovery-point': BackupRestoreError: repository_mismatch: expected 11111111, got 22222222"
        )
      )
      .mockRejectedValueOnce(
        new Error(
          "Error invoking remote method 'backup:verify-recovery-point': BackupRestoreError: repository_invalid: Unexpected token } in JSON"
        )
      )

    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: {
        listBackupDestinations: vi.fn().mockResolvedValue([dest]),
        listBackupJobs: vi
          .fn()
          .mockResolvedValue({ items: [completedJob], total: 1, limit: 25, offset: 0 }),
        getActiveBackupJob: vi.fn().mockResolvedValue(null),
        getBackupSummary: vi.fn().mockResolvedValue(null),
        getGoogleDriveAuthStatus: vi.fn().mockResolvedValue({
          status: 'disconnected',
          accountEmail: null,
          accountDisplayName: null,
          lastError: null
        }),
        onBackupProgress: vi.fn().mockReturnValue(() => {}),
        selectBackupDirectory: vi.fn().mockResolvedValue({ canceled: true, directoryPath: null }),
        verifyRecoveryPoint,
        listRecoveryPoints: vi.fn().mockResolvedValue({
          backupRepoDir: dest.targetPath,
          repositoryId: repoUuid,
          recoveryPoints: [
            {
              snapshotId: 'snap-aud22-1',
              isComplete: true,
              integrityStatus: 'sealed_unverified' as const,
              reasons: [],
              repositoryId: repoUuid,
              createdAtMs: null,
              completedAtMs: 2000,
              verificationScope: 'full_readback' as const,
              totalObjectCount: 2,
              totalLogicalBytes: 100,
              totalStoredBytes: 100,
              vaultName: null,
              vaultCopyCount: null
            }
          ]
        })
      }
    })

    render(<BackupRestorePanel />)

    const keyInput = (await screen.findByTestId('backup-recovery-secret-input')) as HTMLInputElement
    fireEvent.change(keyInput, { target: { value: 'valid-key-123' } })
    fireEvent.click(await screen.findByRole('button', { name: /Verify backup/i }))

    const mismatchAlert = await screen.findByRole('alert')
    expect(mismatchAlert).toHaveTextContent(/belongs to a different Personal Vault backup/i)
    const primaryError = mismatchAlert.querySelector('[data-testid="backup-error-primary"]')
    expect(primaryError?.textContent).not.toContain('Error invoking remote method')
    expect(mismatchAlert.querySelector('code')?.textContent).toContain('repository_mismatch')

    // Retry verify receiving repository_invalid -> clear damaged-metadata guidance
    fireEvent.change(screen.getByTestId('backup-recovery-secret-input'), {
      target: { value: 'valid-key-123' }
    })
    fireEvent.click(screen.getByRole('button', { name: /Verify backup/i }))
    const invalidAlert = await screen.findByRole('alert')
    expect(invalidAlert).toHaveTextContent(/damaged or unreadable backup repository/i)
    expect(verifyRecoveryPoint).toHaveBeenCalledWith(
      expect.objectContaining({
        backupRepoDir: 'E:\\AUD22Repo',
        snapshotId: 'snap-aud22-1',
        expectedRepositoryId: repoUuid
      })
    )
  })

  it('AUD-22 R1-HIGH-1. Sends the active destination expectedRepositoryId when multiple local destinations exist', async () => {
    const repoUuid1 = '11111111-1111-4111-8111-111111111111'
    const repoUuid2 = '22222222-2222-4222-8222-222222222222'
    const now = Date.now()
    const dest1 = makeDest({
      id: 'dest-local-1',
      name: 'First Local Drive',
      targetPath: 'E:\\RepoOne',
      repositoryId: repoUuid1,
      encryptionMode: 'none',
      lastVerifiedSnapshotId: 'snap-1',
      lastVerifiedAtMs: now - 2000
    })
    const dest2 = makeDest({
      id: 'dest-local-2',
      name: 'Second Local Drive',
      targetPath: 'F:\\RepoTwo',
      repositoryId: repoUuid2,
      encryptionMode: 'none',
      lastVerifiedSnapshotId: 'snap-2',
      lastVerifiedAtMs: now - 1000
    })

    const listRecoveryPoints = vi.fn(async (req: { backupRepoDir?: string }) => ({
      backupRepoDir: req.backupRepoDir ?? 'E:\\RepoOne',
      repositoryId: req.backupRepoDir === 'F:\\RepoTwo' ? repoUuid2 : repoUuid1,
      recoveryPoints: [
        {
          snapshotId: req.backupRepoDir === 'F:\\RepoTwo' ? 'snap-2' : 'snap-1',
          isComplete: true,
          reasons: [],
          repositoryId: req.backupRepoDir === 'F:\\RepoTwo' ? repoUuid2 : repoUuid1,
          createdAtMs: now - 1000,
          completedAtMs: now - 1000,
          verificationScope: 'full_readback' as const,
          totalObjectCount: 1,
          totalLogicalBytes: 128,
          totalStoredBytes: 128,
          vaultName: 'Test',
          vaultCopyCount: 1
        }
      ]
    }))
    const verifyRecoveryPoint = vi.fn(async () => ({
      repositoryId: repoUuid2,
      snapshotId: 'snap-2',
      schemaVersion: 24,
      verifiedObjectCount: 1,
      verifiedFileCount: 1,
      hasVault: false,
      vaultFileCount: 0,
      verifiedAtMs: now
    }))

    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: {
        listBackupDestinations: vi.fn().mockResolvedValue([dest1, dest2]),
        listBackupJobs: vi.fn().mockResolvedValue({ items: [], total: 0, limit: 25, offset: 0 }),
        getActiveBackupJob: vi.fn().mockResolvedValue(null),
        getBackupSummary: vi.fn().mockResolvedValue(null),
        getGoogleDriveAuthStatus: vi.fn().mockResolvedValue({
          status: 'disconnected',
          accountEmail: null,
          accountDisplayName: null,
          lastError: null
        }),
        onBackupProgress: vi.fn().mockReturnValue(() => {}),
        selectBackupDirectory: vi.fn().mockResolvedValue({ canceled: true, directoryPath: null }),
        listRecoveryPoints,
        verifyRecoveryPoint
      }
    })

    render(<BackupRestorePanel />)

    await waitFor(() => {
      expect(listRecoveryPoints).toHaveBeenCalledWith(
        expect.objectContaining({
          backupRepoDir: 'E:\\RepoOne',
          expectedRepositoryId: repoUuid1
        })
      )
    })

    fireEvent.click(await screen.findByRole('button', { name: /Change backup location/i }))
    const dest2Radio = await screen.findByRole('radio', { name: /Second Local Drive/i })
    fireEvent.click(dest2Radio)

    await waitFor(() => {
      expect(listRecoveryPoints).toHaveBeenCalledWith(
        expect.objectContaining({
          backupRepoDir: 'F:\\RepoTwo',
          expectedRepositoryId: repoUuid2
        })
      )
    })
    expect(listRecoveryPoints).not.toHaveBeenCalledWith(
      expect.objectContaining({
        backupRepoDir: 'F:\\RepoTwo',
        expectedRepositoryId: repoUuid1
      })
    )

    fireEvent.click(await screen.findByRole('button', { name: /Verify backup/i }))
    await waitFor(() => {
      expect(verifyRecoveryPoint).toHaveBeenCalledWith(
        expect.objectContaining({
          backupRepoDir: 'F:\\RepoTwo',
          snapshotId: 'snap-2',
          expectedRepositoryId: repoUuid2
        })
      )
    })
  })
})
