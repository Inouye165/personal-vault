/**
 * Personal Vault — Stage 8B Sub-slice 1C: Backup & Restore IPC Handlers
 *
 * Registers sender-validated, Zod-validated IPC handlers for configuring local
 * USB/NAS backup destinations, starting/pausing/resuming/cancelling backups,
 * listing and verifying recovery points, and restoring into an isolated profile.
 */

import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  rmSync,
  statfsSync,
  writeFileSync
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, parse, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { app, dialog, shell, type BrowserWindow } from 'electron'
import { canonicalizeWithAncestorPolicySync } from '../services/annotations/journal'
import { computeRecommendedCopyFolderPath } from '../services/backup/containment'
import { IPC_CHANNELS } from '../../shared/contracts/channels'
import {
  BackupCheckRecoveryKeyRequestSchema,
  BackupCheckRecoveryKeyResponseSchema,
  BackupConfigureDestinationRequestSchema,
  BackupDestinationRecordSchema,
  BackupGetDestinationStatusesResponseSchema,
  BackupGoogleDriveAuthStatusSchema,
  BackupGoogleDriveCreateFolderRequestSchema,
  BackupGoogleDriveFolderSchema,
  BackupGoogleDriveListFoldersRequestSchema,
  BackupGoogleDriveListFoldersResponseSchema,
  BackupGoogleDrivePrepareDefaultDestinationResponseSchema,
  BackupGoogleDriveVerifyDestinationAccessRequestSchema,
  BackupGoogleDriveVerifyDestinationAccessResponseSchema,
  BackupInspectCopyFolderRequestSchema,
  BackupInspectCopyFolderResponseSchema,
  BackupJobActionRequestSchema,
  BackupJobActionResponseSchema,
  BackupJobRecordSchema,
  BackupListDestinationsRequestSchema,
  BackupListDestinationsResponseSchema,
  BackupListJobsRequestSchema,
  BackupListJobsResponseSchema,
  BackupListRecoveryPointsRequestSchema,
  BackupListRecoveryPointsResponseSchema,
  BackupOpenRecoveredLibraryRequestSchema,
  BackupOpenRecoveredLibraryResponseSchema,
  BackupProgressEventSchema,
  BackupRecoverCatalogRequestSchema,
  BackupRecoverCatalogResponseSchema,
  BackupRestoreRequestSchema,
  BackupRestoreResponseSchema,
  BackupSaveRecoveryKeyFileRequestSchema,
  BackupSaveRecoveryKeyFileResponseSchema,
  BackupSelectDirectoryRequestSchema,
  BackupSelectDirectoryResponseSchema,
  BackupSetVaultCopyExclusionRequestSchema,
  BackupSetVaultCopyExclusionResponseSchema,
  BackupShowItemInFolderRequestSchema,
  BackupShowItemInFolderResponseSchema,
  BackupStartRequestSchema,
  BackupSummarySchema,
  BackupVerifyRecoveryPointRequestSchema,
  BackupVerifyRecoveryPointResponseSchema,
  type BackupRecoveryKeySaveWarning
} from '../../shared/validation/backup-ipc-schemas'
import { isSameOrDescendantPath } from '../services/catalog/path-normalization'
import type { BackupCoordinator } from '../services/backup/coordinator'
import { BackupSnapshotError } from '../services/backup/errors'
import type { GoogleDriveAuthService } from '../services/backup/google-drive-auth'
import { GoogleDriveTransport } from '../services/backup/google-drive-transport'
import {
  checkLocalRecoveryPointKey,
  checkRemoteRecoveryPointKey,
  inspectRestoredProfileStatus,
  listRecoveryPoints,
  listRemoteRecoveryPoints,
  restoreRecoveryPointToIsolatedProfile,
  restoreRemoteRecoveryPointToIsolatedProfile,
  verifyRecoveryPoint,
  verifyRemoteRecoveryPoint
} from '../services/backup/restore'
import { recoverCatalogFromVaultManifests } from '../services/backup/catalog-recovery'
import type { CatalogDatabase } from '../services/catalog'

type RegisterHandleFn = (
  channel: string,
  handler: (...args: unknown[]) => Promise<unknown> | unknown
) => void

export interface BackupIpcHandlerDeps {
  readonly handle: RegisterHandleFn
  readonly backupCoordinator?: BackupCoordinator
  readonly googleDriveAuth?: GoogleDriveAuthService
  readonly createGoogleDriveTransport?: (folderId: string) => GoogleDriveTransport
  readonly catalog?: CatalogDatabase
  readonly userDataDir?: string
  readonly getMainWindow?: () => BrowserWindow | null
  readonly selectBackupDirectory?: (title?: string) => Promise<{
    canceled: boolean
    directoryPath: string | null
  }>
  readonly saveRecoveryKeyFile?: (input: {
    readonly recoveryKey: string
    readonly destinationName?: string
    readonly defaultPath?: string
  }) => Promise<{
    canceled: boolean
    filePath: string | null
  }>
  readonly launchRecoveredProfile?: (profilePath: string) => Promise<void> | void
  readonly showItemInFolder?: (filePath: string) => void
}

