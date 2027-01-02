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
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statfsSync,
  writeFileSync,
  writeSync
} from 'node:fs'
import {
  lstat as lstatAsync,
  readdir as readdirAsync,
  statfs as statfsAsync
} from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, parse, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { app, dialog, shell, type BrowserWindow } from 'electron'
import { IPC_CHANNELS } from '../../shared/contracts/channels'
import {
  BackupCancelOperationRequestSchema,
  BackupCancelOperationResponseSchema,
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
  BackupInspectLocalDestinationRequestSchema,
  BackupInspectLocalDestinationResponseSchema,
  BackupJobActionRequestSchema,
  BackupJobActionResponseSchema,
  BackupJobRecordSchema,
  BackupListDestinationsRequestSchema,
  BackupListDestinationsResponseSchema,
  BackupListJobsRequestSchema,
  BackupListJobsResponseSchema,
  BackupListRecoveredLibrariesResponseSchema,
  BackupListRecoveryPointsRequestSchema,
  BackupListRecoveryPointsResponseSchema,
  BackupListUsbDrivesRequestSchema,
  BackupListUsbDrivesResponseSchema,
  BackupOpenRecoveredLibraryRequestSchema,
  BackupOpenRecoveredLibraryResponseSchema,
  BackupProgressEventSchema,
  BackupRecoverCatalogRequestSchema,
  BackupRecoverCatalogResponseSchema,
  BackupRestoreProgressEventSchema,
  BackupRestoreRequestSchema,
  BackupRestoreResponseSchema,
  BackupSaveRecoveryKeyFileRequestSchema,
  BackupSaveRecoveryKeyFileResponseSchema,
  BackupSelectDirectoryRequestSchema,
  BackupSelectDirectoryResponseSchema,
  BackupCancelSelfTestRequestSchema,
  BackupCancelSelfTestResponseSchema,
  BackupSelfTestProgressEventSchema,
  BackupSelfTestRequestSchema,
  BackupSelfTestResultSchema,
  BackupSetVaultCopyExclusionRequestSchema,
  BackupSetVaultCopyExclusionResponseSchema,
  BackupShowItemInFolderRequestSchema,
  BackupShowItemInFolderResponseSchema,
  BackupStartRequestSchema,
  BackupStorageOverviewRequestSchema,
  BackupStorageOverviewResponseSchema,
  BackupPreviewRetentionRequestSchema,
  BackupPreviewRetentionResponseSchema,
  BackupSummarySchema,
  BackupVerifyProgressEventSchema,
  BackupVerifyRecoveryPointRequestSchema,
  BackupVerifyRecoveryPointResponseSchema,
  CatalogRecoveryProgressEventSchema,
  type BackupRecoveryKeySaveWarning,
  type BackupRestoreProgressEvent,
  type BackupVerifyProgressEvent,
  type CatalogRecoveryProgressEvent,
  type RecoveredLibraryEntryDto
} from '../../shared/validation/backup-ipc-schemas'
import { BackupRestoreCompleteMarkerV1Schema } from '../../shared/validation/backup-schemas'
import { canonicalizeWithAncestorPolicySync } from '../services/annotations/journal'
import type { BackupCoordinator } from '../services/backup/coordinator'
import type { AutoBackupScheduler } from '../services/backup/auto-backup-scheduler'
import {
  DEFAULT_BACKUP_RETENTION_POLICY,
  previewRecoveryPointRetention
} from '../services/backup/retention'
import { BACKUP_SNAPSHOT_COMPLETE_FILE } from '../services/backup/transport'
import { BackupRestoreError, BackupSnapshotError } from '../services/backup/errors'
import type { GoogleDriveAuthService } from '../services/backup/google-drive-auth'
import {
  GoogleDriveTransport,
  type GoogleDriveTransportOptions
} from '../services/backup/google-drive-transport'
import {
  checkUsbDeviceMismatchReason,
  detectAttachedUsbDrives,
  detectWindowsDriveInfosAsync,
  formatRecoveredLibraryLabel,
  saveUsbDeviceBinding,
  type AttachedUsbDriveInfo,
  type DriveVolumeInfo
} from '../services/backup/location-info'
import {
  isSimulatedGoogleDriveFolderId,
  SIMULATED_DRIVE_API_BASE_URL,
  SIMULATED_DRIVE_UPLOAD_BASE_URL,
  type SimulatedGoogleDriveService
} from '../services/backup/simulated-google-drive'
import {
  checkLocalRecoveryPointKey,
  checkRemoteRecoveryPointKey,
  inspectRestoredProfileStatus,
  listRecoveryPoints,
  listRemoteRecoveryPoints,
  RESTORE_COMPLETE_FILE,
  restoreRecoveryPointToIsolatedProfile,
  restoreRemoteRecoveryPointToIsolatedProfile,
  verifyRecoveryPoint,
  verifyRemoteRecoveryPoint
} from '../services/backup/restore'
import {
  recoverCatalogFromVaultManifests,
  type CatalogRecoveryProgress
} from '../services/backup/catalog-recovery'
import { BackupOperationsCoordinator } from '../services/backup/operations-coordinator'
import {
  computeRecommendedCopyFolderPath,
  inspectLocalBackupDestination
} from '../services/backup/containment'
import { BackupSelfTestCoordinator } from '../services/backup/self-test-coordinator'
import type { CatalogDatabase } from '../services/catalog'
import {
  isSameOrDescendantPath,
  normalizePathForLookup
} from '../services/catalog/path-normalization'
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
  let boundRepositoryId: string | undefined
  if (backupCoordinator) {
    for (const dest of backupCoordinator.listDestinations()) {
      if (!dest.repositoryId || !UUID_REGEX.test(dest.repositoryId)) {
        continue
      }
      if (req.destinationKind === 'google_drive' && dest.kind === 'google_drive') {
        if (req.driveFolderId && dest.targetPath === req.driveFolderId) {
          boundRepositoryId = dest.repositoryId
          break
        }
      } else if (
        req.destinationKind === 'local_fs' &&
        (dest.kind === 'local_fs' || dest.kind === 'drive_for_desktop') &&
        req.backupRepoDir &&
        dest.targetPath
      ) {
        if (normalizePathForLookup(dest.targetPath) === normalizePathForLookup(req.backupRepoDir)) {
          boundRepositoryId = dest.repositoryId
          break
        }
      }
    }
  }
  if (boundRepositoryId) {
    if (
      req.expectedRepositoryId &&
      req.expectedRepositoryId.toLowerCase() !== boundRepositoryId.toLowerCase()
    ) {
      throw new BackupRestoreError(
        'repository_mismatch',
        'This backup location is bound to a different Personal Vault library.'
      )
    }
    return boundRepositoryId
  }
  return req.expectedRepositoryId
}

type RegisterHandleFn = (
  channel: string,
  handler: (...args: unknown[]) => Promise<unknown> | unknown
) => void

