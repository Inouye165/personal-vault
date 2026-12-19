/**
 * Personal Vault — Stage 8B Sub-slice 1C: Backup & Restore IPC Handlers
 *
 * Registers sender-validated, Zod-validated IPC handlers for configuring local
 * USB/NAS backup destinations, starting/pausing/resuming/cancelling backups,
 * listing and verifying recovery points, and restoring into an isolated profile.
 */

import { dialog, type BrowserWindow } from 'electron'
import { IPC_CHANNELS } from '../../shared/contracts/channels'
import {
  BackupConfigureDestinationRequestSchema,
  BackupDestinationRecordSchema,
  BackupGoogleDriveAuthStatusSchema,
  BackupGoogleDriveCreateFolderRequestSchema,
  BackupGoogleDriveFolderSchema,
  BackupGoogleDriveListFoldersRequestSchema,
  BackupGoogleDriveListFoldersResponseSchema,
  BackupInspectLocalDestinationRequestSchema,
  BackupInspectLocalDestinationResponseSchema,
  BackupJobActionRequestSchema,
  BackupJobActionResponseSchema,
  BackupJobRecordSchema,
  BackupListDestinationsRequestSchema,
  BackupListDestinationsResponseSchema,
  BackupListJobsRequestSchema,
  BackupListJobsResponseSchema,
  BackupListRecoveryPointsRequestSchema,
  BackupListRecoveryPointsResponseSchema,
  BackupProgressEventSchema,
  BackupRecoverCatalogRequestSchema,
  BackupRecoverCatalogResponseSchema,
  BackupRestoreRequestSchema,
  BackupRestoreResponseSchema,
  BackupSelectDirectoryRequestSchema,
  BackupSelectDirectoryResponseSchema,
  BackupStartRequestSchema,
  BackupSummarySchema,
  BackupVerifyRecoveryPointRequestSchema,
  BackupVerifyRecoveryPointResponseSchema
} from '../../shared/validation/backup-ipc-schemas'
import type { BackupCoordinator } from '../services/backup/coordinator'
import type { GoogleDriveAuthService } from '../services/backup/google-drive-auth'
import { GoogleDriveTransport } from '../services/backup/google-drive-transport'
import {
  isSimulatedGoogleDriveFolderId,
  SIMULATED_DRIVE_API_BASE_URL,
  SIMULATED_DRIVE_UPLOAD_BASE_URL,
  type SimulatedGoogleDriveService
} from '../services/backup/simulated-google-drive'
import {
  listRecoveryPoints,
  listRemoteRecoveryPoints,
  restoreRecoveryPointToIsolatedProfile,
  restoreRemoteRecoveryPointToIsolatedProfile,
  verifyRecoveryPoint,
  verifyRemoteRecoveryPoint
} from '../services/backup/restore'
import { recoverCatalogFromVaultManifests } from '../services/backup/catalog-recovery'
import { inspectLocalBackupDestination } from '../services/backup/containment'
import type { CatalogDatabase } from '../services/catalog'
import { normalizePathForLookup } from '../services/catalog/path-normalization'
import type { TestModeConfig } from '../test-mode'

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function resolveExpectedRepositoryId(
  req: {
    readonly expectedRepositoryId?: string
    readonly destinationKind: 'local_fs' | 'google_drive'
    readonly backupRepoDir?: string
    readonly driveFolderId?: string
  },
  backupCoordinator?: BackupCoordinator
): string | undefined {
  if (req.expectedRepositoryId) {
    return req.expectedRepositoryId
  }
  if (!backupCoordinator) {
    return undefined
  }
  for (const dest of backupCoordinator.listDestinations()) {
    if (!dest.repositoryId || !UUID_REGEX.test(dest.repositoryId)) {
      continue
    }
    if (req.destinationKind === 'google_drive' && dest.kind === 'google_drive') {
      if (req.driveFolderId && dest.targetPath === req.driveFolderId) {
        return dest.repositoryId
      }
    } else if (
      req.destinationKind === 'local_fs' &&
      (dest.kind === 'local_fs' || dest.kind === 'drive_for_desktop') &&
      req.backupRepoDir &&
      dest.targetPath
    ) {
      if (normalizePathForLookup(dest.targetPath) === normalizePathForLookup(req.backupRepoDir)) {
        return dest.repositoryId
      }
    }
  }
  return undefined
}

