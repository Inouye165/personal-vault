// @vitest-environment node
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { IPC_CHANNELS } from '../../src/shared/contracts/channels'
import { registerBackupIpcHandlers } from '../../src/main/ipc/backup-handlers'
import { GoogleDriveTransport } from '../../src/main/services/backup/google-drive-transport'
import {
  isSimulatedGoogleDriveFolderId,
  SIMULATED_DRIVE_API_BASE_URL,
  SIMULATED_DRIVE_UPLOAD_BASE_URL,
  SimulatedGoogleDriveService
} from '../../src/main/services/backup/simulated-google-drive'
import type { EnabledTestModeConfig, TestModeConfig } from '../../src/main/test-mode'

const tempDirs: string[] = []

function makeTestModeConfig(): { dir: string; config: EnabledTestModeConfig } {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'pv-sim-drive-')))
  tempDirs.push(dir)
  const config: EnabledTestModeConfig = {
    enabled: true,
    label: 'TEST MODE',
    appName: 'Personal Vault TEST',
    rootDir: dir,
    userDataDir: join(dir, 'profile'),
    updatesDisabled: true,
    assertPathAllowed(targetPath: string, purpose: string): string {
      const abs = resolve(targetPath)
      const normRoot = process.platform === 'win32' ? dir.toLowerCase() : dir
      const normTarget = process.platform === 'win32' ? abs.toLowerCase() : abs
      if (
        normTarget !== normRoot &&
        !normTarget.startsWith(`${normRoot}${process.platform === 'win32' ? '\\' : '/'}`)
      ) {
        throw new Error(`TEST MODE blocked ${purpose}: outside sandbox`)
      }
      return abs
    }
  }
  return { dir, config }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('SimulatedGoogleDriveService (TEST MODE ONLY)', () => {
  it('refuses construction outside TEST MODE', () => {
    const disabled: TestModeConfig = { enabled: false }
    expect(
      () =>
        new SimulatedGoogleDriveService({
          testModeConfig: disabled as unknown as EnabledTestModeConfig
        })
    ).toThrow(/TEST MODE/i)
  })

  it('supports connect, folder management, expiry, reconnect, and GoogleDriveTransport round-trip offline', async () => {
    const { config } = makeTestModeConfig()
    const sim = new SimulatedGoogleDriveService({ testModeConfig: config })

    expect(sim.getStatus()).toMatchObject({
      status: 'disconnected',
      isSimulated: true
    })
    expect(sim.getStatus().realDriveBlockedReason).toMatch(/disabled in TEST MODE/i)

    const connected = await sim.connect()
    expect(connected.status).toBe('connected')
    expect(connected.isSimulated).toBe(true)

    const folder = await sim.createFolder('Personal Vault Test Backup')
    expect(isSimulatedGoogleDriveFolderId(folder.id)).toBe(true)
    const folders = await sim.listFolders()
    expect(folders).toEqual([folder])

    const transport = new GoogleDriveTransport({
      rootFolderId: folder.id,
      getAccessToken: () => sim.getAccessToken(),
      fetchFn: sim.createFetch(),
      apiBaseUrl: SIMULATED_DRIVE_API_BASE_URL,
      uploadBaseUrl: SIMULATED_DRIVE_UPLOAD_BASE_URL,
      retryDelaysMs: [0]
    })

    await transport.ensureRepositoryLayout()
    await transport.writeRepositoryIdentity({
      formatVersion: 1,
      repositoryId: '11111111-1111-4111-8111-111111111111',
      createdAtMs: Date.now(),
      appVersion: '0.1.0',
      chunkSizeBytes: 4 * 1024 * 1024,
      encryptionMode: 'aes-256-gcm-v1',
      encryption: {
        kdf: 'scrypt',
        kdfParams: { N: 16384, r: 8, p: 1, keyLenBytes: 32 },
        saltBase64: Buffer.alloc(16, 1).toString('base64'),
        wrappedMasterKeyBase64: Buffer.alloc(32, 2).toString('base64'),
        keyWrapNonceBase64: Buffer.alloc(12, 3).toString('base64'),
        keyWrapTagBase64: Buffer.alloc(16, 4).toString('base64'),
        keyCheckTagBase64: Buffer.alloc(16, 5).toString('base64'),
        keyId: 'key-sim-1'
      }
    })
    const readBack = await transport.readRepositoryIdentity()
    expect(readBack?.repositoryId).toBe('11111111-1111-4111-8111-111111111111')

    // Simulated token expiry and reconnect
    sim.simulateTokenExpiry()
    expect(sim.getStatus().status).toBe('expired')
    await expect(sim.getAccessToken()).rejects.toThrow(/expired/i)

    const reconnected = await sim.connect()
    expect(reconnected.status).toBe('connected')
    expect((await sim.listFolders()).map((f) => f.id)).toContain(folder.id)

    // Disconnect persists
    expect(sim.disconnect().status).toBe('disconnected')
  })

  it('blocks real Google Drive IPC in TEST MODE when simulator is not wired and blocks non-simulated folder IDs when wired', async () => {
    const { config } = makeTestModeConfig()
    const handlersNoSim = new Map<string, (...args: unknown[]) => unknown>()
    registerBackupIpcHandlers({
      handle: (channel, handler) => {
        handlersNoSim.set(channel, handler)
      },
      testModeConfig: config
    })

    const statusNoSim = await handlersNoSim.get(IPC_CHANNELS.BACKUP_GDRIVE_GET_STATUS)!()
    expect(statusNoSim).toMatchObject({
      status: 'disconnected',
      isSimulated: false
    })
    await expect(
      Promise.resolve().then(() => handlersNoSim.get(IPC_CHANNELS.BACKUP_GDRIVE_CONNECT)!())
    ).rejects.toThrow(/TEST MODE blocks real Google Drive/i)

    // Now with simulator wired, non-simulated folder IDs are still blocked
    const sim = new SimulatedGoogleDriveService({ testModeConfig: config })
    const handlersWithSim = new Map<string, (...args: unknown[]) => unknown>()
    registerBackupIpcHandlers({
      handle: (channel, handler) => {
        handlersWithSim.set(channel, handler)
      },
      simulatedGoogleDrive: sim,
      testModeConfig: config
    })

    const statusWithSim = await handlersWithSim.get(IPC_CHANNELS.BACKUP_GDRIVE_GET_STATUS)!()
    expect(statusWithSim).toMatchObject({
      status: 'disconnected',
      isSimulated: true
    })
    await expect(
      Promise.resolve().then(() =>
        handlersWithSim.get(IPC_CHANNELS.BACKUP_LIST_RECOVERY_POINTS)!({
          destinationKind: 'google_drive',
          driveFolderId: 'real-drive-folder-12345'
        })
      )
    ).rejects.toThrow(/TEST MODE blocks real Google Drive folders/i)
  })
})
