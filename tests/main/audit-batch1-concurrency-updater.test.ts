// @vitest-environment node
/**
 * Personal Vault — Audit Batch 1 Workstream 4:
 * Concurrency, update installation draining/blocking, overlapping restore
 * protection, and shutdown safety across BOTH operation orders.
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BackupOperationsCoordinator } from '../../src/main/services/backup/operations-coordinator'
import { UpdateCoordinator, type UpdaterAdapter } from '../../src/main/services/updater/coordinator'

function deferred<T = void>() {
  let resolve!: (val: T | PromiseLike<T>) => void
  let reject!: (err: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

class FakeUpdaterAdapter implements UpdaterAdapter {
  public autoDownload = false
  public autoInstallOnAppQuit = false
  public allowDowngrade = false
  public forceDevUpdateConfig = false
  public requestHeaders: Record<string, string> | null = null
  public quitAndInstallCalls = 0
  private readonly listeners = new Map<string, Set<(...args: unknown[]) => void>>()

  public setFeedURL(): void {}

  public async checkForUpdates(): Promise<void> {
    this.emit('update-available', { version: '0.1.5' })
  }

  public async downloadUpdate(): Promise<readonly string[]> {
    this.emit('update-downloaded', { version: '0.1.5' })
    return []
  }

  public quitAndInstall(): void {
    this.quitAndInstallCalls += 1
  }

  public on(event: string, listener: (...args: unknown[]) => void): void {
    const set = this.listeners.get(event) ?? new Set()
    set.add(listener)
    this.listeners.set(event, set)
  }

  public off(event: string, listener: (...args: unknown[]) => void): void {
    this.listeners.get(event)?.delete(listener)
  }

  private emit(event: string, ...args: unknown[]): void {
    for (const fn of this.listeners.get(event) ?? []) fn(...args)
  }
}

describe('Workstream 4 — Concurrency, Updater Drain & Shutdown Safety', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!
      rmSync(dir, { recursive: true, force: true })
    }
  })

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  it('Order A (restore -> update): update waits for active restore without interrupting it', async () => {
    const ops = new BackupOperationsCoordinator()
    const adapter = new FakeUpdaterAdapter()
    const restoreGate = deferred()
    let quitCalled = false

    const updater = new UpdateCoordinator({
      adapter,
      currentVersion: '0.1.4',
      isPackaged: false,
      env: { PV_UPDATE_FEED_URL: 'https://updates.example.test/pv' },
      backupOperationsDrain: ops,
      prepareForUpdateQuit: async () => {
        quitCalled = true
      }
    })

    const root = makeTempDir('pv-ws4-restore-update-')
    const restorePromise = ops.runRestore({
      snapshotId: '2026-12-27T01-00-00-000Z_aaaabbbb',
      targetProfileDir: join(root, 'profile'),
      targetVaultDir: join(root, 'vault'),
      execute: async ({ signal }) => {
        await restoreGate.promise
        expect(signal.aborted).toBe(false)
        return 'restored-ok'
      }
    })

    await updater.checkForUpdates()
    const installRes = updater.installUpdateNow()
    expect(installRes.accepted).toBe(true)

    await vi.waitFor(() => {
      expect(updater.getState().phase).toBe('waiting_for_jobs')
    })
    expect(updater.getState().activeJobs.restoreActive).toBe(true)
    expect(adapter.quitAndInstallCalls).toBe(0)
    expect(quitCalled).toBe(false)

    // New restore started while update install pending MUST be blocked
    await expect(
      ops.runRestore({
        snapshotId: '2026-12-27T01-01-00-000Z_ccccdddd',
        targetProfileDir: join(root, 'profile2'),
        targetVaultDir: join(root, 'vault2'),
        execute: async () => 'should-not-run'
      })
    ).rejects.toThrow(/update is installing/i)

    restoreGate.resolve()
    expect(await restorePromise).toBe('restored-ok')
    await updater.waitForPendingWork()

    expect(quitCalled).toBe(true)
    expect(adapter.quitAndInstallCalls).toBe(1)
    updater.shutdown()
  })

  it('Order B (update pending -> restore / recovery / verify): blocks new conflicting operations', async () => {
    const ops = new BackupOperationsCoordinator()
    ops.setUpdateInstallPending(true)
    const root = makeTempDir('pv-ws4-update-first-')

    await expect(
      ops.runRestore({
        snapshotId: '2026-12-27T02-00-00-000Z_11112222',
        targetProfileDir: join(root, 'profile'),
        targetVaultDir: join(root, 'vault'),
        execute: async () => 'nope'
      })
    ).rejects.toThrow(/update is installing/i)

    await expect(
      ops.runCatalogRecovery({
        targetProfileDir: join(root, 'rec-profile'),
        execute: async () => 'nope'
      })
    ).rejects.toThrow(/update is installing/i)

    await expect(
      ops.runVerification({
        snapshotId: '2026-12-27T02-00-00-000Z_11112222',
        execute: async () => 'nope'
      })
    ).rejects.toThrow(/update is installing/i)
  })

  it('waits for active catalog recovery and backup verification before installing update', async () => {
    const ops = new BackupOperationsCoordinator()
    const adapter = new FakeUpdaterAdapter()
    const recoveryGate = deferred()
    const verifyGate = deferred()

    const updater = new UpdateCoordinator({
      adapter,
      currentVersion: '0.1.4',
      isPackaged: false,
      env: { PV_UPDATE_FEED_URL: 'https://updates.example.test/pv' },
      backupOperationsDrain: ops,
      prepareForUpdateQuit: async () => {}
    })

    const root = makeTempDir('pv-ws4-rec-verify-')
    const recPromise = ops.runCatalogRecovery({
      targetProfileDir: join(root, 'rec-profile'),
      execute: async () => {
        await recoveryGate.promise
        return 'rec-ok'
      }
    })
    const verifyPromise = ops.runVerification({
      snapshotId: '2026-12-27T03-00-00-000Z_aaaabbbb',
      execute: async () => {
        await verifyGate.promise
        return 'ver-ok'
      }
    })

    await updater.checkForUpdates()
    updater.installUpdateNow()

    await vi.waitFor(() => {
      expect(updater.getState().phase).toBe('waiting_for_jobs')
    })
    expect(updater.getState().activeJobs.recoveryActive).toBe(true)
    expect(updater.getState().activeJobs.verificationActive).toBe(true)
    expect(adapter.quitAndInstallCalls).toBe(0)

    recoveryGate.resolve()
    await recPromise
    await vi.waitFor(() => {
      expect(updater.getState().activeJobs.verificationActive).toBe(true)
    })
    expect(adapter.quitAndInstallCalls).toBe(0)

    verifyGate.resolve()
    await verifyPromise
    await updater.waitForPendingWork()
    expect(adapter.quitAndInstallCalls).toBe(1)
    updater.shutdown()
  })

  it('rejects competing restores targeting overlapping (profileA, sharedVault) and (profileB, sharedVault)', async () => {
    const ops = new BackupOperationsCoordinator()
    const root = makeTempDir('pv-ws4-overlap-')
    const sharedVault = join(root, 'shared-vault')
    const gate = deferred()

    const first = ops.runRestore({
      snapshotId: '2026-12-27T04-00-00-000Z_aaaa1111',
      targetProfileDir: join(root, 'profile-a'),
      targetVaultDir: sharedVault,
      execute: async () => {
        await gate.promise
        return 'first'
      }
    })

    await expect(
      ops.runRestore({
        snapshotId: '2026-12-27T04-01-00-000Z_bbbb2222',
        targetProfileDir: join(root, 'profile-b'),
        targetVaultDir: sharedVault,
        execute: async () => 'second'
      })
    ).rejects.toThrow(/already using this folder/i)

    gate.resolve()
    expect(await first).toBe('first')
  })

  it('aborts active operations cleanly on shutdown and does not invoke quitAndInstall if shutdown races prepareForUpdateQuit', async () => {
    const ops = new BackupOperationsCoordinator()
    let sawAbort = false
    const active = ops.runVerification({
      snapshotId: '2026-12-27T05-00-00-000Z_1111aaaa',
      execute: async ({ signal }) => {
        await new Promise<void>((resolve) => {
          signal.addEventListener('abort', () => {
            sawAbort = true
            resolve()
          })
        })
      }
    })

    await ops.shutdown()
    await active
    expect(sawAbort).toBe(true)

    const adapter = new FakeUpdaterAdapter()
    const prepStarted = deferred()
    const prepRelease = deferred()
    const updater = new UpdateCoordinator({
      adapter,
      currentVersion: '0.1.4',
      isPackaged: false,
      env: { PV_UPDATE_FEED_URL: 'https://updates.example.test/pv' },
      prepareForUpdateQuit: async () => {
        prepStarted.resolve()
        await prepRelease.promise
      }
    })

    await updater.checkForUpdates()
    updater.installUpdateNow()
    await prepStarted.promise
    updater.shutdown()
    prepRelease.resolve()
    await updater.waitForPendingWork()

    // Because shutdown happened during prepareForUpdateQuit, quitAndInstall MUST NOT fire.
    expect(adapter.quitAndInstallCalls).toBe(0)
  })

  it('rejects nested parent-child restore target directories on Windows', async () => {
    const ops = new BackupOperationsCoordinator()
    const root = makeTempDir('pv-ws4-nested-')
    const parentTarget = join(root, 'restore-root')
    const nestedTarget = join(parentTarget, 'sub-folder')
    const gate = deferred()

    const first = ops.runRestore({
      snapshotId: '2026-12-27T06-00-00-000Z_aaaa1111',
      targetProfileDir: parentTarget,
      targetVaultDir: null,
      execute: async () => {
        await gate.promise
        return 'parent-ok'
      }
    })

    await expect(
      ops.runRestore({
        snapshotId: '2026-12-27T06-01-00-000Z_bbbb2222',
        targetProfileDir: nestedTarget,
        targetVaultDir: null,
        execute: async () => 'nested-should-fail'
      })
    ).rejects.toThrow(/already using this folder or a nested folder/i)

    gate.resolve()
    expect(await first).toBe('parent-ok')
  })

  it('sets requiresRestart and keeps updateInstallPending when quitAndInstall throws after teardown', async () => {
    const ops = new BackupOperationsCoordinator()
    const adapter = new FakeUpdaterAdapter()
    adapter.quitAndInstall = () => {
      throw new Error('installer launch failed')
    }
    const updater = new UpdateCoordinator({
      adapter,
      currentVersion: '0.1.4',
      isPackaged: false,
      env: { PV_UPDATE_FEED_URL: 'https://updates.example.test/pv' },
      backupOperationsDrain: ops,
      prepareForUpdateQuit: async () => {}
    })

    await updater.checkForUpdates()
    updater.installUpdateNow()
    await updater.waitForPendingWork()

    expect(updater.getState().phase).toBe('error')
    expect(updater.getState().requiresRestart).toBe(true)
    expect(updater.getState().errorMessage).toMatch(/Close and reopen Personal Vault/i)
    expect(ops.isUpdateInstallPending()).toBe(true)
    updater.shutdown()
  })
})