function getRecommendedCopyFolderForEnv(userDataDir: string | undefined): string {
  let docsDir: string | null
  try {
    docsDir = app?.getPath?.('documents') ?? null
  } catch {
    docsDir = null
  }
  return computeRecommendedCopyFolderPath(userDataDir, docsDir)
}

function findNearestExistingDir(targetPath: string): string | null {
  let curr = resolve(targetPath)
  for (let i = 0; i < 32; i++) {
    if (existsSync(curr)) return curr
    const parent = dirname(curr)
    if (parent === curr) break
    curr = parent
  }
  return null
}

function isFolderWritableBestEffort(targetPath: string): boolean {
  const existing = findNearestExistingDir(targetPath)
  if (!existing) return false
  try {
    accessSync(existing, constants.W_OK)
    const probePath = join(existing, `.pv-write-check-${randomUUID().slice(0, 8)}`)
    writeFileSync(probePath, '')
    rmSync(probePath, { force: true })
    return true
  } catch {
    return false
  }
}

function isProtectedSystemFolderPath(targetPath: string): boolean {
  const resolved = resolve(targetPath)
  const parsed = parse(resolved)
  if (resolved === parsed.root) return true
  const lower = resolved.toLowerCase()
  if (process.platform === 'win32') {
    const sysRoots = [
      process.env.WINDIR ?? 'C:\\Windows',
      process.env.ProgramFiles ?? 'C:\\Program Files',
      process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)',
      process.env.ProgramData ?? 'C:\\ProgramData'
    ]
    return sysRoots.some((sr) => {
      const n = resolve(sr).toLowerCase()
      return lower === n || lower.startsWith(`${n}\\`)
    })
  }
  return ['/system', '/usr', '/bin', '/sbin', '/etc', '/private/etc'].some(
    (sr) => lower === sr || lower.startsWith(`${sr}/`)
  )
}

function getRecoveryKeyProtectedRoots(catalog?: CatalogDatabase): string[] {
  return [
    ...(catalog && !catalog.isClosed() ? catalog.getAllSourceRoots() : []),
    ...getAllRegisteredVaultRoots(catalog)
  ]
}

function isRecoveryKeySaveLocationSafe(
  filePath: string,
  protectedRoots: readonly string[]
): boolean {
  try {
    const resolved = resolve(filePath)
    if (lstatSync(resolved, { throwIfNoEntry: false })?.isSymbolicLink()) return false

    const canonical = canonicalizeWithAncestorPolicySync(resolved)
    return protectedRoots.every((rootPath) => {
      if (isSameOrDescendantPath(rootPath, resolved)) return false
      try {
        const canonicalRoot = canonicalizeWithAncestorPolicySync(rootPath)
        return !isSameOrDescendantPath(canonicalRoot, canonical)
      } catch {
        // An offline source still has a protected original path, checked above.
        return true
      }
    })
  } catch {
    return false
  }
}

function getDefaultRecoveryKeySavePath(
  userDataDir: string | undefined,
  protectedRoots: readonly string[]
): string | undefined {
  const defaultDirectories = [
    ...(userDataDir ? [join(dirname(resolve(userDataDir)), 'recovery-keys')] : []),
    ...(['documents', 'desktop', 'downloads'] as const).flatMap((name) => {
      try {
        const path = app?.getPath?.(name)
        return path ? [path] : []
      } catch {
        return []
      }
    }),
    homedir()
  ]
  for (const directory of defaultDirectories) {
    if (!existsSync(directory)) continue
    const defaultPath = join(directory, 'personal-vault-recovery-key.txt')
    const candidate = existsSync(defaultPath)
      ? join(directory, `personal-vault-recovery-key-${randomUUID().slice(0, 8)}.txt`)
      : defaultPath
    if (isRecoveryKeySaveLocationSafe(candidate, protectedRoots)) return candidate
  }
  return undefined
}

function computeRecoveryKeySaveWarnings(filePath: string): BackupRecoveryKeySaveWarning[] {
  const warnings: BackupRecoveryKeySaveWarning[] = []
  const resolved = resolve(filePath)
  const resolvedLower = resolved.toLowerCase()
  const tempRoot = resolve(tmpdir()).toLowerCase()
  if (
    resolvedLower.startsWith(tempRoot) ||
    resolvedLower.includes('\\temp\\') ||
    resolvedLower.includes('/tmp/')
  ) {
    warnings.push('temporary_location')
  }

  // Always remind the user if saved to this computer (local or unverified drive)
  warnings.push('same_computer')
  return warnings
}

function resolveDefaultRestoreDirs(
  userDataDir: string | undefined,
  snapshotId: string,
  includeVault: boolean
): { targetProfileDir: string; targetVaultDir: string | null } {
  const envRoot = process.env.PV_RESTORED_LIBRARIES_ROOT?.trim()
  const baseRoot =
    envRoot && envRoot.length > 0
      ? resolve(envRoot)
      : join(dirname(resolve(userDataDir || tmpdir())), 'Personal Vault Restored Libraries')
  const safeSnapPrefix = snapshotId.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 24) || 'backup'
  const folderName = `restored-${safeSnapPrefix}-${randomUUID().slice(0, 6)}`
  const container = join(baseRoot, folderName)
  return {
    targetProfileDir: join(container, 'profile'),
    targetVaultDir: includeVault ? join(container, 'vault') : null
  }
}

