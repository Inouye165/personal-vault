/**
 * Personal Vault — Centralized Safe Backup & Restore Staging Cleanup Policy (AUD-01)
 *
 * Enforces strict containment, canonical identity, job ownership, and symlink/junction
 * rejection before any recursive deletion occurs. Never treats a database-stored path
 * as sufficient authority for deletion.
 */

import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
  type BigIntStats
} from 'node:fs'
import {
  lstat as lstatAsync,
  readdir as readdirAsync,
  realpath as realpathAsync,
  rmdir as rmdirAsync,
  unlink as unlinkAsync
} from 'node:fs/promises'
import { dirname, isAbsolute, join, normalize, resolve } from 'node:path'
import { BackupStagingManifestV1Schema } from '../../../shared/validation/backup-schemas'
import { canonicalizeWithAncestorPolicySync, JournalSecurityError } from '../annotations/journal'
import { isSameOrDescendantPath, normalizePathForLookup } from '../catalog/path-normalization'
import { BackupContainmentError } from './errors'

export const BACKUP_STAGING_DIR_NAME = '.backup-staging'
export const BACKUP_STAGING_ROOT_OWNER_FILE = '.pv-backup-staging-owner.json'

const VALID_JOB_ID_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,126}[A-Za-z0-9_-])?$/
const WINDOWS_RESERVED_NAMES = new Set([
  'con',
  'prn',
  'aux',
  'nul',
  'com1',
  'com2',
  'com3',
  'com4',
  'com5',
  'com6',
  'com7',
  'com8',
  'com9',
  'lpt1',
  'lpt2',
  'lpt3',
  'lpt4',
  'lpt5',
  'lpt6',
  'lpt7',
  'lpt8',
  'lpt9'
])

export type StagingCleanupStatus = 'cleaned' | 'missing' | 'refused' | 'failed'

export type StagingCleanupReason =
  | 'cleaned'
  | 'missing'
  | 'invalid_user_data_dir'
  | 'invalid_job_id'
  | 'invalid_recorded_path'
  | 'recorded_path_mismatch'
  | 'symlink_or_junction_rejected'
  | 'nested_symlink_or_junction'
  | 'not_a_directory'
  | 'outside_staging_root'
  | 'protected_root_overlap'
  | 'ownership_mismatch'
  | 'filesystem_changed_during_cleanup'
  | 'unexpected_file_type'
  | 'io_error'

export interface StagingCleanupResult {
  readonly status: StagingCleanupStatus
  readonly jobId: string
  readonly expectedPath: string | null
  readonly recordedPath: string | null
  readonly reason: StagingCleanupReason
  readonly diagnostic: string
}

export interface SafeCleanupJobStagingParams {
  readonly userDataDir: string
  readonly jobId: string
  readonly expectedSnapshotId?: string | null
  readonly recordedStagingDir?: string | null
  readonly sourceRoots?: readonly string[]
  readonly vaultRoots?: readonly string[]
  readonly activeOrPreservedJobIds?: ReadonlySet<string>
  readonly allowOrphanManifestWithoutJobIdMatch?: boolean
}

export function isValidBackupJobId(jobId: string): boolean {
  if (!jobId || typeof jobId !== 'string') return false
  if (jobId.length > 128) return false
  if (jobId === '.' || jobId === '..' || jobId.includes('..')) return false
  if (!VALID_JOB_ID_PATTERN.test(jobId)) return false
  const baseName = jobId.split('.')[0]?.toLowerCase() ?? ''
  if (WINDOWS_RESERVED_NAMES.has(baseName)) return false
  return true
}

export function resolveExpectedJobStagingDir(userDataDir: string, jobId: string): string {
  if (!userDataDir || typeof userDataDir !== 'string') {
    throw new BackupContainmentError('App userData directory must be a non-empty path')
  }
  if (!isValidBackupJobId(jobId)) {
    throw new BackupContainmentError(`Invalid backup job ID for staging path: "${jobId}"`)
  }
  return join(userDataDir, BACKUP_STAGING_DIR_NAME, jobId)
}

export function findSymlinkOrJunctionInChain(targetPath: string): string | null {
  let curr = resolve(targetPath)
  while (true) {
    const st = lstatSync(curr, { throwIfNoEntry: false })
    if (st && st.isSymbolicLink()) {
      return curr
    }
    const parent = dirname(curr)
    if (parent === curr) {
      return null
    }
    curr = parent
  }
}

function canonicalizeProtectedRootBestEffort(targetPath: string): string {
  if (/^\\\\[^\\]+\\[^\\]+/.test(targetPath)) {
    return resolve(normalize(targetPath))
  }
  try {
    return canonicalizeWithAncestorPolicySync(targetPath)
  } catch (err) {
    if (err instanceof JournalSecurityError) {
      return resolve(normalize(targetPath))
    }
    throw err
  }
}

function overlapsProtectedRoots(
  candidateCanonicalPath: string,
  sourceRoots: readonly string[],
  vaultRoots: readonly string[]
): string | null {
  const check = (root: string, label: string): string | null => {
    if (!root) return null
    const canonicalRoot = canonicalizeProtectedRootBestEffort(root)
    if (
      isSameOrDescendantPath(canonicalRoot, candidateCanonicalPath) ||
      isSameOrDescendantPath(candidateCanonicalPath, canonicalRoot)
    ) {
      return label
    }
    return null
  }
  for (const s of sourceRoots) {
    const hit = check(s, 'a registered source root')
    if (hit) return hit
  }
  for (const v of vaultRoots) {
    const hit = check(v, 'a registered vault')
    if (hit) return hit
  }
  return null
}

function containsTraversalSegment(rawPath: string): boolean {
  const segments = rawPath.split(/[\\/]+/)
  return segments.some((s) => s === '..')
}

