// @vitest-environment node
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CatalogDatabase } from '../../src/main/services/catalog/database'
import { BackupCoordinator } from '../../src/main/services/backup/coordinator'
import {
  clearDriveInfoCacheForTests,
  detectWindowsDriveInfos,
  detectWindowsDriveInfosAsync,
  describeBackupDestinationLocation
} from '../../src/main/services/backup/location-info'
import { createMainStallTracker } from '../../src/main/services/observability/main-stall-tracker'

describe('Batch 5B: Responsiveness stall regressions', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    clearDriveInfoCacheForTests()
    vi.restoreAllMocks()
    for (const d of tempDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true })
    }
  })

  it('never executes synchronous powershell.exe / execFileSync inside detectWindowsDriveInfos()', async () => {
    const locSource = readFileSync(
      join(process.cwd(), 'src', 'main', 'services', 'backup', 'location-info.ts'),
      'utf8'
    )
    // Hard architectural invariant: synchronous execFileSync must never exist in location-info.ts
    expect(locSource).not.toMatch(/\bexecFileSync\b/)

    const loopHist = monitorEventLoopDelay({ resolution: 10 })
    loopHist.enable()
    try {
      const map = detectWindowsDriveInfos()
      expect(map).toBeInstanceOf(Map)
      // Must return immediately without blocking main event loop
      await new Promise((r) => setTimeout(r, 20))
      expect(loopHist.max / 1e6).toBeLessThan(150)
    } finally {
      loopHist.disable()
    }
  })

  it('coalesces concurrent detectWindowsDriveInfosAsync calls into a single in-flight probe', async () => {
    const [a, b, c] = await Promise.all([
      detectWindowsDriveInfosAsync(true),
      detectWindowsDriveInfosAsync(false),
      detectWindowsDriveInfosAsync(false)
    ])
    expect(a).toBeInstanceOf(Map)
    expect(b).toBeInstanceOf(Map)
    expect(c).toBeInstanceOf(Map)
    // Both callers should share the exact same resolved map instance
    expect(a).toBe(b)
    expect(b).toBe(c)
  })

  it('resolves BackupCoordinator.getDestinationStatusesAsync without blocking main event loop', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pv-b5b-resp-'))
    tempDirs.push(dir)
    const userDataDir = join(dir, 'profile')
    const backupDir = join(dir, 'backup-dest')
    const catalogPath = join(userDataDir, 'vault-catalog.db')
    const catalog = CatalogDatabase.open({ catalogPath })
    try {
      const coord = new BackupCoordinator({
        catalog,
        userDataDir,
        appVersion: '0.1.4'
      })
      coord.initialize()
      coord.configureDestination({
        name: 'Local Test Dest',
        kind: 'local_fs',
        targetPath: backupDir,
        createDirectory: true,
        encryptionMode: 'aes-256-gcm-v1'
      })

      const loopHist = monitorEventLoopDelay({ resolution: 10 })
      loopHist.enable()
      try {
        const statuses = await coord.getDestinationStatusesAsync()
        expect(statuses).toHaveLength(1)
        expect(statuses[0]?.isConnected).toBe(true)
        expect(loopHist.max / 1e6).toBeLessThan(200)
      } finally {
        loopHist.disable()
        await coord.shutdown()
      }
    } finally {
      catalog.close()
    }
  })

  it('keeps live path accessibility accurate via describeBackupDestinationLocation even when cache is empty', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pv-b5b-loc-'))
    tempDirs.push(dir)
    const existingDest = join(dir, 'present')
    writeFileSync(join(dir, 'marker.txt'), 'ok')
    rmSync(existingDest, { recursive: true, force: true })

    clearDriveInfoCacheForTests()
    const desc = describeBackupDestinationLocation(
      {
        id: 'd1',
        name: 'USB Test',
        kind: 'local_fs',
        targetPath: join(dir, 'missing-folder'),
        repositoryId: 'repo-123',
        encryptionMode: 'aes-256-gcm-v1',
        isEnabled: true,
        maxBytesPerSecond: null,
        dailyBudgetBytes: null,
        lastVerifiedSnapshotId: null,
        lastVerifiedAtMs: null,
        lastVerifiedFingerprint: null,
        createdAtMs: Date.now(),
        updatedAtMs: Date.now()
      },
      {
        detectDriveInfo: () => ({
          driveLetter: 'X:',
          driveType: 'Removable',
          volumeLabel: 'BACKUP',
          isReady: true
        })
      }
    )
    expect(desc.isConnected).toBe(false)
    expect(desc.locationType).toBe('usb_drive')
    expect(existsSync(join(dir, 'marker.txt'))).toBe(true)
  })

  it('tracks active operations and flags stalls above 250ms and 1000ms in main-stall-tracker', () => {
    const tracker = createMainStallTracker(true)
    const endOp = tracker.begin('backup:start')
    const snap1 = tracker.snapshotAndReset(312.4)
    expect(snap1.activeOps).toContain('backup:start')
    expect(snap1.recentOps).toContain('backup:start')
    expect(snap1.stallOver250ms).toBe(true)
    expect(snap1.stallOver1000ms).toBe(false)
    endOp()

    const snap2 = tracker.snapshotAndReset(15.2)
    expect(snap2.activeOps).toEqual([])
    expect(snap2.stallOver250ms).toBe(false)
    expect(snap2.stallOver1000ms).toBe(false)
    expect(snap2.recentOps).toEqual([])

    const noopTracker = createMainStallTracker(false)
    const endNoop = noopTracker.begin('ipc:noop')
    endNoop()
    expect(noopTracker.snapshotAndReset(10).activeOps).toEqual([])
  })

  it('retains warm idle search worker when cancelActiveSearch/cancelSearch is called with no active requests', () => {
    const semSrc = readFileSync(
      join(process.cwd(), 'src', 'main', 'services', 'semantic', 'search-coordinator.ts'),
      'utf8'
    )
    const docSrc = readFileSync(
      join(
        process.cwd(),
        'src',
        'main',
        'services',
        'documents',
        'semantic',
        'search-coordinator.ts'
      ),
      'utf8'
    )
    expect(semSrc).toMatch(/shouldTerminateWorker\s*=/)
    expect(docSrc).toMatch(/shouldTerminateWorker\s*=/)
  })
})
