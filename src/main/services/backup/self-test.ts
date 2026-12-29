/**
 * Personal Vault — Safe Isolated Backup Self-Test
 *
 * Verifies a recovery point end-to-end by restoring it into a strictly app-owned,
 * temporary directory inside `<userDataDir>/backup-self-test/<uuid>`, checking that
 * the restored SQLite catalog opens read-only with integrity_check = 'ok' and matches
 * its recorded SHA-256, and ALWAYS removing the temporary directory in `finally` with
 * explicit post-removal verification.
 *
 * Active profile data, active catalog, active vault(s), backup repositories, and
 * original source folders are never modified. Recovery secrets and personal file paths
 * are never logged, persisted, or returned.
 */

import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  createReadStream,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeSync
} from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type {
  BackupSelfTestOutcome,
  BackupSelfTestProgressEvent,
  BackupSelfTestResult
} from '../../../shared/validation/backup-ipc-schemas'
import { isValidBackupSnapshotId } from '../../../shared/validation/backup-schemas'
import { isSameOrDescendantPath, normalizePathForLookup } from '../catalog/path-normalization'
import { BackupContainmentError, BackupRestoreError } from './errors'
import {
  restoreRecoveryPointToIsolatedProfile,
  restoreRemoteRecoveryPointToIsolatedProfile,
  type RestoreRecoveryPointResult
} from './restore'
import { findSymlinkOrJunctionInChain, safeRemoveDirectoryTreeBottomUp } from './staging-cleanup'
import type { BackupTransport } from './transport'

export const BACKUP_SELF_TEST_DIR_NAME = 'backup-self-test'
export const BACKUP_SELF_TEST_OWNER_FILE = '.pv-self-test-owner.json'

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export interface BackupSelfTestOwnerMarker {
  readonly schema: 'pv_self_test_owner_v1'
  readonly runId: string
  readonly snapshotId: string
  readonly startedAtMs: number
  readonly pid: number
}

const ACTIVE_PROFILE_PROTECTED_NAMES = [
  'vault-catalog.db',
  'vault-catalog.db-wal',
  'vault-catalog.db-shm',
  'annotations',
  '.backup-staging',
  'recovered-libraries-index.json'
] as const

export interface RunIsolatedBackupSelfTestOptions {
  readonly userDataDir: string
  readonly snapshotId: string
  readonly runId?: string
  readonly backupRepoDir?: string
  readonly transport?: BackupTransport
  readonly expectedRepositoryId?: string
  readonly activeSourceRoots?: readonly string[]
  readonly activeVaultRoots?: readonly string[]
  readonly recoverySecret?: string
  readonly signal?: AbortSignal
  readonly onProgress?: (event: BackupSelfTestProgressEvent) => void
  /**
   * Optional explicit target directory (primarily for containment validation/testing).
   * If provided, it MUST be a direct UUID child strictly inside `<userDataDir>/backup-self-test/`.
   */
  readonly targetTestRootDir?: string
  /**
   * Optional test hook invoked immediately before cleanup so tests can verify
   * honest reporting when temporary files cannot be deleted.
   */
  readonly __cleanupOverride?: (targetDir: string) => void
}