export interface BackupIpcHandlerDeps {
  readonly handle: RegisterHandleFn
  readonly backupCoordinator?: BackupCoordinator
  readonly autoBackupScheduler?: AutoBackupScheduler
  readonly backupOperationsCoordinator?: BackupOperationsCoordinator
  readonly backupSelfTestCoordinator?: BackupSelfTestCoordinator
  readonly googleDriveAuth?: GoogleDriveAuthService
  readonly simulatedGoogleDrive?: SimulatedGoogleDriveService
  readonly createGoogleDriveTransport?: (
    folderId: string,
    options?: { readonly onRetry?: GoogleDriveTransportOptions['onRetry'] }
  ) => GoogleDriveTransport
  readonly catalog?: CatalogDatabase
  readonly userDataDir?: string
  readonly testModeConfig?: TestModeConfig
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
  readonly listUsbDrives?: (forceRefresh?: boolean) => Promise<AttachedUsbDriveInfo[]>
  readonly detectDriveInfo?: (targetPath: string) => DriveVolumeInfo | null
}

function getRecommendedCopyFolderForEnv(
  userDataDir: string | undefined,
  testModeConfig?: TestModeConfig
): string {
  if (testModeConfig?.enabled) {
    return join(testModeConfig.rootDir, 'vault')
  }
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
  const localBackupRoots =
    catalog && !catalog.isClosed()
      ? catalog
          .getBackupRepository()
          .listDestinations({ enabledOnly: false })
          .filter((d) => (d.kind === 'local_fs' || d.kind === 'drive_for_desktop') && d.targetPath)
          .map((d) => d.targetPath!)
      : []
  return [
    ...(catalog && !catalog.isClosed() ? catalog.getAllSourceRoots() : []),
    ...getAllRegisteredVaultRoots(catalog),
    ...localBackupRoots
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
        return true
      }
    })
  } catch {
    return false
  }
}

function getDefaultRecoveryKeySavePath(
  userDataDir: string | undefined,
  protectedRoots: readonly string[],
  testModeConfig?: TestModeConfig
): string | undefined {
  const defaultDirectories = testModeConfig?.enabled
    ? [join(testModeConfig.rootDir, 'recovery-keys')]
    : [
        ...(userDataDir ? [join(dirname(resolve(userDataDir)), 'recovery-keys')] : []),
        ...(['documents', 'desktop', 'downloads'] as const).flatMap((name) => {
          try {
            const p = app?.getPath?.(name)
            return p ? [p] : []
          } catch {
            return []
          }
        }),
        homedir()
      ]
  for (const directory of defaultDirectories) {
    if (!existsSync(directory) && !testModeConfig?.enabled) continue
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
  warnings.push('same_computer')
  return warnings
}

function getDefaultRestoreBaseDir(
  userDataDir: string | undefined,
  testModeConfig?: TestModeConfig
): string {
  if (testModeConfig?.enabled) {
    return join(testModeConfig.rootDir, 'restored-libraries')
  }
  const envRoot = process.env.PV_RESTORED_LIBRARIES_ROOT?.trim()
  return envRoot && envRoot.length > 0
    ? resolve(envRoot)
    : join(dirname(resolve(userDataDir || tmpdir())), 'Personal Vault Restored Libraries')
}

function resolveDefaultRestoreDirs(
  userDataDir: string | undefined,
  snapshotId: string,
  includeVault: boolean,
  testModeConfig?: TestModeConfig
): { targetProfileDir: string; targetVaultDir: string | null } {
  const baseRoot = getDefaultRestoreBaseDir(userDataDir, testModeConfig)
  const safeSnapPrefix = snapshotId.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 24) || 'backup'
  const folderName = `restored-${safeSnapPrefix}-${randomUUID().slice(0, 6)}`
  const container = join(baseRoot, folderName)
  return {
    targetProfileDir: join(container, 'profile'),
    targetVaultDir: includeVault ? join(container, 'vault') : null
  }
}

const RECOVERED_LIBRARIES_INDEX_FILE = 'recovered-libraries-index.json'

let indexWriteChain: Promise<void> = Promise.resolve()

export async function drainRecoveredLibraryIndexWrites(): Promise<void> {
  await indexWriteChain.catch(() => undefined)
}

