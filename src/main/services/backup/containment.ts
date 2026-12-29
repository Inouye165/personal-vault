/**
 * Personal Vault — Stage 8B Capture-Only Staging Path Containment
 *
 * Ensures backup staging directories remain strictly inside app-owned `userDataDir`,
 * free of symbolic links or Windows directory junctions, and disjoint from all
 * registered source roots and vaults.
 */

import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync
} from 'node:fs'
import { lstat as lstatAsync, realpath as realpathAsync } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, normalize, resolve } from 'node:path'
import type { BackupInspectLocalDestinationResponse } from '../../../shared/validation/backup-ipc-schemas'
import { BackupRepositoryIdentityV1Schema } from '../../../shared/validation/backup-schemas'
import { canonicalizeWithAncestorPolicySync, JournalSecurityError } from '../annotations/journal'
import { isSameOrDescendantPath } from '../catalog/path-normalization'
import { BackupContainmentError } from './errors'

export interface ValidateBackupDestinationPathParams {
  readonly destinationDir: string
  readonly sourceRoots: readonly string[]
  readonly vaultRoots: readonly string[]
  readonly userDataDir: string
  readonly allowUnavailableDestination?: boolean
}

export interface ValidateBackupStagingDirParams {
  readonly stagingDir: string
  readonly userDataDir: string
  readonly sourceRoots: readonly string[]
  readonly vaultRoots: readonly string[]
}

function isIsolatedProfileUserDataDir(userDataDir: string | undefined): boolean {
  if (!userDataDir) return false
  if (process.env.PV_RESTORED_LIBRARIES_ROOT?.trim()) return true
  const resolved = resolve(userDataDir).toLowerCase()
  const appData = process.env.APPDATA?.trim().toLowerCase()
  const localAppData = process.env.LOCALAPPDATA?.trim().toLowerCase()
  if (appData && resolved.startsWith(appData)) return false
  if (localAppData && resolved.startsWith(localAppData)) return false
  return true
}

/**
 * Computes the default local folder path where Personal Vault stores its verified library copies.
 */
export function computeRecommendedCopyFolderPath(
  userDataDir: string | undefined,
  documentsDir?: string | null
): string {
  if (userDataDir && isIsolatedProfileUserDataDir(userDataDir)) {
    return join(dirname(resolve(userDataDir)), 'vault')
  }
  if (documentsDir && documentsDir.trim().length > 0) {
    return join(documentsDir, 'Personal Vault')
  }
  return join(homedir(), 'Documents', 'Personal Vault')
}

function safeLstatForContainment(targetPath: string): ReturnType<typeof lstatSync> | undefined {
  try {
    return lstatSync(targetPath, { throwIfNoEntry: false })
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code
    if (
      isUncPath(targetPath) &&
      (code === 'UNKNOWN' ||
        code === 'ENOENT' ||
        code === 'ENOTDIR' ||
        code === 'EHOSTUNREACH' ||
        code === 'ENETUNREACH')
    ) {
      return undefined
    }
    throw err
  }
}

function assertNoSymlinkOrJunctionInChain(targetPath: string, label: string): void {
  let curr = resolve(targetPath)
  while (true) {
    let st: ReturnType<typeof lstatSync> | undefined
    try {
      st = safeLstatForContainment(curr)
    } catch (err) {
      throw new BackupContainmentError(
        `Unable to inspect ${label} path segment "${curr}": ${(err as Error).message}`
      )
    }
    if (st && st.isSymbolicLink()) {
      throw new BackupContainmentError(
        `Symbolic link or directory junction rejected in ${label}: "${curr}"`
      )
    }
    const parent = dirname(curr)
    if (parent === curr) {
      break
    }
    curr = parent
  }
}

export function validateBackupStagingDir(params: ValidateBackupStagingDirParams): string {
  if (!params.stagingDir || typeof params.stagingDir !== 'string') {
    throw new BackupContainmentError('Backup staging directory must be a non-empty path')
  }
  if (!params.userDataDir || typeof params.userDataDir !== 'string') {
    throw new BackupContainmentError('App userData directory must be a non-empty path')
  }

  assertNoSymlinkOrJunctionInChain(params.userDataDir, 'app userData directory')
  assertNoSymlinkOrJunctionInChain(params.stagingDir, 'backup staging directory')

  let canonicalUserData: string
  try {
    canonicalUserData = existsSync(params.userDataDir)
      ? realpathSync(params.userDataDir)
      : canonicalizeWithAncestorPolicySync(params.userDataDir)
  } catch (err) {
    throw new BackupContainmentError(
      `Failed to resolve canonical userData directory: ${(err as Error).message}`
    )
  }

  let canonicalStaging: string
  try {
    canonicalStaging = canonicalizeWithAncestorPolicySync(params.stagingDir)
  } catch (err) {
    throw new BackupContainmentError(
      `Failed to resolve canonical staging directory: ${(err as Error).message}`
    )
  }

  if (
    !isSameOrDescendantPath(canonicalUserData, canonicalStaging) ||
    isSameOrDescendantPath(canonicalStaging, canonicalUserData)
  ) {
    throw new BackupContainmentError(
      `Backup staging directory "${params.stagingDir}" must be a strict subdirectory of app userData`
    )
  }

  const rejectOverlap = (protectedRoot: string, kind: string): void => {
    if (!protectedRoot) return
    const canonicalProtected = canonicalizeProtectedPath(protectedRoot)
    if (
      isSameOrDescendantPath(canonicalProtected, canonicalStaging) ||
      isSameOrDescendantPath(canonicalStaging, canonicalProtected)
    ) {
      throw new BackupContainmentError(
        `Backup staging directory "${params.stagingDir}" overlaps with ${kind}`
      )
    }
  }

  for (const src of params.sourceRoots) {
    rejectOverlap(src, 'a registered source root')
  }
  for (const vault of params.vaultRoots) {
    rejectOverlap(vault, 'a registered vault')
  }

  return canonicalStaging
}