function buildRecoveryKeyDocumentText(recoveryKey: string, destinationName?: string): string {
  const created = new Date().toLocaleString()
  return [
    'Personal Vault — Backup Recovery Key',
    '====================================',
    '',
    'Keep this recovery key in a safe place separate from your computer.',
    'You will need it to decrypt and recover your Personal Vault library if you lose this computer.',
    '',
    destinationName ? `Backup destination: ${destinationName}` : null,
    `Created: ${created}`,
    '',
    `Recovery key: ${recoveryKey}`,
    ''
  ]
    .filter((line): line is string => line !== null)
    .join('\r\n')
}

function getAllRegisteredVaultRoots(catalog?: CatalogDatabase): string[] {
  if (!catalog || catalog.isClosed()) return []
  const rows = catalog.getRawDb().prepare('SELECT vault_path FROM vaults').all() as Array<{
    vault_path: string
  }>
  return rows.map((r) => r.vault_path)
}

function readRestoredMediaCounts(restoredProfilePath: string): {
  recoveredPhotoCount?: number
  recoveredVideoCount?: number
  recoveredDocumentCount?: number
} {
  const catalogPath = join(restoredProfilePath, 'vault-catalog.db')
  if (!existsSync(catalogPath)) return {}
  let db: DatabaseSync | null = null
  try {
    db = new DatabaseSync(catalogPath, { readOnly: true })
    const rows = db
      .prepare(
        `SELECT COALESCE(fl.media_kind, fl.category) AS media_kind, COUNT(*) AS cnt
         FROM file_locations fl
         JOIN discovery_observations d ON d.file_location_id = fl.id AND d.is_current = 1
         GROUP BY COALESCE(fl.media_kind, fl.category)`
      )
      .all() as Array<{ media_kind: string; cnt: number }>
    let photoCount = 0
    let videoCount = 0
    let documentCount = 0
    for (const row of rows) {
      const n = Number(row.cnt ?? 0)
      if (row.media_kind === 'video') videoCount += n
      else if (row.media_kind === 'document') documentCount += n
      else photoCount += n
    }
    return {
      recoveredPhotoCount: photoCount,
      recoveredVideoCount: videoCount,
      recoveredDocumentCount: documentCount
    }
  } catch {
    return {}
  } finally {
    try {
      db?.close()
    } catch {
      // ignore close errors
    }
  }
}

