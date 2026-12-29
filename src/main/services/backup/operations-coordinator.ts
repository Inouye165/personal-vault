/**
 * Personal Vault — Audit Remediation Batch 1 (WS3 & WS4)
 * BackupOperationsCoordinator
 *
 * Centralizes lifecycle tracking, target-overlap locking, progress emission,
 * cooperative cancellation (with deterministic cleanup), update-install drain,
 * and shutdown safety for:
 * - Local restore
 * - Google Drive restore
 * - Catalog recovery from vault manifests
 * - Backup verification
 */

import { randomUUID } from 'node:crypto'
import { isSameOrDescendantPath, normalizePathForLookup } from '../catalog/path-normalization'
import {
  cleanupInterruptedCatalogRecoveryTargetAsync,
  inspectRecoveredProfileStatus
} from './catalog-recovery'
import { BackupRestoreError, CatalogRecoveryError } from './errors'
import { cleanupInterruptedRestoreTargetAsync, inspectRestoredProfileStatus } from './restore'

export type BackupOperationKind = 'restore' | 'recovery' | 'verify' | 'self_test'

interface TrackedOperation {
  readonly id: string
  readonly kind: BackupOperationKind
  readonly label: string
  readonly abortController: AbortController
  readonly targetPaths: readonly string[]
  readonly restoreTargets?: {
    readonly targetProfileDir: string
    readonly targetVaultDir: string | null
    readonly restoreJobId: string
  }
  readonly recoveryTargets?: {
    readonly targetProfileDir: string
    readonly recoveryJobId: string
  }
  cancelRequested: boolean
  cleanedUp: boolean
  readonly promise: Promise<void>
  resolveSettled: () => void
}

export interface BackupOperationsCancelResult {
  readonly cancelled: boolean
  readonly cleanedUp: boolean
  readonly runId?: string | null
  readonly message: string
}

export class BackupOperationsCoordinator {
  private readonly activeOps = new Map<string, TrackedOperation>()
  private readonly activeTargetPaths = new Map<string, number>()
  private readonly drainWaiters = new Set<() => void>()
  private updateInstallPending = false
  private shuttingDown = false

  public isRestoreActive(): boolean {
    for (const op of this.activeOps.values()) {
      if (op.kind === 'restore') return true
    }
    return false
  }

  public isRecoveryActive(): boolean {
    for (const op of this.activeOps.values()) {
      if (op.kind === 'recovery') return true
    }
    return false
  }

  public isVerificationActive(): boolean {
    for (const op of this.activeOps.values()) {
      if (op.kind === 'verify') return true
    }
    return false
  }

  public isSelfTestActive(): boolean {
    for (const op of this.activeOps.values()) {
      if (op.kind === 'self_test') return true
    }
    return false
  }

  public hasActiveOperation(): boolean {
    return this.activeOps.size > 0
  }

  public setUpdateInstallPending(pending: boolean): void {
    this.updateInstallPending = pending
  }

  public isUpdateInstallPending(): boolean {
    return this.updateInstallPending
  }

  public isShuttingDown(): boolean {
    return this.shuttingDown
  }

  public async waitForActiveOperationsToFinish(): Promise<void> {
    while (this.activeOps.size > 0) {
      await new Promise<void>((resolveWait) => {
        const waiter = () => {
          this.drainWaiters.delete(waiter)
          resolveWait()
        }
        this.drainWaiters.add(waiter)
        if (this.activeOps.size === 0) {
          this.drainWaiters.delete(waiter)
          resolveWait()
        }
      })
    }
  }

  private notifyDrainWaiters(): void {
    if (this.activeOps.size === 0) {
      for (const waiter of Array.from(this.drainWaiters)) {
        waiter()
      }
    }
  }

