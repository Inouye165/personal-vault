import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GuidedRestoreWizard } from '../../src/renderer/src/components/backup/GuidedRestoreWizard'
import type {
  BackupDestinationRecordDto,
  BackupRecoveryPointSummary
} from '../../src/shared/validation/backup-ipc-schemas'

const localDest: BackupDestinationRecordDto = {
  id: 'dest-local-1',
  name: 'Disposable Local Backup',
  kind: 'local_fs',
  targetPath: 'D:\\safe-test\\backup-repo',
  maxBytesPerSecond: null,
  dailyBudgetBytes: null,
  encryptionMode: 'aes-256-gcm-v1',
  repositoryId: 'repo-123',
  isEnabled: true,
  lastVerifiedSnapshotId: '2026-12-23T00-00-00Z_abc123',
  lastVerifiedAtMs: 1_700_000_000_000,
  createdAtMs: 1_700_000_000_000,
  updatedAtMs: 1_700_000_000_000
}

function makeRecoveryPoint(
  overrides: Partial<BackupRecoveryPointSummary> = {}
): BackupRecoveryPointSummary {
  return {
    snapshotId: '2026-12-23T00-00-00Z_abc123',
    isComplete: true,
    integrityStatus: 'sealed_unverified',
    reasons: [],
    repositoryId: 'repo-123',
    createdAtMs: 1_700_000_000_000,
    completedAtMs: 1_700_000_010_000,
    verificationScope: null,
    totalObjectCount: null,
    totalLogicalBytes: null,
    totalStoredBytes: null,
    vaultName: null,
    vaultCopyCount: null,
    ...overrides
  }
}

function installApi(overrides: Record<string, unknown> = {}) {
  const api = {
    listUsbDrives: vi.fn().mockResolvedValue({ drives: [] }),
    listGoogleDriveFolders: vi.fn().mockResolvedValue([]),
    listRecoveryPoints: vi.fn().mockResolvedValue({
      repositoryId: 'repo-123',
      recoveryPoints: [makeRecoveryPoint()]
    }),
    checkBackupRecoveryKey: vi.fn().mockResolvedValue({
      valid: true,
      encryptionMode: 'aes-256-gcm-v1',
      vaultName: 'Test Vault',
      vaultCopyCount: 12,
      reasonCode: 'ok',
      message: null,
      diagnosticDetail: null
    }),
    restoreRecoveryPoint: vi.fn().mockResolvedValue({
      restoreJobId: 'r-1',
      repositoryId: 'repo-123',
      snapshotId: '2026-12-23T00-00-00Z_abc123',
      restoredProfilePath: 'D:\\safe-test\\restored-profile',
      restoredVaultPath: 'D:\\safe-test\\restored-vault',
      catalogSha256: 'a'.repeat(64),
      verifiedFileCount: 12,
      restoredAtMs: 1_700_000_020_000
    }),
    ...overrides
  }
  Object.defineProperty(window, 'api', { configurable: true, writable: true, value: api })
  return api
}

async function advanceToKeyStep() {
  render(
    <GuidedRestoreWizard
      destinations={[localDest]}
      destinationStatuses={[]}
      googleDriveAuth={null}
      testModeEnabled={true}
      onConnectGoogleDrive={vi.fn()}
      onClose={vi.fn()}
    />
  )
  fireEvent.click(screen.getByTestId('restore-pick-dest-dest-local-1'))
  await screen.findByTestId('restore-step-connect')
  fireEvent.click(screen.getByTestId('restore-find-points-btn'))
  await screen.findByTestId('restore-step-pick-point')
  fireEvent.click(screen.getByTestId('restore-continue-to-key-btn'))
  await screen.findByTestId('restore-step-key')
}