export function ensureSafeStagingRootOwnerMarker(userDataDir: string): void {
  const symlinkSegment = findSymlinkOrJunctionInChain(userDataDir)
  if (symlinkSegment) {
    throw new BackupContainmentError(
      `Symbolic link or directory junction rejected in userDataDir: "${symlinkSegment}"`
    )
  }
  const canonicalUserData = realpathSync(userDataDir)
  const stagingRoot = join(canonicalUserData, BACKUP_STAGING_DIR_NAME)
  mkdirSync(stagingRoot, { recursive: true })
  const rootStat = lstatSync(stagingRoot)
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new BackupContainmentError(
      `Backup staging root "${stagingRoot}" must be a regular directory`
    )
  }
  const ownerPath = join(stagingRoot, BACKUP_STAGING_ROOT_OWNER_FILE)
  const existingOwner = lstatSync(ownerPath, { throwIfNoEntry: false })
  if (existingOwner) {
    if (existingOwner.isSymbolicLink() || !existingOwner.isFile()) {
      throw new BackupContainmentError(
        `Backup staging ownership marker "${ownerPath}" is not a regular file`
      )
    }
    return
  }
  try {
    writeFileSync(
      ownerPath,
      JSON.stringify({ app: 'personal-vault', purpose: 'backup-staging-root', version: 1 }),
      { encoding: 'utf8', flag: 'wx' }
    )
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code !== 'EEXIST') {
      throw err
    }
  }
}

interface CollectedDirNode {
  readonly path: string
  readonly dev: bigint
  readonly ino: bigint
  readonly files: readonly { readonly path: string; readonly dev: bigint; readonly ino: bigint }[]
}

function sameFileIdentity(
  stat: BigIntStats,
  expected: { readonly dev: bigint; readonly ino: bigint }
): boolean {
  if (stat.ino === 0n || expected.ino === 0n) {
    return false
  }
  return stat.dev === expected.dev && stat.ino === expected.ino
}

/**
 * Two-pass symlink-safe bottom-up directory deletion:
 * Pass 1 inspects the entire tree via `lstatSync` and `realpathSync` containment BEFORE unlinking
 * anything; any symlink, junction, or unexpected file type aborts cleanly with zero deletions.
 * Pass 2 unlinks files and removes directories bottom-up while re-verifying `(dev, ino)` identity
 * to detect mid-cleanup filesystem redirects.
 */
function guardCleanupIo(
  jobId: string,
  expectedPath: string | null,
  recordedPath: string | null,
  fn: () => StagingCleanupResult
): StagingCleanupResult {
  try {
    return fn()
  } catch (err) {
    return {
      status: 'failed',
      jobId,
      expectedPath,
      recordedPath,
      reason: 'io_error',
      diagnostic: `Cleanup I/O error: ${err instanceof Error ? err.message : String(err)}`
    }
  }
}

async function yieldToEventLoop(): Promise<void> {
  await new Promise<void>((resolveYield) => setImmediate(resolveYield))
}

async function lstatOptionalBigIntAsync(targetPath: string): Promise<BigIntStats | null> {
  try {
    return await lstatAsync(targetPath, { bigint: true })
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
      return null
    }
    throw err
  }
}

async function lstatOptionalAsync(
  targetPath: string
): Promise<ReturnType<typeof lstatSync> | null> {
  try {
    return (await lstatAsync(targetPath)) as unknown as ReturnType<typeof lstatSync>
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
      return null
    }
    throw err
  }
}

async function guardCleanupIoAsync(
  jobId: string,
  expectedPath: string | null,
  recordedPath: string | null,
  fn: () => Promise<StagingCleanupResult>
): Promise<StagingCleanupResult> {
  try {
    return await fn()
  } catch (err) {
    return {
      status: 'failed',
      jobId,
      expectedPath,
      recordedPath,
      reason: 'io_error',
      diagnostic: `Cleanup I/O error: ${err instanceof Error ? err.message : String(err)}`
    }
  }
}

export async function safeRemoveDirectoryTreeBottomUpAsync(params: {
  readonly targetDir: string
  readonly expectedCanonicalParent: string
  readonly jobId: string
  readonly recordedPath?: string | null
}): Promise<StagingCleanupResult> {
  const { targetDir, expectedCanonicalParent, jobId } = params
  const recordedPath = params.recordedPath ?? null
  return guardCleanupIoAsync(jobId, targetDir, recordedPath, () =>
    safeRemoveDirectoryTreeBottomUpAsyncInner({
      targetDir,
      expectedCanonicalParent,
      jobId,
      recordedPath
    })
  )
}