function recordRecoveredLibraryIndexEntry(
  userDataDir: string | undefined,
  profileDir: string
): void {
  if (!userDataDir) return
  indexWriteChain = indexWriteChain
    .catch(() => undefined)
    .then(() => {
      try {
        const indexPath = join(userDataDir, RECOVERED_LIBRARIES_INDEX_FILE)
        let paths: string[] = []
        if (existsSync(indexPath)) {
          const raw: unknown = JSON.parse(readFileSync(indexPath, 'utf8'))
          if (Array.isArray(raw)) {
            paths = raw.filter(
              (item): item is string => typeof item === 'string' && item.length > 0
            )
          }
        }
        const resolvedPath = resolve(profileDir)
        const lowerSet = new Set(paths.map((p) => resolve(p).toLowerCase()))
        if (!lowerSet.has(resolvedPath.toLowerCase())) {
          paths.unshift(resolvedPath)
        }
        mkdirSync(userDataDir, { recursive: true })
        const tempPath = join(userDataDir, `${RECOVERED_LIBRARIES_INDEX_FILE}.${randomUUID()}.tmp`)
        const bytes = Buffer.from(JSON.stringify(paths.slice(0, 50), null, 2), 'utf8')
        const fd = openSync(tempPath, 'wx')
        try {
          let offset = 0
          while (offset < bytes.length) {
            offset += writeSync(fd, bytes, offset, bytes.length - offset)
          }
          fsyncSync(fd)
        } finally {
          closeSync(fd)
        }
        try {
          renameSync(tempPath, indexPath)
        } catch (err) {
          try {
            if (existsSync(tempPath)) rmSync(tempPath, { force: true })
          } catch {
            // ignore cleanup
          }
          throw err
        }
      } catch {
        // Best effort index write
      }
    })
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

function listKnownRecoveredLibraries(
  userDataDir: string | undefined,
  testModeConfig?: TestModeConfig
): RecoveredLibraryEntryDto[] {
  const candidateProfiles = new Set<string>()
  const baseRoot = getDefaultRestoreBaseDir(userDataDir, testModeConfig)
  if (existsSync(baseRoot)) {
    try {
      for (const ent of readdirSync(baseRoot, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue
        const nestedProfile = join(baseRoot, ent.name, 'profile')
        if (existsSync(nestedProfile)) {
          candidateProfiles.add(resolve(nestedProfile))
        }
        const directMarker = join(baseRoot, ent.name, RESTORE_COMPLETE_FILE)
        if (existsSync(directMarker)) {
          candidateProfiles.add(resolve(join(baseRoot, ent.name)))
        }
      }
    } catch {
      // ignore scan error
    }
  }
  if (userDataDir) {
    const indexPath = join(userDataDir, RECOVERED_LIBRARIES_INDEX_FILE)
    if (existsSync(indexPath)) {
      try {
        const raw: unknown = JSON.parse(readFileSync(indexPath, 'utf8'))
        if (Array.isArray(raw)) {
          for (const item of raw) {
            if (typeof item === 'string' && item.trim().length > 0) {
              candidateProfiles.add(resolve(item))
            }
          }
        }
      } catch {
        // ignore index parse error
      }
    }
  }

  const seenLower = new Set<string>()
  const entries: RecoveredLibraryEntryDto[] = []
  for (const profileDir of candidateProfiles) {
    const key = profileDir.toLowerCase()
    if (seenLower.has(key)) continue
    seenLower.add(key)
    if (!existsSync(profileDir)) continue
    const status = inspectRestoredProfileStatus(profileDir)
    if (status.status !== 'complete') continue
    const markerPath = join(profileDir, RESTORE_COMPLETE_FILE)
    try {
      const marker = BackupRestoreCompleteMarkerV1Schema.parse(
        JSON.parse(readFileSync(markerPath, 'utf8'))
      )
      const mediaCounts = readRestoredMediaCounts(profileDir)
      const backupDateMs = marker.backupDateMs ?? null
      entries.push({
        restoreJobId: marker.restoreJobId,
        snapshotId: marker.snapshotId,
        restoredProfilePath: profileDir,
        restoredVaultPath: marker.restoredVaultPath,
        verifiedFileCount: marker.verifiedFileCount,
        restoredAtMs: marker.restoredAtMs,
        backupDateMs,
        sourceLabel: marker.sourceLabel ?? null,
        recoveredLibraryLabel: formatRecoveredLibraryLabel(backupDateMs),
        ...mediaCounts
      })
    } catch {
      // skip invalid entries
    }
  }
  entries.sort((a, b) => b.restoredAtMs - a.restoredAtMs)
  return entries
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

export function registerBackupIpcHandlers(deps: BackupIpcHandlerDeps): void {
  const {
    handle,
    backupCoordinator,
    autoBackupScheduler,
    backupOperationsCoordinator = new BackupOperationsCoordinator(),
    googleDriveAuth,
    simulatedGoogleDrive,
    createGoogleDriveTransport,
    catalog,
    userDataDir,
    testModeConfig,
    getMainWindow,
    selectBackupDirectory,
    saveRecoveryKeyFile,
    launchRecoveredProfile,
    showItemInFolder,
    listUsbDrives,
    detectDriveInfo
  } = deps

  const effectiveSelfTestCoordinator =
    deps.backupSelfTestCoordinator ??
    new BackupSelfTestCoordinator({
      isConflictingBackupActive: (expectedRepositoryId) => {
        const active = backupCoordinator?.getActiveBackupJob() ?? null
        if (!active) return false
        if (!expectedRepositoryId) return true
        return (
          !active.repositoryId ||
          active.repositoryId.toLowerCase() === expectedRepositoryId.toLowerCase()
        )
      }
    })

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

  const resolveDriveTransport = (
    folderId: string,
    options?: { readonly onRetry?: GoogleDriveTransportOptions['onRetry'] }
  ): GoogleDriveTransport => {
    assertGoogleDriveAllowed(folderId)
    if (createGoogleDriveTransport) {
      return createGoogleDriveTransport(folderId, options)
    }
    if (activeSimDrive) {
      return new GoogleDriveTransport({
        rootFolderId: folderId,
        getAccessToken: () => activeSimDrive.getAccessToken(),
        fetchFn: activeSimDrive.createFetch(),
        apiBaseUrl: SIMULATED_DRIVE_API_BASE_URL,
        uploadBaseUrl: SIMULATED_DRIVE_UPLOAD_BASE_URL,
        retryDelaysMs: [0],
        onRetry: options?.onRetry
      })
    }
    if (!googleDriveAuth) {
      throw new Error('Google Drive auth service is not initialized')
    }
    return new GoogleDriveTransport({
      rootFolderId: folderId,
      getAccessToken: () => googleDriveAuth.getAccessToken(),
      forceRefreshAccessToken: () => googleDriveAuth.getAccessToken({ forceRefresh: true }),
      onAuthExpired: (reason) => googleDriveAuth.markAuthorizationExpired(reason),
      onRetry: options?.onRetry
    })
  }

  const emitVerifyProgress = (progress: BackupVerifyProgressEvent): void => {
    const win = getMainWindow?.()
    if (!win || win.isDestroyed()) return
    const parsed = BackupVerifyProgressEventSchema.safeParse(progress)
    if (parsed.success) {
      win.webContents.send(IPC_CHANNELS.BACKUP_VERIFY_PROGRESS_EVENT, parsed.data)
    }
  }

  const emitRestoreProgress = (progress: BackupRestoreProgressEvent): void => {
    const win = getMainWindow?.()
    if (!win || win.isDestroyed()) return
    const parsed = BackupRestoreProgressEventSchema.safeParse(progress)
    if (parsed.success) {
      win.webContents.send(IPC_CHANNELS.BACKUP_RESTORE_PROGRESS_EVENT, parsed.data)
    }
  }

  const emitCatalogRecoveryProgress = (progress: CatalogRecoveryProgressEvent): void => {
    const win = getMainWindow?.()
    if (!win || win.isDestroyed()) return
    const parsed = CatalogRecoveryProgressEventSchema.safeParse(progress)
    if (parsed.success) {
      win.webContents.send(IPC_CHANNELS.BACKUP_CATALOG_RECOVERY_PROGRESS_EVENT, parsed.data)
    }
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

  handle(IPC_CHANNELS.BACKUP_LIST_USB_DRIVES, async (rawPayload) => {
    const req = rawPayload === undefined ? {} : BackupListUsbDrivesRequestSchema.parse(rawPayload)
    const drives = listUsbDrives
      ? await listUsbDrives(Boolean(req.forceRefresh))
      : await detectAttachedUsbDrives(Boolean(req.forceRefresh))
    return BackupListUsbDrivesResponseSchema.parse({ drives })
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

  handle(IPC_CHANNELS.BACKUP_INSPECT_COPY_FOLDER, (rawPayload) => {
    const req =
      rawPayload === undefined ? {} : BackupInspectCopyFolderRequestSchema.parse(rawPayload)
    const existingActive =
      catalog && !catalog.isClosed() ? catalog.getActiveVault()?.vaultPath : undefined
    const fallbackDefault =
      existingActive && existingActive.trim().length > 0
        ? existingActive
        : getRecommendedCopyFolderForEnv(userDataDir, testModeConfig)
    const targetFolderPath = resolve(req.folderPath?.trim() || fallbackDefault)
    if (testModeConfig?.enabled) {
      testModeConfig.assertPathAllowed(targetFolderPath, 'library copy folder')
    }
    const recommendedFolderPath = fallbackDefault
    const sourceRoots = catalog && !catalog.isClosed() ? catalog.getAllSourceRoots() : []
    const isProtectedSystemFolder = isProtectedSystemFolderPath(targetFolderPath)
    const isInsideSourceFolder = sourceRoots.some(
      (rootPath) =>
        isSameOrDescendantPath(rootPath, targetFolderPath) ||
        isSameOrDescendantPath(targetFolderPath, rootPath)
    )
    const probeDir = findNearestExistingDir(targetFolderPath)
    const isProbeInsideSourceFolder =
      probeDir !== null &&
      sourceRoots.some(
        (rootPath) =>
          isSameOrDescendantPath(rootPath, probeDir) || isSameOrDescendantPath(probeDir, rootPath)
      )
    // Never write a temporary probe file inside a protected system folder or read-only source root.
    const isWritable =
      !isProtectedSystemFolder &&
      !isInsideSourceFolder &&
      !isProbeInsideSourceFolder &&
      isFolderWritableBestEffort(targetFolderPath)
    let availableBytes: number | null = null
    try {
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
    const samePhysicalDriveAsOriginals: 'yes' | 'no' | 'unknown' = sameDriveRoot ? 'yes' : 'unknown'
    const isRemovableStorage: 'yes' | 'no' | 'unknown' = 'unknown'
    const physicalDriveDetail =
      samePhysicalDriveAsOriginals === 'yes'
        ? 'This folder is on the same drive as your originals, so a single drive failure could affect both. Backing up to a separate external drive or cloud copy adds safety.'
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

  handle(IPC_CHANNELS.BACKUP_CONFIGURE_DESTINATION, (rawPayload) => {
    if (!backupCoordinator) {
      throw new Error('BackupCoordinator is not initialized')
    }
    const req = BackupConfigureDestinationRequestSchema.parse(rawPayload)
    if (effectiveSelfTestCoordinator.isActive() || backupOperationsCoordinator.isSelfTestActive()) {
      throw new Error(
        'Cannot change backup destination settings while a backup test is running. Wait for it to finish or cancel it first.'
      )
    }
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
      createDirectory: req.createDirectory ?? req.createFolderIfMissing,
      maxBytesPerSecond: req.maxBytesPerSecond ?? null,
      dailyBudgetBytes: req.dailyBudgetBytes ?? null,
      encryptionMode: req.encryptionMode
    })
    if (req.kind === 'local_fs' && req.expectedVolumeSerial && req.targetPath) {
      const dm = /^([A-Za-z]:)/.exec(req.targetPath.trim())
      if (dm?.[1]) {
        saveUsbDeviceBinding(userDataDir, dest.id, {
          driveLetter: dm[1].toUpperCase(),
          volumeSerial: req.expectedVolumeSerial.toUpperCase(),
          volumeLabel: null,
          updatedAtMs: Date.now()
        })
      }
    }
    return BackupDestinationRecordSchema.parse(dest)
  })

  handle(IPC_CHANNELS.BACKUP_GET_DESTINATION_STATUSES, async () => {
    if (!backupCoordinator) {
      return BackupGetDestinationStatusesResponseSchema.parse([])
    }
    return BackupGetDestinationStatusesResponseSchema.parse(
      await backupCoordinator.getDestinationStatusesAsync()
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

  const measureLocalRepoDiskUsage = async (
    repoPath: string
  ): Promise<{
    recoveryPointCount: number
    repositoryPhysicalBytes: number | null
    destinationFreeBytes: number | null
    destinationTotalBytes: number | null
  }> => {
    let rootStat: import('node:fs').Stats
    try {
      rootStat = await lstatAsync(repoPath)
    } catch {
      return {
        recoveryPointCount: 0,
        repositoryPhysicalBytes: null,
        destinationFreeBytes: null,
        destinationTotalBytes: null
      }
    }
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
      return {
        recoveryPointCount: 0,
        repositoryPhysicalBytes: null,
        destinationFreeBytes: null,
        destinationTotalBytes: null
      }
    }

    let destinationFreeBytes: number | null = null
    let destinationTotalBytes: number | null = null
    try {
      const fsStat = await statfsAsync(repoPath)
      const bsize = Number(fsStat.bsize)
      if (Number.isFinite(bsize) && bsize > 0) {
        destinationFreeBytes = Math.max(0, Math.floor(Number(fsStat.bavail) * bsize))
        destinationTotalBytes = Math.max(0, Math.floor(Number(fsStat.blocks) * bsize))
      }
    } catch {
      // Destination volume stats unavailable
    }

    let recoveryPointCount = 0
    const snapDir = join(repoPath, 'snapshots')
    try {
      const snapEntries = await readdirAsync(snapDir, { withFileTypes: true })
      for (const ent of snapEntries) {
        if (!ent.isDirectory() || ent.isSymbolicLink()) continue
        try {
          const st = await lstatAsync(join(snapDir, ent.name, BACKUP_SNAPSHOT_COMPLETE_FILE))
          if (st.isFile() && !st.isSymbolicLink()) recoveryPointCount += 1
        } catch {
          // Incomplete snapshot — do not count as a recovery point
        }
      }
    } catch {
      // Non-fatal
    }

    let repositoryPhysicalBytes = 0
    let walkFailed = false
    let visited = 0
    const stack: Array<{ dir: string; depth: number }> = [{ dir: repoPath, depth: 0 }]
    while (stack.length > 0) {
      const current = stack.pop()!
      if (current.depth > 6) continue
      let entries: import('node:fs').Dirent[]
      try {
        entries = await readdirAsync(current.dir, { withFileTypes: true })
      } catch {
        walkFailed = true
        continue
      }
      for (const ent of entries) {
        if (ent.isSymbolicLink()) continue
        const full = join(current.dir, ent.name)
        if (ent.isDirectory()) {
          stack.push({ dir: full, depth: current.depth + 1 })
        } else if (ent.isFile()) {
          try {
            repositoryPhysicalBytes += (await lstatAsync(full)).size
          } catch {
            walkFailed = true
          }
        }
        visited += 1
        if (visited % 256 === 0) {
          await new Promise<void>((r) => setImmediate(r))
        }
      }
    }

    return {
      recoveryPointCount,
      repositoryPhysicalBytes:
        walkFailed && repositoryPhysicalBytes === 0 ? null : repositoryPhysicalBytes,
      destinationFreeBytes,
      destinationTotalBytes
    }
  }

  handle(IPC_CHANNELS.BACKUP_GET_STORAGE_OVERVIEW, async (rawPayload) => {
    const req = rawPayload === undefined ? {} : BackupStorageOverviewRequestSchema.parse(rawPayload)
    if (!backupCoordinator) {
      return BackupStorageOverviewResponseSchema.parse({
        destinationId: null,
        freshnessStatus: 'never_backed_up',
        lastSuccessfulBackupAtMs: null,
        lastVerifiedAtMs: null,
        recoveryPointCount: 0,
        repositoryPhysicalBytes: null,
        destinationFreeBytes: null,
        destinationTotalBytes: null,
        scheduleState: 'disabled',
        nextScheduledAtMs: null,
        needsAttention: false,
        attentionMessage: null,
        retentionMode: 'keep_all',
        isEncrypted: false
      })
    }

    const statuses = await backupCoordinator.getDestinationStatusesAsync()
    const chosen =
      (req.destinationId
        ? statuses.find((s) => s.destinationId === req.destinationId)
        : statuses[0]) ?? null

    if (!chosen) {
      return BackupStorageOverviewResponseSchema.parse({
        destinationId: null,
        freshnessStatus: 'never_backed_up',
        lastSuccessfulBackupAtMs: null,
        lastVerifiedAtMs: null,
        recoveryPointCount: 0,
        repositoryPhysicalBytes: null,
        destinationFreeBytes: null,
        destinationTotalBytes: null,
        scheduleState: 'disabled',
        nextScheduledAtMs: null,
        needsAttention: false,
        attentionMessage: null,
        retentionMode: 'keep_all',
        isEncrypted: false
      })
    }

    const sched = autoBackupScheduler?.getScheduleStatus(chosen.destinationId) ?? null
    const localStats =
      chosen.kind !== 'google_drive' && chosen.isConnected && chosen.targetPath
        ? await measureLocalRepoDiskUsage(chosen.targetPath)
        : {
            recoveryPointCount: 0,
            repositoryPhysicalBytes: null,
            destinationFreeBytes: null,
            destinationTotalBytes: null
          }

    let needsAttention = false
    let attentionMessage: string | null = null
    if (chosen.freshnessStatus === 'disconnected' || !chosen.isConnected) {
      needsAttention = true
      attentionMessage =
        'Your backup location is disconnected. Connect it to keep your library protected.'
    } else if (sched?.state === 'waiting_for_key') {
      needsAttention = true
      attentionMessage = 'Your recovery key is needed to run encrypted automatic backups.'
    } else if (chosen.latestJobStatus === 'failed' || chosen.latestJobStatus === 'interrupted') {
      needsAttention = true
      attentionMessage =
        chosen.latestJobStatus === 'interrupted'
          ? 'The last backup was interrupted and can be resumed.'
          : 'The last backup did not finish. Check the backup location and try again.'
    } else if (chosen.freshnessStatus === 'never_backed_up') {
      needsAttention = true
      attentionMessage = 'Your library has not been backed up to this location yet.'
    }

    return BackupStorageOverviewResponseSchema.parse({
      destinationId: chosen.destinationId,
      freshnessStatus: chosen.freshnessStatus,
      lastSuccessfulBackupAtMs: chosen.lastVerifiedAtMs,
      lastVerifiedAtMs: chosen.lastVerifiedAtMs,
      recoveryPointCount: localStats.recoveryPointCount,
      repositoryPhysicalBytes: localStats.repositoryPhysicalBytes,
      destinationFreeBytes: localStats.destinationFreeBytes,
      destinationTotalBytes: localStats.destinationTotalBytes,
      scheduleState: sched?.state ?? 'disabled',
      nextScheduledAtMs: sched?.nextRunAtMs ?? null,
      needsAttention,
      attentionMessage,
      retentionMode: DEFAULT_BACKUP_RETENTION_POLICY.mode,
      isEncrypted: chosen.encryptionMode === 'aes-256-gcm-v1'
    })
  })

  handle(IPC_CHANNELS.BACKUP_PREVIEW_RETENTION, async (rawPayload) => {
    const req = BackupPreviewRetentionRequestSchema.parse(rawPayload)
    if (testModeConfig?.enabled) {
      testModeConfig.assertPathAllowed(req.backupRepoDir, 'backup retention preview')
    }
    const matchingDest = backupCoordinator
      ?.listDestinations({ enabledOnly: false })
      .find(
        (d) =>
          (d.kind === 'local_fs' || d.kind === 'drive_for_desktop') &&
          d.targetPath &&
          normalizePathForLookup(d.targetPath) === normalizePathForLookup(req.backupRepoDir)
      )
    const verifiedSnapshotIds = new Set<string>(Object.keys(matchingDest?.verifiedSnapshots ?? {}))
    const hasActiveOperation = Boolean(
      backupCoordinator?.getActiveBackupJob() ||
      effectiveSelfTestCoordinator.isActive() ||
      backupOperationsCoordinator.hasActiveOperation()
    )
    const preview = await previewRecoveryPointRetention({
      backupRepoDir: req.backupRepoDir,
      policy: req.policy,
      recoverySecret: req.recoverySecret,
      verifiedSnapshotIds,
      hasActiveOperation
    })
    const mapEntry = (item: (typeof preview.retainedSnapshots)[number]) => ({
      snapshotId: item.snapshotId,
      createdAtMs: item.createdAtMs,
      isComplete: item.isComplete,
      isVerified: item.isVerified,
      isEncrypted: item.isEncrypted,
      decision: item.decision,
      reasons: [...item.reasons],
      exclusiveReclaimableBytes: item.exclusiveReclaimableBytes
    })
    return BackupPreviewRetentionResponseSchema.parse({
      backupRepoDir: preview.backupRepoDir,
      policy: {
        mode: preview.policy.mode,
        keepRecentCount: preview.policy.keepRecentCount,
        keepDailyDays: preview.policy.keepDailyDays,
        keepWeeklyWeeks: preview.policy.keepWeeklyWeeks,
        keepMonthlyMonths: preview.policy.keepMonthlyMonths,
        protectedSnapshotIds: [...preview.policy.protectedSnapshotIds]
      },
      recoveryPointCount: preview.recoveryPointCount,
      totalPhysicalBytes: preview.totalPhysicalBytes,
      estimatedReclaimableBytes: preview.estimatedReclaimableBytes,
      reclaimableUncertain: preview.reclaimableUncertain,
      canSafelyPrune: preview.canSafelyPrune,
      blockingReason: preview.blockingReason,
      retainedCount: preview.retainedSnapshots.length,
      proposedRemovalCount: preview.proposedRemovalSnapshots.length,
      retainedSnapshots: preview.retainedSnapshots.map(mapEntry),
      proposedRemovalSnapshots: preview.proposedRemovalSnapshots.map(mapEntry)
    })
  })

  handle(IPC_CHANNELS.BACKUP_START, async (rawPayload) => {
    if (!backupCoordinator) {
      throw new Error('BackupCoordinator is not initialized')
    }
    const req = BackupStartRequestSchema.parse(rawPayload)
    const dest = backupCoordinator
      .listDestinations({ enabledOnly: true })
      .find((d) => d.id === req.destinationId)
    if (dest) {
      const infos =
        !detectDriveInfo &&
        dest.kind === 'local_fs' &&
        dest.targetPath &&
        process.platform === 'win32'
          ? await detectWindowsDriveInfosAsync(true)
          : null
      const resolvedDetectDriveInfo =
        detectDriveInfo ??
        (infos
          ? (targetPath: string): DriveVolumeInfo | null => {
              const m = /^([A-Za-z]:)/.exec(targetPath.trim())
              return m?.[1] ? (infos.get(m[1].toUpperCase()) ?? null) : null
            }
          : undefined)
      const mismatchReason = checkUsbDeviceMismatchReason(dest, {
        userDataDir,
        detectDriveInfo: resolvedDetectDriveInfo
      })
      if (mismatchReason) {
        throw new Error(mismatchReason)
      }
      if (dest.targetPath && resolvedDetectDriveInfo) {
        const info = resolvedDetectDriveInfo(dest.targetPath)
        if (info?.volumeSerial && (info.driveType === 'Removable' || info.isUsbBus)) {
          saveUsbDeviceBinding(userDataDir, dest.id, {
            driveLetter: info.driveLetter,
            volumeSerial: info.volumeSerial,
            volumeLabel: info.volumeLabel,
            updatedAtMs: Date.now()
          })
        }
      }
    }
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
    let lastProgress: BackupVerifyProgressEvent = {
      snapshotId: req.snapshotId,
      phase: 'reading_index',
      statusText: 'Reading backup index…',
      unit: 'unknown',
      completedCount: 0,
      totalCount: null,
      verifiedBytes: 0,
      totalBytes: null
    }
    const handleProgress = (progress: BackupVerifyProgressEvent): void => {
      lastProgress = progress
      emitVerifyProgress(progress)
    }
    return await backupOperationsCoordinator.runVerification({
      snapshotId: req.snapshotId,
      execute: async ({ signal }) => {
        try {
          if (req.destinationKind === 'google_drive') {
            if (!req.driveFolderId) {
              throw new Error(
                'driveFolderId is required when verifying Google Drive recovery point'
              )
            }
            const transport = resolveDriveTransport(req.driveFolderId, {
              onRetry: ({ attempt, delayMs }) => {
                emitVerifyProgress({
                  ...lastProgress,
                  phase: 'retrying',
                  statusText: `Connection paused — retrying check (attempt ${attempt})…`,
                  retryAttempt: attempt,
                  retryDelayMs: delayMs
                })
              }
            })
            const result = await verifyRemoteRecoveryPoint({
              transport,
              snapshotId: req.snapshotId,
              expectedRepositoryId,
              recoverySecret: req.recoverySecret,
              signal,
              onProgress: handleProgress
            })
            const verifiedAtMs =
              backupCoordinator && !catalog?.isClosed()
                ? backupCoordinator.recordSnapshotVerification({
                    destinationKind: 'google_drive',
                    targetPath: req.driveFolderId,
                    snapshotId: req.snapshotId,
                    repositoryId: result.repositoryId
                  })
                : Date.now()
            return BackupVerifyRecoveryPointResponseSchema.parse({ ...result, verifiedAtMs })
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
            recoverySecret: req.recoverySecret,
            signal,
            onProgress: handleProgress
          })
          const verifiedAtMs =
            backupCoordinator && !catalog?.isClosed()
              ? backupCoordinator.recordSnapshotVerification({
                  destinationKind: 'local_fs',
                  targetPath: req.backupRepoDir,
                  snapshotId: req.snapshotId,
                  repositoryId: result.repositoryId
                })
              : Date.now()
          return BackupVerifyRecoveryPointResponseSchema.parse({ ...result, verifiedAtMs })
        } catch (err) {
          const isCancelled =
            signal.aborted ||
            (err instanceof BackupRestoreError && err.code === 'restore_cancelled') ||
            (err instanceof BackupSnapshotError && err.code === 'backup_cancelled')
          emitVerifyProgress({
            ...lastProgress,
            phase: isCancelled ? 'cancelled' : 'failed',
            statusText: isCancelled ? 'Backup check cancelled.' : 'Could not verify this backup.'
          })
          throw err
        }
      }
    })
  })

  handle(IPC_CHANNELS.BACKUP_CANCEL_VERIFY, async (rawPayload) => {
    const req = rawPayload === undefined ? {} : BackupCancelOperationRequestSchema.parse(rawPayload)
    const result = await backupOperationsCoordinator.cancelVerification(req.id)
    return BackupCancelOperationResponseSchema.parse(result)
  })

  handle(IPC_CHANNELS.BACKUP_CHECK_RECOVERY_KEY, async (rawPayload) => {
    const req = BackupCheckRecoveryKeyRequestSchema.parse(rawPayload)
    const expectedRepositoryId = resolveExpectedRepositoryId(req, backupCoordinator)
    if (req.destinationKind === 'google_drive') {
      if (!req.driveFolderId) {
        throw new Error('driveFolderId is required when checking a Google Drive recovery key')
      }
      try {
        const transport = resolveDriveTransport(req.driveFolderId)
        const result = await checkRemoteRecoveryPointKey({
          transport,
          snapshotId: req.snapshotId,
          expectedRepositoryId,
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
    if (testModeConfig?.enabled) {
      testModeConfig.assertPathAllowed(req.backupRepoDir, 'backup repository')
    }
    const result = await checkLocalRecoveryPointKey({
      backupRepoDir: req.backupRepoDir,
      snapshotId: req.snapshotId,
      expectedRepositoryId,
      recoverySecret: req.recoverySecret
    })
    return BackupCheckRecoveryKeyResponseSchema.parse(result)
  })

  handle(IPC_CHANNELS.BACKUP_RESTORE_RECOVERY_POINT, async (rawPayload) => {
    const req = BackupRestoreRequestSchema.parse(rawPayload)
    const defaultDirs =
      !req.targetProfileDir || req.targetVaultDir === undefined
        ? resolveDefaultRestoreDirs(
            userDataDir,
            req.snapshotId,
            req.targetVaultDir !== null,
            testModeConfig
          )
        : null
    const targetProfileDir = req.targetProfileDir ?? defaultDirs!.targetProfileDir
    const targetVaultDir =
      req.targetVaultDir !== undefined
        ? req.targetVaultDir
        : defaultDirs
          ? defaultDirs.targetVaultDir
          : null

    if (testModeConfig?.enabled) {
      testModeConfig.assertPathAllowed(targetProfileDir, 'restore target profile')
      if (targetVaultDir) {
        testModeConfig.assertPathAllowed(targetVaultDir, 'restore target vault')
      }
    }

    const resolvedSourceLabel = await (async () => {
      if (req.sourceLabel?.trim()) return req.sourceLabel.trim()
      const statuses = (await backupCoordinator?.getDestinationStatusesAsync()) ?? []
      if (req.destinationKind === 'google_drive' && req.driveFolderId) {
        return (
          statuses.find((s) => s.kind === 'google_drive' && s.targetPath === req.driveFolderId)
            ?.displayLabel ?? null
        )
      }
      if (req.backupRepoDir) {
        const canonicalRepo = resolve(req.backupRepoDir).toLowerCase()
        return (
          statuses.find(
            (s) =>
              s.kind !== 'google_drive' &&
              s.targetPath &&
              resolve(s.targetPath).toLowerCase() === canonicalRepo
          )?.displayLabel ?? req.backupRepoDir
        )
      }
      return null
    })()

    const expectedRepositoryId = resolveExpectedRepositoryId(req, backupCoordinator)
    return await backupOperationsCoordinator.runRestore({
      snapshotId: req.snapshotId,
      targetProfileDir,
      targetVaultDir,
      execute: async ({ restoreJobId, signal }) => {
        try {
          if (req.destinationKind === 'google_drive') {
            if (!req.driveFolderId) {
              throw new Error(
                'driveFolderId is required when restoring Google Drive recovery point'
              )
            }
            const transport = resolveDriveTransport(req.driveFolderId)
            const result = await restoreRemoteRecoveryPointToIsolatedProfile({
              transport,
              snapshotId: req.snapshotId,
              expectedRepositoryId,
              targetProfileDir,
              targetVaultDir,
              activeUserDataDir: userDataDir,
              activeSourceRoots: catalog && !catalog.isClosed() ? catalog.getAllSourceRoots() : [],
              activeVaultRoots: getAllRegisteredVaultRoots(catalog),
              restoreJobId,
              signal,
              recoverySecret: req.recoverySecret,
              sourceLabel: resolvedSourceLabel,
              backupDateMs: req.backupDateMs ?? null,
              onProgress: emitRestoreProgress
            })
            recordRecoveredLibraryIndexEntry(userDataDir, result.restoredProfilePath)
            return BackupRestoreResponseSchema.parse({
              ...result,
              ...readRestoredMediaCounts(result.restoredProfilePath)
            })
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
            targetProfileDir,
            targetVaultDir,
            activeUserDataDir: userDataDir,
            activeSourceRoots: catalog && !catalog.isClosed() ? catalog.getAllSourceRoots() : [],
            activeVaultRoots: getAllRegisteredVaultRoots(catalog),
            restoreJobId,
            signal,
            recoverySecret: req.recoverySecret,
            sourceLabel: resolvedSourceLabel,
            backupDateMs: req.backupDateMs ?? null,
            onProgress: emitRestoreProgress
          })
          recordRecoveredLibraryIndexEntry(userDataDir, result.restoredProfilePath)
          return BackupRestoreResponseSchema.parse({
            ...result,
            ...readRestoredMediaCounts(result.restoredProfilePath)
          })
        } catch (err) {
          const isCancelled =
            signal.aborted ||
            (err instanceof BackupRestoreError && err.code === 'restore_cancelled') ||
            (err instanceof BackupSnapshotError && err.code === 'backup_cancelled')
          emitRestoreProgress({
            snapshotId: req.snapshotId,
            phase: isCancelled ? 'cancelled' : 'failed',
            statusText: isCancelled
              ? 'Restore cancelled. Your existing library hasn’t been changed.'
              : 'We couldn’t finish restoring your files. Your existing library hasn’t been changed.',
            completedCount: 0,
            totalCount: null,
            restoredBytes: 0,
            totalBytes: null
          })
          throw err
        }
      }
    })
  })

  handle(IPC_CHANNELS.BACKUP_CANCEL_RESTORE, async (rawPayload) => {
    const req = rawPayload === undefined ? {} : BackupCancelOperationRequestSchema.parse(rawPayload)
    const result = await backupOperationsCoordinator.cancelRestore(req.id)
    return BackupCancelOperationResponseSchema.parse(result)
  })

  handle(IPC_CHANNELS.BACKUP_LIST_RECOVERED_LIBRARIES, () => {
    return BackupListRecoveredLibrariesResponseSchema.parse({
      defaultRestoreBaseDir: getDefaultRestoreBaseDir(userDataDir, testModeConfig),
      libraries: listKnownRecoveredLibraries(userDataDir, testModeConfig)
    })
  })

  handle(IPC_CHANNELS.BACKUP_SAVE_RECOVERY_KEY_FILE, async (rawPayload) => {
    const req = BackupSaveRecoveryKeyFileRequestSchema.parse(rawPayload)
    const win = getMainWindow?.() ?? null
    const protectedRoots = getRecoveryKeyProtectedRoots(catalog)
    const options: Electron.SaveDialogOptions = {
      title: 'Save recovery key outside your photo and document folders',
      defaultPath: getDefaultRecoveryKeySavePath(userDataDir, protectedRoots, testModeConfig),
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
    if (testModeConfig?.enabled) {
      testModeConfig.assertPathAllowed(selection.filePath, 'recovery key file')
    }
    if (!isRecoveryKeySaveLocationSafe(selection.filePath, protectedRoots)) {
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
    if (testModeConfig?.enabled) {
      testModeConfig.assertPathAllowed(canonicalPath, 'show item in folder')
    }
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
    if (testModeConfig?.enabled) {
      testModeConfig.assertPathAllowed(canonicalProfilePath, 'recovered library profile')
    }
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
      const testFlags = testModeConfig?.enabled
        ? ['--test-mode', `--test-root=${testModeConfig.rootDir}`]
        : []
      const launchArgs = app.isPackaged
        ? [...testFlags, `--user-data-dir=${canonicalProfilePath}`]
        : [app.getAppPath(), ...testFlags, `--user-data-dir=${canonicalProfilePath}`]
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

  handle(IPC_CHANNELS.BACKUP_GDRIVE_GET_STATUS, () => {
    if (!activeDriveService) {
      return BackupGoogleDriveAuthStatusSchema.parse({
        status: 'disconnected',
        accountEmail: null,
        accountDisplayName: null,
        lastError: null,
        isConfigured: false,
        isFeatureEnabled: false,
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
        lastError: null,
        isConfigured: false,
        isFeatureEnabled: false,
        isSimulated: false,
        realDriveBlockedReason: testModeConfig?.enabled
          ? 'Real Google Drive accounts are disabled in TEST MODE.'
          : null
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

  handle(IPC_CHANNELS.BACKUP_GDRIVE_PREPARE_DEFAULT_DESTINATION, async () => {
    assertGoogleDriveAllowed()
    if (!activeDriveService) {
      throw new Error('Google Drive sign-in is not available in this session.')
    }
    if (!backupCoordinator) {
      throw new Error('BackupCoordinator is not initialized')
    }
    const existing = backupCoordinator
      .listDestinations({ enabledOnly: true })
      .find((d) => d.kind === 'google_drive' && Boolean(d.targetPath))
    if (existing && existing.targetPath) {
      const check = await activeDriveService.verifyFolderWritable(existing.targetPath)
      return BackupGoogleDrivePrepareDefaultDestinationResponseSchema.parse({
        destination: existing,
        folderName: check.name || existing.name,
        reusedExisting: true,
        writeCheckPassed: true
      })
    }
    const { folder, reusedExisting } =
      await activeDriveService.findOrCreateDefaultBackupFolder('Personal Vault Backup')
    await activeDriveService.verifyFolderWritable(folder.id)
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
    if (testModeConfig?.enabled && !createGoogleDriveTransport) {
      if (!activeSimDrive || !isSimulatedGoogleDriveFolderId(req.folderId)) {
        return BackupGoogleDriveVerifyDestinationAccessResponseSchema.parse({
          accessible: false,
          folderName: null,
          reasonCode: 'access_denied',
          message:
            'Real Google Drive folders are blocked in TEST MODE. Use Simulated Google Drive instead.'
        })
      }
    }
    if (!activeDriveService || activeDriveService.getStatus().status !== 'connected') {
      return BackupGoogleDriveVerifyDestinationAccessResponseSchema.parse({
        accessible: false,
        folderName: null,
        reasonCode: 'not_connected',
        message: 'Google Drive is not connected yet.'
      })
    }
    try {
      const check = await activeDriveService.verifyFolderWritable(req.folderId)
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

  handle(IPC_CHANNELS.BACKUP_GDRIVE_SIMULATE_EXPIRY, () => {
    if (!testModeConfig?.enabled || !activeSimDrive) {
      throw new Error('Simulating Google Drive sign-in expiry is only available in TEST MODE.')
    }
    activeSimDrive.simulateTokenExpiry()
    return BackupGoogleDriveAuthStatusSchema.parse(activeSimDrive.getStatus())
  })

  handle(IPC_CHANNELS.BACKUP_RECOVER_CATALOG_FROM_VAULT, async (rawPayload) => {
    const req = BackupRecoverCatalogRequestSchema.parse(rawPayload)
    if (testModeConfig?.enabled) {
      testModeConfig.assertPathAllowed(req.sourceVaultDir, 'vault recovery source')
      testModeConfig.assertPathAllowed(req.targetProfileDir, 'catalog recovery target profile')
    }
    return await backupOperationsCoordinator.runCatalogRecovery({
      targetProfileDir: req.targetProfileDir,
      execute: async ({ recoveryJobId, signal }) => {
        try {
          const result = await recoverCatalogFromVaultManifests({
            sourceVaultDir: req.sourceVaultDir,
            targetProfileDir: req.targetProfileDir,
            activeUserDataDir: userDataDir,
            activeSourceRoots: catalog && !catalog.isClosed() ? catalog.getAllSourceRoots() : [],
            activeVaultPaths: getAllRegisteredVaultRoots(catalog),
            recoveryJobId,
            signal,
            onProgress: (p: CatalogRecoveryProgress) => {
              emitCatalogRecoveryProgress(p)
            }
          })
          return BackupRecoverCatalogResponseSchema.parse(result)
        } catch (err) {
          const isCancelled =
            signal.aborted ||
            (err instanceof Error &&
              'code' in err &&
              (err as { code?: unknown }).code === 'recovery_cancelled')
          emitCatalogRecoveryProgress({
            phase: isCancelled ? 'cancelled' : 'failed',
            statusText: isCancelled
              ? 'Recovery cancelled. Your vault and existing library haven’t been changed.'
              : 'We couldn’t finish recovering your library catalog.',
            completedCount: 0,
            totalCount: null
          })
          throw err
        }
      }
    })
  })

  handle(IPC_CHANNELS.BACKUP_CANCEL_CATALOG_RECOVERY, async (rawPayload) => {
    const req = rawPayload === undefined ? {} : BackupCancelOperationRequestSchema.parse(rawPayload)
    const result = await backupOperationsCoordinator.cancelCatalogRecovery(req.id)
    return BackupCancelOperationResponseSchema.parse(result)
  })

  handle(IPC_CHANNELS.BACKUP_TEST_RECOVERY_POINT, async (rawPayload) => {
    const req = BackupSelfTestRequestSchema.parse(rawPayload)
    if (!userDataDir) {
      throw new Error('App profile directory is not available for running a backup test.')
    }
    const expectedRepositoryId = resolveExpectedRepositoryId(req, backupCoordinator)
    const activeSourceRoots = catalog && !catalog.isClosed() ? catalog.getAllSourceRoots() : []
    const activeVaultRoots = getAllRegisteredVaultRoots(catalog)
    return await backupOperationsCoordinator.runSelfTest({
      snapshotId: req.snapshotId,
      execute: async ({ runId, signal }) => {
        const onAbort = (): void => {
          effectiveSelfTestCoordinator.cancelSelfTest(runId)
        }
        signal.addEventListener('abort', onAbort, { once: true })
        try {
          if (req.destinationKind === 'google_drive') {
            if (!req.driveFolderId) {
              throw new Error(
                'driveFolderId is required when testing a Google Drive recovery point'
              )
            }
            const transport = resolveDriveTransport(req.driveFolderId)
            const result = await effectiveSelfTestCoordinator.runSelfTest({
              runId,
              userDataDir,
              snapshotId: req.snapshotId,
              transport,
              expectedRepositoryId,
              activeSourceRoots,
              activeVaultRoots,
              recoverySecret: req.recoverySecret
            })
            return BackupSelfTestResultSchema.parse(result)
          }
          if (!req.backupRepoDir) {
            throw new Error('backupRepoDir is required for local recovery point self-test')
          }
          if (testModeConfig?.enabled) {
            testModeConfig.assertPathAllowed(req.backupRepoDir, 'backup repository')
          }
          const result = await effectiveSelfTestCoordinator.runSelfTest({
            runId,
            userDataDir,
            snapshotId: req.snapshotId,
            backupRepoDir: req.backupRepoDir,
            expectedRepositoryId,
            activeSourceRoots,
            activeVaultRoots,
            recoverySecret: req.recoverySecret
          })
          return BackupSelfTestResultSchema.parse(result)
        } finally {
          signal.removeEventListener('abort', onAbort)
        }
      }
    })
  })

  handle(IPC_CHANNELS.BACKUP_CANCEL_SELF_TEST, async (rawPayload) => {
    const req = rawPayload === undefined ? {} : BackupCancelSelfTestRequestSchema.parse(rawPayload)
    const coordRes = await backupOperationsCoordinator.cancelSelfTest(req.runId)
    if (coordRes.cancelled) {
      return BackupCancelSelfTestResponseSchema.parse({
        cancelled: true,
        runId: coordRes.runId ?? req.runId ?? null,
        message: coordRes.message
      })
    }
    const res = effectiveSelfTestCoordinator.cancelSelfTest(req.runId)
    return BackupCancelSelfTestResponseSchema.parse(res)
  })

  handle(IPC_CHANNELS.BACKUP_SELF_TEST_PROGRESS_EVENT, (): never => {
    throw new Error('Event-only channel cannot be invoked')
  })

  if (getMainWindow) {
    effectiveSelfTestCoordinator.onProgress((event) => {
      const win = getMainWindow()
      if (win && !win.isDestroyed()) {
        const parsed = BackupSelfTestProgressEventSchema.safeParse(event)
        if (parsed.success) {
          win.webContents.send(IPC_CHANNELS.BACKUP_SELF_TEST_PROGRESS_EVENT, parsed.data)
        }
      }
    })
  }

  handle(IPC_CHANNELS.BACKUP_PROGRESS_EVENT, (): never => {
    throw new Error('Event-only channel cannot be invoked')
  })

  handle(IPC_CHANNELS.BACKUP_VERIFY_PROGRESS_EVENT, (): never => {
    throw new Error('Event-only channel cannot be invoked')
  })

  handle(IPC_CHANNELS.BACKUP_RESTORE_PROGRESS_EVENT, (): never => {
    throw new Error('Event-only channel cannot be invoked')
  })

  handle(IPC_CHANNELS.BACKUP_CATALOG_RECOVERY_PROGRESS_EVENT, (): never => {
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
