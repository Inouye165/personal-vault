// @vitest-environment node
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { IPC_CHANNELS } from '../../src/shared/contracts/channels'
import { registerBackupIpcHandlers } from '../../src/main/ipc/backup-handlers'
import { BackupCoordinator } from '../../src/main/services/backup/coordinator'
import { GoogleDriveAuthService } from '../../src/main/services/backup/google-drive-auth'
import { GoogleDriveTransport } from '../../src/main/services/backup/google-drive-transport'
import {
  checkUsbDeviceMismatchReason,
  describeBackupDestinationLocation,
  formatAttachedUsbDrivesFromMap,
  formatRecoveredLibraryLabel,
  saveUsbDeviceBinding,
  type DriveVolumeInfo
} from '../../src/main/services/backup/location-info'
import { findBackupRecoveryKeyFiles } from '../../src/main/services/backup/recovery-key-files'
import {
  checkLocalRecoveryPointKey,
  verifyRecoveryPoint,
  type BackupVerifyProgress
} from '../../src/main/services/backup/restore'
import { SimulatedGoogleDriveService } from '../../src/main/services/backup/simulated-google-drive'
import { CatalogDatabase } from '../../src/main/services/catalog/database'
import type { EnabledTestModeConfig, TestModeConfig } from '../../src/main/test-mode'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