async function safeRemoveDirectoryTreeBottomUpAsyncInner(params: {
  readonly targetDir: string
  readonly expectedCanonicalParent: string
  readonly jobId: string
  readonly recordedPath: string | null
}): Promise<StagingCleanupResult> {
  const { targetDir, expectedCanonicalParent, jobId, recordedPath } = params

  const rootStat = await lstatOptionalBigIntAsync(targetDir)
  if (!rootStat) {
    return {
      status: 'missing',
      jobId,
      expectedPath: targetDir,
      recordedPath,
      reason: 'missing',
      diagnostic: `Staging directory does not exist: "${targetDir}"`
    }
  }
  if (rootStat.isSymbolicLink()) {
    return {
      status: 'refused',
      jobId,
      expectedPath: targetDir,
      recordedPath,
      reason: 'symlink_or_junction_rejected',
      diagnostic: `Refused cleanup: target "${targetDir}" is a symbolic link or directory junction`
    }
  }
  if (!rootStat.isDirectory()) {
    return {
      status: 'refused',
      jobId,
      expectedPath: targetDir,
      recordedPath,
      reason: 'not_a_directory',
      diagnostic: `Refused cleanup: target "${targetDir}" is not a regular directory`
    }
  }

  let canonicalRoot: string
  try {
    canonicalRoot = await realpathAsync(targetDir)
  } catch (err) {
    return {
      status: 'failed',
      jobId,
      expectedPath: targetDir,
      recordedPath,
      reason: 'io_error',
      diagnostic: `Failed to resolve canonical target "${targetDir}": ${(err as Error).message}`
    }
  }

  if (
    normalizePathForLookup(dirname(canonicalRoot)) !==
    normalizePathForLookup(expectedCanonicalParent)
  ) {
    return {
      status: 'refused',
      jobId,
      expectedPath: canonicalRoot,
      recordedPath,
      reason: 'outside_staging_root',
      diagnostic: `Refused cleanup: canonical target "${canonicalRoot}" is not a direct child of "${expectedCanonicalParent}"`
    }
  }

  const collectedPostOrder: CollectedDirNode[] = []
  let scannedCount = 0
  const walk = async (
    dirPath: string
  ): Promise<
    | { readonly ok: true }
    | {
        readonly ok: false
        readonly reason: StagingCleanupReason
        readonly diagnostic: string
      }
  > => {
    const dirStat = await lstatOptionalBigIntAsync(dirPath)
    if (!dirStat) {
      return {
        ok: false,
        reason: 'filesystem_changed_during_cleanup',
        diagnostic: `Directory disappeared during pre-flight scan: "${dirPath}"`
      }
    }
    if (dirStat.isSymbolicLink()) {
      return {
        ok: false,
        reason: 'nested_symlink_or_junction',
        diagnostic: `Refused cleanup: nested symbolic link or junction detected at "${dirPath}"`
      }
    }
    if (!dirStat.isDirectory()) {
      return {
        ok: false,
        reason: 'not_a_directory',
        diagnostic: `Refused cleanup: expected regular directory at "${dirPath}"`
      }
    }

    const canonicalSub = await realpathAsync(dirPath)
    if (!isSameOrDescendantPath(canonicalRoot, canonicalSub)) {
      return {
        ok: false,
        reason: 'outside_staging_root',
        diagnostic: `Refused cleanup: canonical path "${canonicalSub}" escaped root "${canonicalRoot}"`
      }
    }

    const entries = await readdirAsync(dirPath)
    const files: Array<{ path: string; dev: bigint; ino: bigint }> = []
    for (const entryName of entries) {
      scannedCount++
      if (scannedCount % 32 === 0) {
        await yieldToEventLoop()
      }
      const childPath = join(dirPath, entryName)
      const childStat = await lstatOptionalBigIntAsync(childPath)
      if (!childStat) continue
      if (childStat.isSymbolicLink()) {
        return {
          ok: false,
          reason: 'nested_symlink_or_junction',
          diagnostic: `Refused cleanup: nested symbolic link or junction detected at "${childPath}"`
        }
      }
      if (childStat.isDirectory()) {
        const subResult = await walk(childPath)
        if (!subResult.ok) return subResult
      } else if (childStat.isFile()) {
        files.push({ path: childPath, dev: childStat.dev, ino: childStat.ino })
      } else {
        return {
          ok: false,
          reason: 'unexpected_file_type',
          diagnostic: `Refused cleanup: unsupported filesystem entry type at "${childPath}"`
        }
      }
    }

    collectedPostOrder.push({
      path: dirPath,
      dev: dirStat.dev,
      ino: dirStat.ino,
      files
    })
    return { ok: true }
  }

  try {
    const scanResult = await walk(canonicalRoot)
    if (!scanResult.ok) {
      return {
        status: 'refused',
        jobId,
        expectedPath: canonicalRoot,
        recordedPath,
        reason: scanResult.reason,
        diagnostic: scanResult.diagnostic
      }
    }

    let removedCount = 0
    for (const node of collectedPostOrder) {
      const currentDirStat = await lstatOptionalBigIntAsync(node.path)
      if (!currentDirStat) continue
      if (
        currentDirStat.isSymbolicLink() ||
        !currentDirStat.isDirectory() ||
        !sameFileIdentity(currentDirStat, node)
      ) {
        return {
          status: 'refused',
          jobId,
          expectedPath: canonicalRoot,
          recordedPath,
          reason: 'filesystem_changed_during_cleanup',
          diagnostic: `Refused cleanup: directory identity changed before removal at "${node.path}"`
        }
      }

      for (const file of node.files) {
        removedCount++
        if (removedCount % 32 === 0) {
          await yieldToEventLoop()
        }
        const currentFileStat = await lstatOptionalBigIntAsync(file.path)
        if (!currentFileStat) continue
        if (
          currentFileStat.isSymbolicLink() ||
          !currentFileStat.isFile() ||
          !sameFileIdentity(currentFileStat, file)
        ) {
          return {
            status: 'refused',
            jobId,
            expectedPath: canonicalRoot,
            recordedPath,
            reason: 'filesystem_changed_during_cleanup',
            diagnostic: `Refused cleanup: file identity changed or became symlink before unlink at "${file.path}"`
          }
        }
        await unlinkAsync(file.path)
      }

      removedCount++
      if (removedCount % 32 === 0) {
        await yieldToEventLoop()
      }
      const preRmdirStat = await lstatOptionalBigIntAsync(node.path)
      if (!preRmdirStat) continue
      if (
        preRmdirStat.isSymbolicLink() ||
        !preRmdirStat.isDirectory() ||
        !sameFileIdentity(preRmdirStat, node)
      ) {
        return {
          status: 'refused',
          jobId,
          expectedPath: canonicalRoot,
          recordedPath,
          reason: 'filesystem_changed_during_cleanup',
          diagnostic: `Refused cleanup: directory identity changed before rmdir at "${node.path}"`
        }
      }
      await rmdirAsync(node.path)
    }

    return {
      status: 'cleaned',
      jobId,
      expectedPath: canonicalRoot,
      recordedPath,
      reason: 'cleaned',
      diagnostic: `Safely cleaned staging directory "${canonicalRoot}"`
    }
  } catch (err) {
    return {
      status: 'failed',
      jobId,
      expectedPath: canonicalRoot,
      recordedPath,
      reason: 'io_error',
      diagnostic: `Failed to clean staging directory "${canonicalRoot}": ${(err as Error).message}`
    }
  }
}

