// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { BackupRestorePanel } from '../../src/renderer/src/components/BackupRestorePanel'

function buildApiMock(overrides: Record<string, unknown> = {}) {
  return {
    listBackupDestinations: vi.fn(async () => []),
    listBackupJobs: vi.fn(async () => ({ items: [], total: 0, limit: 25, offset: 0 })),
    getActiveBackupJob: vi.fn(async () => null),
    getBackupSummary: vi.fn(async () => ({
      hasActiveVault: false,
      activeVaultName: null,
      activeVaultPath: null,
      vaultFileCount: 0,
      vaultLogicalBytes: 0,
      catalogedFileCount: 0,
      excludedScannedOnlyCount: 0,
      catalogApproxBytes: 0,
      annotationsApproxBytes: 0,
      estimatedTotalBytes: 0,
      isCatalogOnly: true
    })),
    getGoogleDriveAuthStatus: vi.fn(async () => ({
      status: 'disconnected',
      accountEmail: null,
      accountDisplayName: null,
      lastError: null,
      isSimulated: false,
      realDriveBlockedReason:
        'Real Google Drive accounts are disabled in TEST MODE so your personal cloud storage is never touched.'
    })),
    getAppInfo: vi.fn(async () => ({
      name: 'Personal Vault TEST',
      version: '0.1.0',
      platform: 'win32',
      isPackaged: false,
      testMode: {
        enabled: true,
        label: 'TEST MODE',
        rootDir: 'D:\\test-sandbox'
      }
    })),
    connectGoogleDrive: vi.fn(async () => {
      throw new Error(
        "Error invoking remote method 'backup:gdrive-connect': Error: TEST MODE blocks real Google Drive accounts and cloud backups."
      )
    }),
    disconnectGoogleDrive: vi.fn(async () => ({
      status: 'disconnected',
      accountEmail: null,
      accountDisplayName: null,
      lastError: null,
      isSimulated: true
    })),
    listGoogleDriveFolders: vi.fn(async () => []),
    createGoogleDriveFolder: vi.fn(async ({ name }: { name: string }) => ({
      id: 'pv-sim-drive-folder1',
      name
    })),
    onBackupProgress: vi.fn(() => () => {}),
    ...overrides
  }
}

