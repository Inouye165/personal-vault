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
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { BackupSelfTestResult } from '../../../shared/validation/backup-ipc-schemas'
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

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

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
  readonly backupRepoDir?: string
  readonly transport?: BackupTransport
  readonly expectedRepositoryId?: string
  readonly activeSourceRoots?: readonly string[]
  readonly activeVaultRoots?: readonly string[]
  readonly recoverySecret?: string
  readonly signal?: AbortSignal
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

function sha256Hex(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

function containsTraversalSegment(rawPath: string): boolean {
  return rawPath.split(/[\\/]+/).some((seg) => seg === '..')
}

function redactSecretsAndPaths(text: string, recoverySecret?: string): string {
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
    runId = randomUUID()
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

function verifyRestoredCatalogReadOnly(
  restoredProfilePath: string,
  expectedCatalogSha256: string
): {
  readonly openedReadOnly: boolean
  readonly integrityOk: boolean
  readonly tableCount: number
  readonly hashMatched: boolean
} {
  const catalogPath = join(restoredProfilePath, 'vault-catalog.db')
  if (!existsSync(catalogPath)) {
    return {
      openedReadOnly: false,
      integrityOk: false,
      tableCount: 0,
      hashMatched: false
    }
  }

  const actualSha = sha256Hex(readFileSync(catalogPath))
  const hashMatched = actualSha.toLowerCase() === expectedCatalogSha256.toLowerCase()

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

  try {
    if (!validated.baseExisted) {
      mkdirSync(validated.canonicalSelfTestBase, { recursive: true })
    }
    const baseCheck = lstatSync(validated.canonicalSelfTestBase)
    if (baseCheck.isSymbolicLink() || !baseCheck.isDirectory()) {
      throw new BackupContainmentError('Backup self-test root is not a regular folder.')
    }
    mkdirSync(validated.testRootDir, { recursive: false })
    createdTestRoot = true

    // Note: `restoreRecoveryPointToIsolatedProfile` rejects targetProfileDir if it is inside
    // `activeUserDataDir`. We already strictly verified that `testRootDir` is an isolated UUID
    // child inside `<userDataDir>/backup-self-test/` and disjoint from all active profile files,
    // so we omit `activeUserDataDir` here while still passing `activeSourceRoots` and `activeVaultRoots`.
    let restoreResult: RestoreRecoveryPointResult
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
        restoreJobId: validated.runId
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
        restoreJobId: validated.runId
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

    const catalogCheck = verifyRestoredCatalogReadOnly(
      restoreResult.restoredProfilePath,
      restoreResult.catalogSha256
    )
    catalogOpenedReadOnly = catalogCheck.openedReadOnly
    catalogIntegrityOk = catalogCheck.integrityOk
    catalogTableCount = catalogCheck.tableCount
    catalogHashMatched = catalogCheck.hashMatched

    if (catalogOpenedReadOnly && catalogIntegrityOk && catalogHashMatched) {
      passed = true
    } else {
      passed = false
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
  } finally {
    if (createdTestRoot) {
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