export async function safeRemoveContainedEntryAsync(params: {
  readonly parentDir: string
  readonly entryName: string
  readonly jobId?: string
}): Promise<StagingCleanupResult> {
  const jobId = params.jobId ?? 'contained-entry'
  const expectedPath =
    params.parentDir && params.entryName ? join(params.parentDir, params.entryName) : null
  return guardCleanupIoAsync(jobId, expectedPath, null, () =>
    safeRemoveContainedEntryAsyncInner(params)
  )
}

async function safeRemoveContainedEntryAsyncInner(params: {
  readonly parentDir: string
  readonly entryName: string
  readonly jobId?: string
}): Promise<StagingCleanupResult> {
  const jobId = params.jobId ?? 'contained-entry'
  if (!params.parentDir || typeof params.parentDir !== 'string') {
    return {
      status: 'refused',
      jobId,
      expectedPath: null,
      recordedPath: null,
      reason: 'invalid_user_data_dir',
      diagnostic: 'Refused cleanup: parent directory must be a non-empty path'
    }
  }
  if (
    !params.entryName ||
    params.entryName === '.' ||
    params.entryName === '..' ||
    params.entryName.includes('/') ||
    params.entryName.includes('\\') ||
    params.entryName.includes(':') ||
    params.entryName.includes('\0')
  ) {
    return {
      status: 'refused',
      jobId,
      expectedPath: null,
      recordedPath: null,
      reason: 'invalid_recorded_path',
      diagnostic: `Refused cleanup: invalid entry name "${params.entryName}"`
    }
  }

  const symlinkInParent = findSymlinkOrJunctionInChain(params.parentDir)
  if (symlinkInParent) {
    return {
      status: 'refused',
      jobId,
      expectedPath: join(params.parentDir, params.entryName),
      recordedPath: null,
      reason: 'symlink_or_junction_rejected',
      diagnostic: `Refused cleanup: parent path contains symbolic link or junction at "${symlinkInParent}"`
    }
  }

  const parentStat = await lstatOptionalAsync(params.parentDir)
  if (!parentStat) {
    return {
      status: 'missing',
      jobId,
      expectedPath: join(params.parentDir, params.entryName),
      recordedPath: null,
      reason: 'missing',
      diagnostic: `Parent directory does not exist: "${params.parentDir}"`
    }
  }
  if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
    return {
      status: 'refused',
      jobId,
      expectedPath: join(params.parentDir, params.entryName),
      recordedPath: null,
      reason: 'not_a_directory',
      diagnostic: `Refused cleanup: parent "${params.parentDir}" is not a regular directory`
    }
  }

  const canonicalParent = await realpathAsync(params.parentDir)
  const targetPath = join(canonicalParent, params.entryName)
  const st = await lstatOptionalBigIntAsync(targetPath)
  if (!st) {
    return {
      status: 'missing',
      jobId,
      expectedPath: targetPath,
      recordedPath: null,
      reason: 'missing',
      diagnostic: `Target entry does not exist: "${targetPath}"`
    }
  }
  if (st.isSymbolicLink()) {
    return {
      status: 'refused',
      jobId,
      expectedPath: targetPath,
      recordedPath: null,
      reason: 'symlink_or_junction_rejected',
      diagnostic: `Refused cleanup: target "${targetPath}" is a symbolic link or directory junction`
    }
  }
  if (st.isFile()) {
    try {
      const preUnlink = await lstatOptionalBigIntAsync(targetPath)
      if (!preUnlink) {
        return {
          status: 'missing',
          jobId,
          expectedPath: targetPath,
          recordedPath: null,
          reason: 'missing',
          diagnostic: `Target file disappeared before unlink: "${targetPath}"`
        }
      }
      if (preUnlink.isSymbolicLink() || !preUnlink.isFile() || !sameFileIdentity(preUnlink, st)) {
        return {
          status: 'refused',
          jobId,
          expectedPath: targetPath,
          recordedPath: null,
          reason: 'filesystem_changed_during_cleanup',
          diagnostic: `Refused cleanup: file identity changed before unlink at "${targetPath}"`
        }
      }
      await unlinkAsync(targetPath)
      return {
        status: 'cleaned',
        jobId,
        expectedPath: targetPath,
        recordedPath: null,
        reason: 'cleaned',
        diagnostic: `Removed contained file "${targetPath}"`
      }
    } catch (err) {
      return {
        status: 'failed',
        jobId,
        expectedPath: targetPath,
        recordedPath: null,
        reason: 'io_error',
        diagnostic: `Failed to unlink "${targetPath}": ${(err as Error).message}`
      }
    }
  }
  if (st.isDirectory()) {
    return safeRemoveDirectoryTreeBottomUpAsync({
      targetDir: targetPath,
      expectedCanonicalParent: canonicalParent,
      jobId
    })
  }
  return {
    status: 'refused',
    jobId,
    expectedPath: targetPath,
    recordedPath: null,
    reason: 'unexpected_file_type',
    diagnostic: `Refused cleanup: unsupported entry type at "${targetPath}"`
  }
}

export function safeRemoveDirectoryTreeBottomUp(params: {
  readonly targetDir: string
  readonly expectedCanonicalParent: string
  readonly jobId: string
  readonly recordedPath?: string | null
}): StagingCleanupResult {
  const { targetDir, expectedCanonicalParent, jobId } = params
  const recordedPath = params.recordedPath ?? null
  return guardCleanupIo(jobId, targetDir, recordedPath, () =>
    safeRemoveDirectoryTreeBottomUpInner({
      targetDir,
      expectedCanonicalParent,
      jobId,
      recordedPath
    })
  )
}