function makeTestModeConfig(rootDir: string): EnabledTestModeConfig {
  return {
    enabled: true,
    label: 'TEST MODE',
    appName: 'Personal Vault TEST',
    rootDir,
    userDataDir: join(rootDir, 'profile'),
    updatesDisabled: true,
    assertPathAllowed(targetPath: string, purpose: string): string {
      const abs = resolve(targetPath)
      const normRoot = process.platform === 'win32' ? rootDir.toLowerCase() : rootDir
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
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Recovered Backup & Restore Backend Features', () => {
  it('discovers removable/USB drives, describes locations, and flags swapped USB volume serials', () => {
    const userDataDir = makeTempDir('pv-usb-bind-')
    const map = new Map<string, DriveVolumeInfo>([
      [
        'C:',
        {
          driveLetter: 'C:',
          driveType: 'Fixed',
          isUsbBus: false,
          volumeLabel: 'Windows',
          isReady: true,
          availableBytes: 100 * 1024 ** 3,
          totalBytes: 500 * 1024 ** 3,
          volumeSerial: 'AAAA-1111'
        }
      ],
      [
        'E:',
        {
          driveLetter: 'E:',
          driveType: 'Removable',
          isUsbBus: true,
          volumeLabel: 'Family Backup',
          isReady: true,
          availableBytes: 64 * 1024 ** 3,
          totalBytes: 128 * 1024 ** 3,
          volumeSerial: 'BEEF-2222'
        }
      ]
    ])

    const usbDrives = formatAttachedUsbDrivesFromMap(map, () => false)
    expect(usbDrives).toHaveLength(1)
    expect(usbDrives[0]).toMatchObject({
      driveLetter: 'E:',
      friendlyName: 'Family Backup (E:)',
      suggestedFolderPath: 'E:\\Personal Vault Backup',
      suggestedFolderExists: false
    })

    saveUsbDeviceBinding(userDataDir, 'dest-usb-1', {
      driveLetter: 'E:',
      volumeSerial: 'ORIG-9999',
      volumeLabel: 'Original Backup Stick',
      updatedAtMs: Date.now()
    })

    const mismatch = checkUsbDeviceMismatchReason(
      {
        id: 'dest-usb-1',
        name: 'Family Backup',
        kind: 'local_fs',
        targetPath: 'E:\\Personal Vault Backup',
        maxBytesPerSecond: null,
        dailyBudgetBytes: null,
        encryptionMode: 'aes-256-gcm-v1',
        repositoryId: null,
        isEnabled: true,
        lastVerifiedSnapshotId: null,
        lastVerifiedAtMs: null,
        createdAtMs: 1,
        updatedAtMs: 1
      },
      {
        userDataDir,
        detectDriveInfo: () => map.get('E:') ?? null
      }
    )
    expect(mismatch).toMatch(/different USB drive/i)
    expect(mismatch).toMatch(/Original Backup Stick/i)

    const described = describeBackupDestinationLocation(
      {
        id: 'dest-usb-1',
        name: 'Family Backup',
        kind: 'local_fs',
        targetPath: 'E:\\Personal Vault Backup',
        maxBytesPerSecond: null,
        dailyBudgetBytes: null,
        encryptionMode: 'aes-256-gcm-v1',
        repositoryId: null,
        isEnabled: true,
        lastVerifiedSnapshotId: null,
        lastVerifiedAtMs: null,
        createdAtMs: 1,
        updatedAtMs: 1
      },
      {
        detectDriveInfo: () => map.get('E:') ?? null,
        isConnected: true
      }
    )
    expect(described.locationType).toBe('usb_drive')
    expect(described.displayLabel).toContain('USB drive')
    expect(formatRecoveredLibraryLabel(Date.parse('2026-12-01T12:00:00Z'))).toMatch(/Dec 1/)
  })

  it('flags exported recovery key text files without flagging ordinary documents', () => {
    const root = makeTempDir('pv-key-detect-')
    const srcDir = join(root, 'src')
    mkdirSync(srcDir, { recursive: true })
    const keyPath = join(srcDir, 'my-notes-key.txt')
    const keyBody = [
      'Personal Vault — Backup Recovery Key',
      'Recovery key: PVK-ABCD-EFGH-JKLM-NPQR-STUV'
    ].join('\n')
    writeFileSync(keyPath, keyBody, 'utf8')
    const normalPath = join(srcDir, 'recipes.txt')
    writeFileSync(normalPath, 'Grandma apple pie recipe\n', 'utf8')

    const catalog = CatalogDatabase.open({ catalogPath: join(root, 'catalog.db') })
    try {
      const nowMs = Date.now()
      catalog.persistDiscoveryBatch(srcDir, [
        {
          originalPath: keyPath,
          fileName: 'my-notes-key.txt',
          extension: '.txt',
          category: 'document',
          byteSize: Buffer.byteLength(keyBody),
          birthtimeMs: nowMs,
          mtimeMs: nowMs,
          discoveredAtMs: nowMs
        },
        {
          originalPath: normalPath,
          fileName: 'recipes.txt',
          extension: '.txt',
          category: 'document',
          byteSize: Buffer.byteLength('Grandma apple pie recipe\n'),
          birthtimeMs: nowMs,
          mtimeMs: nowMs,
          discoveredAtMs: nowMs
        }
      ])
      const keySha = createHash('sha256').update(keyBody).digest('hex')
      catalog.recordHashObservation({
        originalPath: keyPath,
        sha256: keySha,
        observedByteSize: Buffer.byteLength(keyBody),
        observedMtimeMs: nowMs,
        hashedAtMs: nowMs
      })
      const flagged = findBackupRecoveryKeyFiles(catalog.getRawDb())
      expect(flagged.map((f) => f.fileName)).toEqual(['my-notes-key.txt'])
    } finally {
      catalog.close()
    }
  })

  it('tracks freshness fingerprint, supports checkLocalRecoveryPointKey, and streams verify progress', async () => {
    const root = makeTempDir('pv-backup-keycheck-')
    const userDataDir = join(root, 'profile')
    const repoDir = join(root, 'repo')
    mkdirSync(userDataDir, { recursive: true })
    mkdirSync(repoDir, { recursive: true })

    const catalog = CatalogDatabase.open({ catalogPath: join(userDataDir, 'vault-catalog.db') })
    const coordinator = new BackupCoordinator({
      catalog,
      userDataDir,
      appVersion: '0.1.0',
      kdfParams: { N: 1024, r: 8, p: 1, keyLenBytes: 32 }
    })
    coordinator.initialize()
    try {
      const dest = coordinator.configureDestination({
        name: 'Encrypted Local',
        kind: 'local_fs',
        targetPath: repoDir,
        encryptionMode: 'aes-256-gcm-v1'
      })
      await coordinator.startBackup(dest.id, {
        recoverySecret: 'PVK-TEST-2345-6789-ABCD-EFGH'
      })
      const job = await coordinator.waitForCompletion()
      expect(job).not.toBeNull()
      expect(job!.status).toBe('completed')
      const completedJob = job!

      const statuses = coordinator.getDestinationStatuses()
      expect(statuses).toHaveLength(1)
      expect(statuses[0]!.freshnessStatus).toBe('up_to_date')

      const wrongCheck = await checkLocalRecoveryPointKey({
        backupRepoDir: repoDir,
        snapshotId: completedJob.snapshotId,
        expectedRepositoryId: completedJob.repositoryId ?? undefined,
        recoverySecret: 'PVK-WRNG-2345-6789-ABCD-EFGH'
      })
      expect(wrongCheck.valid).toBe(false)
      expect(wrongCheck.reasonCode).toBe('wrong_key')

      const rightCheck = await checkLocalRecoveryPointKey({
        backupRepoDir: repoDir,
        snapshotId: completedJob.snapshotId,
        expectedRepositoryId: completedJob.repositoryId ?? undefined,
        recoverySecret: 'PVK-TEST-2345-6789-ABCD-EFGH'
      })
      expect(rightCheck.valid).toBe(true)
      expect(rightCheck.reasonCode).toBe('ok')

      const mismatchCheck = await checkLocalRecoveryPointKey({
        backupRepoDir: repoDir,
        snapshotId: completedJob.snapshotId,
        expectedRepositoryId: '00000000-0000-4000-8000-000000000000',
        recoverySecret: 'PVK-TEST-2345-6789-ABCD-EFGH'
      })
      expect(mismatchCheck.valid).toBe(false)
      expect(mismatchCheck.reasonCode).toBe('backup_damaged')

      const events: BackupVerifyProgress[] = []
      const verified = await verifyRecoveryPoint({
        backupRepoDir: repoDir,
        snapshotId: completedJob.snapshotId,
        expectedRepositoryId: completedJob.repositoryId ?? undefined,
        recoverySecret: 'PVK-TEST-2345-6789-ABCD-EFGH',
        onProgress: (p) => events.push(p)
      })
      expect(verified.snapshotId).toBe(completedJob.snapshotId)
      expect(events.some((e) => e.phase === 'reading_index')).toBe(true)
      expect(events.some((e) => e.phase === 'completed')).toBe(true)
    } finally {
      await coordinator.shutdown()
      catalog.close()
    }
  })

  it('backs off on 403/429 rate limits, throws destination_rate_limited, and follows nextPageToken pagination', async () => {
    const sleepCalls: number[] = []
    let attempts = 0
    const transport = new GoogleDriveTransport({
      rootFolderId: 'root-folder-1',
      getAccessToken: () => 'tok',
      apiBaseUrl: 'https://mock.local/drive/v3',
      uploadBaseUrl: 'https://mock.local/upload/drive/v3',
      retryDelaysMs: [10, 20],
      sleepFn: async (ms) => {
        sleepCalls.push(ms)
      },
      fetchFn: async () => {
        attempts += 1
        return new Response(
          JSON.stringify({
            error: {
              code: 429,
              message: 'Too Many Requests',
              errors: [{ domain: 'usageLimits', reason: 'rateLimitExceeded' }]
            }
          }),
          {
            status: 429,
            headers: { 'Content-Type': 'application/json', 'Retry-After': '1' }
          }
        )
      }
    })
    await expect(transport.readRepositoryIdentity()).rejects.toMatchObject({
      code: 'destination_rate_limited'
    })
    expect(attempts).toBe(3)
    expect(sleepCalls.length).toBe(2)

    const rootDir = makeTempDir('pv-gd-pages-')
    const tokens: Array<string | null> = []
    const auth = new GoogleDriveAuthService({
      tokenFilePath: join(rootDir, 'gdrive.enc'),
      safeStorage: {
        isEncryptionAvailable: () => true,
        encryptString: (s: string) => Buffer.from(s, 'utf8'),
        decryptString: (b: Buffer) => b.toString('utf8')
      },
      signInFlow: async () => ({
        accessToken: 't',
        refreshToken: 'r',
        expiresInSeconds: 3600,
        accountEmail: 'a@example.com',
        accountDisplayName: 'A'
      }),
      fetchFn: async (input) => {
        const url = new URL(typeof input === 'string' ? input : input.toString())
        const pt = url.searchParams.get('pageToken')
        tokens.push(pt)
        if (!pt) {
          return new Response(
            JSON.stringify({ files: [{ id: 'f1', name: 'Folder 1' }], nextPageToken: 'p2' }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        }
        return new Response(JSON.stringify({ files: [{ id: 'f2', name: 'Folder 2' }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        })
      }
    })
    await auth.connect()
    const folders = await auth.listFolders('root')
    expect(tokens).toEqual([null, 'p2'])
    expect(folders).toEqual([
      { id: 'f1', name: 'Folder 1' },
      { id: 'f2', name: 'Folder 2' }
    ])
  })

  it('refuses simulateGoogleDriveExpiry outside TEST MODE and allows it in TEST MODE with sandboxed simulator', async () => {
    const prodHandlers = new Map<string, (...args: unknown[]) => unknown>()
    const disabled: TestModeConfig = { enabled: false }
    registerBackupIpcHandlers({
      handle: (ch, fn) => {
        prodHandlers.set(ch, fn)
      },
      testModeConfig: disabled
    })
    await expect(
      Promise.resolve().then(() => prodHandlers.get(IPC_CHANNELS.BACKUP_GDRIVE_SIMULATE_EXPIRY)!())
    ).rejects.toThrow(/only available in TEST MODE/i)

    const root = makeTempDir('pv-sim-expiry-')
    const testModeConfig = makeTestModeConfig(root)
    const sim = new SimulatedGoogleDriveService({ testModeConfig })
    await sim.connect()

    const simHandlers = new Map<string, (...args: unknown[]) => unknown>()
    registerBackupIpcHandlers({
      handle: (ch, fn) => {
        simHandlers.set(ch, fn)
      },
      simulatedGoogleDrive: sim,
      testModeConfig
    })
    const expired = (await simHandlers.get(IPC_CHANNELS.BACKUP_GDRIVE_SIMULATE_EXPIRY)!()) as {
      status: string
      isSimulated: boolean
    }
    expect(expired.status).toBe('expired')
    expect(expired.isSimulated).toBe(true)
  })
})