type RegisterHandleFn = (
  channel: string,
  handler: (...args: unknown[]) => Promise<unknown> | unknown
) => void

export interface BackupIpcHandlerDeps {
  readonly handle: RegisterHandleFn
  readonly backupCoordinator?: BackupCoordinator
  readonly googleDriveAuth?: GoogleDriveAuthService
  readonly simulatedGoogleDrive?: SimulatedGoogleDriveService
  readonly createGoogleDriveTransport?: (folderId: string) => GoogleDriveTransport
  readonly catalog?: CatalogDatabase
  readonly userDataDir?: string
  readonly testModeConfig?: TestModeConfig
  readonly getMainWindow?: () => BrowserWindow | null
  readonly selectBackupDirectory?: (title?: string) => Promise<{
    canceled: boolean
    directoryPath: string | null
  }>
}

function getAllRegisteredVaultRoots(catalog?: CatalogDatabase): string[] {
  if (!catalog || catalog.isClosed()) return []
  const rows = catalog.getRawDb().prepare('SELECT vault_path FROM vaults').all() as Array<{
    vault_path: string
  }>
  return rows.map((r) => r.vault_path)
}

export function registerBackupIpcHandlers(deps: BackupIpcHandlerDeps): void {
  const {
    handle,
    backupCoordinator,
    googleDriveAuth,
    simulatedGoogleDrive,
    createGoogleDriveTransport,
    catalog,
    userDataDir,
    testModeConfig,
    getMainWindow,
    selectBackupDirectory
  } = deps

  const activeSimDrive = testModeConfig?.enabled ? simulatedGoogleDrive : undefined
  const activeDriveService = activeSimDrive ?? googleDriveAuth

  const assertGoogleDriveAllowed = (folderId?: string): void => {
    if (testModeConfig?.enabled && !createGoogleDriveTransport) {
      if (!activeSimDrive) {
        throw new Error(
          'TEST MODE blocks real Google Drive accounts and cloud backups. Use a local backup folder inside the test sandbox instead.'
        )
      }
      if (folderId !== undefined && !isSimulatedGoogleDriveFolderId(folderId)) {
        throw new Error(
          'TEST MODE blocks real Google Drive folders. Use Simulated Google Drive or a local folder inside the test sandbox instead.'
        )
      }
    }
  }

  const resolveDriveTransport = (folderId: string): GoogleDriveTransport => {
    assertGoogleDriveAllowed(folderId)
    if (createGoogleDriveTransport) {
      return createGoogleDriveTransport(folderId)
    }
    if (activeSimDrive) {
      return new GoogleDriveTransport({
        rootFolderId: folderId,
        getAccessToken: () => activeSimDrive.getAccessToken(),
        fetchFn: activeSimDrive.createFetch(),
        apiBaseUrl: SIMULATED_DRIVE_API_BASE_URL,
        uploadBaseUrl: SIMULATED_DRIVE_UPLOAD_BASE_URL,
        retryDelaysMs: [0]
      })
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

  handle(IPC_CHANNELS.BACKUP_INSPECT_LOCAL_DESTINATION, (rawPayload) => {
    const req = BackupInspectLocalDestinationRequestSchema.parse(rawPayload)
    if (testModeConfig?.enabled) {
      testModeConfig.assertPathAllowed(req.targetPath, 'backup destination')
    }
    const sourceRoots = catalog && !catalog.isClosed() ? catalog.getAllSourceRoots() : []
    const vaultRoots = getAllRegisteredVaultRoots(catalog)
    const result = inspectLocalBackupDestination({
      destinationDir: req.targetPath,
      sourceRoots,
      vaultRoots,
      userDataDir: userDataDir ?? ''
    })
    return BackupInspectLocalDestinationResponseSchema.parse(result)
  })

  handle(IPC_CHANNELS.BACKUP_CONFIGURE_DESTINATION, (rawPayload) => {
    if (!backupCoordinator) {
      throw new Error('BackupCoordinator is not initialized')
    }
    const req = BackupConfigureDestinationRequestSchema.parse(rawPayload)
    if (testModeConfig?.enabled && req.kind === 'google_drive' && !createGoogleDriveTransport) {
      assertGoogleDriveAllowed(req.targetPath)
    }
    if (testModeConfig?.enabled && req.kind === 'local_fs' && req.targetPath) {
      testModeConfig.assertPathAllowed(req.targetPath, 'backup destination')
    }
    const dest = backupCoordinator.configureDestination({
      name: req.name,
      kind: req.kind,
      targetPath: req.targetPath,
      createDirectory: req.createDirectory,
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
        isCatalogOnly: true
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
    const expectedRepositoryId = resolveExpectedRepositoryId(req, backupCoordinator)
    if (req.destinationKind === 'google_drive') {
      if (!req.driveFolderId) {
        throw new Error('driveFolderId is required when listing Google Drive recovery points')
      }
      const transport = resolveDriveTransport(req.driveFolderId)
      const result = await listRemoteRecoveryPoints(
        transport,
        `google-drive://${req.driveFolderId}`,
        { expectedRepositoryId }
      )
      return BackupListRecoveryPointsResponseSchema.parse(result)
    }
    if (!req.backupRepoDir) {
      throw new Error('backupRepoDir is required for local recovery points')
    }
    if (testModeConfig?.enabled) {
      testModeConfig.assertPathAllowed(req.backupRepoDir, 'backup repository')
    }
    const result = listRecoveryPoints(req.backupRepoDir, { expectedRepositoryId })
    return BackupListRecoveryPointsResponseSchema.parse(result)
  })

  handle(IPC_CHANNELS.BACKUP_VERIFY_RECOVERY_POINT, async (rawPayload) => {
    const req = BackupVerifyRecoveryPointRequestSchema.parse(rawPayload)
    const expectedRepositoryId = resolveExpectedRepositoryId(req, backupCoordinator)
    if (req.destinationKind === 'google_drive') {
      if (!req.driveFolderId) {
        throw new Error('driveFolderId is required when verifying Google Drive recovery point')
      }
      const transport = resolveDriveTransport(req.driveFolderId)
      const result = await verifyRemoteRecoveryPoint({
        transport,
        snapshotId: req.snapshotId,
        expectedRepositoryId,
        recoverySecret: req.recoverySecret
      })
      return BackupVerifyRecoveryPointResponseSchema.parse(result)
    }
    if (!req.backupRepoDir) {
      throw new Error('backupRepoDir is required for local recovery point verification')
    }
    if (testModeConfig?.enabled) {
      testModeConfig.assertPathAllowed(req.backupRepoDir, 'backup repository')
    }
    const result = await verifyRecoveryPoint({
      backupRepoDir: req.backupRepoDir,
      snapshotId: req.snapshotId,
      expectedRepositoryId,
      recoverySecret: req.recoverySecret
    })
    return BackupVerifyRecoveryPointResponseSchema.parse(result)
  })

  handle(IPC_CHANNELS.BACKUP_RESTORE_RECOVERY_POINT, async (rawPayload) => {
    const req = BackupRestoreRequestSchema.parse(rawPayload)
    if (testModeConfig?.enabled) {
      testModeConfig.assertPathAllowed(req.targetProfileDir, 'restore target profile')
      if (req.targetVaultDir) {
        testModeConfig.assertPathAllowed(req.targetVaultDir, 'restore target vault')
      }
    }
    const expectedRepositoryId = resolveExpectedRepositoryId(req, backupCoordinator)
    if (req.destinationKind === 'google_drive') {
      if (!req.driveFolderId) {
        throw new Error('driveFolderId is required when restoring Google Drive recovery point')
      }
      const transport = resolveDriveTransport(req.driveFolderId)
      const result = await restoreRemoteRecoveryPointToIsolatedProfile({
        transport,
        snapshotId: req.snapshotId,
        expectedRepositoryId,
        targetProfileDir: req.targetProfileDir,
        targetVaultDir: req.targetVaultDir ?? null,
        activeUserDataDir: userDataDir,
        activeSourceRoots: catalog && !catalog.isClosed() ? catalog.getAllSourceRoots() : [],
        activeVaultRoots: getAllRegisteredVaultRoots(catalog),
        recoverySecret: req.recoverySecret
      })
      return BackupRestoreResponseSchema.parse(result)
    }
    if (!req.backupRepoDir) {
      throw new Error('backupRepoDir is required for local recovery point restore')
    }
    if (testModeConfig?.enabled) {
      testModeConfig.assertPathAllowed(req.backupRepoDir, 'backup repository')
    }
    const result = await restoreRecoveryPointToIsolatedProfile({
      backupRepoDir: req.backupRepoDir,
      snapshotId: req.snapshotId,
      expectedRepositoryId,
      targetProfileDir: req.targetProfileDir,
      targetVaultDir: req.targetVaultDir ?? null,
      activeUserDataDir: userDataDir,
      activeSourceRoots: catalog && !catalog.isClosed() ? catalog.getAllSourceRoots() : [],
      activeVaultRoots: getAllRegisteredVaultRoots(catalog),
      recoverySecret: req.recoverySecret
    })
    return BackupRestoreResponseSchema.parse(result)
  })

  handle(IPC_CHANNELS.BACKUP_GDRIVE_GET_STATUS, () => {
    if (!activeDriveService) {
      return BackupGoogleDriveAuthStatusSchema.parse({
        status: 'disconnected',
        accountEmail: null,
        accountDisplayName: null,
        lastError: null,
        ...(testModeConfig?.enabled
          ? {
              isSimulated: false,
              realDriveBlockedReason:
                'Real Google Drive accounts are disabled in TEST MODE so your personal cloud storage is never touched.'
            }
          : {})
      })
    }
    return BackupGoogleDriveAuthStatusSchema.parse(activeDriveService.getStatus())
  })

  handle(IPC_CHANNELS.BACKUP_GDRIVE_CONNECT, async () => {
    assertGoogleDriveAllowed()
    if (!activeDriveService) {
      throw new Error('Google Drive auth service is not initialized')
    }
    const status = await activeDriveService.connect()
    return BackupGoogleDriveAuthStatusSchema.parse(status)
  })

  handle(IPC_CHANNELS.BACKUP_GDRIVE_DISCONNECT, () => {
    if (!activeDriveService) {
      return BackupGoogleDriveAuthStatusSchema.parse({
        status: 'disconnected',
        accountEmail: null,
        accountDisplayName: null,
        lastError: null
      })
    }
    return BackupGoogleDriveAuthStatusSchema.parse(activeDriveService.disconnect())
  })

  handle(IPC_CHANNELS.BACKUP_GDRIVE_LIST_FOLDERS, async (rawPayload) => {
    assertGoogleDriveAllowed()
    if (!activeDriveService) {
      throw new Error('Google Drive auth service is not initialized')
    }
    const req =
      rawPayload === undefined ? {} : BackupGoogleDriveListFoldersRequestSchema.parse(rawPayload)
    const folders = await activeDriveService.listFolders(req.parentId)
    return BackupGoogleDriveListFoldersResponseSchema.parse(folders)
  })

  handle(IPC_CHANNELS.BACKUP_GDRIVE_CREATE_FOLDER, async (rawPayload) => {
    assertGoogleDriveAllowed()
    if (!activeDriveService) {
      throw new Error('Google Drive auth service is not initialized')
    }
    const req = BackupGoogleDriveCreateFolderRequestSchema.parse(rawPayload)
    const created = await activeDriveService.createFolder(req.name, req.parentId)
    return BackupGoogleDriveFolderSchema.parse(created)
  })

  handle(IPC_CHANNELS.BACKUP_RECOVER_CATALOG_FROM_VAULT, async (rawPayload) => {
    const req = BackupRecoverCatalogRequestSchema.parse(rawPayload)
    if (testModeConfig?.enabled) {
      testModeConfig.assertPathAllowed(req.sourceVaultDir, 'vault recovery source')
      testModeConfig.assertPathAllowed(req.targetProfileDir, 'catalog recovery target profile')
    }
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