function safeRemoveDirectoryTreeBottomUpInner(params: {
  readonly targetDir: string
  readonly expectedCanonicalParent: string
  readonly jobId: string
  readonly recordedPath: string | null
}): StagingCleanupResult {
  const { targetDir, expectedCanonicalParent, jobId, recordedPath } = params

  const rootStat = lstatSync(targetDir, { bigint: true, throwIfNoEntry: false })
  if (!rootStat) {
    return {
      status: 'missing',
      jobId,
      expectedPath: targetDir,
      recordedPath,
      reason: 'missing',
      diagnostic: `Staging directory does not exist: "${targetDir}"`
    }
  }
  if (rootStat.isSymbolicLink()) {
    return {
      status: 'refused',
      jobId,
      expectedPath: targetDir,
      recordedPath,
      reason: 'symlink_or_junction_rejected',
      diagnostic: `Refused cleanup: target "${targetDir}" is a symbolic link or directory junction`
    }
  }
  if (!rootStat.isDirectory()) {
    return {
      status: 'refused',
      jobId,
      expectedPath: targetDir,
      recordedPath,
      reason: 'not_a_directory',
      diagnostic: `Refused cleanup: target "${targetDir}" is not a regular directory`
    }
  }

  let canonicalRoot: string
  try {
    canonicalRoot = realpathSync(targetDir)
  } catch (err) {
    return {
      status: 'failed',
      jobId,
      expectedPath: targetDir,
      recordedPath,
      reason: 'io_error',
      diagnostic: `Failed to resolve canonical target "${targetDir}": ${(err as Error).message}`
    }
  }

  if (
    normalizePathForLookup(dirname(canonicalRoot)) !==
    normalizePathForLookup(expectedCanonicalParent)
  ) {
    return {
      status: 'refused',
      jobId,
      expectedPath: canonicalRoot,
      recordedPath,
      reason: 'outside_staging_root',
      diagnostic: `Refused cleanup: canonical target "${canonicalRoot}" is not a direct child of "${expectedCanonicalParent}"`
    }
  }

  const collectedPostOrder: CollectedDirNode[] = []
  const walk = (
    dirPath: string
  ):
    | { readonly ok: true }
    | {
        readonly ok: false
        readonly reason: StagingCleanupReason
        readonly diagnostic: string
      } => {
    const dirStat = lstatSync(dirPath, { bigint: true, throwIfNoEntry: false })
    if (!dirStat) {
      return {
        ok: false,
        reason: 'filesystem_changed_during_cleanup',
        diagnostic: `Directory disappeared during pre-flight scan: "${dirPath}"`
      }
    }
    if (dirStat.isSymbolicLink()) {
      return {
        ok: false,
        reason: 'nested_symlink_or_junction',
        diagnostic: `Refused cleanup: nested symbolic link or junction detected at "${dirPath}"`
      }
    }
    if (!dirStat.isDirectory()) {
      return {
        ok: false,
        reason: 'not_a_directory',
        diagnostic: `Refused cleanup: expected regular directory at "${dirPath}"`
      }
    }

    const canonicalSub = realpathSync(dirPath)
    if (!isSameOrDescendantPath(canonicalRoot, canonicalSub)) {
      return {
        ok: false,
        reason: 'outside_staging_root',
        diagnostic: `Refused cleanup: canonical path "${canonicalSub}" escaped root "${canonicalRoot}"`
      }
    }

    const entries = readdirSync(dirPath)
    const files: Array<{ path: string; dev: bigint; ino: bigint }> = []
    for (const entryName of entries) {
      const childPath = join(dirPath, entryName)
      const childStat = lstatSync(childPath, { bigint: true, throwIfNoEntry: false })
      if (!childStat) continue
      if (childStat.isSymbolicLink()) {
        return {
          ok: false,
          reason: 'nested_symlink_or_junction',
          diagnostic: `Refused cleanup: nested symbolic link or junction detected at "${childPath}"`
        }
      }
      if (childStat.isDirectory()) {
        const subResult = walk(childPath)
        if (!subResult.ok) return subResult
      } else if (childStat.isFile()) {
        files.push({ path: childPath, dev: childStat.dev, ino: childStat.ino })
      } else {
        return {
          ok: false,
          reason: 'unexpected_file_type',
          diagnostic: `Refused cleanup: unsupported filesystem entry type at "${childPath}"`
        }
      }
    }

    collectedPostOrder.push({
      path: dirPath,
      dev: dirStat.dev,
      ino: dirStat.ino,
      files
    })
    return { ok: true }
  }

  try {
    const scanResult = walk(canonicalRoot)
    if (!scanResult.ok) {
      return {
        status: 'refused',
        jobId,
        expectedPath: canonicalRoot,
        recordedPath,
        reason: scanResult.reason,
        diagnostic: scanResult.diagnostic
      }
    }

    for (const node of collectedPostOrder) {
      const currentDirStat = lstatSync(node.path, { bigint: true, throwIfNoEntry: false })
      if (!currentDirStat) continue
      if (
        currentDirStat.isSymbolicLink() ||
        !currentDirStat.isDirectory() ||
        !sameFileIdentity(currentDirStat, node)
      ) {
        return {
          status: 'refused',
          jobId,
          expectedPath: canonicalRoot,
          recordedPath,
          reason: 'filesystem_changed_during_cleanup',
          diagnostic: `Refused cleanup: directory identity changed before removal at "${node.path}"`
        }
      }

      for (const file of node.files) {
        const currentFileStat = lstatSync(file.path, { bigint: true, throwIfNoEntry: false })
        if (!currentFileStat) continue
        if (
          currentFileStat.isSymbolicLink() ||
          !currentFileStat.isFile() ||
          !sameFileIdentity(currentFileStat, file)
        ) {
          return {
            status: 'refused',
            jobId,
            expectedPath: canonicalRoot,
            recordedPath,
            reason: 'filesystem_changed_during_cleanup',
            diagnostic: `Refused cleanup: file identity changed or became symlink before unlink at "${file.path}"`
          }
        }
        unlinkSync(file.path)
      }

      const preRmdirStat = lstatSync(node.path, { bigint: true, throwIfNoEntry: false })
      if (!preRmdirStat) continue
      if (
        preRmdirStat.isSymbolicLink() ||
        !preRmdirStat.isDirectory() ||
        !sameFileIdentity(preRmdirStat, node)
      ) {
        return {
          status: 'refused',
          jobId,
          expectedPath: canonicalRoot,
          recordedPath,
          reason: 'filesystem_changed_during_cleanup',
          diagnostic: `Refused cleanup: directory identity changed before rmdir at "${node.path}"`
        }
      }
      rmdirSync(node.path)
    }

    return {
      status: 'cleaned',
      jobId,
      expectedPath: canonicalRoot,
      recordedPath,
      reason: 'cleaned',
      diagnostic: `Safely cleaned staging directory "${canonicalRoot}"`
    }
  } catch (err) {
    return {
      status: 'failed',
      jobId,
      expectedPath: canonicalRoot,
      recordedPath,
      reason: 'io_error',
      diagnostic: `Failed to clean staging directory "${canonicalRoot}": ${(err as Error).message}`
    }
  }
}