function writeOwnerMarkerSync(testRootDir: string, marker: BackupSelfTestOwnerMarker): void {
  const markerPath = join(testRootDir, BACKUP_SELF_TEST_OWNER_FILE)
  const payload = Buffer.from(JSON.stringify(marker, null, 2), 'utf8')
  const fd = openSync(markerPath, 'wx')
  try {
    let offset = 0
    while (offset < payload.length) {
      offset += writeSync(fd, payload, offset, payload.length - offset)
    }
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

export interface OrphanSelfTestSweepResult {
  readonly removed: readonly string[]
  readonly skipped: readonly { readonly name: string; readonly reason: string }[]
}

/**
 * Removes ONLY orphaned self-test UUID folders strictly inside `<userDataDir>/backup-self-test/`
 * that carry a valid regular `.pv-self-test-owner.json` marker matching the folder name and contain
 * no symlinks or junctions anywhere in the path chain.
 */
export function sweepOrphanSelfTestDirs(userDataDir: string): OrphanSelfTestSweepResult {
  const removed: string[] = []
  const skipped: Array<{ name: string; reason: string }> = []

  if (!userDataDir || typeof userDataDir !== 'string' || userDataDir.includes('\0')) {
    return { removed, skipped }
  }
  const resolvedUserData = resolve(userDataDir)
  if (findSymlinkOrJunctionInChain(resolvedUserData)) {
    return { removed, skipped: [{ name: BACKUP_SELF_TEST_DIR_NAME, reason: 'symlink_in_chain' }] }
  }
  const userDataStat = lstatSync(resolvedUserData, { throwIfNoEntry: false })
  if (!userDataStat || userDataStat.isSymbolicLink() || !userDataStat.isDirectory()) {
    return { removed, skipped }
  }
  const canonicalUserDataDir = realpathSync(resolvedUserData)
  const baseDir = join(canonicalUserDataDir, BACKUP_SELF_TEST_DIR_NAME)
  const baseStat = lstatSync(baseDir, { throwIfNoEntry: false })
  if (!baseStat) return { removed, skipped }
  if (baseStat.isSymbolicLink() || !baseStat.isDirectory()) {
    return {
      removed,
      skipped: [{ name: BACKUP_SELF_TEST_DIR_NAME, reason: 'base_not_regular_directory' }]
    }
  }
  const canonicalBaseDir = realpathSync(baseDir)
  if (
    normalizePathForLookup(dirname(canonicalBaseDir)) !==
    normalizePathForLookup(canonicalUserDataDir)
  ) {
    return {
      removed,
      skipped: [{ name: BACKUP_SELF_TEST_DIR_NAME, reason: 'base_escaped_profile' }]
    }
  }

  let entries: string[]
  try {
    entries = readdirSync(canonicalBaseDir)
  } catch {
    return { removed, skipped: [{ name: BACKUP_SELF_TEST_DIR_NAME, reason: 'unreadable' }] }
  }

  for (const name of entries) {
    if (!UUID_REGEX.test(name)) {
      skipped.push({ name, reason: 'not_uuid_dir' })
      continue
    }
    const candidate = join(canonicalBaseDir, name)
    const candStat = lstatSync(candidate, { throwIfNoEntry: false })
    if (!candStat || candStat.isSymbolicLink() || !candStat.isDirectory()) {
      skipped.push({ name, reason: 'symlink_or_not_directory' })
      continue
    }
    if (findSymlinkOrJunctionInChain(candidate)) {
      skipped.push({ name, reason: 'symlink_in_chain' })
      continue
    }
    const markerPath = join(candidate, BACKUP_SELF_TEST_OWNER_FILE)
    const markerStat = lstatSync(markerPath, { throwIfNoEntry: false })
    if (!markerStat || markerStat.isSymbolicLink() || !markerStat.isFile()) {
      skipped.push({ name, reason: 'missing_or_invalid_owner_marker' })
      continue
    }
    let parsed: Partial<BackupSelfTestOwnerMarker> | null
    try {
      parsed = JSON.parse(readFileSync(markerPath, 'utf8')) as Partial<BackupSelfTestOwnerMarker>
    } catch {
      skipped.push({ name, reason: 'corrupt_owner_marker' })
      continue
    }
    if (
      !parsed ||
      parsed.schema !== 'pv_self_test_owner_v1' ||
      typeof parsed.runId !== 'string' ||
      parsed.runId.toLowerCase() !== name.toLowerCase()
    ) {
      skipped.push({ name, reason: 'owner_marker_mismatch' })
      continue
    }
    const rmResult = safeRemoveDirectoryTreeBottomUp({
      targetDir: candidate,
      expectedCanonicalParent: canonicalBaseDir,
      jobId: name
    })
    if (rmResult.status === 'cleaned' || rmResult.status === 'missing') {
      removed.push(name)
    } else {
      skipped.push({ name, reason: rmResult.reason })
    }
  }
  return { removed, skipped }
}

async function sha256FileStreaming(filePath: string, signal?: AbortSignal): Promise<string> {
  const hash = createHash('sha256')
  const stream = createReadStream(filePath, { highWaterMark: 1024 * 1024 })
  try {
    for await (const chunk of stream) {
      if (signal?.aborted) {
        throw new BackupRestoreError('restore_cancelled', 'Restore operation cancelled')
      }
      hash.update(chunk as Buffer)
    }
  } finally {
    stream.destroy()
  }
  return hash.digest('hex')
}

function containsTraversalSegment(rawPath: string): boolean {
  return rawPath.split(/[\\/]+/).some((seg) => seg === '..')
}

export function redactSecretsAndPaths(text: string, recoverySecret?: string): string {
  let out = text
  const trimmedSecret = recoverySecret?.trim()
  if (trimmedSecret && trimmedSecret.length >= 3) {
    const escaped = trimmedSecret.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    out = out.replace(new RegExp(escaped, 'gi'), '[redacted]')
  }
  // Redact quoted Windows paths (may contain spaces) first
  out = out.replace(/(["'])[A-Za-z]:[\\/][^"']+\1/g, '$1[path]$1')
  // Redact Windows file paths with extensions containing spaces
  out = out.replace(
    /[A-Za-z]:[\\/](?:[^\r\n'":;,)|]*[\\/])?[^\r\n'":;,)|\\/]+\.[A-Za-z0-9]{1,10}(?=$|[\s'":;,)|])/g,
    '[path]'
  )
  // Redact unquoted extensionless Windows directory paths that may contain spaces
  // Stops at common English clause delimiters or punctuation, or end of line.
  out = out.replace(
    /[A-Za-z]:[\\/](?:[^\r\n'":;,)|<>]+?)(?=\s+(?:during|while|because|failed|when|for|with|from|into|is|was|are|were|does|did|could|cannot|can't|not|no|after|before|at|on|in|to|and|or)\b|[.,;:!?)'"<>|\r\n]|$)/gi,
    '[path]'
  )
  // Redact remaining Windows drive paths and UNC paths
  out = out.replace(/\\\\[^\r\n"'<>|;]+/g, '[path]')
  out = out.replace(/[A-Za-z]:[\\/][^\s"'<>|]+/g, '[path]')
  // Redact Unix absolute paths with at least two segments
  out = out.replace(/(^|[\s"'(=])(\/(?:[^\s"'/()<>|]+\/)+[^\s"'()<>|]*)/g, '$1[path]')
  return out
}

function sanitizeFailureReason(
  err: unknown,
  recoverySecret?: string
): {
  readonly code: string
  readonly reason: string
} {
  if (err instanceof BackupRestoreError) {
    switch (err.code) {
      case 'wrong_recovery_secret':
        return {
          code: err.code,
          reason: "That recovery key didn't match this backup. Check for typos and try again."
        }
      case 'recovery_secret_required':
        return {
          code: err.code,
          reason: 'Enter your recovery key to test this encrypted backup.'
        }
      case 'restore_cancelled':
        return {
          code: err.code,
          reason: 'The backup test was cancelled before it finished.'
        }
      case 'repository_missing':
        return {
          code: err.code,
          reason: 'This backup location could not be reached. Check that the drive is connected.'
        }
      case 'repository_mismatch':
        return {
          code: err.code,
          reason: 'This backup folder belongs to a different Personal Vault library.'
        }
      case 'chunk_missing':
      case 'chunk_corrupt':
      case 'file_hash_mismatch':
      case 'manifest_missing':
      case 'manifest_hash_mismatch':
      case 'manifest_invalid':
      case 'catalog_corrupt':
      case 'journal_corrupt':
      case 'recovery_point_incomplete':
        return {
          code: err.code,
          reason:
            'Some backup data could not be verified or looked damaged. Try testing an earlier backup or re-running your backup.'
        }
      default:
        return {
          code: err.code,
          reason: redactSecretsAndPaths(err.message, recoverySecret)
        }
    }
  }
  const message = err instanceof Error ? err.message : String(err ?? 'Unknown error')
  return {
    code: 'self_test_failed',
    reason: redactSecretsAndPaths(message, recoverySecret)
  }
}

interface ValidatedSelfTestPaths {
  readonly canonicalUserDataDir: string
  readonly canonicalSelfTestBase: string
  readonly testRootDir: string
  readonly runId: string
  readonly baseExisted: boolean
}

function assertNotOverlappingProtected(
  candidatePath: string,
  protectedPaths: readonly { readonly path: string; readonly label: string }[]
): void {
  for (const item of protectedPaths) {
    if (!item.path) continue
    let canonicalProtected: string
    try {
      canonicalProtected = existsSync(item.path) ? realpathSync(item.path) : resolve(item.path)
    } catch {
      canonicalProtected = resolve(item.path)
    }
    if (
      isSameOrDescendantPath(canonicalProtected, candidatePath) ||
      isSameOrDescendantPath(candidatePath, canonicalProtected)
    ) {
      throw new BackupContainmentError(
        `Self-test directory overlaps with ${item.label} and was refused.`
      )
    }
  }
}

function validateSelfTestTarget(options: RunIsolatedBackupSelfTestOptions): ValidatedSelfTestPaths {
  if (
    !options.userDataDir ||
    typeof options.userDataDir !== 'string' ||
    options.userDataDir.includes('\0')
  ) {
    throw new BackupContainmentError('Invalid app profile directory for backup self-test.')
  }

  const resolvedUserData = resolve(options.userDataDir)
  const userDataLink = findSymlinkOrJunctionInChain(resolvedUserData)
  if (userDataLink) {
    throw new BackupContainmentError(
      'App profile directory contains a symbolic link or junction; backup self-test refused.'
    )
  }
  const userDataStat = lstatSync(resolvedUserData, { throwIfNoEntry: false })
  if (!userDataStat || userDataStat.isSymbolicLink() || !userDataStat.isDirectory()) {
    throw new BackupContainmentError('App profile directory does not exist or is not a folder.')
  }

  const canonicalUserDataDir = realpathSync(resolvedUserData)
  const selfTestBaseRaw = join(canonicalUserDataDir, BACKUP_SELF_TEST_DIR_NAME)

  const baseStat = lstatSync(selfTestBaseRaw, { throwIfNoEntry: false })
  let canonicalSelfTestBase = selfTestBaseRaw
  const baseExisted = Boolean(baseStat)
  if (baseStat) {
    if (baseStat.isSymbolicLink() || !baseStat.isDirectory()) {
      throw new BackupContainmentError(
        'Backup self-test root must be a regular folder without symbolic links or junctions.'
      )
    }
    canonicalSelfTestBase = realpathSync(selfTestBaseRaw)
    if (
      normalizePathForLookup(dirname(canonicalSelfTestBase)) !==
      normalizePathForLookup(canonicalUserDataDir)
    ) {
      throw new BackupContainmentError(
        'Backup self-test root must stay directly inside the app profile directory.'
      )
    }
  }

  let runId: string
  let testRootDir: string

  if (options.targetTestRootDir !== undefined) {
    const rawTarget = options.targetTestRootDir
    if (!rawTarget || typeof rawTarget !== 'string' || rawTarget.includes('\0')) {
      throw new BackupContainmentError('Invalid backup self-test target path.')
    }
    if (!isAbsolute(rawTarget) || containsTraversalSegment(rawTarget)) {
      throw new BackupContainmentError(
        'Backup self-test target path must be an absolute path without traversal segments.'
      )
    }
    const resolvedTarget = resolve(rawTarget)
    if (findSymlinkOrJunctionInChain(resolvedTarget)) {
      throw new BackupContainmentError(
        'Backup self-test target contains a symbolic link or junction and was refused.'
      )
    }
    if (normalizePathForLookup(resolvedTarget) === normalizePathForLookup(canonicalSelfTestBase)) {
      throw new BackupContainmentError(
        'Backup self-test target cannot be the backup-self-test root folder itself.'
      )
    }
    if (normalizePathForLookup(resolvedTarget) === normalizePathForLookup(canonicalUserDataDir)) {
      throw new BackupContainmentError(
        'Backup self-test target cannot be the app profile root folder.'
      )
    }
    if (
      normalizePathForLookup(dirname(resolvedTarget)) !==
      normalizePathForLookup(canonicalSelfTestBase)
    ) {
      throw new BackupContainmentError(
        'Backup self-test target must be a strict child inside the app-owned backup-self-test folder.'
      )
    }
    const existingTargetStat = lstatSync(resolvedTarget, { throwIfNoEntry: false })
    if (existingTargetStat) {
      if (existingTargetStat.isSymbolicLink()) {
        throw new BackupContainmentError(
          'Backup self-test target cannot be a symbolic link or directory junction.'
        )
      }
      throw new BackupContainmentError(
        'Backup self-test target already exists; refusing to reuse or overwrite an existing folder.'
      )
    }
    const leafName = resolvedTarget.slice(dirname(resolvedTarget).length).replace(/^[\\/]+/, '')
    if (!UUID_REGEX.test(leafName)) {
      throw new BackupContainmentError(
        'Backup self-test target folder name must be a valid unique run identifier.'
      )
    }
    runId = leafName
    testRootDir = resolvedTarget
  } else {
    runId = options.runId && UUID_REGEX.test(options.runId) ? options.runId : randomUUID()
    testRootDir = join(canonicalSelfTestBase, runId)
  }

  const protectedPaths: Array<{ path: string; label: string }> = []
  for (const name of ACTIVE_PROFILE_PROTECTED_NAMES) {
    protectedPaths.push({
      path: join(canonicalUserDataDir, name),
      label: `active profile item "${name}"`
    })
  }
  if (options.backupRepoDir) {
    protectedPaths.push({ path: options.backupRepoDir, label: 'the backup repository' })
  }
  for (const src of options.activeSourceRoots ?? []) {
    protectedPaths.push({ path: src, label: 'a registered source folder' })
  }
  for (const vault of options.activeVaultRoots ?? []) {
    protectedPaths.push({ path: vault, label: 'a registered vault' })
  }

  assertNotOverlappingProtected(canonicalSelfTestBase, protectedPaths)
  assertNotOverlappingProtected(testRootDir, protectedPaths)

  return {
    canonicalUserDataDir,
    canonicalSelfTestBase,
    testRootDir,
    runId,
    baseExisted
  }
}

async function verifyRestoredCatalogReadOnly(
  restoredProfilePath: string,
  expectedCatalogSha256: string,
  signal?: AbortSignal
): Promise<{
  readonly openedReadOnly: boolean
  readonly integrityOk: boolean
  readonly tableCount: number
  readonly hashMatched: boolean
}> {
  const catalogPath = join(restoredProfilePath, 'vault-catalog.db')
  if (!existsSync(catalogPath)) {
    return {
      openedReadOnly: false,
      integrityOk: false,
      tableCount: 0,
      hashMatched: false
    }
  }

  const actualSha = await sha256FileStreaming(catalogPath, signal)
  const hashMatched = actualSha.toLowerCase() === expectedCatalogSha256.toLowerCase()

  if (signal?.aborted) {
    throw new BackupRestoreError('restore_cancelled', 'Restore operation cancelled')
  }

  let db: DatabaseSync | null = null
  try {
    db = new DatabaseSync(catalogPath, { readOnly: true })
    const integrity = db.prepare('PRAGMA integrity_check;').get() as
      { integrity_check?: string } | undefined
    const integrityOk = integrity?.integrity_check === 'ok'
    const tableRow = db
      .prepare("SELECT COUNT(*) AS cnt FROM sqlite_master WHERE type = 'table';")
      .get() as { cnt?: number } | undefined
    const tableCount = Number(tableRow?.cnt ?? 0)
    return {
      openedReadOnly: true,
      integrityOk,
      tableCount,
      hashMatched
    }
  } finally {
    try {
      db?.close()
    } catch {
      // ignore close errors during cleanup
    }
  }
}

function verifyAndCleanupTestRoot(params: {
  readonly testRootDir: string
  readonly canonicalSelfTestBase: string
  readonly runId: string
  readonly cleanupOverride?: (targetDir: string) => void
  readonly recoverySecret?: string
}): { readonly cleanupVerified: boolean; readonly cleanupError: string | null } {
  const { testRootDir, canonicalSelfTestBase, runId, cleanupOverride, recoverySecret } = params
  try {
    if (cleanupOverride) {
      cleanupOverride(testRootDir)
    } else {
      const linkInChain = findSymlinkOrJunctionInChain(testRootDir)
      if (linkInChain) {
        return {
          cleanupVerified: false,
          cleanupError:
            'Temporary backup test files could not be removed safely because a symbolic link or junction was detected.'
        }
      }
      const res = safeRemoveDirectoryTreeBottomUp({
        targetDir: testRootDir,
        expectedCanonicalParent: canonicalSelfTestBase,
        jobId: runId
      })
      if (res.status === 'refused' || res.status === 'failed') {
        return {
          cleanupVerified: false,
          cleanupError: redactSecretsAndPaths(
            'Temporary backup test files could not be completely removed.',
            recoverySecret
          )
        }
      }
    }
  } catch {
    return {
      cleanupVerified: false,
      cleanupError: 'Temporary backup test files could not be completely removed.'
    }
  }

  const stillExists =
    existsSync(testRootDir) || Boolean(lstatSync(testRootDir, { throwIfNoEntry: false }))
  if (stillExists) {
    return {
      cleanupVerified: false,
      cleanupError: 'Temporary backup test files still remain after cleanup finished.'
    }
  }
  return {
    cleanupVerified: true,
    cleanupError: null
  }
}

export async function runIsolatedBackupSelfTest(
  options: RunIsolatedBackupSelfTestOptions
): Promise<BackupSelfTestResult> {
  const startMs = Date.now()

  if (!isValidBackupSnapshotId(options.snapshotId)) {
    throw new BackupRestoreError(
      'snapshot_id_invalid',
      'Snapshot identifier is invalid and cannot be tested safely'
    )
  }
  if (!options.transport && !options.backupRepoDir) {
    throw new BackupContainmentError(
      'A backup repository directory or remote transport is required to run a backup test.'
    )
  }

  // Strictly validate containment BEFORE creating or deleting anything.
  const validated = validateSelfTestTarget(options)

  if (options.signal?.aborted) {
    throw new BackupRestoreError('restore_cancelled', 'Restore operation cancelled')
  }

  const testProfileDir = join(validated.testRootDir, 'profile')
  const testVaultDir = join(validated.testRootDir, 'vault')

  let createdTestRoot = false
  let passed: boolean
  let cancelled = false
  let outcome: BackupSelfTestOutcome
  let repositoryId: string | null = null
  let verifiedFileCount = 0
  let catalogOpenedReadOnly = false
  let catalogIntegrityOk = false
  let catalogTableCount = 0
  let catalogHashMatched = false
  let hasVault = false
  let hasAnnotations = false
  let failureCode: string | null = null
  let failureReason: string | null = null
  let cleanupVerified = true
  let cleanupError: string | null = null

  const emitPhase = (
    phase: BackupSelfTestProgressEvent['phase'],
    statusText: string,
    completedCount = 0
  ): void => {
    options.onProgress?.({
      runId: validated.runId,
      snapshotId: options.snapshotId,
      phase,
      statusText,
      completedCount,
      totalCount: null,
      restoredBytes: 0,
      totalBytes: 0
    })
  }

  const checkNotCancelled = (): void => {
    if (options.signal?.aborted) {
      throw new BackupRestoreError('restore_cancelled', 'Restore operation cancelled')
    }
  }

  try {
    emitPhase('checking_space', 'Checking temporary space for backup test…')
    checkNotCancelled()

    if (!validated.baseExisted) {
      mkdirSync(validated.canonicalSelfTestBase, { recursive: true })
    }
    const baseCheck = lstatSync(validated.canonicalSelfTestBase)
    if (baseCheck.isSymbolicLink() || !baseCheck.isDirectory()) {
      throw new BackupContainmentError('Backup self-test root is not a regular folder.')
    }
    mkdirSync(validated.testRootDir, { recursive: false })
    createdTestRoot = true
    writeOwnerMarkerSync(validated.testRootDir, {
      schema: 'pv_self_test_owner_v1',
      runId: validated.runId,
      snapshotId: options.snapshotId,
      startedAtMs: startMs,
      pid: process.pid
    })

    emitPhase('restoring_files', 'Restoring backup into a temporary test folder…')
    checkNotCancelled()

    // Note: `restoreRecoveryPointToIsolatedProfile` rejects targetProfileDir if it is inside
    // `activeUserDataDir`. We already strictly verified that `testRootDir` is an isolated UUID
    // child inside `<userDataDir>/backup-self-test/` and disjoint from all active profile files,
    // so we omit `activeUserDataDir` here while still passing `activeSourceRoots` and `activeVaultRoots`.
    let restoreResult: RestoreRecoveryPointResult
    const forwardRestoreProgress = (ev: {
      readonly phase: string
      readonly statusText: string
      readonly completedCount: number
      readonly totalCount: number | null
      readonly restoredBytes: number
      readonly totalBytes: number | null
    }): void => {
      const mappedPhase: BackupSelfTestProgressEvent['phase'] =
        ev.phase === 'checking_space'
          ? 'checking_space'
          : ev.phase === 'verifying'
            ? 'verifying'
            : 'restoring_files'
      options.onProgress?.({
        runId: validated.runId,
        snapshotId: options.snapshotId,
        phase: mappedPhase,
        statusText: ev.statusText,
        completedCount: ev.completedCount,
        totalCount: ev.totalCount,
        restoredBytes: ev.restoredBytes,
        totalBytes: ev.totalBytes ?? 0
      })
    }
    if (options.transport) {
      restoreResult = await restoreRemoteRecoveryPointToIsolatedProfile({
        transport: options.transport,
        snapshotId: options.snapshotId,
        expectedRepositoryId: options.expectedRepositoryId,
        targetProfileDir: testProfileDir,
        targetVaultDir: testVaultDir,
        activeSourceRoots: options.activeSourceRoots ?? [],
        activeVaultRoots: options.activeVaultRoots ?? [],
        recoverySecret: options.recoverySecret,
        signal: options.signal,
        restoreJobId: validated.runId,
        onProgress: forwardRestoreProgress
      })
    } else {
      restoreResult = await restoreRecoveryPointToIsolatedProfile({
        backupRepoDir: options.backupRepoDir!,
        snapshotId: options.snapshotId,
        expectedRepositoryId: options.expectedRepositoryId,
        targetProfileDir: testProfileDir,
        targetVaultDir: testVaultDir,
        activeSourceRoots: options.activeSourceRoots ?? [],
        activeVaultRoots: options.activeVaultRoots ?? [],
        recoverySecret: options.recoverySecret,
        signal: options.signal,
        restoreJobId: validated.runId,
        onProgress: forwardRestoreProgress
      })
    }

    repositoryId = restoreResult.repositoryId
    verifiedFileCount = restoreResult.verifiedFileCount
    hasVault =
      restoreResult.restoredVaultPath !== null &&
      existsSync(join(restoreResult.restoredVaultPath, 'vault.json'))
    hasAnnotations = existsSync(
      join(restoreResult.restoredProfilePath, 'annotations', 'review-journal.jsonl')
    )

    emitPhase('verifying', 'Verifying restored library database…', verifiedFileCount)
    checkNotCancelled()

    const catalogCheck = await verifyRestoredCatalogReadOnly(
      restoreResult.restoredProfilePath,
      restoreResult.catalogSha256,
      options.signal
    )
    catalogOpenedReadOnly = catalogCheck.openedReadOnly
    catalogIntegrityOk = catalogCheck.integrityOk
    catalogTableCount = catalogCheck.tableCount
    catalogHashMatched = catalogCheck.hashMatched

    if (catalogOpenedReadOnly && catalogIntegrityOk && catalogHashMatched) {
      passed = true
      outcome = 'full_restore_test'
    } else {
      passed = false
      outcome = 'failed'
      failureCode = 'catalog_corrupt'
      failureReason = !catalogOpenedReadOnly
        ? 'The restored library database could not be opened.'
        : !catalogIntegrityOk
          ? 'The restored library database did not pass its integrity check.'
          : 'The restored library database fingerprint did not match the backup.'
    }
  } catch (err) {
    passed = false
    const sanitized = sanitizeFailureReason(err, options.recoverySecret)
    failureCode = sanitized.code
    failureReason = sanitized.reason
    if (sanitized.code === 'restore_cancelled') {
      cancelled = true
      outcome = 'cancelled'
    } else if (sanitized.code === 'recovery_point_incomplete') {
      outcome = 'incomplete'
    } else {
      outcome = 'failed'
    }
  } finally {
    if (createdTestRoot) {
      options.onProgress?.({
        runId: validated.runId,
        snapshotId: options.snapshotId,
        phase: 'cleaning_up',
        statusText: 'Cleaning up temporary backup test files…',
        completedCount: verifiedFileCount,
        totalCount: null,
        restoredBytes: 0,
        totalBytes: 0
      })
      const cleanup = verifyAndCleanupTestRoot({
        testRootDir: validated.testRootDir,
        canonicalSelfTestBase: validated.canonicalSelfTestBase,
        runId: validated.runId,
        cleanupOverride: options.__cleanupOverride,
        recoverySecret: options.recoverySecret
      })
      cleanupVerified = cleanup.cleanupVerified
      cleanupError = cleanup.cleanupError
    }
  }

  return {
    passed,
    cancelled,
    outcome,
    verificationScope: outcome,
    snapshotId: options.snapshotId,
    repositoryId,
    verifiedFileCount,
    catalogOpenedReadOnly,
    catalogIntegrityOk,
    catalogTableCount,
    catalogHashMatched,
    hasVault,
    hasAnnotations,
    durationMs: Math.max(0, Date.now() - startMs),
    cleanupVerified,
    cleanupError,
    failureCode,
    failureReason
  }
}