  private assertCanStart(kind: BackupOperationKind, targetPaths: readonly string[]): void {
    if (this.shuttingDown) {
      if (kind === 'self_test') {
        throw new Error('Personal Vault is closing. Try testing your backup after reopening.')
      }
      throw new Error('Personal Vault is closing. Try again after reopening.')
    }
    if (this.updateInstallPending) {
      if (kind === 'restore') {
        throw new Error('Cannot start a restore while an application update is installing.')
      }
      if (kind === 'recovery') {
        throw new Error('Cannot start catalog recovery while an application update is installing.')
      }
      if (kind === 'self_test') {
        throw new Error('Cannot test a backup while an application update is installing.')
      }
      throw new Error('Cannot verify a backup while an application update is installing.')
    }
    for (const incoming of targetPaths) {
      for (const active of this.activeTargetPaths.keys()) {
        if (isSameOrDescendantPath(incoming, active) || isSameOrDescendantPath(active, incoming)) {
          if (kind === 'restore') {
            throw new BackupRestoreError(
              'restore_target_invalid',
              'Another restore or recovery is already using this folder or a nested folder. Choose a different folder or wait for it to finish.'
            )
          }
          if (kind === 'recovery') {
            throw new CatalogRecoveryError(
              'recovery_target_invalid',
              'Another restore or recovery is already using this folder or a nested folder. Choose a different folder or wait for it to finish.'
            )
          }
        }
      }
    }
  }

  private lockTargetPaths(targetPaths: readonly string[]): void {
    for (const pathKey of targetPaths) {
      this.activeTargetPaths.set(pathKey, (this.activeTargetPaths.get(pathKey) ?? 0) + 1)
    }
  }

  private unlockTargetPaths(targetPaths: readonly string[]): void {
    for (const pathKey of targetPaths) {
      const next = (this.activeTargetPaths.get(pathKey) ?? 1) - 1
      if (next <= 0) this.activeTargetPaths.delete(pathKey)
      else this.activeTargetPaths.set(pathKey, next)
    }
  }

  public async runRestore<T>(params: {
    readonly snapshotId: string
    readonly targetProfileDir: string
    readonly targetVaultDir: string | null
    readonly restoreJobId?: string
    readonly execute: (context: {
      readonly restoreJobId: string
      readonly signal: AbortSignal
    }) => Promise<T>
  }): Promise<T> {
    const targetPaths = [
      normalizePathForLookup(params.targetProfileDir),
      ...(params.targetVaultDir ? [normalizePathForLookup(params.targetVaultDir)] : [])
    ]
    this.assertCanStart('restore', targetPaths)

    const restoreJobId = params.restoreJobId ?? randomUUID()
    const abortController = new AbortController()
    let resolveSettled!: () => void
    const promise = new Promise<void>((res) => {
      resolveSettled = res
    })

    const op: TrackedOperation = {
      id: restoreJobId,
      kind: 'restore',
      label: params.snapshotId,
      abortController,
      targetPaths,
      restoreTargets: {
        targetProfileDir: params.targetProfileDir,
        targetVaultDir: params.targetVaultDir,
        restoreJobId
      },
      cancelRequested: false,
      cleanedUp: false,
      promise,
      resolveSettled
    }

    this.activeOps.set(op.id, op)
    this.lockTargetPaths(targetPaths)

    try {
      return await params.execute({
        restoreJobId,
        signal: abortController.signal
      })
    } finally {
      // Run interrupted-target cleanup BEFORE releasing target locks or notifying UpdateCoordinator!
      if (op.cancelRequested && op.restoreTargets) {
        try {
          const status = inspectRestoredProfileStatus(op.restoreTargets.targetProfileDir)
          if (status.status === 'interrupted') {
            await cleanupInterruptedRestoreTargetAsync({
              targetProfileDir: op.restoreTargets.targetProfileDir,
              targetVaultDir: op.restoreTargets.targetVaultDir,
              expectedRestoreJobId: op.restoreTargets.restoreJobId
            })
          }
          op.cleanedUp = true
        } catch {
          op.cleanedUp = false
        }
      }
      this.unlockTargetPaths(targetPaths)
      this.activeOps.delete(op.id)
      resolveSettled()
      this.notifyDrainWaiters()
    }
  }