export function safeRemoveContainedEntry(params: {
  readonly parentDir: string
  readonly entryName: string
  readonly jobId?: string
}): StagingCleanupResult {
  const jobId = params.jobId ?? 'contained-entry'
  const expectedPath =
    params.parentDir && params.entryName ? join(params.parentDir, params.entryName) : null
  return guardCleanupIo(jobId, expectedPath, null, () => safeRemoveContainedEntryInner(params))
}

function safeRemoveContainedEntryInner(params: {
  readonly parentDir: string
  readonly entryName: string
  readonly jobId?: string
}): StagingCleanupResult {
  const jobId = params.jobId ?? 'contained-entry'
  if (!params.parentDir || typeof params.parentDir !== 'string') {
    return {
      status: 'refused',
      jobId,
      expectedPath: null,
      recordedPath: null,
      reason: 'invalid_user_data_dir',
      diagnostic: 'Refused cleanup: parent directory must be a non-empty path'
    }
  }
  if (
    !params.entryName ||
    params.entryName === '.' ||
    params.entryName === '..' ||
    params.entryName.includes('/') ||
    params.entryName.includes('\\') ||
    params.entryName.includes(':') ||
    params.entryName.includes('\0')
  ) {
    return {
      status: 'refused',
      jobId,
      expectedPath: null,
      recordedPath: null,
      reason: 'invalid_recorded_path',
      diagnostic: `Refused cleanup: invalid entry name "${params.entryName}"`
    }
  }

  const symlinkInParent = findSymlinkOrJunctionInChain(params.parentDir)
  if (symlinkInParent) {
    return {
      status: 'refused',
      jobId,
      expectedPath: join(params.parentDir, params.entryName),
      recordedPath: null,
      reason: 'symlink_or_junction_rejected',
      diagnostic: `Refused cleanup: parent path contains symbolic link or junction at "${symlinkInParent}"`
    }
  }

  const parentStat = lstatSync(params.parentDir, { throwIfNoEntry: false })
  if (!parentStat) {
    return {
      status: 'missing',
      jobId,
      expectedPath: join(params.parentDir, params.entryName),
      recordedPath: null,
      reason: 'missing',
      diagnostic: `Parent directory does not exist: "${params.parentDir}"`
    }
  }
  if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
    return {
      status: 'refused',
      jobId,
      expectedPath: join(params.parentDir, params.entryName),
      recordedPath: null,
      reason: 'not_a_directory',
      diagnostic: `Refused cleanup: parent "${params.parentDir}" is not a regular directory`
    }
  }

  const canonicalParent = realpathSync(params.parentDir)
  const targetPath = join(canonicalParent, params.entryName)
  const st = lstatSync(targetPath, { bigint: true, throwIfNoEntry: false })
  if (!st) {
    return {
      status: 'missing',
      jobId,
      expectedPath: targetPath,
      recordedPath: null,
      reason: 'missing',
      diagnostic: `Target entry does not exist: "${targetPath}"`
    }
  }
  if (st.isSymbolicLink()) {
    return {
      status: 'refused',
      jobId,
      expectedPath: targetPath,
      recordedPath: null,
      reason: 'symlink_or_junction_rejected',
      diagnostic: `Refused cleanup: target "${targetPath}" is a symbolic link or directory junction`
    }
  }
  if (st.isFile()) {
    try {
      const preUnlink = lstatSync(targetPath, { bigint: true, throwIfNoEntry: false })
      if (!preUnlink) {
        return {
          status: 'missing',
          jobId,
          expectedPath: targetPath,
          recordedPath: null,
          reason: 'missing',
          diagnostic: `Target file disappeared before unlink: "${targetPath}"`
        }
      }
      if (preUnlink.isSymbolicLink() || !preUnlink.isFile() || !sameFileIdentity(preUnlink, st)) {
        return {
          status: 'refused',
          jobId,
          expectedPath: targetPath,
          recordedPath: null,
          reason: 'filesystem_changed_during_cleanup',
          diagnostic: `Refused cleanup: file identity changed before unlink at "${targetPath}"`
        }
      }
      unlinkSync(targetPath)
      return {
        status: 'cleaned',
        jobId,
        expectedPath: targetPath,
        recordedPath: null,
        reason: 'cleaned',
        diagnostic: `Removed contained file "${targetPath}"`
      }
    } catch (err) {
      return {
        status: 'failed',
        jobId,
        expectedPath: targetPath,
        recordedPath: null,
        reason: 'io_error',
        diagnostic: `Failed to unlink "${targetPath}": ${(err as Error).message}`
      }
    }
  }
  if (st.isDirectory()) {
    return safeRemoveDirectoryTreeBottomUp({
      targetDir: targetPath,
      expectedCanonicalParent: canonicalParent,
      jobId
    })
  }
  return {
    status: 'refused',
    jobId,
    expectedPath: targetPath,
    recordedPath: null,
    reason: 'unexpected_file_type',
    diagnostic: `Refused cleanup: unsupported entry type at "${targetPath}"`
  }
}

export function safeCleanupJobStagingDir(
  params: SafeCleanupJobStagingParams
): StagingCleanupResult {
  return guardCleanupIo(params.jobId, null, params.recordedStagingDir ?? null, () =>
    safeCleanupJobStagingDirInner(params)
  )
}