describe('GuidedRestoreWizard recovery-key safety (B2.1)', () => {
  beforeEach(() => {
    vi.useRealTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('fails closed when checkBackupRecoveryKey handler is missing', async () => {
    const api = installApi()
    delete (api as Record<string, unknown>).checkBackupRecoveryKey
    await advanceToKeyStep()

    fireEvent.change(screen.getByTestId('guided-restore-key-input'), {
      target: { value: 'PVK-AAAA-BBBB-CCCC-DDDD-EEEE' }
    })
    fireEvent.click(screen.getByTestId('guided-restore-check-key-btn'))

    await waitFor(() => {
      expect(screen.getByTestId('guided-restore-error')).toBeInTheDocument()
    })
    expect(screen.getByTestId('restore-step-key')).toBeInTheDocument()
    expect(screen.queryByTestId('restore-step-location')).not.toBeInTheDocument()
    expect(screen.getByTestId('guided-restore-key-status')).toHaveTextContent(/could not unlock/i)
    expect(api.restoreRecoveryPoint).not.toHaveBeenCalled()
  })

  it('blocks blank key for a sealed encrypted backup without calling IPC', async () => {
    const api = installApi()
    await advanceToKeyStep()

    fireEvent.click(screen.getByTestId('guided-restore-check-key-btn'))
    await waitFor(() => {
      expect(screen.getByTestId('guided-restore-error')).toHaveTextContent(
        /enter your recovery key/i
      )
    })
    expect(api.checkBackupRecoveryKey).not.toHaveBeenCalled()
    expect(screen.queryByTestId('restore-step-location')).not.toBeInTheDocument()
  })

  it('blocks restore on incorrect key and redacts secret (case-insensitively)', async () => {
    const secret = 'PVK-MYST-ERYS-ECRE-TKEY-9999'
    installApi({
      checkBackupRecoveryKey: vi.fn().mockResolvedValue({
        valid: false,
        encryptionMode: 'aes-256-gcm-v1',
        vaultName: null,
        vaultCopyCount: null,
        reasonCode: 'wrong_key',
        message: `Key ${secret.toLowerCase()} rejected`,
        diagnosticDetail: `bad key material: ${secret}`
      })
    })
    await advanceToKeyStep()

    fireEvent.change(screen.getByTestId('guided-restore-key-input'), {
      target: { value: secret }
    })
    fireEvent.click(screen.getByTestId('guided-restore-check-key-btn'))

    await waitFor(() => {
      expect(screen.getByTestId('guided-restore-error')).toBeInTheDocument()
    })
    expect(document.body.textContent?.toLowerCase()).not.toContain(secret.toLowerCase())
    expect(screen.queryByTestId('restore-step-location')).not.toBeInTheDocument()
  })

  it('blocks restore on thrown exception or malformed null response', async () => {
    const secret = 'PVK-THRO-WNS3-CRET-VAL1-2345'
    installApi({
      checkBackupRecoveryKey: vi
        .fn()
        .mockRejectedValueOnce(new Error(`Validation exploded for ${secret}`))
        .mockResolvedValueOnce(null)
    })
    await advanceToKeyStep()

    fireEvent.change(screen.getByTestId('guided-restore-key-input'), {
      target: { value: secret }
    })
    fireEvent.click(screen.getByTestId('guided-restore-check-key-btn'))
    await waitFor(() => {
      expect(screen.getByTestId('guided-restore-error')).toBeInTheDocument()
    })
    expect(document.body.textContent).not.toContain(secret)

    fireEvent.click(screen.getByTestId('guided-restore-check-key-btn'))
    await waitFor(() => {
      expect(screen.getByTestId('guided-restore-key-status')).toHaveTextContent(/could not unlock/i)
    })
    expect(screen.queryByTestId('restore-step-location')).not.toBeInTheDocument()
  })

  it('invalidates an in-flight check when the user edits the key or clicks Back', async () => {
    let resolveCheck!: (val: unknown) => void
    installApi({
      checkBackupRecoveryKey: vi.fn(
        () =>
          new Promise((resolve) => {
            resolveCheck = resolve
          })
      )
    })
    await advanceToKeyStep()

    fireEvent.change(screen.getByTestId('guided-restore-key-input'), {
      target: { value: 'PVK-1111-2222-3333-4444-5555' }
    })
    fireEvent.click(screen.getByTestId('guided-restore-check-key-btn'))
    await waitFor(() => {
      expect(screen.getByTestId('guided-restore-key-status')).toHaveTextContent(/checking/i)
    })

    // User clicks Back while checking -> stale response must NOT advance to step 5
    fireEvent.click(screen.getByRole('button', { name: /back/i }))
    await screen.findByTestId('restore-step-pick-point')

    await act(async () => {
      resolveCheck({
        valid: true,
        encryptionMode: 'aes-256-gcm-v1',
        vaultName: 'Test Vault',
        vaultCopyCount: 12,
        reasonCode: 'ok',
        message: null
      })
      await Promise.resolve()
    })

    expect(screen.getByTestId('restore-step-pick-point')).toBeInTheDocument()
    expect(screen.queryByTestId('restore-step-location')).not.toBeInTheDocument()
  })

  it('prevents repeated concurrent submissions while checking and advances on valid key', async () => {
    let resolveCheck!: (val: unknown) => void
    const checkSpy = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveCheck = resolve
        })
    )
    installApi({ checkBackupRecoveryKey: checkSpy })
    await advanceToKeyStep()

    fireEvent.change(screen.getByTestId('guided-restore-key-input'), {
      target: { value: 'PVK-GOOD-KEY1-2345-6789-ABCD' }
    })
    const btn = screen.getByTestId('guided-restore-check-key-btn')
    fireEvent.click(btn)
    fireEvent.click(btn)
    expect(checkSpy).toHaveBeenCalledTimes(1)

    await act(async () => {
      resolveCheck({
        valid: true,
        encryptionMode: 'aes-256-gcm-v1',
        vaultName: 'Test Vault',
        vaultCopyCount: 12,
        reasonCode: 'ok',
        message: null
      })
      await Promise.resolve()
    })

    await screen.findByTestId('restore-step-location')
  })

  it('times out a stalled key check and fails closed', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    installApi({
      checkBackupRecoveryKey: vi.fn(() => new Promise(() => {}))
    })
    await advanceToKeyStep()

    fireEvent.change(screen.getByTestId('guided-restore-key-input'), {
      target: { value: 'PVK-SLOW-KEY1-2345-6789-ABCD' }
    })
    fireEvent.click(screen.getByTestId('guided-restore-check-key-btn'))
    await waitFor(() => {
      expect(screen.getByTestId('guided-restore-key-status')).toHaveTextContent(/checking/i)
    })

    await act(async () => {
      vi.advanceTimersByTime(31_000)
      await Promise.resolve()
    })

    await waitFor(() => {
      expect(screen.getByTestId('guided-restore-error')).toHaveTextContent(/took too long/i)
    })
    expect(screen.queryByTestId('restore-step-location')).not.toBeInTheDocument()
  })

  it('allows an unencrypted recovery point to pass validation when handler confirms valid', async () => {
    const api = installApi({
      listRecoveryPoints: vi.fn().mockResolvedValue({
        repositoryId: 'repo-123',
        recoveryPoints: [
          makeRecoveryPoint({ integrityStatus: 'structurally_complete', vaultCopyCount: 12 })
        ]
      }),
      checkBackupRecoveryKey: vi.fn().mockResolvedValue({
        valid: true,
        encryptionMode: 'none',
        vaultName: 'Test Vault',
        vaultCopyCount: 12,
        reasonCode: 'ok',
        message: null,
        diagnosticDetail: null
      })
    })
    await advanceToKeyStep()

    fireEvent.click(screen.getByTestId('guided-restore-check-key-btn'))
    await screen.findByTestId('restore-step-location')
    expect(api.checkBackupRecoveryKey).toHaveBeenCalledTimes(1)
  })
})