  public async runCatalogRecovery<T>(params: {
    readonly targetProfileDir: string
    readonly recoveryJobId?: string
    readonly execute: (context: {
      readonly recoveryJobId: string
      readonly signal: AbortSignal
    }) => Promise<T>
  }): Promise<T> {
    const targetPaths = [normalizePathForLookup(params.targetProfileDir)]
    this.assertCanStart('recovery', targetPaths)

    const recoveryJobId = params.recoveryJobId ?? randomUUID()
    const abortController = new AbortController()
    let resolveSettled!: () => void
    const promise = new Promise<void>((res) => {
      resolveSettled = res
    })

    const op: TrackedOperation = {
      id: recoveryJobId,
      kind: 'recovery',
      label: params.targetProfileDir,
      abortController,
      targetPaths,
      recoveryTargets: {
        targetProfileDir: params.targetProfileDir,
        recoveryJobId
      },
      cancelRequested: false,
      cleanedUp: false,
      promise,
      resolveSettled
    }

    this.activeOps.set(op.id, op)
    this.lockTargetPaths(targetPaths)

    try {
      return await params.execute({
        recoveryJobId,
        signal: abortController.signal
      })
    } finally {
      // Run interrupted-target cleanup BEFORE releasing target locks or notifying UpdateCoordinator!
      if (op.cancelRequested && op.recoveryTargets) {
        try {
          const status = inspectRecoveredProfileStatus(op.recoveryTargets.targetProfileDir)
          if (status.status === 'interrupted') {
            await cleanupInterruptedCatalogRecoveryTargetAsync({
              targetProfileDir: op.recoveryTargets.targetProfileDir,
              expectedRecoveryJobId: op.recoveryTargets.recoveryJobId
            })
          }
          op.cleanedUp = true
        } catch {
          op.cleanedUp = false
        }
      }
      this.unlockTargetPaths(targetPaths)
      this.activeOps.delete(op.id)
      resolveSettled()
      this.notifyDrainWaiters()
    }
  }

  public async runVerification<T>(params: {
    readonly snapshotId: string
    readonly execute: (context: {
      readonly verifyId: string
      readonly signal: AbortSignal
    }) => Promise<T>
  }): Promise<T> {
    this.assertCanStart('verify', [])

    const verifyId = randomUUID()
    const abortController = new AbortController()
    let resolveSettled!: () => void
    const promise = new Promise<void>((res) => {
      resolveSettled = res
    })

    const op: TrackedOperation = {
      id: verifyId,
      kind: 'verify',
      label: params.snapshotId,
      abortController,
      targetPaths: [],
      cancelRequested: false,
      cleanedUp: true,
      promise,
      resolveSettled
    }

    this.activeOps.set(op.id, op)

    try {
      return await params.execute({
        verifyId,
        signal: abortController.signal
      })
    } finally {
      this.activeOps.delete(op.id)
      resolveSettled()
      this.notifyDrainWaiters()
    }
  }

  public async cancelRestore(restoreJobId?: string): Promise<BackupOperationsCancelResult> {
    const targets: TrackedOperation[] = []
    for (const op of this.activeOps.values()) {
      if (op.kind === 'restore' && (!restoreJobId || op.id === restoreJobId)) {
        targets.push(op)
      }
    }
    if (targets.length === 0) {
      return {
        cancelled: false,
        cleanedUp: false,
        message: 'No restore is currently running.'
      }
    }

    let cleanedUpAll = true
    for (const op of targets) {
      op.cancelRequested = true
      op.abortController.abort()
      await op.promise.catch(() => undefined)
      if (!op.cleanedUp) {
        cleanedUpAll = false
      }
    }

    return {
      cancelled: true,
      cleanedUp: cleanedUpAll,
      message: cleanedUpAll
        ? 'Restore cancelled. Your existing library hasn’t been changed.'
        : 'Restore cancelled. Some temporary restore files could not be removed automatically, and your existing library hasn’t been changed.'
    }
  }