beforeEach(() => {
  window.localStorage.clear()
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('BackupRestorePanel consumer UX & TEST MODE guards', () => {
  it('shows friendly destination choice cards and blocks real Google Drive before connect in TEST MODE', async () => {
    ;(window as unknown as { api: unknown }).api = buildApiMock()
    render(<BackupRestorePanel />)

    expect(await screen.findByTestId('backup-test-mode-notice')).toBeInTheDocument()
    expect(screen.getByTestId('backup-choice-google-drive')).toBeInTheDocument()
    expect(screen.getByTestId('backup-choice-usb')).toBeInTheDocument()
    expect(screen.getByTestId('backup-choice-folder')).toBeInTheDocument()

    // Advanced throttling settings are NOT visible in ordinary setup
    expect(screen.queryByText(/Upload Speed Limit/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/Rolling 24h Upload Budget/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/NAS Transfer Speed Limit/i)).not.toBeInTheDocument()

    // Selecting Google Drive in TEST MODE without simulator explains block before any attempt
    fireEvent.click(screen.getByTestId('backup-choice-google-drive'))
    expect(await screen.findByTestId('backup-gdrive-blocked-notice')).toBeInTheDocument()
    expect(screen.queryByTestId('backup-gdrive-connect-btn')).not.toBeInTheDocument()
  })

  it('clearly badges Simulated Google Drive in TEST MODE and keeps speed limits inside collapsed Advanced settings', async () => {
    let connected = false
    const connectGoogleDrive = vi.fn(async () => {
      connected = true
      return {
        status: 'connected',
        accountEmail: 'test-sandbox@simulated.local',
        accountDisplayName: 'Simulated Google Drive (TEST MODE)',
        lastError: null,
        isSimulated: true
      }
    })
    ;(window as unknown as { api: unknown }).api = buildApiMock({
      getGoogleDriveAuthStatus: vi.fn(async () => ({
        status: connected ? 'connected' : 'disconnected',
        accountEmail: connected ? 'test-sandbox@simulated.local' : null,
        accountDisplayName: connected ? 'Simulated Google Drive (TEST MODE)' : null,
        lastError: null,
        isSimulated: true
      })),
      connectGoogleDrive
    })

    render(<BackupRestorePanel />)

    expect(await screen.findByTestId('backup-simulated-badge')).toHaveTextContent('Simulated')
    fireEvent.click(screen.getByTestId('backup-choice-google-drive'))

    const connectBtn = await screen.findByTestId('backup-gdrive-connect-btn')
    expect(connectBtn).toHaveTextContent(/Connect Simulated Google Drive/i)
    fireEvent.click(connectBtn)

    await waitFor(() => expect(connectGoogleDrive).toHaveBeenCalledTimes(1))
    expect(await screen.findByText(/Connected to local sandbox/i)).toBeInTheDocument()

    // Advanced settings exists and starts collapsed
    const adv = screen.getByTestId('backup-advanced-settings') as HTMLDetailsElement
    expect(adv.open).toBe(false)
  })

  it('never leaks raw IPC error text or suggests retrying non-retryable errors', async () => {
    const api = buildApiMock({
      listBackupDestinations: vi.fn(async () => {
        throw new Error(
          "Error invoking remote method 'backup:list-destinations': Error: TEST MODE blocks real Google Drive accounts and cloud backups."
        )
      })
    })
    ;(window as unknown as { api: unknown }).api = api
    render(<BackupRestorePanel />)

    const errorEl = await screen.findByTestId('backup-error-primary')
    expect(errorEl.textContent).not.toMatch(/Error invoking remote method/i)
    expect(errorEl.textContent).not.toMatch(/try again/i)
    expect(errorEl.textContent).toMatch(/disabled in TEST MODE/i)
  })

  it('shows calm unconfigured notice instead of a broken Connect button when isConfigured is false outside TEST MODE', async () => {
    ;(window as unknown as { api: unknown }).api = buildApiMock({
      getAppInfo: vi.fn(async () => ({
        name: 'Personal Vault',
        version: '0.1.3',
        platform: 'win32',
        isPackaged: true,
        testMode: { enabled: false }
      })),
      getGoogleDriveAuthStatus: vi.fn(async () => ({
        status: 'disconnected',
        accountEmail: null,
        accountDisplayName: null,
        lastError: null,
        isConfigured: false,
        isFeatureEnabled: false,
        isSimulated: false
      }))
    })
    render(<BackupRestorePanel />)

    fireEvent.click(await screen.findByTestId('backup-choice-google-drive'))
    const notice = await screen.findByTestId('backup-gdrive-unconfigured-notice')
    expect(notice).toHaveTextContent(
      /Google Drive sign-in is not set up in this copy of Personal Vault/i
    )
    expect(screen.queryByTestId('backup-gdrive-connect-btn')).not.toBeInTheDocument()
  })

  it('shows plain-language permission guidance when Drive sign-in lacks drive.file scope', async () => {
    ;(window as unknown as { api: unknown }).api = buildApiMock({
      getAppInfo: vi.fn(async () => ({
        name: 'Personal Vault',
        version: '0.1.3',
        platform: 'win32',
        isPackaged: true,
        testMode: { enabled: false }
      })),
      getGoogleDriveAuthStatus: vi.fn(async () => ({
        status: 'disconnected',
        accountEmail: null,
        accountDisplayName: null,
        lastError: null,
        isConfigured: true,
        isFeatureEnabled: true,
        isSimulated: false
      })),
      connectGoogleDrive: vi.fn(async () => {
        throw new Error(
          'Google Drive permission was not granted during sign-in. Click Connect Google Drive again and check the box allowing Personal Vault to manage its own backup files in Google Drive.'
        )
      })
    })
    render(<BackupRestorePanel />)

    fireEvent.click(await screen.findByTestId('backup-choice-google-drive'))
    fireEvent.click(await screen.findByTestId('backup-gdrive-connect-btn'))

    const errorEl = await screen.findByTestId('backup-error-primary')
    expect(errorEl).toHaveTextContent(/Google Drive permission was not granted during sign-in/i)
    expect(errorEl).toHaveTextContent(/check the box/i)
  })

  it('hides technical Google Drive folder IDs from the normal view and keeps them in collapsed Advanced details', async () => {
    const folderId = '13XEn57Hqm7TCLdh3xZQpg2SEM5c7cX4D'
    ;(window as unknown as { api: unknown }).api = buildApiMock({
      getAppInfo: vi.fn(async () => ({
        name: 'Personal Vault',
        version: '0.1.3',
        platform: 'win32',
        isPackaged: true,
        testMode: { enabled: false }
      })),
      listBackupDestinations: vi.fn(async () => [
        {
          id: 'dest-gd-1',
          name: 'Family Google Drive Backup',
          kind: 'google_drive',
          targetPath: folderId,
          maxBytesPerSecond: null,
          dailyBudgetBytes: null,
          encryptionMode: 'aes-256-gcm-v1',
          repositoryId: 'repo-gd-1',
          isEnabled: true,
          lastVerifiedSnapshotId: null,
          lastVerifiedAtMs: null,
          createdAtMs: 1_700_000_000_000,
          updatedAtMs: 1_700_000_000_000
        }
      ]),
      getGoogleDriveAuthStatus: vi.fn(async () => ({
        status: 'connected',
        accountEmail: 'user@example.com',
        accountDisplayName: 'Test User',
        lastError: null,
        isConfigured: true,
        isFeatureEnabled: true,
        isSimulated: false
      })),
      listGoogleDriveFolders: vi.fn(async () => [{ id: folderId, name: 'Personal Vault Backup' }])
    })
    render(<BackupRestorePanel />)

    const details = (await screen.findByTestId(
      'backup-destination-technical-details'
    )) as HTMLDetailsElement
    expect(details.open).toBe(false)
    expect(details.textContent).toContain(folderId)

    // Verify the folder ID is only inside the collapsed <details> element, not in normal visible summary
    const metricCard = details.parentElement!
    const visibleTextWithoutDetails = Array.from(metricCard.children)
      .filter((el) => el !== details)
      .map((el) => el.textContent ?? '')
      .join(' ')
    expect(visibleTextWithoutDetails).toContain('Google Drive')
    expect(visibleTextWithoutDetails).not.toContain(folderId)
  })

  it('hides Connect Google Drive inside Guided Restore when isConfigured is false outside TEST MODE', async () => {
    ;(window as unknown as { api: unknown }).api = buildApiMock({
      getAppInfo: vi.fn(async () => ({
        name: 'Personal Vault',
        version: '0.1.4',
        platform: 'win32',
        isPackaged: true,
        testMode: { enabled: false }
      })),
      getGoogleDriveAuthStatus: vi.fn(async () => ({
        status: 'disconnected',
        accountEmail: null,
        accountDisplayName: null,
        lastError: null,
        isConfigured: false,
        isFeatureEnabled: false,
        isSimulated: false
      }))
    })
    render(<BackupRestorePanel />)

    fireEvent.click(await screen.findByTestId('open-guided-restore-btn'))
    fireEvent.click(await screen.findByTestId('restore-source-google-drive'))
    const notice = await screen.findByTestId('restore-gdrive-unconfigured-notice')
    expect(notice).toHaveTextContent(
      /Google Drive sign-in is not set up in this copy of Personal Vault/i
    )
    expect(screen.queryByTestId('restore-gdrive-connect-btn')).not.toBeInTheDocument()
  })
})
