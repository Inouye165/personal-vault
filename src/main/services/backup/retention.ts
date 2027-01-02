/**
 * Personal Vault — Safe Recovery-Point Retention Policy, Preview & Guarded Prune
 *
 * Safety invariants:
 * - Default policy is strictly `mode: 'keep_all'` — ZERO automatic deletion.
 * - `previewRecoveryPointRetention()` is purely read-only and never modifies any file.
 * - The newest verified usable recovery point is ALWAYS protected.
 * - Manually protected snapshot IDs are ALWAYS protected.
 * - If ANY snapshot manifest is missing, corrupt, incomplete, or locked without a key,
 *   the preview fails closed (`canSafelyPrune: false`, `reclaimableUncertain: true`) so
 *   shared deduplicated objects can never be mistakenly deleted.
 * - `executeRetentionPrune()` requires `userConfirmed: true`, refuses `mode: 'keep_all'`,
 *   refuses while any backup/restore/verify/self-test operation is active, removes snapshot
 *   completion markers/manifests strictly BEFORE removing zero-refcount objects, and
 *   never deletes outside the validated backup repository boundary.
 */

import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync } from 'node:fs'
import { lstat as lstatAsync, readdir as readdirAsync } from 'node:fs/promises'
import { join } from 'node:path'
import {
  BackupRepositoryIdentityV1Schema,
  BackupSnapshotCompleteMarkerV1Schema,
  BackupSnapshotManifestV1Schema,
  isValidBackupSnapshotId,
  type BackupChunkRef,
  type BackupRepositoryIdentityV1,
  type BackupSnapshotManifestV1
} from '../../../shared/validation/backup-schemas'
import { Aes256GcmObjectCodec } from './codec'
import { assertContainedBackupReadPath, resolveValidatedLocalBackupRepoDir } from './containment'
import {
  BACKUP_OBJECTS_DIR,
  BACKUP_REPO_IDENTITY_FILE,
  BACKUP_SNAPSHOT_COMPLETE_FILE,
  BACKUP_SNAPSHOT_ENCRYPTED_MANIFEST_FILE,
  BACKUP_SNAPSHOT_IN_PROGRESS_FILE,
  BACKUP_SNAPSHOT_MANIFEST_FILE,
  BACKUP_SNAPSHOTS_DIR
} from './transport'

export type BackupRetentionMode = 'keep_all' | 'gfs_tiered'

export interface BackupRetentionPolicy {
  readonly mode: BackupRetentionMode
  /** Number of newest complete recovery points to always keep (min 1). */
  readonly keepRecentCount: number
  /** Keep newest recovery point per calendar day (UTC) for this many days. */
  readonly keepDailyDays: number
  /** Keep newest recovery point per ISO week for this many weeks. */
  readonly keepWeeklyWeeks: number
  /** Keep newest recovery point per calendar month (UTC) for this many months. */
  readonly keepMonthlyMonths: number
  /** Snapshot IDs explicitly pinned/protected by the user. */
  readonly protectedSnapshotIds: readonly string[]
}

export const DEFAULT_BACKUP_RETENTION_POLICY: BackupRetentionPolicy = {
  mode: 'keep_all',
  keepRecentCount: 5,
  keepDailyDays: 30,
  keepWeeklyWeeks: 12,
  keepMonthlyMonths: 12,
  protectedSnapshotIds: []
}

export type RetentionProtectionReason =
  | 'keep_all_policy'
  | 'newest_verified'
  | 'manually_protected'
  | 'recent_window'
  | 'daily_tier'
  | 'weekly_tier'
  | 'monthly_tier'
  | 'incomplete_or_unreadable'

export interface RetentionSnapshotEvaluation {
  readonly snapshotId: string
  readonly createdAtMs: number
  readonly isComplete: boolean
  readonly isVerified: boolean
  readonly isEncrypted: boolean
  readonly manifestBytes: number
  readonly decision: 'retain' | 'remove'
  readonly reasons: readonly RetentionProtectionReason[]
  readonly exclusiveReclaimableBytes: number
}