  public async cancelCatalogRecovery(
    recoveryJobId?: string
  ): Promise<BackupOperationsCancelResult> {
    const targets: TrackedOperation[] = []
    for (const op of this.activeOps.values()) {
      if (op.kind === 'recovery' && (!recoveryJobId || op.id === recoveryJobId)) {
        targets.push(op)
      }
    }
    if (targets.length === 0) {
      return {
        cancelled: false,
        cleanedUp: false,
        message: 'No catalog recovery is currently running.'
      }
    }

    let cleanedUpAll = true
    for (const op of targets) {
      op.cancelRequested = true
      op.abortController.abort()
      await op.promise.catch(() => undefined)
      if (!op.cleanedUp) {
        cleanedUpAll = false
      }
    }

    return {
      cancelled: true,
      cleanedUp: cleanedUpAll,
      message: cleanedUpAll
        ? 'Catalog recovery cancelled. Your vault and existing library haven’t been changed.'
        : 'Catalog recovery cancelled. Some temporary recovery files could not be removed automatically, and your vault hasn’t been changed.'
    }
  }

  public async cancelVerification(snapshotId?: string): Promise<BackupOperationsCancelResult> {
    const targets: TrackedOperation[] = []
    for (const op of this.activeOps.values()) {
      if (op.kind === 'verify' && (!snapshotId || op.label === snapshotId)) {
        targets.push(op)
      }
    }
    if (targets.length === 0) {
      return {
        cancelled: false,
        cleanedUp: false,
        message: 'No backup check is currently running.'
      }
    }
    for (const op of targets) {
      op.cancelRequested = true
      op.abortController.abort()
      await op.promise.catch(() => undefined)
    }
    return {
      cancelled: true,
      cleanedUp: true,
      message: 'Backup check cancelled.'
    }
  }

  public async runSelfTest<T>(params: {
    readonly snapshotId: string
    readonly execute: (context: {
      readonly runId: string
      readonly signal: AbortSignal
    }) => Promise<T>
  }): Promise<T> {
    this.assertCanStart('self_test', [])
    if (this.isSelfTestActive()) {
      throw new Error(
        'Another backup test is already running. Wait for it to finish or cancel it first.'
      )
    }

    const runId = randomUUID()
    const abortController = new AbortController()
    let resolveSettled!: () => void
    const promise = new Promise<void>((res) => {
      resolveSettled = res
    })

    const op: TrackedOperation = {
      id: runId,
      kind: 'self_test',
      label: params.snapshotId,
      abortController,
      targetPaths: [],
      cancelRequested: false,
      cleanedUp: false,
      promise,
      resolveSettled
    }

    this.activeOps.set(op.id, op)
    try {
      const result = await params.execute({
        runId,
        signal: abortController.signal
      })
      if (
        typeof result === 'object' &&
        result !== null &&
        'cleanupVerified' in result &&
        (result as { cleanupVerified?: unknown }).cleanupVerified === true
      ) {
        op.cleanedUp = true
      }
      return result
    } finally {
      this.activeOps.delete(op.id)
      resolveSettled()
      this.notifyDrainWaiters()
    }
  }

  public async cancelSelfTest(runId?: string): Promise<BackupOperationsCancelResult> {
    const targets: TrackedOperation[] = []
    for (const op of this.activeOps.values()) {
      if (op.kind === 'self_test' && (!runId || op.id === runId)) {
        targets.push(op)
      }
    }
    if (targets.length === 0) {
      return {
        cancelled: false,
        cleanedUp: false,
        runId: runId ?? null,
        message: 'No backup test is currently running.'
      }
    }
    let cleanedUpAll = true
    const cancelledRunId = targets[0]!.id
    for (const op of targets) {
      op.cancelRequested = true
      op.abortController.abort()
      await op.promise.catch(() => undefined)
      if (!op.cleanedUp) {
        cleanedUpAll = false
      }
    }
    return {
      cancelled: true,
      cleanedUp: cleanedUpAll,
      runId: cancelledRunId,
      message: cleanedUpAll
        ? 'The backup test was cancelled.'
        : 'The backup test was cancelled, but some temporary files could not be verified as removed.'
    }
  }

  public async shutdown(): Promise<void> {
    this.shuttingDown = true
    const ops = Array.from(this.activeOps.values())
    for (const op of ops) {
      op.abortController.abort()
    }
    await Promise.allSettled(ops.map((op) => op.promise))
  }
}
