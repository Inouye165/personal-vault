/**
 * Personal Vault — BackupSelfTestCoordinator
 *
 * Coordinates isolated "Test my backup" runs with:
 * - Active operation tracking & single-flight conflict prevention
 * - Cooperative user cancellation (`AbortController`)
 * - Live progress event emission
 * - Update-install blocking & drain compatibility
 * - Graceful shutdown cancellation/drain
 * - Destination-change safety check (`isActiveForRepository`)
 * - Startup orphan cleanup (`sweepOrphanSelfTestDirs`)
 */

import { randomUUID } from 'node:crypto'
import type {
  BackupCancelSelfTestResponse,
  BackupSelfTestProgressEvent,
  BackupSelfTestResult
} from '../../../shared/validation/backup-ipc-schemas'
import {
  runIsolatedBackupSelfTest,
  sweepOrphanSelfTestDirs,
  type OrphanSelfTestSweepResult,
  type RunIsolatedBackupSelfTestOptions
} from './self-test'

export interface ActiveSelfTestRun {
  readonly runId: string
  readonly snapshotId: string
  readonly expectedRepositoryId: string | null
  readonly startedAtMs: number
  readonly abortController: AbortController
  cancelRequested: boolean
}

export interface BackupSelfTestCoordinatorOptions {
  readonly onProgress?: (event: BackupSelfTestProgressEvent) => void
  readonly isConflictingBackupActive?: (expectedRepositoryId?: string) => boolean
}

export class BackupSelfTestCoordinator {
  private activeRun: ActiveSelfTestRun | null = null
  private activePromise: Promise<BackupSelfTestResult> | null = null
  private drainWaiters = new Set<() => void>()
  private updateInstallPending = false
  private shuttingDown = false
  private readonly progressListeners = new Set<(event: BackupSelfTestProgressEvent) => void>()
  private readonly isConflictingBackupActive?: (expectedRepositoryId?: string) => boolean

  public constructor(options: BackupSelfTestCoordinatorOptions = {}) {
    if (options.onProgress) {
      this.progressListeners.add(options.onProgress)
    }
    this.isConflictingBackupActive = options.isConflictingBackupActive
  }

  public onProgress(listener: (event: BackupSelfTestProgressEvent) => void): () => void {
    this.progressListeners.add(listener)
    return () => {
      this.progressListeners.delete(listener)
    }
  }

  private emitProgress(event: BackupSelfTestProgressEvent): void {
    for (const listener of this.progressListeners) {
      try {
        listener(event)
      } catch {
        // ignore listener exceptions
      }
    }
  }

  public initialize(userDataDir: string): OrphanSelfTestSweepResult {
    return sweepOrphanSelfTestDirs(userDataDir)
  }

  public isActive(): boolean {
    return this.activeRun !== null
  }

  public isActiveForRepository(repositoryId?: string | null): boolean {
    if (!this.activeRun) return false
    if (!repositoryId) return true
    if (!this.activeRun.expectedRepositoryId) return true
    return this.activeRun.expectedRepositoryId.toLowerCase() === repositoryId.toLowerCase()
  }

  public getActiveRun(): {
    readonly runId: string
    readonly snapshotId: string
    readonly startedAtMs: number
    readonly cancelRequested: boolean
  } | null {
    if (!this.activeRun) return null
    return {
      runId: this.activeRun.runId,
      snapshotId: this.activeRun.snapshotId,
      startedAtMs: this.activeRun.startedAtMs,
      cancelRequested: this.activeRun.cancelRequested
    }
  }

  public setUpdateInstallPending(pending: boolean): void {
    this.updateInstallPending = pending
  }

  public isUpdateInstallPending(): boolean {
    return this.updateInstallPending
  }

  public async waitForCompletion(): Promise<void> {
    while (this.activeRun !== null) {
      await new Promise<void>((resolveWait) => {
        const waiter = () => {
          this.drainWaiters.delete(waiter)
          resolveWait()
        }
        this.drainWaiters.add(waiter)
        if (this.activeRun === null) {
          this.drainWaiters.delete(waiter)
          resolveWait()
        }
      })
    }
  }

  private notifyDrainWaiters(): void {
    if (this.activeRun === null) {
      for (const waiter of Array.from(this.drainWaiters)) {
        waiter()
      }
    }
  }

  public async runSelfTest(
    options: Omit<RunIsolatedBackupSelfTestOptions, 'runId' | 'signal' | 'onProgress'> & {
      readonly runId?: string
      readonly onProgress?: (event: BackupSelfTestProgressEvent) => void
    }
  ): Promise<BackupSelfTestResult> {
    if (this.shuttingDown) {
      throw new Error('Personal Vault is closing. Try testing your backup after reopening.')
    }
    if (this.updateInstallPending) {
      throw new Error('Cannot test a backup while an application update is installing.')
    }
    if (this.activeRun) {
      throw new Error(
        'Another backup test is already running. Wait for it to finish or cancel it first.'
      )
    }
    if (this.isConflictingBackupActive?.(options.expectedRepositoryId)) {
      throw new Error(
        'A backup is currently running for this destination. Wait for it to finish before testing.'
      )
    }

    const runId = options.runId ?? randomUUID()
    const abortController = new AbortController()
    this.activeRun = {
      runId,
      snapshotId: options.snapshotId,
      expectedRepositoryId: options.expectedRepositoryId ?? null,
      startedAtMs: Date.now(),
      abortController,
      cancelRequested: false
    }

    const exec = runIsolatedBackupSelfTest({
      ...options,
      runId,
      signal: abortController.signal,
      onProgress: (ev) => {
        options.onProgress?.(ev)
        this.emitProgress(ev)
      }
    })
    this.activePromise = exec

    try {
      return await exec
    } finally {
      this.activeRun = null
      this.activePromise = null
      this.notifyDrainWaiters()
    }
  }

  public cancelSelfTest(runId?: string): BackupCancelSelfTestResponse {
    if (!this.activeRun) {
      return {
        cancelled: false,
        runId: null,
        message: 'No backup test is currently running.'
      }
    }
    if (runId && this.activeRun.runId !== runId) {
      return {
        cancelled: false,
        runId: this.activeRun.runId,
        message: 'That backup test has already finished.'
      }
    }
    this.activeRun.cancelRequested = true
    this.activeRun.abortController.abort()
    return {
      cancelled: true,
      runId: this.activeRun.runId,
      message: 'Cancelling the backup test and cleaning up temporary files…'
    }
  }

  public async shutdown(): Promise<void> {
    this.shuttingDown = true
    if (this.activeRun) {
      this.activeRun.cancelRequested = true
      this.activeRun.abortController.abort()
      try {
        await this.activePromise
      } catch {
        // shutdown awaits drain cleanly even if test errored
      }
    }
  }
}