export interface RetentionPreviewResult {
  readonly backupRepoDir: string
  readonly policy: BackupRetentionPolicy
  readonly recoveryPointCount: number
  readonly totalPhysicalBytes: number
  readonly objectsBytes: number
  readonly snapshotsBytes: number
  readonly estimatedReclaimableBytes: number
  readonly reclaimableUncertain: boolean
  readonly canSafelyPrune: boolean
  readonly blockingReason: string | null
  readonly retainedSnapshots: readonly RetentionSnapshotEvaluation[]
  readonly proposedRemovalSnapshots: readonly RetentionSnapshotEvaluation[]
  readonly sharedObjectCount: number
  readonly unreferencedObjectCount: number
}

export interface RetentionPruneResult {
  readonly deletedSnapshotIds: readonly string[]
  readonly deletedObjectIds: readonly string[]
  readonly reclaimedBytes: number
  readonly preservedSnapshotIds: readonly string[]
}

function collectManifestObjectIds(manifest: BackupSnapshotManifestV1): Set<string> {
  const ids = new Set<string>()
  const addChunks = (chunks: readonly BackupChunkRef[]) => {
    for (const c of chunks) ids.add(c.objectId.toLowerCase())
  }
  addChunks(manifest.catalogFile.chunks)
  if (manifest.annotations) {
    addChunks(manifest.annotations.ownerMarkerFile.chunks)
    addChunks(manifest.annotations.journalFile.chunks)
  }
  if (manifest.vault) {
    addChunks(manifest.vault.identityFile.chunks)
    for (const copy of manifest.vault.copies) {
      addChunks(copy.payloadFile.chunks)
      addChunks(copy.manifestFile.chunks)
    }
  }
  return ids
}

const YIELD_INTERVAL = 256

async function dirSizeWalkAsync(root: string): Promise<number> {
  let total = 0
  let visited = 0
  const stack = [root]
  while (stack.length > 0) {
    const dir = stack.pop()!
    let entries: import('node:fs').Dirent[]
    try {
      entries = await readdirAsync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const ent of entries) {
      if (ent.isSymbolicLink()) continue
      const abs = join(dir, ent.name)
      if (ent.isDirectory()) {
        stack.push(abs)
      } else if (ent.isFile()) {
        try {
          total += (await lstatAsync(abs)).size
        } catch {
          // ignore vanished entries
        }
      }
      visited += 1
      if (visited % YIELD_INTERVAL === 0) {
        await new Promise<void>((resolve) => setImmediate(resolve))
      }
    }
  }
  return total
}

async function indexObjectsAsync(
  objectsDir: string
): Promise<Map<string, { path: string; bytes: number }>> {
  const map = new Map<string, { path: string; bytes: number }>()
  let visited = 0
  const stack = [objectsDir]
  while (stack.length > 0) {
    const dir = stack.pop()!
    let entries: import('node:fs').Dirent[]
    try {
      entries = await readdirAsync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const ent of entries) {
      if (ent.isSymbolicLink()) continue
      const abs = join(dir, ent.name)
      if (ent.isDirectory()) {
        stack.push(abs)
      } else if (ent.isFile() && ent.name.endsWith('.pvchunk')) {
        try {
          const st = await lstatAsync(abs)
          if (st.isFile() && !st.isSymbolicLink()) {
            const id = ent.name.slice(0, -'.pvchunk'.length).toLowerCase()
            map.set(id, { path: abs, bytes: st.size })
          }
        } catch {
          // ignore vanished entries
        }
      }
      visited += 1
      if (visited % YIELD_INTERVAL === 0) {
        await new Promise<void>((resolve) => setImmediate(resolve))
      }
    }
  }
  return map
}

function dayBucketUtc(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10)
}

function monthBucketUtc(ms: number): string {
  return new Date(ms).toISOString().slice(0, 7)
}