export function registerBackupIpcHandlers(deps: BackupIpcHandlerDeps): void {
  const {
    handle,
    backupCoordinator,
    googleDriveAuth,
    createGoogleDriveTransport,
    catalog,
    userDataDir,
    getMainWindow,
    selectBackupDirectory,
    saveRecoveryKeyFile,
    launchRecoveredProfile,
    showItemInFolder
  } = deps

  const resolveDriveTransport = (folderId: string): GoogleDriveTransport => {
    if (createGoogleDriveTransport) {
      return createGoogleDriveTransport(folderId)
    }
    if (!googleDriveAuth) {
      throw new Error('Google Drive auth service is not initialized')
    }
    return new GoogleDriveTransport({
      rootFolderId: folderId,
      getAccessToken: () => googleDriveAuth.getAccessToken()
    })
  }

  handle(IPC_CHANNELS.BACKUP_SELECT_DIRECTORY, async (rawPayload) => {
    const req = rawPayload === undefined ? {} : BackupSelectDirectoryRequestSchema.parse(rawPayload)
    const result = selectBackupDirectory
      ? await selectBackupDirectory(req.title)
      : await (async () => {
          const win = getMainWindow?.() ?? null
          const options: Electron.OpenDialogOptions = {
            title: req.title ?? 'Select Folder',
            properties: ['openDirectory', 'createDirectory']
          }
          const dialogRes = win
            ? await dialog.showOpenDialog(win, options)
            : await dialog.showOpenDialog(options)
          return {
            canceled: dialogRes.canceled || dialogRes.filePaths.length === 0,
            directoryPath: dialogRes.canceled ? null : (dialogRes.filePaths[0] ?? null)
          }
        })()

    return BackupSelectDirectoryResponseSchema.parse(result)
  })

  handle(IPC_CHANNELS.BACKUP_CONFIGURE_DESTINATION, (rawPayload) => {
    if (!backupCoordinator) {
      throw new Error('BackupCoordinator is not initialized')
    }
    const req = BackupConfigureDestinationRequestSchema.parse(rawPayload)
    const dest = backupCoordinator.configureDestination({
      name: req.name,
      kind: req.kind,
      targetPath: req.targetPath,
      maxBytesPerSecond: req.maxBytesPerSecond ?? null,
      dailyBudgetBytes: req.dailyBudgetBytes ?? null,
      encryptionMode: req.encryptionMode
    })
    return BackupDestinationRecordSchema.parse(dest)
  })

  handle(IPC_CHANNELS.BACKUP_LIST_DESTINATIONS, (rawPayload) => {
    if (!backupCoordinator) {
      return BackupListDestinationsResponseSchema.parse([])
    }
    const req =
      rawPayload === undefined ? {} : BackupListDestinationsRequestSchema.parse(rawPayload)
    const list = backupCoordinator.listDestinations({ enabledOnly: req.enabledOnly })
    return BackupListDestinationsResponseSchema.parse(list)
  })

  handle(IPC_CHANNELS.BACKUP_GET_DESTINATION_STATUSES, () => {
    if (!backupCoordinator) {
      return BackupGetDestinationStatusesResponseSchema.parse([])
    }
    return BackupGetDestinationStatusesResponseSchema.parse(
      backupCoordinator.getDestinationStatuses()
    )
  })

  handle(IPC_CHANNELS.BACKUP_SET_VAULT_COPY_EXCLUSION, (rawPayload) => {
    if (!backupCoordinator) {
      throw new Error('BackupCoordinator is not initialized')
    }
    const req = BackupSetVaultCopyExclusionRequestSchema.parse(rawPayload)
    const result = backupCoordinator.setVaultCopyExclusion({
      sha256: req.sha256,
      excluded: req.excluded,
      fileName: req.fileName
    })
    return BackupSetVaultCopyExclusionResponseSchema.parse(result)
  })

  handle(IPC_CHANNELS.BACKUP_INSPECT_COPY_FOLDER, (rawPayload) => {
    const req =
      rawPayload === undefined ? {} : BackupInspectCopyFolderRequestSchema.parse(rawPayload)
    const existingActive =
      catalog && !catalog.isClosed() ? catalog.getActiveVault()?.vaultPath : undefined
    const fallbackDefault =
      existingActive && existingActive.trim().length > 0
        ? existingActive
        : getRecommendedCopyFolderForEnv(userDataDir)
    const targetFolderPath = resolve(req.folderPath?.trim() || fallbackDefault)
    const recommendedFolderPath = fallbackDefault
    const sourceRoots = catalog && !catalog.isClosed() ? catalog.getAllSourceRoots() : []
    const isProtectedSystemFolder = isProtectedSystemFolderPath(targetFolderPath)
    const isInsideSourceFolder = sourceRoots.some(
      (rootPath) =>
        isSameOrDescendantPath(rootPath, targetFolderPath) ||
        isSameOrDescendantPath(targetFolderPath, rootPath)
    )
    const isWritable = !isProtectedSystemFolder && isFolderWritableBestEffort(targetFolderPath)
    let availableBytes: number | null = null
    try {
      const probeDir = findNearestExistingDir(targetFolderPath)
      if (probeDir) {
        const stats = statfsSync(probeDir)
        availableBytes = Math.max(0, Number(stats.bavail) * Number(stats.bsize))
      }
    } catch {
      availableBytes = null
    }
    const estimatedBytes = req.estimatedBytes ?? 0
    const fitsEstimatedBytes = availableBytes !== null ? availableBytes >= estimatedBytes : null

    const targetDriveRoot = parse(targetFolderPath).root.toLowerCase()
    const sameDriveRoot = sourceRoots.some(
      (rootPath) => parse(resolve(rootPath)).root.toLowerCase() === targetDriveRoot
    )
    const samePhysicalDriveAsOriginals: 'yes' | 'no' | 'unknown' =
      sameDriveRoot || sourceRoots.length === 0 ? (sameDriveRoot ? 'yes' : 'unknown') : 'unknown'
    const isRemovableStorage: 'yes' | 'no' | 'unknown' = 'unknown'
    const physicalDriveDetail =
      samePhysicalDriveAsOriginals === 'yes'
        ? 'This folder is on the same drive letter as your originals, so a single drive failure could affect both. Backing up to a separate external drive or cloud copy adds safety.'
        : sourceRoots.length > 0
          ? 'We cannot tell from a drive letter alone whether this is a separate physical drive or removable drive. For extra safety, back up to another drive too.'
          : null

    const warnings: string[] = []
    if (physicalDriveDetail) warnings.push(physicalDriveDetail)
    if (fitsEstimatedBytes === false) {
      warnings.push('There does not appear to be enough free space in this folder for all copies.')
    }

    let blockingReason: string | null = null
    if (isProtectedSystemFolder) {
      blockingReason = 'Choose a personal folder rather than a Windows or system folder.'
    } else if (isInsideSourceFolder) {
      blockingReason = 'Choose a folder separate from your scanned photo folders.'
    } else if (!isWritable) {
      blockingReason = 'Personal Vault cannot write to this folder. Choose another folder.'
    } else if (fitsEstimatedBytes === false) {
      blockingReason = 'Not enough free space in this folder for your copies.'
    }

    return BackupInspectCopyFolderResponseSchema.parse({
      targetFolderPath,
      recommendedFolderPath,
      availableBytes,
      estimatedBytes,
      fitsEstimatedBytes,
      isWritable,
      isProtectedSystemFolder,
      isInsideSourceFolder,
      samePhysicalDriveAsOriginals,
      isRemovableStorage,
      physicalDriveDetail,
      warnings,
      blockingReason
    })
  })

  handle(IPC_CHANNELS.BACKUP_GET_SUMMARY, () => {
    if (!backupCoordinator) {
      return BackupSummarySchema.parse({
        hasActiveVault: false,
        activeVaultName: null,
        activeVaultPath: null,
        vaultFileCount: 0,
        vaultLogicalBytes: 0,
        catalogedFileCount: 0,
        excludedScannedOnlyCount: 0,
        catalogApproxBytes: 0,
        annotationsApproxBytes: 0,
        estimatedTotalBytes: 0,
        isCatalogOnly: true,
        photoCount: 0,
        videoCount: 0,
        documentCount: 0,
        unimportedPhotoCount: 0,
        unimportedVideoCount: 0,
        unimportedDocumentCount: 0,
        unimportedLogicalBytes: 0,
        unavailableCount: 0,
        excludedCount: 0,
        flaggedRecoveryKeyFiles: []
      })
    }
    return BackupSummarySchema.parse(backupCoordinator.getBackupSummary())
  })

  handle(IPC_CHANNELS.BACKUP_START, async (rawPayload) => {
    if (!backupCoordinator) {
      throw new Error('BackupCoordinator is not initialized')
    }
    const req = BackupStartRequestSchema.parse(rawPayload)
    const job = await backupCoordinator.startBackup(req.destinationId, {
      recoverySecret: req.recoverySecret
    })
    return BackupJobRecordSchema.parse(job)
  })

  handle(IPC_CHANNELS.BACKUP_PAUSE, (rawPayload) => {
    if (!backupCoordinator) {
      throw new Error('BackupCoordinator is not initialized')
    }
    const req = BackupJobActionRequestSchema.parse(rawPayload)
    const accepted = backupCoordinator.pauseBackup(req.jobId)
    return BackupJobActionResponseSchema.parse({ accepted, jobId: req.jobId })
  })

  handle(IPC_CHANNELS.BACKUP_RESUME, async (rawPayload) => {
    if (!backupCoordinator) {
      throw new Error('BackupCoordinator is not initialized')
    }
    const req = BackupJobActionRequestSchema.parse(rawPayload)
    const job = await backupCoordinator.resumeBackup(req.jobId, {
      recoverySecret: req.recoverySecret
    })
    return BackupJobRecordSchema.parse(job)
  })

  handle(IPC_CHANNELS.BACKUP_CANCEL, (rawPayload) => {
    if (!backupCoordinator) {
      throw new Error('BackupCoordinator is not initialized')
    }
    const req = BackupJobActionRequestSchema.parse(rawPayload)
    const accepted = backupCoordinator.cancelBackup(req.jobId)
    return BackupJobActionResponseSchema.parse({ accepted, jobId: req.jobId })
  })

  handle(IPC_CHANNELS.BACKUP_GET_ACTIVE, () => {
    if (!backupCoordinator) {
      return null
    }
    const job = backupCoordinator.getActiveBackupJob()
    return job ? BackupJobRecordSchema.parse(job) : null
  })

  handle(IPC_CHANNELS.BACKUP_LIST_JOBS, (rawPayload) => {
    if (!backupCoordinator) {
      return BackupListJobsResponseSchema.parse({ items: [], total: 0, limit: 25, offset: 0 })
    }
    const req = rawPayload === undefined ? {} : BackupListJobsRequestSchema.parse(rawPayload)
    const page = backupCoordinator.listJobs(req)
    return BackupListJobsResponseSchema.parse(page)
  })

  handle(IPC_CHANNELS.BACKUP_GET_JOB, (rawPayload) => {
    if (!backupCoordinator) {
      return null
    }
    const req = BackupJobActionRequestSchema.parse(rawPayload)
    const job = backupCoordinator.getJob(req.jobId)
    return job ? BackupJobRecordSchema.parse(job) : null
  })

  handle(IPC_CHANNELS.BACKUP_LIST_RECOVERY_POINTS, async (rawPayload) => {
    const req = BackupListRecoveryPointsRequestSchema.parse(rawPayload)
    if (req.destinationKind === 'google_drive') {
      if (!req.driveFolderId) {
        throw new Error('driveFolderId is required when listing Google Drive recovery points')
      }
      const transport = resolveDriveTransport(req.driveFolderId)
      const result = await listRemoteRecoveryPoints(
        transport,
        `google-drive://${req.driveFolderId}`
      )
      return BackupListRecoveryPointsResponseSchema.parse(result)
    }
    if (!req.backupRepoDir) {
      throw new Error('backupRepoDir is required for local recovery points')
    }
    const result = listRecoveryPoints(req.backupRepoDir)
    return BackupListRecoveryPointsResponseSchema.parse(result)
  })

  handle(IPC_CHANNELS.BACKUP_VERIFY_RECOVERY_POINT, async (rawPayload) => {
    const req = BackupVerifyRecoveryPointRequestSchema.parse(rawPayload)
    if (req.destinationKind === 'google_drive') {
      if (!req.driveFolderId) {
        throw new Error('driveFolderId is required when verifying Google Drive recovery point')
      }
      const transport = resolveDriveTransport(req.driveFolderId)
      const result = await verifyRemoteRecoveryPoint({
        transport,
        snapshotId: req.snapshotId,
        recoverySecret: req.recoverySecret
      })
      return BackupVerifyRecoveryPointResponseSchema.parse(result)
    }
    if (!req.backupRepoDir) {
      throw new Error('backupRepoDir is required for local recovery point verification')
    }
    const result = await verifyRecoveryPoint({
      backupRepoDir: req.backupRepoDir,
      snapshotId: req.snapshotId,
      recoverySecret: req.recoverySecret
    })
    return BackupVerifyRecoveryPointResponseSchema.parse(result)
  })

  handle(IPC_CHANNELS.BACKUP_CHECK_RECOVERY_KEY, async (rawPayload) => {
    const req = BackupCheckRecoveryKeyRequestSchema.parse(rawPayload)
    if (req.destinationKind === 'google_drive') {
      if (!req.driveFolderId) {
        throw new Error('driveFolderId is required when checking a Google Drive recovery key')
      }
      try {
        const transport = resolveDriveTransport(req.driveFolderId)
        const result = await checkRemoteRecoveryPointKey({
          transport,
          snapshotId: req.snapshotId,
          recoverySecret: req.recoverySecret
        })
        return BackupCheckRecoveryKeyResponseSchema.parse(result)
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err)
        return BackupCheckRecoveryKeyResponseSchema.parse({
          valid: false,
          encryptionMode: null,
          vaultName: null,
          vaultCopyCount: null,
          reasonCode: 'storage_unavailable',
          message:
            'Could not reach Google Drive right now. Check your connection or sign in again, then try again.',
          diagnosticDetail: detail
        })
      }
    }
    if (!req.backupRepoDir) {
      throw new Error('backupRepoDir is required for local recovery key check')
    }
    const result = await checkLocalRecoveryPointKey({
      backupRepoDir: req.backupRepoDir,
      snapshotId: req.snapshotId,
      recoverySecret: req.recoverySecret
    })
    return BackupCheckRecoveryKeyResponseSchema.parse(result)
  })

  handle(IPC_CHANNELS.BACKUP_RESTORE_RECOVERY_POINT, async (rawPayload) => {
    const req = BackupRestoreRequestSchema.parse(rawPayload)
    const defaultDirs = !req.targetProfileDir
      ? resolveDefaultRestoreDirs(userDataDir, req.snapshotId, req.targetVaultDir !== null)
      : null
    const targetProfileDir = req.targetProfileDir ?? defaultDirs!.targetProfileDir
    const targetVaultDir =
      req.targetVaultDir !== undefined
        ? req.targetVaultDir
        : defaultDirs
          ? defaultDirs.targetVaultDir
          : null

    if (req.destinationKind === 'google_drive') {
      if (!req.driveFolderId) {
        throw new Error('driveFolderId is required when restoring Google Drive recovery point')
      }
      const transport = resolveDriveTransport(req.driveFolderId)
      const result = await restoreRemoteRecoveryPointToIsolatedProfile({
        transport,
        snapshotId: req.snapshotId,
        targetProfileDir,
        targetVaultDir,
        activeUserDataDir: userDataDir,
        activeSourceRoots: catalog && !catalog.isClosed() ? catalog.getAllSourceRoots() : [],
        activeVaultRoots: getAllRegisteredVaultRoots(catalog),
        recoverySecret: req.recoverySecret
      })
      return BackupRestoreResponseSchema.parse({
        ...result,
        ...readRestoredMediaCounts(result.restoredProfilePath)
      })
    }
    if (!req.backupRepoDir) {
      throw new Error('backupRepoDir is required for local recovery point restore')
    }
    const result = await restoreRecoveryPointToIsolatedProfile({
      backupRepoDir: req.backupRepoDir,
      snapshotId: req.snapshotId,
      targetProfileDir,
      targetVaultDir,
      activeUserDataDir: userDataDir,
      activeSourceRoots: catalog && !catalog.isClosed() ? catalog.getAllSourceRoots() : [],
      activeVaultRoots: getAllRegisteredVaultRoots(catalog),
      recoverySecret: req.recoverySecret
    })
    return BackupRestoreResponseSchema.parse({
      ...result,
      ...readRestoredMediaCounts(result.restoredProfilePath)
    })
  })

  handle(IPC_CHANNELS.BACKUP_GDRIVE_GET_STATUS, () => {
    if (!googleDriveAuth) {
      return BackupGoogleDriveAuthStatusSchema.parse({
        status: 'disconnected',
        accountEmail: null,
        accountDisplayName: null,
        lastError: null,
        isConfigured: false,
        isFeatureEnabled: false
      })
    }
    return BackupGoogleDriveAuthStatusSchema.parse(googleDriveAuth.getStatus())
  })

  handle(IPC_CHANNELS.BACKUP_GDRIVE_CONNECT, async () => {
    if (!googleDriveAuth) {
      throw new Error('Google Drive sign-in is not available in this session.')
    }
    const status = await googleDriveAuth.connect()
    return BackupGoogleDriveAuthStatusSchema.parse(status)
  })

  handle(IPC_CHANNELS.BACKUP_GDRIVE_DISCONNECT, () => {
    if (!googleDriveAuth) {
      return BackupGoogleDriveAuthStatusSchema.parse({
        status: 'disconnected',
        accountEmail: null,
        accountDisplayName: null,
        lastError: null,
        isConfigured: false,
        isFeatureEnabled: false
      })
    }
    return BackupGoogleDriveAuthStatusSchema.parse(googleDriveAuth.disconnect())
  })

  handle(IPC_CHANNELS.BACKUP_GDRIVE_LIST_FOLDERS, async (rawPayload) => {
    if (!googleDriveAuth) {
      throw new Error('Google Drive auth service is not initialized')
    }
    const req =
      rawPayload === undefined ? {} : BackupGoogleDriveListFoldersRequestSchema.parse(rawPayload)
    const folders = await googleDriveAuth.listFolders(req.parentId)
    return BackupGoogleDriveListFoldersResponseSchema.parse(folders)
  })

  handle(IPC_CHANNELS.BACKUP_GDRIVE_CREATE_FOLDER, async (rawPayload) => {
    if (!googleDriveAuth) {
      throw new Error('Google Drive auth service is not initialized')
    }
    const req = BackupGoogleDriveCreateFolderRequestSchema.parse(rawPayload)
    const created = await googleDriveAuth.createFolder(req.name, req.parentId)
    return BackupGoogleDriveFolderSchema.parse(created)
  })

  handle(IPC_CHANNELS.BACKUP_GDRIVE_PREPARE_DEFAULT_DESTINATION, async () => {
    if (!googleDriveAuth) {
      throw new Error('Google Drive sign-in is not available in this session.')
    }
    if (!backupCoordinator) {
      throw new Error('BackupCoordinator is not initialized')
    }
    const existing = backupCoordinator
      .listDestinations({ enabledOnly: true })
      .find((d) => d.kind === 'google_drive' && Boolean(d.targetPath))
    if (existing && existing.targetPath) {
      const check = await googleDriveAuth.verifyFolderWritable(existing.targetPath)
      return BackupGoogleDrivePrepareDefaultDestinationResponseSchema.parse({
        destination: existing,
        folderName: check.name || existing.name,
        reusedExisting: true,
        writeCheckPassed: true
      })
    }
    const { folder, reusedExisting } =
      await googleDriveAuth.findOrCreateDefaultBackupFolder('Personal Vault Backup')
    await googleDriveAuth.verifyFolderWritable(folder.id)
    const destination = backupCoordinator.configureDestination({
      name: folder.name,
      kind: 'google_drive',
      targetPath: folder.id,
      encryptionMode: 'aes-256-gcm-v1'
    })
    return BackupGoogleDrivePrepareDefaultDestinationResponseSchema.parse({
      destination,
      folderName: folder.name,
      reusedExisting,
      writeCheckPassed: true
    })
  })

  handle(IPC_CHANNELS.BACKUP_GDRIVE_VERIFY_DESTINATION_ACCESS, async (rawPayload) => {
    const req = BackupGoogleDriveVerifyDestinationAccessRequestSchema.parse(rawPayload)
    if (!googleDriveAuth || googleDriveAuth.getStatus().status !== 'connected') {
      return BackupGoogleDriveVerifyDestinationAccessResponseSchema.parse({
        accessible: false,
        folderName: null,
        reasonCode: 'not_connected',
        message: 'Google Drive is not connected yet.'
      })
    }
    try {
      const check = await googleDriveAuth.verifyFolderWritable(req.folderId)
      return BackupGoogleDriveVerifyDestinationAccessResponseSchema.parse({
        accessible: true,
        folderName: check.name ?? null,
        reasonCode: 'ok',
        message: null
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      let reasonCode: 'not_connected' | 'access_denied' | 'rate_limited' | 'unknown' = 'unknown'
      if (err instanceof BackupSnapshotError) {
        if (err.code === 'destination_rate_limited') reasonCode = 'rate_limited'
        else if (err.code === 'destination_access_denied') reasonCode = 'access_denied'
      } else if (/rate.?limit|429|temporarily limiting/i.test(msg)) {
        reasonCode = 'rate_limited'
      } else if (/not connected|expired|reconnect/i.test(msg)) {
        reasonCode = 'not_connected'
      } else if (/access|permission|403|404|not found|denied/i.test(msg)) {
        reasonCode = 'access_denied'
      }
      return BackupGoogleDriveVerifyDestinationAccessResponseSchema.parse({
        accessible: false,
        folderName: null,
        reasonCode,
        message: msg
      })
    }
  })

  handle(IPC_CHANNELS.BACKUP_SAVE_RECOVERY_KEY_FILE, async (rawPayload) => {
    const req = BackupSaveRecoveryKeyFileRequestSchema.parse(rawPayload)
    const win = getMainWindow?.() ?? null
    const options: Electron.SaveDialogOptions = {
      title: 'Save recovery key outside your photo and document folders',
      defaultPath: getDefaultRecoveryKeySavePath(
        userDataDir,
        getRecoveryKeyProtectedRoots(catalog)
      ),
      filters: [{ name: 'Text files', extensions: ['txt'] }]
    }
    const selection = saveRecoveryKeyFile
      ? await saveRecoveryKeyFile({ ...req, defaultPath: options.defaultPath })
      : win
        ? await dialog.showSaveDialog(win, options)
        : await dialog.showSaveDialog(options)
    if (selection.canceled || !selection.filePath) {
      return BackupSaveRecoveryKeyFileResponseSchema.parse({
        canceled: true,
        filePath: null
      })
    }
    if (!isRecoveryKeySaveLocationSafe(selection.filePath, getRecoveryKeyProtectedRoots(catalog))) {
      return BackupSaveRecoveryKeyFileResponseSchema.parse({
        canceled: true,
        filePath: null,
        warnings: ['scanned_folder']
      })
    }
    mkdirSync(dirname(selection.filePath), { recursive: true })
    try {
      writeFileSync(
        selection.filePath,
        buildRecoveryKeyDocumentText(req.recoveryKey, req.destinationName),
        { encoding: 'utf8', flag: 'wx' }
      )
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      return BackupSaveRecoveryKeyFileResponseSchema.parse({
        canceled: true,
        filePath: null,
        warnings: ['file_already_exists']
      })
    }
    return BackupSaveRecoveryKeyFileResponseSchema.parse({
      canceled: false,
      filePath: selection.filePath,
      warnings: computeRecoveryKeySaveWarnings(selection.filePath)
    })
  })

  handle(IPC_CHANNELS.BACKUP_SHOW_ITEM_IN_FOLDER, (rawPayload) => {
    const req = BackupShowItemInFolderRequestSchema.parse(rawPayload)
    const canonicalPath = resolve(req.filePath)
    if (!existsSync(canonicalPath)) {
      throw new Error('That saved file could not be found on disk anymore.')
    }
    if (showItemInFolder) {
      showItemInFolder(canonicalPath)
    } else {
      shell.showItemInFolder(canonicalPath)
    }
    return BackupShowItemInFolderResponseSchema.parse({ shown: true })
  })

  handle(IPC_CHANNELS.BACKUP_OPEN_RECOVERED_LIBRARY, async (rawPayload) => {
    const req = BackupOpenRecoveredLibraryRequestSchema.parse(rawPayload)
    const canonicalProfilePath = resolve(req.restoredProfilePath)
    const status = inspectRestoredProfileStatus(canonicalProfilePath)
    if (status.status !== 'complete') {
      throw new Error(
        'This folder does not contain a completed recovered library. Complete a recovery before opening it.'
      )
    }
    if (launchRecoveredProfile) {
      await launchRecoveredProfile(canonicalProfilePath)
    } else {
      const env = { ...process.env }
      delete env.ELECTRON_RUN_AS_NODE
      const launchArgs = app.isPackaged
        ? [`--user-data-dir=${canonicalProfilePath}`]
        : [app.getAppPath(), `--user-data-dir=${canonicalProfilePath}`]
      const child = spawn(process.execPath, launchArgs, {
        detached: true,
        stdio: 'ignore',
        env
      })
      child.unref()
    }
    return BackupOpenRecoveredLibraryResponseSchema.parse({
      launched: true,
      restoredProfilePath: canonicalProfilePath
    })
  })

  handle(IPC_CHANNELS.BACKUP_RECOVER_CATALOG_FROM_VAULT, async (rawPayload) => {
    const req = BackupRecoverCatalogRequestSchema.parse(rawPayload)
    const result = await recoverCatalogFromVaultManifests({
      sourceVaultDir: req.sourceVaultDir,
      targetProfileDir: req.targetProfileDir,
      activeUserDataDir: userDataDir,
      activeSourceRoots: catalog && !catalog.isClosed() ? catalog.getAllSourceRoots() : [],
      activeVaultPaths: getAllRegisteredVaultRoots(catalog)
    })
    return BackupRecoverCatalogResponseSchema.parse(result)
  })

  handle(IPC_CHANNELS.BACKUP_PROGRESS_EVENT, (): never => {
    throw new Error('Event-only channel cannot be invoked')
  })

  if (backupCoordinator && getMainWindow) {
    backupCoordinator.onProgress((job) => {
      const win = getMainWindow()
      if (win && !win.isDestroyed()) {
        const parsed = BackupProgressEventSchema.safeParse({ job })
        if (parsed.success) {
          win.webContents.send(IPC_CHANNELS.BACKUP_PROGRESS_EVENT, parsed.data)
        }
      }
    })
  }
}