function isUncPath(targetPath: string): boolean {
  return /^\\\\[^\\]+\\[^\\]+/.test(targetPath)
}

function canonicalizeProtectedPath(targetPath: string): string {
  if (isUncPath(targetPath)) {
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

export function validateBackupDestinationPath(params: ValidateBackupDestinationPathParams): string {
  if (!params.destinationDir || typeof params.destinationDir !== 'string') {
    throw new BackupContainmentError('Backup destination directory must be a non-empty path')
  }

  const resolvedDest = resolve(params.destinationDir)
  assertNoSymlinkOrJunctionInChain(resolvedDest, 'backup destination directory')

  let canonicalDest: string
  let existingEntries: string[] | null = null
  const destStat = safeLstatForContainment(resolvedDest)
  if (destStat) {
    if (destStat.isSymbolicLink() || !destStat.isDirectory()) {
      throw new BackupContainmentError('Backup destination path must be a regular directory')
    }
    canonicalDest = realpathSync(resolvedDest)
    existingEntries = readdirSync(canonicalDest)
  } else if (isUncPath(resolvedDest)) {
    canonicalDest = resolvedDest
  } else {
    try {
      canonicalDest = canonicalizeWithAncestorPolicySync(resolvedDest)
    } catch (err) {
      if (err instanceof JournalSecurityError && params.allowUnavailableDestination) {
        canonicalDest = resolve(normalize(resolvedDest))
      } else {
        throw err
      }
    }
  }

  const checkProtected = (protectedPath: string, kind: string): void => {
    if (!protectedPath) return
    const canonicalProtected = canonicalizeProtectedPath(protectedPath)
    if (
      isSameOrDescendantPath(canonicalProtected, canonicalDest) ||
      isSameOrDescendantPath(canonicalDest, canonicalProtected)
    ) {
      throw new BackupContainmentError(`Backup destination directory overlaps with ${kind}`)
    }
  }

  for (const src of params.sourceRoots) checkProtected(src, 'a registered source root')
  for (const vault of params.vaultRoots) checkProtected(vault, 'a registered vault')
  checkProtected(params.userDataDir, 'app-owned data storage')

  if (existingEntries && existingEntries.length > 0) {
    const repoJsonPath = join(canonicalDest, 'repository.json')
    if (!existsSync(repoJsonPath)) {
      throw new BackupContainmentError(
        'Backup destination directory is non-empty and does not contain a valid repository.json'
      )
    }
    try {
      const repoSt = lstatSync(repoJsonPath)
      if (repoSt.isSymbolicLink() || !repoSt.isFile()) {
        throw new BackupContainmentError(
          'Existing backup destination repository.json is not a regular file. Existing backup files were left untouched.'
        )
      }
      const raw = readFileSync(repoJsonPath, 'utf8')
      BackupRepositoryIdentityV1Schema.parse(JSON.parse(raw))
    } catch (err) {
      if (err instanceof BackupContainmentError) {
        throw err
      }
      throw new BackupContainmentError(
        'Existing backup destination repository.json is damaged or unreadable. Existing backup files were left untouched.'
      )
    }
  }

  return canonicalDest
}

export interface ValidateRestoreTargetPathsParams {
  readonly targetProfileDir: string
  readonly targetVaultDir: string | null
  readonly backupRepoDir: string
  readonly activeUserDataDir?: string
  readonly activeSourceRoots: readonly string[]
  readonly activeVaultRoots: readonly string[]
}

export interface ValidatedRestoreTargetPaths {
  readonly targetProfileDir: string
  readonly targetVaultDir: string | null
  readonly backupRepoDir: string
}

function validateIsolatedEmptyTargetDir(targetDir: string, label: string): string {
  if (!targetDir || typeof targetDir !== 'string') {
    throw new BackupContainmentError(`${label} must be a non-empty path`)
  }
  const resolved = resolve(targetDir)
  assertNoSymlinkOrJunctionInChain(resolved, label)

  const targetStat = safeLstatForContainment(resolved)
  if (targetStat) {
    if (targetStat.isSymbolicLink() || !targetStat.isDirectory()) {
      throw new BackupContainmentError(`${label} must be a regular directory`)
    }
    const canonical = realpathSync(resolved)
    if (readdirSync(canonical).length > 0) {
      throw new BackupContainmentError(
        `${label} "${targetDir}" must be a fresh or strictly empty directory`
      )
    }
    return canonical
  }

  try {
    return canonicalizeWithAncestorPolicySync(resolved)
  } catch (err) {
    throw new BackupContainmentError(
      `Failed to resolve canonical ${label}: ${(err as Error).message}`
    )
  }
}

export function validateRestoreTargetPaths(
  params: ValidateRestoreTargetPathsParams
): ValidatedRestoreTargetPaths {
  if (!params.backupRepoDir || typeof params.backupRepoDir !== 'string') {
    throw new BackupContainmentError('Backup repository directory must be a non-empty path')
  }
  const resolvedRepo = resolve(params.backupRepoDir)
  assertNoSymlinkOrJunctionInChain(resolvedRepo, 'backup repository directory')
  const canonicalRepo = existsSync(resolvedRepo)
    ? realpathSync(resolvedRepo)
    : isUncPath(resolvedRepo)
      ? resolvedRepo
      : canonicalizeWithAncestorPolicySync(resolvedRepo)

  const canonicalProfile = validateIsolatedEmptyTargetDir(
    params.targetProfileDir,
    'restore target profile directory'
  )
  const canonicalVault =
    params.targetVaultDir !== null
      ? validateIsolatedEmptyTargetDir(params.targetVaultDir, 'restore target vault directory')
      : null

  const assertDisjoint = (a: string, b: string, labelA: string, labelB: string): void => {
    if (isSameOrDescendantPath(a, b) || isSameOrDescendantPath(b, a)) {
      throw new BackupContainmentError(`${labelA} overlaps with ${labelB}`)
    }
  }

  if (canonicalVault !== null) {
    assertDisjoint(
      canonicalProfile,
      canonicalVault,
      'restore target profile directory',
      'restore target vault directory'
    )
  }

  const checkAgainstProtected = (protectedPath: string, kind: string): void => {
    if (!protectedPath) return
    const canonicalProtected = canonicalizeProtectedPath(protectedPath)
    assertDisjoint(canonicalProfile, canonicalProtected, 'restore target profile directory', kind)
    if (canonicalVault !== null) {
      assertDisjoint(canonicalVault, canonicalProtected, 'restore target vault directory', kind)
    }
  }

  checkAgainstProtected(canonicalRepo, 'the backup repository')
  if (params.activeUserDataDir) {
    checkAgainstProtected(params.activeUserDataDir, 'active app userData')
  }
  for (const src of params.activeSourceRoots) {
    checkAgainstProtected(src, 'a registered source root')
  }
  for (const vault of params.activeVaultRoots) {
    checkAgainstProtected(vault, 'a registered vault')
  }

  return {
    targetProfileDir: canonicalProfile,
    targetVaultDir: canonicalVault,
    backupRepoDir: canonicalRepo
  }
}

function isDriveRootPath(resolvedPath: string): boolean {
  return dirname(resolvedPath) === resolvedPath
}

function findNearestExistingAncestor(targetPath: string): string | null {
  let curr = resolve(targetPath)
  while (true) {
    if (existsSync(curr)) {
      return curr
    }
    const parent = dirname(curr)
    if (parent === curr) {
      return null
    }
    curr = parent
  }
}

function classifyAccessFailure(err: unknown): {
  readonly status: 'read_only' | 'access_denied' | 'unavailable'
  readonly message: string
  readonly nextSteps: string
} {
  const code = (err as NodeJS.ErrnoException | undefined)?.code
  if (code === 'EROFS') {
    return {
      status: 'read_only',
      message: 'This drive or folder is read-only.',
      nextSteps:
        'Unlock the drive or switch off write protection, or choose another writable folder.'
    }
  }
  if (code === 'EACCES' || code === 'EPERM') {
    return {
      status: 'access_denied',
      message: 'Personal Vault does not have permission to write to this folder.',
      nextSteps: 'Choose a folder you can write to, or check folder permissions.'
    }
  }
  return {
    status: 'unavailable',
    message: 'This drive or folder is currently unavailable.',
    nextSteps: 'Check that the drive is connected and powered on, or choose another folder.'
  }
}

function checkProtectedOverlap(
  candidatePath: string,
  params: Pick<ValidateBackupDestinationPathParams, 'sourceRoots' | 'vaultRoots' | 'userDataDir'>
): string | null {
  const check = (protectedPath: string, kind: string): string | null => {
    if (!protectedPath) return null
    const canonicalProtected = canonicalizeProtectedPath(protectedPath)
    if (
      isSameOrDescendantPath(canonicalProtected, candidatePath) ||
      isSameOrDescendantPath(candidatePath, canonicalProtected)
    ) {
      return kind
    }
    return null
  }
  for (const src of params.sourceRoots) {
    const hit = check(src, 'a scanned source folder')
    if (hit) return hit
  }
  for (const vault of params.vaultRoots) {
    const hit = check(vault, 'your vault storage')
    if (hit) return hit
  }
  return check(params.userDataDir, 'app data storage')
}

function tryReadBackupRepositoryInfo(dirPath: string):
  | {
      readonly valid: true
      readonly info: {
        repositoryId: string
        formatVersion: number
        createdAtMs: number
        encryptionMode: 'none' | 'aes-256-gcm-v1'
      }
    }
  | { readonly valid: false; readonly error: string }
  | null {
  const repoJsonPath = join(dirPath, 'repository.json')
  try {
    const st = lstatSync(repoJsonPath)
    if (st.isSymbolicLink() || !st.isFile()) {
      return { valid: false, error: 'repository.json must be a regular file' }
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
      return null
    }
    return { valid: false, error: err instanceof Error ? err.message : String(err) }
  }
  try {
    const parsed = BackupRepositoryIdentityV1Schema.parse(
      JSON.parse(readFileSync(repoJsonPath, 'utf8'))
    )
    return {
      valid: true,
      info: {
        repositoryId: parsed.repositoryId,
        formatVersion: parsed.formatVersion,
        createdAtMs: parsed.createdAtMs,
        encryptionMode: parsed.encryptionMode
      }
    }
  } catch (err) {
    return { valid: false, error: err instanceof Error ? err.message : String(err) }
  }
}

function suggestDedicatedSubfolder(
  parentDir: string,
  isDriveRoot: boolean,
  params: ValidateBackupDestinationPathParams
): BackupInspectLocalDestinationResponse {
  const baseName = 'Personal Vault Backup'
  const baseCandidate = join(parentDir, baseName)

  for (let index = 1; index <= 50; index++) {
    const folderName = index === 1 ? baseName : `${baseName} ${index}`
    const candidate = join(parentDir, folderName)
    try {
      assertNoSymlinkOrJunctionInChain(candidate, 'backup destination directory')
    } catch {
      continue
    }

    if (!existsSync(candidate)) {
      const overlapKind = checkProtectedOverlap(candidate, params)
      if (overlapKind) continue
      const isRenamed = index > 1
      return {
        status: 'suggest_subfolder',
        resolvedPath: parentDir,
        isDriveRoot,
        message: isRenamed
          ? `"${baseCandidate}" contains other files. Use an available dedicated folder instead:`
          : isDriveRoot
            ? `Backups should be kept in a dedicated folder rather than at the root of ${parentDir}.`
            : `This folder contains other files. Store your backup in a dedicated folder instead:`,
        nextSteps: 'Confirm to create and use this folder, or choose another folder.',
        suggestedPath: candidate,
        suggestedKind: isRenamed ? 'renamed_new_folder' : 'new_folder',
        conflictPath: isRenamed ? baseCandidate : null,
        existingRepository: null,
        rawError: null
      }
    }

    let st
    try {
      st = lstatSync(candidate)
    } catch {
      continue
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      continue
    }

    let canonicalCandidate: string
    let entries: string[]
    try {
      canonicalCandidate = realpathSync(candidate)
      accessSync(canonicalCandidate, constants.R_OK | constants.W_OK)
      entries = readdirSync(canonicalCandidate)
    } catch {
      continue
    }

    if (checkProtectedOverlap(canonicalCandidate, params)) {
      continue
    }

    if (entries.length === 0) {
      const isRenamed = index > 1
      return {
        status: 'suggest_subfolder',
        resolvedPath: parentDir,
        isDriveRoot,
        message: isRenamed
          ? `"${baseCandidate}" contains other files. Use this empty folder instead:`
          : isDriveRoot
            ? `Backups should be kept in a dedicated folder rather than at the root of ${parentDir}.`
            : `This folder contains other files. Use this empty dedicated folder instead:`,
        nextSteps: 'Use this folder or choose another folder.',
        suggestedPath: canonicalCandidate,
        suggestedKind: isRenamed ? 'renamed_new_folder' : 'empty_folder',
        conflictPath: isRenamed ? baseCandidate : null,
        existingRepository: null,
        rawError: null
      }
    }

    const repoCheck = tryReadBackupRepositoryInfo(canonicalCandidate)
    if (repoCheck?.valid) {
      const encNote =
        repoCheck.info.encryptionMode === 'aes-256-gcm-v1'
          ? 'protected with a recovery key'
          : 'not encrypted'
      return {
        status: 'suggest_subfolder',
        resolvedPath: parentDir,
        isDriveRoot,
        message: `Found an existing Personal Vault backup (${encNote}) in "${canonicalCandidate}".`,
        nextSteps:
          'Use this folder to keep your existing backup history, or choose another folder.',
        suggestedPath: canonicalCandidate,
        suggestedKind: 'existing_backup',
        conflictPath: null,
        existingRepository: repoCheck.info,
        rawError: null
      }
    }
  }

  return {
    status: 'invalid',
    resolvedPath: parentDir,
    isDriveRoot,
    message: 'Could not find an available dedicated backup folder name in this location.',
    nextSteps: 'Create an empty folder manually and select it.',
    suggestedPath: null,
    suggestedKind: null,
    conflictPath: null,
    existingRepository: null,
    rawError: null
  }
}

export function inspectLocalBackupDestination(
  params: ValidateBackupDestinationPathParams
): BackupInspectLocalDestinationResponse {
  if (
    !params.destinationDir ||
    typeof params.destinationDir !== 'string' ||
    !params.destinationDir.trim()
  ) {
    return {
      status: 'invalid',
      resolvedPath: '',
      isDriveRoot: false,
      message: 'Please choose or enter a backup folder path.',
      nextSteps: 'Click Browse to select a folder or drive.',
      suggestedPath: null,
      suggestedKind: null,
      conflictPath: null,
      existingRepository: null,
      rawError: null
    }
  }

  const resolvedDest = resolve(params.destinationDir.trim())
  const isDriveRoot = isDriveRootPath(resolvedDest)

  try {
    assertNoSymlinkOrJunctionInChain(resolvedDest, 'backup destination directory')
  } catch (err) {
    return {
      status: 'invalid',
      resolvedPath: resolvedDest,
      isDriveRoot,
      message: 'Symbolic links and directory junctions cannot be used for backup destinations.',
      nextSteps: 'Choose a regular folder on a local drive, USB drive, or network share.',
      suggestedPath: null,
      suggestedKind: null,
      conflictPath: null,
      existingRepository: null,
      rawError: err instanceof Error ? err.message : String(err)
    }
  }

  if (!existsSync(resolvedDest)) {
    const ancestor = findNearestExistingAncestor(resolvedDest)
    if (!ancestor) {
      return {
        status: 'unavailable',
        resolvedPath: resolvedDest,
        isDriveRoot,
        message: 'This drive or location is not connected.',
        nextSteps: 'Reconnect the drive and try again, or choose another folder.',
        suggestedPath: null,
        suggestedKind: null,
        conflictPath: null,
        existingRepository: null,
        rawError: `Path does not exist: ${resolvedDest}`
      }
    }

    try {
      accessSync(ancestor, constants.R_OK | constants.W_OK)
    } catch (err) {
      const classified = classifyAccessFailure(err)
      return {
        status: classified.status,
        resolvedPath: resolvedDest,
        isDriveRoot,
        message: classified.message,
        nextSteps: classified.nextSteps,
        suggestedPath: null,
        suggestedKind: null,
        conflictPath: null,
        existingRepository: null,
        rawError: err instanceof Error ? err.message : String(err)
      }
    }

    if (isDriveRoot) {
      return {
        status: 'unavailable',
        resolvedPath: resolvedDest,
        isDriveRoot: true,
        message: `Drive ${resolvedDest} is not available.`,
        nextSteps: 'Reconnect the drive and try again, or choose another folder.',
        suggestedPath: null,
        suggestedKind: null,
        conflictPath: null,
        existingRepository: null,
        rawError: `Drive root does not exist: ${resolvedDest}`
      }
    }

    let canonicalNew: string
    try {
      canonicalNew = isUncPath(resolvedDest)
        ? resolvedDest
        : canonicalizeWithAncestorPolicySync(resolvedDest)
    } catch (err) {
      return {
        status: 'unavailable',
        resolvedPath: resolvedDest,
        isDriveRoot,
        message: 'This drive or folder path cannot be accessed right now.',
        nextSteps: 'Check that the drive is connected, or choose another folder.',
        suggestedPath: null,
        suggestedKind: null,
        conflictPath: null,
        existingRepository: null,
        rawError: err instanceof Error ? err.message : String(err)
      }
    }

    const overlapKind = checkProtectedOverlap(canonicalNew, params)
    if (overlapKind) {
      return {
        status: 'overlap',
        resolvedPath: canonicalNew,
        isDriveRoot,
        message: `Backup destination cannot be inside ${overlapKind}.`,
        nextSteps: 'Choose a separate folder or drive for backups.',
        suggestedPath: null,
        suggestedKind: null,
        conflictPath: null,
        existingRepository: null,
        rawError: null
      }
    }

    return {
      status: 'ready_new',
      resolvedPath: canonicalNew,
      isDriveRoot,
      message: 'This folder will be created when you save the destination.',
      nextSteps: null,
      suggestedPath: null,
      suggestedKind: null,
      conflictPath: null,
      existingRepository: null,
      rawError: null
    }
  }

  let st
  try {
    st = lstatSync(resolvedDest)
  } catch (err) {
    const classified = classifyAccessFailure(err)
    return {
      status: classified.status,
      resolvedPath: resolvedDest,
      isDriveRoot,
      message: classified.message,
      nextSteps: classified.nextSteps,
      suggestedPath: null,
      suggestedKind: null,
      conflictPath: null,
      existingRepository: null,
      rawError: err instanceof Error ? err.message : String(err)
    }
  }

  if (st.isSymbolicLink() || !st.isDirectory()) {
    return {
      status: 'invalid',
      resolvedPath: resolvedDest,
      isDriveRoot,
      message: 'The selected path is not a regular folder.',
      nextSteps: 'Choose a regular folder instead.',
      suggestedPath: null,
      suggestedKind: null,
      conflictPath: null,
      existingRepository: null,
      rawError: null
    }
  }

  const canonicalDest = realpathSync(resolvedDest)

  try {
    accessSync(canonicalDest, constants.R_OK | constants.W_OK)
  } catch (err) {
    const classified = classifyAccessFailure(err)
    return {
      status: classified.status,
      resolvedPath: canonicalDest,
      isDriveRoot,
      message: classified.message,
      nextSteps: classified.nextSteps,
      suggestedPath: null,
      suggestedKind: null,
      conflictPath: null,
      existingRepository: null,
      rawError: err instanceof Error ? err.message : String(err)
    }
  }

  const overlapKind = checkProtectedOverlap(canonicalDest, params)
  if (overlapKind) {
    return {
      status: 'overlap',
      resolvedPath: canonicalDest,
      isDriveRoot,
      message: `Backup destination cannot overlap with ${overlapKind}.`,
      nextSteps: 'Choose a separate folder or drive for backups.',
      suggestedPath: null,
      suggestedKind: null,
      conflictPath: null,
      existingRepository: null,
      rawError: null
    }
  }

  let entries: string[]
  try {
    entries = readdirSync(canonicalDest)
  } catch (err) {
    const classified = classifyAccessFailure(err)
    return {
      status: classified.status,
      resolvedPath: canonicalDest,
      isDriveRoot,
      message: classified.message,
      nextSteps: classified.nextSteps,
      suggestedPath: null,
      suggestedKind: null,
      conflictPath: null,
      existingRepository: null,
      rawError: err instanceof Error ? err.message : String(err)
    }
  }

  if (entries.length === 0) {
    if (isDriveRoot) {
      return suggestDedicatedSubfolder(canonicalDest, true, params)
    }
    return {
      status: 'ready_empty',
      resolvedPath: canonicalDest,
      isDriveRoot: false,
      message: 'This empty folder is ready for your backups.',
      nextSteps: null,
      suggestedPath: null,
      suggestedKind: null,
      conflictPath: null,
      existingRepository: null,
      rawError: null
    }
  }

  const repoCheck = tryReadBackupRepositoryInfo(canonicalDest)
  if (repoCheck?.valid) {
    return {
      status: 'existing_backup',
      resolvedPath: canonicalDest,
      isDriveRoot,
      message:
        repoCheck.info.encryptionMode === 'aes-256-gcm-v1'
          ? 'This folder already contains a Personal Vault backup protected with a recovery key. Using it will preserve your backup history.'
          : 'This folder already contains an unencrypted Personal Vault backup. Using it will preserve your backup history.',
      nextSteps: null,
      suggestedPath: null,
      suggestedKind: null,
      conflictPath: null,
      existingRepository: repoCheck.info,
      rawError: null
    }
  }
  if (repoCheck && !repoCheck.valid) {
    return {
      status: 'invalid_repository',
      resolvedPath: canonicalDest,
      isDriveRoot,
      message: 'This folder contains a damaged or unrecognized backup repository file.',
      nextSteps: 'Choose an empty folder or another valid Personal Vault backup folder.',
      suggestedPath: null,
      suggestedKind: null,
      conflictPath: null,
      existingRepository: null,
      rawError: repoCheck.error
    }
  }

  return suggestDedicatedSubfolder(canonicalDest, isDriveRoot, params)
}

export interface ValidatedLocalBackupRepoDir {
  readonly exists: boolean
  readonly canonicalDir: string
}

export function resolveValidatedLocalBackupRepoDir(
  backupRepoDir: string
): ValidatedLocalBackupRepoDir {
  if (!backupRepoDir || typeof backupRepoDir !== 'string' || !backupRepoDir.trim()) {
    throw new BackupContainmentError('Backup repository directory must be a non-empty path')
  }
  const resolvedRepo = resolve(backupRepoDir)
  assertNoSymlinkOrJunctionInChain(resolvedRepo, 'backup repository directory')

  let st: ReturnType<typeof lstatSync> | undefined
  try {
    st = safeLstatForContainment(resolvedRepo)
  } catch (err) {
    throw new BackupContainmentError(
      `Cannot access backup repository directory: ${(err as Error).message}`
    )
  }

  if (!st) {
    const canonicalMissing = isUncPath(resolvedRepo)
      ? resolvedRepo
      : canonicalizeWithAncestorPolicySync(resolvedRepo)
    return { exists: false, canonicalDir: canonicalMissing }
  }

  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new BackupContainmentError(
      `backup repository directory must be a regular directory (symlinks and junctions are not permitted): ${resolvedRepo}`
    )
  }

  const canonicalDir = isUncPath(resolvedRepo) ? resolvedRepo : realpathSync(resolvedRepo)
  return { exists: true, canonicalDir }
}

export function assertContainedBackupReadPath(
  canonicalRepoDir: string,
  relativeSegments: readonly string[],
  expectedKind: 'file' | 'dir',
  options?: { readonly allowMissing?: boolean }
): string | null {
  if (!canonicalRepoDir || typeof canonicalRepoDir !== 'string') {
    throw new BackupContainmentError('Backup repository root must be non-empty')
  }
  const validatedRoot = resolveValidatedLocalBackupRepoDir(canonicalRepoDir)
  if (!validatedRoot.exists) {
    if (options?.allowMissing) return null
    throw new BackupContainmentError('Backup repository directory does not exist')
  }
  const rootCanonical = validatedRoot.canonicalDir
  let curr = rootCanonical

  for (let i = 0; i < relativeSegments.length; i++) {
    const seg = relativeSegments[i]
    if (
      !seg ||
      seg === '.' ||
      seg === '..' ||
      seg.includes('/') ||
      seg.includes('\\') ||
      seg.includes(':') ||
      seg.includes('\0')
    ) {
      throw new BackupContainmentError(`Invalid backup relative path segment: "${String(seg)}"`)
    }

    curr = join(curr, seg)
    let st: ReturnType<typeof lstatSync>
    try {
      st = lstatSync(curr)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code
      if (code === 'ENOENT' && options?.allowMissing) {
        return null
      }
      throw new BackupContainmentError(
        `Backup path cannot be read safely: ${relativeSegments.slice(0, i + 1).join('/')}`
      )
    }

    if (st.isSymbolicLink()) {
      throw new BackupContainmentError(
        `Symlinks and junctions are not permitted inside a backup repository: ${relativeSegments.slice(0, i + 1).join('/')}`
      )
    }

    const isLast = i === relativeSegments.length - 1
    if (!isLast || expectedKind === 'dir') {
      if (!st.isDirectory()) {
        throw new BackupContainmentError(
          `Expected backup directory at ${relativeSegments.slice(0, i + 1).join('/')}`
        )
      }
    } else if (!st.isFile()) {
      throw new BackupContainmentError(
        `Expected regular backup file at ${relativeSegments.slice(0, i + 1).join('/')}`
      )
    }

    const canonicalCurr = isUncPath(curr) ? resolve(curr) : realpathSync(curr)
    if (!isSameOrDescendantPath(rootCanonical, canonicalCurr)) {
      throw new BackupContainmentError(
        `Backup path escaped repository boundary: ${relativeSegments.slice(0, i + 1).join('/')}`
      )
    }
    curr = canonicalCurr
  }

  return curr
}

export interface ValidatedLocalBackupReadContext {
  readonly canonicalRepoDir: string
  readonly exists: boolean
  assertContainedPath(
    relativeSegments: readonly string[],
    expectedKind: 'file' | 'dir',
    options?: { readonly allowMissing?: boolean }
  ): string | null
  assertContainedPathAsync(
    relativeSegments: readonly string[],
    expectedKind: 'file' | 'dir',
    options?: { readonly allowMissing?: boolean }
  ): Promise<string | null>
  invalidateDir(relativeSegments: readonly string[]): void
}

export interface CreateValidatedLocalBackupReadContextOptions {
  readonly cacheMissingDirs?: boolean
  readonly lstatSyncFn?: typeof lstatSync
}

function validateRelativeSegment(seg: string): void {
  if (
    !seg ||
    seg === '.' ||
    seg === '..' ||
    seg.includes('/') ||
    seg.includes('\\') ||
    seg.includes(':') ||
    seg.includes('\0')
  ) {
    throw new BackupContainmentError(`Invalid backup relative path segment: "${String(seg)}"`)
  }
}

/**
 * Validates the canonical repository root and its ancestor chain ONCE for a run,
 * caches validated subdirectory segments (e.g. `objects/<xx>`, `snapshots/<id>`),
 * and STILL inspects every target leaf with `lstat` against symlinks/junctions.
 */
export function createValidatedLocalBackupReadContext(
  repoDir: string,
  ctxOptions?: CreateValidatedLocalBackupReadContextOptions
): ValidatedLocalBackupReadContext {
  const validatedRoot = resolveValidatedLocalBackupRepoDir(repoDir)
  const rootCanonical = validatedRoot.canonicalDir
  const cacheMissingDirs = ctxOptions?.cacheMissingDirs ?? false
  const lstatFn = ctxOptions?.lstatSyncFn ?? lstatSync
  const dirCache = new Map<string, string | null>()
  dirCache.set('', validatedRoot.exists ? rootCanonical : null)

  const assertContainedPath = (
    relativeSegments: readonly string[],
    expectedKind: 'file' | 'dir',
    options?: { readonly allowMissing?: boolean }
  ): string | null => {
    if (!validatedRoot.exists) {
      if (options?.allowMissing) return null
      throw new BackupContainmentError('Backup repository directory does not exist')
    }
    if (relativeSegments.length === 0) {
      if (expectedKind !== 'dir') {
        throw new BackupContainmentError('Expected regular backup file at repository root')
      }
      return rootCanonical
    }

    let curr = rootCanonical
    let keyPrefix = ''
    for (let i = 0; i < relativeSegments.length; i++) {
      const seg = relativeSegments[i]!
      validateRelativeSegment(seg)
      const isLast = i === relativeSegments.length - 1
      const isDirStep = !isLast || expectedKind === 'dir'
      const nextKey = keyPrefix ? `${keyPrefix}/${seg}` : seg

      if (isDirStep && dirCache.has(nextKey)) {
        const cached = dirCache.get(nextKey)
        if (cached === null) {
          if (options?.allowMissing) return null
          throw new BackupContainmentError(
            `Backup path cannot be read safely: ${relativeSegments.slice(0, i + 1).join('/')}`
          )
        }
        curr = cached!
        keyPrefix = nextKey
        continue
      }

      const candidate = join(curr, seg)
      let st: ReturnType<typeof lstatSync>
      try {
        st = lstatFn(candidate)
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code
        if (code === 'ENOENT') {
          if (isDirStep && cacheMissingDirs) {
            dirCache.set(nextKey, null)
          }
          if (options?.allowMissing) {
            return null
          }
        }
        throw new BackupContainmentError(
          `Backup path cannot be read safely: ${relativeSegments.slice(0, i + 1).join('/')}`
        )
      }

      if (st.isSymbolicLink()) {
        throw new BackupContainmentError(
          `Symlinks and junctions are not permitted inside a backup repository: ${relativeSegments.slice(0, i + 1).join('/')}`
        )
      }

      if (isDirStep) {
        if (!st.isDirectory()) {
          throw new BackupContainmentError(
            `Expected backup directory at ${relativeSegments.slice(0, i + 1).join('/')}`
          )
        }
        const canonicalCurr = isUncPath(candidate) ? resolve(candidate) : realpathSync(candidate)
        if (!isSameOrDescendantPath(rootCanonical, canonicalCurr)) {
          throw new BackupContainmentError(
            `Backup path escaped repository boundary: ${relativeSegments.slice(0, i + 1).join('/')}`
          )
        }
        dirCache.set(nextKey, canonicalCurr)
        curr = canonicalCurr
        keyPrefix = nextKey
      } else {
        if (!st.isFile()) {
          throw new BackupContainmentError(
            `Expected regular backup file at ${relativeSegments.slice(0, i + 1).join('/')}`
          )
        }
        if (!isSameOrDescendantPath(rootCanonical, candidate)) {
          throw new BackupContainmentError(
            `Backup path escaped repository boundary: ${relativeSegments.slice(0, i + 1).join('/')}`
          )
        }
        curr = candidate
      }
    }

    return curr
  }

  const assertContainedPathAsync = async (
    relativeSegments: readonly string[],
    expectedKind: 'file' | 'dir',
    options?: { readonly allowMissing?: boolean }
  ): Promise<string | null> => {
    if (!validatedRoot.exists) {
      if (options?.allowMissing) return null
      throw new BackupContainmentError('Backup repository directory does not exist')
    }
    if (relativeSegments.length === 0) {
      if (expectedKind !== 'dir') {
        throw new BackupContainmentError('Expected regular backup file at repository root')
      }
      return rootCanonical
    }

    let curr = rootCanonical
    let keyPrefix = ''
    for (let i = 0; i < relativeSegments.length; i++) {
      const seg = relativeSegments[i]!
      validateRelativeSegment(seg)
      const isLast = i === relativeSegments.length - 1
      const isDirStep = !isLast || expectedKind === 'dir'
      const nextKey = keyPrefix ? `${keyPrefix}/${seg}` : seg

      if (isDirStep && dirCache.has(nextKey)) {
        const cached = dirCache.get(nextKey)
        if (cached === null) {
          if (options?.allowMissing) return null
          throw new BackupContainmentError(
            `Backup path cannot be read safely: ${relativeSegments.slice(0, i + 1).join('/')}`
          )
        }
        curr = cached!
        keyPrefix = nextKey
        continue
      }

      const candidate = join(curr, seg)
      let st: Awaited<ReturnType<typeof lstatAsync>>
      try {
        st = await lstatAsync(candidate)
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code
        if (code === 'ENOENT') {
          if (isDirStep && cacheMissingDirs) {
            dirCache.set(nextKey, null)
          }
          if (options?.allowMissing) {
            return null
          }
        }
        throw new BackupContainmentError(
          `Backup path cannot be read safely: ${relativeSegments.slice(0, i + 1).join('/')}`
        )
      }

      if (st.isSymbolicLink()) {
        throw new BackupContainmentError(
          `Symlinks and junctions are not permitted inside a backup repository: ${relativeSegments.slice(0, i + 1).join('/')}`
        )
      }

      if (isDirStep) {
        if (!st.isDirectory()) {
          throw new BackupContainmentError(
            `Expected backup directory at ${relativeSegments.slice(0, i + 1).join('/')}`
          )
        }
        const canonicalCurr = isUncPath(candidate)
          ? resolve(candidate)
          : await realpathAsync(candidate)
        if (!isSameOrDescendantPath(rootCanonical, canonicalCurr)) {
          throw new BackupContainmentError(
            `Backup path escaped repository boundary: ${relativeSegments.slice(0, i + 1).join('/')}`
          )
        }
        dirCache.set(nextKey, canonicalCurr)
        curr = canonicalCurr
        keyPrefix = nextKey
      } else {
        if (!st.isFile()) {
          throw new BackupContainmentError(
            `Expected regular backup file at ${relativeSegments.slice(0, i + 1).join('/')}`
          )
        }
        if (!isSameOrDescendantPath(rootCanonical, candidate)) {
          throw new BackupContainmentError(
            `Backup path escaped repository boundary: ${relativeSegments.slice(0, i + 1).join('/')}`
          )
        }
        curr = candidate
      }
    }

    return curr
  }

  const invalidateDir = (relativeSegments: readonly string[]): void => {
    const key = relativeSegments.join('/')
    if (!key) {
      return
    }
    dirCache.delete(key)
    const prefix = `${key}/`
    for (const k of Array.from(dirCache.keys())) {
      if (k.startsWith(prefix)) {
        dirCache.delete(k)
      }
    }
  }

  return {
    canonicalRepoDir: rootCanonical,
    exists: validatedRoot.exists,
    assertContainedPath,
    assertContainedPathAsync,
    invalidateDir
  }
}