function weekBucketUtc(ms: number): string {
  const d = new Date(ms)
  const utc = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()))
  const day = utc.getUTCDay() || 7
  utc.setUTCDate(utc.getUTCDate() + 4 - day)
  const yearStart = new Date(Date.UTC(utc.getUTCFullYear(), 0, 1))
  const weekNo = Math.ceil(((utc.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7)
  return `${utc.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`
}

function readRepositoryIdentity(canonicalRepoDir: string): BackupRepositoryIdentityV1 | null {
  const repoPath = assertContainedBackupReadPath(
    canonicalRepoDir,
    [BACKUP_REPO_IDENTITY_FILE],
    'file',
    { allowMissing: true }
  )
  if (!repoPath) return null
  try {
    return BackupRepositoryIdentityV1Schema.parse(JSON.parse(readFileSync(repoPath, 'utf8')))
  } catch {
    return null
  }
}

async function tryReadSnapshotManifest(options: {
  readonly canonicalRepoDir: string
  readonly snapshotId: string
  readonly repositoryIdentity: BackupRepositoryIdentityV1 | null
  readonly codec: Aes256GcmObjectCodec | null
}): Promise<{
  readonly manifest: BackupSnapshotManifestV1 | null
  readonly isComplete: boolean
  readonly isEncrypted: boolean
  readonly createdAtMs: number
  readonly manifestDirBytes: number
  readonly unreadableReason: string | null
}> {
  const snapDir = assertContainedBackupReadPath(
    options.canonicalRepoDir,
    [BACKUP_SNAPSHOTS_DIR, options.snapshotId],
    'dir',
    { allowMissing: true }
  )
  if (!snapDir) {
    return {
      manifest: null,
      isComplete: false,
      isEncrypted: false,
      createdAtMs: 0,
      manifestDirBytes: 0,
      unreadableReason: 'snapshot directory missing'
    }
  }
  const manifestDirBytes = await dirSizeWalkAsync(snapDir)
  const expectedEncrypted = options.repositoryIdentity?.encryptionMode === 'aes-256-gcm-v1'
  const fallbackMtimeMs = (): number => {
    try {
      return statSync(snapDir).mtimeMs
    } catch {
      return 0
    }
  }

  try {
    // Reject snapshots with an active in-progress marker (crash-window safety).
    const inProgressPath = assertContainedBackupReadPath(
      options.canonicalRepoDir,
      [BACKUP_SNAPSHOTS_DIR, options.snapshotId, BACKUP_SNAPSHOT_IN_PROGRESS_FILE],
      'file',
      { allowMissing: true }
    )
    if (inProgressPath) {
      return {
        manifest: null,
        isComplete: false,
        isEncrypted: expectedEncrypted,
        createdAtMs: fallbackMtimeMs(),
        manifestDirBytes,
        unreadableReason: 'snapshot has an incomplete in-progress marker'
      }
    }

    const completePath = assertContainedBackupReadPath(
      options.canonicalRepoDir,
      [BACKUP_SNAPSHOTS_DIR, options.snapshotId, BACKUP_SNAPSHOT_COMPLETE_FILE],
      'file',
      { allowMissing: true }
    )
    const completeMarker = completePath
      ? BackupSnapshotCompleteMarkerV1Schema.parse(JSON.parse(readFileSync(completePath, 'utf8')))
      : null
    if (completeMarker) {
      if (completeMarker.snapshotId !== options.snapshotId) {
        return {
          manifest: null,
          isComplete: false,
          isEncrypted: expectedEncrypted,
          createdAtMs: fallbackMtimeMs(),
          manifestDirBytes,
          unreadableReason: 'complete.json snapshotId mismatch'
        }
      }
      if (
        options.repositoryIdentity &&
        (completeMarker.repositoryId !== options.repositoryIdentity.repositoryId ||
          completeMarker.encryptionMode !== options.repositoryIdentity.encryptionMode)
      ) {
        return {
          manifest: null,
          isComplete: false,
          isEncrypted: expectedEncrypted,
          createdAtMs: fallbackMtimeMs(),
          manifestDirBytes,
          unreadableReason: 'complete.json repository or encryption mode mismatch'
        }
      }
    }

    const isComplete = completeMarker !== null
    const expectedManifestFile = expectedEncrypted
      ? BACKUP_SNAPSHOT_ENCRYPTED_MANIFEST_FILE
      : BACKUP_SNAPSHOT_MANIFEST_FILE
    const manifestPath = assertContainedBackupReadPath(
      options.canonicalRepoDir,
      [BACKUP_SNAPSHOTS_DIR, options.snapshotId, expectedManifestFile],
      'file',
      { allowMissing: true }
    )
    if (!manifestPath) {
      return {
        manifest: null,
        isComplete: false,
        isEncrypted: expectedEncrypted,
        createdAtMs: fallbackMtimeMs(),
        manifestDirBytes,
        unreadableReason: 'snapshot manifest missing'
      }
    }

    let storedManifestBytes: Buffer
    let rawJson: string
    if (expectedEncrypted) {
      if (!options.codec) {
        return {
          manifest: null,
          isComplete,
          isEncrypted: true,
          createdAtMs: statSync(manifestPath).mtimeMs,
          manifestDirBytes,
          unreadableReason: 'encrypted manifest requires recovery key to verify shared objects'
        }
      }
      storedManifestBytes = readFileSync(manifestPath)
      const decrypted = await options.codec.decodeManifest(storedManifestBytes, options.snapshotId)
      rawJson = decrypted.toString('utf8')
    } else {
      storedManifestBytes = readFileSync(manifestPath)
      rawJson = storedManifestBytes.toString('utf8')
    }

    if (completeMarker) {
      const actualSha = createHash('sha256').update(storedManifestBytes).digest('hex').toLowerCase()
      if (actualSha !== completeMarker.manifestSha256.toLowerCase()) {
        return {
          manifest: null,
          isComplete: false,
          isEncrypted: expectedEncrypted,
          createdAtMs: fallbackMtimeMs(),
          manifestDirBytes,
          unreadableReason: 'snapshot manifest SHA-256 does not match complete.json'
        }
      }
    }

    const parsed = BackupSnapshotManifestV1Schema.parse(JSON.parse(rawJson))
    if (
      options.repositoryIdentity &&
      parsed.repositoryId !== options.repositoryIdentity.repositoryId
    ) {
      return {
        manifest: null,
        isComplete: false,
        isEncrypted: expectedEncrypted,
        createdAtMs: fallbackMtimeMs(),
        manifestDirBytes,
        unreadableReason: 'snapshot manifest repositoryId mismatch'
      }
    }
    const parsedMs = parsed.createdAtMs
    return {
      manifest: parsed,
      isComplete,
      isEncrypted: expectedEncrypted,
      createdAtMs: Number.isFinite(parsedMs) ? parsedMs : 0,
      manifestDirBytes,
      unreadableReason: null
    }
  } catch (err) {
    return {
      manifest: null,
      isComplete: false,
      isEncrypted: expectedEncrypted,
      createdAtMs: fallbackMtimeMs(),
      manifestDirBytes,
      unreadableReason: err instanceof Error ? err.message : 'manifest unreadable or corrupt'
    }
  }
}

async function tryUnlockRepositoryCodec(
  repositoryIdentity: BackupRepositoryIdentityV1 | null,
  recoverySecret?: string
): Promise<Aes256GcmObjectCodec | null> {
  if (!recoverySecret || !repositoryIdentity) return null
  if (repositoryIdentity.encryptionMode !== 'aes-256-gcm-v1' || !repositoryIdentity.encryption) {
    return null
  }
  try {
    return await Aes256GcmObjectCodec.unlockFromRepository({
      repositoryId: repositoryIdentity.repositoryId,
      encryption: repositoryIdentity.encryption,
      recoverySecret
    })
  } catch {
    return null
  }
}

export interface PreviewRetentionOptions {
  readonly backupRepoDir: string
  readonly policy?: Partial<BackupRetentionPolicy>
  readonly verifiedSnapshotIds?: ReadonlySet<string>
  readonly recoverySecret?: string
  readonly nowMs?: number
  readonly hasActiveOperation?: boolean
}

export async function previewRecoveryPointRetention(
  options: PreviewRetentionOptions
): Promise<RetentionPreviewResult> {
  const policy: BackupRetentionPolicy = {
    mode: options.policy?.mode ?? DEFAULT_BACKUP_RETENTION_POLICY.mode,
    keepRecentCount: Math.max(
      1,
      Math.floor(options.policy?.keepRecentCount ?? DEFAULT_BACKUP_RETENTION_POLICY.keepRecentCount)
    ),
    keepDailyDays: Math.max(
      0,
      Math.floor(options.policy?.keepDailyDays ?? DEFAULT_BACKUP_RETENTION_POLICY.keepDailyDays)
    ),
    keepWeeklyWeeks: Math.max(
      0,
      Math.floor(options.policy?.keepWeeklyWeeks ?? DEFAULT_BACKUP_RETENTION_POLICY.keepWeeklyWeeks)
    ),
    keepMonthlyMonths: Math.max(
      0,
      Math.floor(
        options.policy?.keepMonthlyMonths ?? DEFAULT_BACKUP_RETENTION_POLICY.keepMonthlyMonths
      )
    ),
    protectedSnapshotIds: options.policy?.protectedSnapshotIds ?? []
  }

  const validatedRepo = resolveValidatedLocalBackupRepoDir(options.backupRepoDir)
  if (!validatedRepo.exists) {
    return {
      backupRepoDir: validatedRepo.canonicalDir,
      policy,
      recoveryPointCount: 0,
      totalPhysicalBytes: 0,
      objectsBytes: 0,
      snapshotsBytes: 0,
      estimatedReclaimableBytes: 0,
      reclaimableUncertain: false,
      canSafelyPrune: false,
      blockingReason: 'Backup destination folder does not exist or is disconnected.',
      retainedSnapshots: [],
      proposedRemovalSnapshots: [],
      sharedObjectCount: 0,
      unreferencedObjectCount: 0
    }
  }

  const canonicalRepoDir = validatedRepo.canonicalDir
  const repositoryIdentity = readRepositoryIdentity(canonicalRepoDir)
  const objectsDir = assertContainedBackupReadPath(canonicalRepoDir, [BACKUP_OBJECTS_DIR], 'dir', {
    allowMissing: true
  })
  const snapshotsDir = assertContainedBackupReadPath(
    canonicalRepoDir,
    [BACKUP_SNAPSHOTS_DIR],
    'dir',
    { allowMissing: true }
  )
  const objectMap = objectsDir
    ? await indexObjectsAsync(objectsDir)
    : new Map<string, { path: string; bytes: number }>()
  const objectsBytes = Array.from(objectMap.values()).reduce((s, o) => s + o.bytes, 0)
  const snapshotsBytes = snapshotsDir ? await dirSizeWalkAsync(snapshotsDir) : 0
  const totalPhysicalBytes = objectsBytes + snapshotsBytes

  const loaded: Array<{
    snapshotId: string
    createdAtMs: number
    isComplete: boolean
    isVerified: boolean
    isEncrypted: boolean
    manifestDirBytes: number
    objectIds: Set<string> | null
    unreadableReason: string | null
  }> = []
  let hasUnexpectedSnapshotEntry = false

  const codec = await tryUnlockRepositoryCodec(repositoryIdentity, options.recoverySecret)
  try {
    if (snapshotsDir && existsSync(snapshotsDir)) {
      for (const ent of readdirSync(snapshotsDir, { withFileTypes: true })) {
        if (!ent.isDirectory() || ent.isSymbolicLink() || !isValidBackupSnapshotId(ent.name)) {
          hasUnexpectedSnapshotEntry = true
          continue
        }
        const parsed = await tryReadSnapshotManifest({
          canonicalRepoDir,
          snapshotId: ent.name,
          repositoryIdentity,
          codec
        })
        loaded.push({
          snapshotId: ent.name,
          createdAtMs: parsed.createdAtMs,
          isComplete: parsed.isComplete,
          isVerified: Boolean(options.verifiedSnapshotIds?.has(ent.name)),
          isEncrypted: parsed.isEncrypted,
          manifestDirBytes: parsed.manifestDirBytes,
          objectIds: parsed.manifest ? collectManifestObjectIds(parsed.manifest) : null,
          unreadableReason: parsed.unreadableReason
        })
      }
    }
  } finally {
    codec?.dispose()
  }

  loaded.sort((a, b) => b.createdAtMs - a.createdAtMs || b.snapshotId.localeCompare(a.snapshotId))

  const hasUnreadable =
    !repositoryIdentity || hasUnexpectedSnapshotEntry || loaded.some((s) => s.objectIds === null)
  const protectedSet = new Set(policy.protectedSnapshotIds)
  const nowMs = options.nowMs ?? Date.now()
  const reasonsById = new Map<string, Set<RetentionProtectionReason>>()
  const addReason = (id: string, reason: RetentionProtectionReason) => {
    let set = reasonsById.get(id)
    if (!set) {
      set = new Set()
      reasonsById.set(id, set)
    }
    set.add(reason)
  }

  // Always protect newest verified complete snapshot (or newest complete if none marked verified).
  const newestVerified =
    loaded.find((s) => s.isComplete && s.isVerified && s.objectIds !== null) ??
    loaded.find((s) => s.isComplete && s.objectIds !== null) ??
    loaded[0]
  if (newestVerified) addReason(newestVerified.snapshotId, 'newest_verified')

  for (const snap of loaded) {
    if (policy.mode === 'keep_all') addReason(snap.snapshotId, 'keep_all_policy')
    if (protectedSet.has(snap.snapshotId)) addReason(snap.snapshotId, 'manually_protected')
    if (snap.objectIds === null || !snap.isComplete) {
      addReason(snap.snapshotId, 'incomplete_or_unreadable')
    }
  }

  if (policy.mode === 'gfs_tiered') {
    const completeList = loaded.filter((s) => s.isComplete && s.objectIds !== null)
    for (let i = 0; i < Math.min(policy.keepRecentCount, completeList.length); i++) {
      addReason(completeList[i]!.snapshotId, 'recent_window')
    }

    const dailyCutoff = nowMs - policy.keepDailyDays * 86_400_000
    const weeklyCutoff = nowMs - policy.keepWeeklyWeeks * 7 * 86_400_000
    const monthlyCutoff = nowMs - policy.keepMonthlyMonths * 31 * 86_400_000
    const seenDays = new Set<string>()
    const seenWeeks = new Set<string>()
    const seenMonths = new Set<string>()

    for (const snap of completeList) {
      if (policy.keepDailyDays > 0 && snap.createdAtMs >= dailyCutoff) {
        const dKey = dayBucketUtc(snap.createdAtMs)
        if (!seenDays.has(dKey)) {
          seenDays.add(dKey)
          addReason(snap.snapshotId, 'daily_tier')
        }
      }
      if (policy.keepWeeklyWeeks > 0 && snap.createdAtMs >= weeklyCutoff) {
        const wKey = weekBucketUtc(snap.createdAtMs)
        if (!seenWeeks.has(wKey)) {
          seenWeeks.add(wKey)
          addReason(snap.snapshotId, 'weekly_tier')
        }
      }
      if (policy.keepMonthlyMonths > 0 && snap.createdAtMs >= monthlyCutoff) {
        const mKey = monthBucketUtc(snap.createdAtMs)
        if (!seenMonths.has(mKey)) {
          seenMonths.add(mKey)
          addReason(snap.snapshotId, 'monthly_tier')
        }
      }
    }
  }

  // Reference counting across ALL snapshots (retained vs proposed removal)
  const retainedObjIds = new Set<string>()
  const totalRefCount = new Map<string, number>()
  for (const snap of loaded) {
    if (!snap.objectIds) continue
    const isRetained = (reasonsById.get(snap.snapshotId)?.size ?? 0) > 0
    for (const id of snap.objectIds) {
      totalRefCount.set(id, (totalRefCount.get(id) ?? 0) + 1)
      if (isRetained) retainedObjIds.add(id)
    }
  }

  let sharedObjectCount = 0
  let unreferencedObjectCount = 0
  for (const id of objectMap.keys()) {
    const refs = totalRefCount.get(id) ?? 0
    if (refs === 0) unreferencedObjectCount += 1
    else if (refs > 1) sharedObjectCount += 1
  }

  const retainedSnapshots: RetentionSnapshotEvaluation[] = []
  const proposedRemovalSnapshots: RetentionSnapshotEvaluation[] = []
  const removedOnlyObjects = new Set<string>()

  for (const snap of loaded) {
    const reasons = Array.from(reasonsById.get(snap.snapshotId) ?? [])
    const isRetained = reasons.length > 0
    let exclusiveReclaimableBytes = 0
    if (!isRetained && snap.objectIds && !hasUnreadable) {
      exclusiveReclaimableBytes += snap.manifestDirBytes
      for (const id of snap.objectIds) {
        if (!retainedObjIds.has(id)) {
          exclusiveReclaimableBytes += objectMap.get(id)?.bytes ?? 0
          removedOnlyObjects.add(id)
        }
      }
    }
    const evalRow: RetentionSnapshotEvaluation = {
      snapshotId: snap.snapshotId,
      createdAtMs: snap.createdAtMs,
      isComplete: snap.isComplete,
      isVerified: snap.isVerified,
      isEncrypted: snap.isEncrypted,
      manifestBytes: snap.manifestDirBytes,
      decision: isRetained ? 'retain' : 'remove',
      reasons,
      exclusiveReclaimableBytes
    }
    if (isRetained) retainedSnapshots.push(evalRow)
    else proposedRemovalSnapshots.push(evalRow)
  }

  let estimatedReclaimableBytes = 0
  if (!hasUnreadable) {
    for (const id of removedOnlyObjects) {
      estimatedReclaimableBytes += objectMap.get(id)?.bytes ?? 0
    }
    for (const snap of proposedRemovalSnapshots) {
      estimatedReclaimableBytes += snap.manifestBytes
    }
  }

  let blockingReason: string | null = null
  if (options.hasActiveOperation) {
    blockingReason = 'A backup, restore, or verification operation is currently running.'
  } else if (policy.mode === 'keep_all') {
    blockingReason = 'Retention policy is set to keep all recovery points.'
  } else if (hasUnreadable) {
    blockingReason =
      'One or more recovery points are unreadable, corrupt, or locked without a recovery key; cleanup is blocked to protect shared files.'
  }

  return {
    backupRepoDir: canonicalRepoDir,
    policy,
    recoveryPointCount: loaded.length,
    totalPhysicalBytes,
    objectsBytes,
    snapshotsBytes,
    estimatedReclaimableBytes,
    reclaimableUncertain: hasUnreadable,
    canSafelyPrune:
      !options.hasActiveOperation &&
      policy.mode === 'gfs_tiered' &&
      !hasUnreadable &&
      proposedRemovalSnapshots.length > 0,
    blockingReason,
    retainedSnapshots,
    proposedRemovalSnapshots,
    sharedObjectCount,
    unreferencedObjectCount
  }
}

export interface ExecuteRetentionPruneOptions extends PreviewRetentionOptions {
  readonly userConfirmed: boolean
}

export async function executeRetentionPrune(
  options: ExecuteRetentionPruneOptions
): Promise<RetentionPruneResult> {
  if (options.userConfirmed !== true) {
    throw new Error('Explicit user confirmation is required before deleting any recovery points.')
  }
  if (options.hasActiveOperation) {
    throw new Error('A backup, restore, or verification operation is currently running.')
  }
  const preview = await previewRecoveryPointRetention(options)
  if (!preview.canSafelyPrune) {
    throw new Error(
      preview.blockingReason ?? 'Recovery-point cleanup cannot proceed safely right now.'
    )
  }

  const canonicalRepoDir = preview.backupRepoDir
  const repositoryIdentity = readRepositoryIdentity(canonicalRepoDir)
  const objectsDir = assertContainedBackupReadPath(canonicalRepoDir, [BACKUP_OBJECTS_DIR], 'dir', {
    allowMissing: true
  })
  const objectMap = objectsDir
    ? await indexObjectsAsync(objectsDir)
    : new Map<string, { path: string; bytes: number }>()
  const codec = await tryUnlockRepositoryCodec(repositoryIdentity, options.recoverySecret)
  const retainedObjIds = new Set<string>()
  const deletedSnapshotIds: string[] = []
  const deletedObjectIds: string[] = []
  let reclaimedBytes = 0
  const candidateObjectIds = new Set<string>()

  try {
    for (const snap of preview.retainedSnapshots) {
      const parsed = await tryReadSnapshotManifest({
        canonicalRepoDir,
        snapshotId: snap.snapshotId,
        repositoryIdentity,
        codec
      })
      if (!parsed.manifest) {
        throw new Error(
          `Aborted retention cleanup: retained snapshot "${snap.snapshotId}" became unreadable.`
        )
      }
      for (const id of collectManifestObjectIds(parsed.manifest)) {
        retainedObjIds.add(id)
      }
    }

    // Phase 1: Collect candidate objects and remove proposed snapshot dirs BEFORE deleting objects.
    for (const snap of preview.proposedRemovalSnapshots) {
      if (!isValidBackupSnapshotId(snap.snapshotId)) continue
      const parsed = await tryReadSnapshotManifest({
        canonicalRepoDir,
        snapshotId: snap.snapshotId,
        repositoryIdentity,
        codec
      })
      if (!parsed.manifest) {
        continue
      }
      for (const id of collectManifestObjectIds(parsed.manifest)) {
        if (!retainedObjIds.has(id)) candidateObjectIds.add(id)
      }
      const snapDir = assertContainedBackupReadPath(
        canonicalRepoDir,
        [BACKUP_SNAPSHOTS_DIR, snap.snapshotId],
        'dir',
        { allowMissing: true }
      )
      if (snapDir) {
        reclaimedBytes += snap.manifestBytes
        // Remove completion marker first so interrupted prune never looks like a complete snapshot.
        const completePath = assertContainedBackupReadPath(
          canonicalRepoDir,
          [BACKUP_SNAPSHOTS_DIR, snap.snapshotId, BACKUP_SNAPSHOT_COMPLETE_FILE],
          'file',
          { allowMissing: true }
        )
        if (completePath) unlinkSync(completePath)
        rmSync(snapDir, { recursive: true, force: true })
        deletedSnapshotIds.push(snap.snapshotId)
      }
    }
  } finally {
    codec?.dispose()
  }

  // Phase 2: Delete ONLY verified zero-refcount objects strictly outside every retained manifest.
  if (objectsDir) {
    for (const id of candidateObjectIds) {
      if (retainedObjIds.has(id)) continue
      const entry = objectMap.get(id)
      if (!entry) continue
      const relSegments = entry.path
        .slice(objectsDir.length + 1)
        .split(/[/\\]/)
        .filter(Boolean)
      const contained = assertContainedBackupReadPath(
        canonicalRepoDir,
        [BACKUP_OBJECTS_DIR, ...relSegments],
        'file',
        { allowMissing: true }
      )
      if (!contained) continue
      try {
        unlinkSync(contained)
        reclaimedBytes += entry.bytes
        deletedObjectIds.push(id)
      } catch {
        // fail safely if object vanished or is locked
      }
    }
  }

  return {
    deletedSnapshotIds,
    deletedObjectIds,
    reclaimedBytes,
    preservedSnapshotIds: preview.retainedSnapshots.map((s) => s.snapshotId)
  }
}