function safeCleanupJobStagingDirInner(params: SafeCleanupJobStagingParams): StagingCleanupResult {
  const {
    userDataDir,
    jobId,
    expectedSnapshotId = null,
    recordedStagingDir = null,
    sourceRoots = [],
    vaultRoots = [],
    activeOrPreservedJobIds,
    allowOrphanManifestWithoutJobIdMatch = false
  } = params

  if (!userDataDir || typeof userDataDir !== 'string') {
    return {
      status: 'refused',
      jobId,
      expectedPath: null,
      recordedPath: recordedStagingDir,
      reason: 'invalid_user_data_dir',
      diagnostic: 'Refused staging cleanup: userDataDir is empty or invalid'
    }
  }

  if (!isValidBackupJobId(jobId)) {
    return {
      status: 'refused',
      jobId,
      expectedPath: null,
      recordedPath: recordedStagingDir,
      reason: 'invalid_job_id',
      diagnostic: `Refused staging cleanup: invalid backup jobId "${jobId}"`
    }
  }

  const userDataLink = findSymlinkOrJunctionInChain(userDataDir)
  if (userDataLink) {
    return {
      status: 'refused',
      jobId,
      expectedPath: null,
      recordedPath: recordedStagingDir,
      reason: 'symlink_or_junction_rejected',
      diagnostic: `Refused staging cleanup: userDataDir chain contains symbolic link or junction "${userDataLink}"`
    }
  }

  const userDataStat = lstatSync(userDataDir, { throwIfNoEntry: false })
  if (!userDataStat) {
    return {
      status: 'missing',
      jobId,
      expectedPath: null,
      recordedPath: recordedStagingDir,
      reason: 'missing',
      diagnostic: `userDataDir does not exist: "${userDataDir}"`
    }
  }
  if (userDataStat.isSymbolicLink() || !userDataStat.isDirectory()) {
    return {
      status: 'refused',
      jobId,
      expectedPath: null,
      recordedPath: recordedStagingDir,
      reason: 'invalid_user_data_dir',
      diagnostic: `Refused staging cleanup: userDataDir "${userDataDir}" is not a regular directory`
    }
  }

  const canonicalUserData = realpathSync(userDataDir)
  const rawStagingRoot = join(canonicalUserData, BACKUP_STAGING_DIR_NAME)
  const expectedPath = join(rawStagingRoot, jobId)

  const stagingRootStat = lstatSync(rawStagingRoot, { throwIfNoEntry: false })
  if (!stagingRootStat) {
    if (recordedStagingDir !== null && recordedStagingDir !== undefined) {
      // Even when staging root doesn't exist, still emit refused diagnostic if DB had an unrelated path
      if (
        !isAbsolute(recordedStagingDir) ||
        recordedStagingDir.includes('\0') ||
        containsTraversalSegment(recordedStagingDir)
      ) {
        return {
          status: 'refused',
          jobId,
          expectedPath,
          recordedPath: recordedStagingDir,
          reason: 'invalid_recorded_path',
          diagnostic: `Refused staging cleanup: invalid recorded stagingDir "${recordedStagingDir}"`
        }
      }
      const normRecorded = normalizePathForLookup(resolve(recordedStagingDir))
      const normExpected = normalizePathForLookup(expectedPath)
      if (normRecorded !== normExpected) {
        return {
          status: 'refused',
          jobId,
          expectedPath,
          recordedPath: recordedStagingDir,
          reason: 'recorded_path_mismatch',
          diagnostic: `Refused staging cleanup: DB stagingDir "${recordedStagingDir}" does not match expected "${expectedPath}"`
        }
      }
    }
    return {
      status: 'missing',
      jobId,
      expectedPath,
      recordedPath: recordedStagingDir,
      reason: 'missing',
      diagnostic: `Staging root does not exist: "${rawStagingRoot}"`
    }
  }
  if (stagingRootStat.isSymbolicLink()) {
    return {
      status: 'refused',
      jobId,
      expectedPath,
      recordedPath: recordedStagingDir,
      reason: 'symlink_or_junction_rejected',
      diagnostic: `Refused staging cleanup: staging root "${rawStagingRoot}" is a symbolic link or junction`
    }
  }
  if (!stagingRootStat.isDirectory()) {
    return {
      status: 'refused',
      jobId,
      expectedPath,
      recordedPath: recordedStagingDir,
      reason: 'not_a_directory',
      diagnostic: `Refused staging cleanup: staging root "${rawStagingRoot}" is not a directory`
    }
  }

  const canonicalStagingRoot = realpathSync(rawStagingRoot)
  const canonicalExpected = join(canonicalStagingRoot, jobId)

  const rootOverlap = overlapsProtectedRoots(canonicalStagingRoot, sourceRoots, vaultRoots)
  if (rootOverlap) {
    return {
      status: 'refused',
      jobId,
      expectedPath: canonicalExpected,
      recordedPath: recordedStagingDir,
      reason: 'protected_root_overlap',
      diagnostic: `Refused staging cleanup: staging root "${canonicalStagingRoot}" overlaps ${rootOverlap}`
    }
  }

  if (recordedStagingDir !== null && recordedStagingDir !== undefined) {
    if (
      !recordedStagingDir ||
      !isAbsolute(recordedStagingDir) ||
      recordedStagingDir.includes('\0') ||
      containsTraversalSegment(recordedStagingDir)
    ) {
      return {
        status: 'refused',
        jobId,
        expectedPath: canonicalExpected,
        recordedPath: recordedStagingDir,
        reason: 'invalid_recorded_path',
        diagnostic: `Refused staging cleanup: recorded stagingDir "${recordedStagingDir}" is invalid or contains traversal segments`
      }
    }

    const recordedLink = findSymlinkOrJunctionInChain(recordedStagingDir)
    if (recordedLink) {
      return {
        status: 'refused',
        jobId,
        expectedPath: canonicalExpected,
        recordedPath: recordedStagingDir,
        reason: 'symlink_or_junction_rejected',
        diagnostic: `Refused staging cleanup: recorded stagingDir chain contains symbolic link or junction "${recordedLink}"`
      }
    }

    let canonicalRecorded: string
    try {
      const recStat = lstatSync(recordedStagingDir, { throwIfNoEntry: false })
      if (recStat) {
        if (recStat.isSymbolicLink() || !recStat.isDirectory()) {
          return {
            status: 'refused',
            jobId,
            expectedPath: canonicalExpected,
            recordedPath: recordedStagingDir,
            reason: 'recorded_path_mismatch',
            diagnostic: `Refused staging cleanup: recorded stagingDir "${recordedStagingDir}" is not a regular directory`
          }
        }
        canonicalRecorded = realpathSync(recordedStagingDir)
      } else {
        canonicalRecorded = canonicalizeWithAncestorPolicySync(recordedStagingDir)
      }
    } catch (err) {
      return {
        status: 'refused',
        jobId,
        expectedPath: canonicalExpected,
        recordedPath: recordedStagingDir,
        reason: 'invalid_recorded_path',
        diagnostic: `Refused staging cleanup: cannot canonicalize recorded stagingDir "${recordedStagingDir}": ${(err as Error).message}`
      }
    }

    if (normalizePathForLookup(canonicalRecorded) !== normalizePathForLookup(canonicalExpected)) {
      return {
        status: 'refused',
        jobId,
        expectedPath: canonicalExpected,
        recordedPath: recordedStagingDir,
        reason: 'recorded_path_mismatch',
        diagnostic: `Refused staging cleanup: recorded stagingDir "${recordedStagingDir}" does not match expected app-owned staging path "${canonicalExpected}"`
      }
    }
  }

  const targetStat = lstatSync(canonicalExpected, { throwIfNoEntry: false })
  if (!targetStat) {
    return {
      status: 'missing',
      jobId,
      expectedPath: canonicalExpected,
      recordedPath: recordedStagingDir,
      reason: 'missing',
      diagnostic: `Staging directory does not exist: "${canonicalExpected}"`
    }
  }
  if (targetStat.isSymbolicLink()) {
    return {
      status: 'refused',
      jobId,
      expectedPath: canonicalExpected,
      recordedPath: recordedStagingDir,
      reason: 'symlink_or_junction_rejected',
      diagnostic: `Refused staging cleanup: "${canonicalExpected}" is a symbolic link or directory junction`
    }
  }
  if (!targetStat.isDirectory()) {
    return {
      status: 'refused',
      jobId,
      expectedPath: canonicalExpected,
      recordedPath: recordedStagingDir,
      reason: 'not_a_directory',
      diagnostic: `Refused staging cleanup: "${canonicalExpected}" is not a regular directory`
    }
  }

  const realTarget = realpathSync(canonicalExpected)
  if (
    normalizePathForLookup(dirname(realTarget)) !== normalizePathForLookup(canonicalStagingRoot)
  ) {
    return {
      status: 'refused',
      jobId,
      expectedPath: realTarget,
      recordedPath: recordedStagingDir,
      reason: 'outside_staging_root',
      diagnostic: `Refused staging cleanup: "${realTarget}" is outside "${canonicalStagingRoot}"`
    }
  }

  const targetOverlap = overlapsProtectedRoots(realTarget, sourceRoots, vaultRoots)
  if (targetOverlap) {
    return {
      status: 'refused',
      jobId,
      expectedPath: realTarget,
      recordedPath: recordedStagingDir,
      reason: 'protected_root_overlap',
      diagnostic: `Refused staging cleanup: "${realTarget}" overlaps ${targetOverlap}`
    }
  }

  // Ownership verification via staging-manifest.json if present
  const manifestPath = join(realTarget, 'staging-manifest.json')
  const manifestStat = lstatSync(manifestPath, { throwIfNoEntry: false })
  if (manifestStat) {
    if (manifestStat.isSymbolicLink() || !manifestStat.isFile()) {
      return {
        status: 'refused',
        jobId,
        expectedPath: realTarget,
        recordedPath: recordedStagingDir,
        reason: 'symlink_or_junction_rejected',
        diagnostic: `Refused staging cleanup: "${manifestPath}" is not a regular file`
      }
    }
    try {
      const parsed = BackupStagingManifestV1Schema.safeParse(
        JSON.parse(readFileSync(manifestPath, 'utf8'))
      )
      if (parsed.success) {
        if (activeOrPreservedJobIds?.has(parsed.data.jobId)) {
          return {
            status: 'refused',
            jobId,
            expectedPath: realTarget,
            recordedPath: recordedStagingDir,
            reason: 'ownership_mismatch',
            diagnostic: `Refused staging cleanup: staging manifest belongs to active or preserved job "${parsed.data.jobId}"`
          }
        }
        if (!allowOrphanManifestWithoutJobIdMatch && parsed.data.jobId !== jobId) {
          return {
            status: 'refused',
            jobId,
            expectedPath: realTarget,
            recordedPath: recordedStagingDir,
            reason: 'ownership_mismatch',
            diagnostic: `Refused staging cleanup: staging manifest jobId "${parsed.data.jobId}" does not match expected "${jobId}"`
          }
        }
        if (expectedSnapshotId && parsed.data.snapshotId !== expectedSnapshotId) {
          return {
            status: 'refused',
            jobId,
            expectedPath: realTarget,
            recordedPath: recordedStagingDir,
            reason: 'ownership_mismatch',
            diagnostic: `Refused staging cleanup: staging manifest snapshotId "${parsed.data.snapshotId}" does not match expected "${expectedSnapshotId}"`
          }
        }
      }
    } catch {
      // Unparseable manifest in an owned staging directory still allows safe removal when jobId & path match
    }
  }

  return safeRemoveDirectoryTreeBottomUp({
    targetDir: realTarget,
    expectedCanonicalParent: canonicalStagingRoot,
    jobId,
    recordedPath: recordedStagingDir
  })
}
