import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { lstat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { app, dialog, ipcMain, shell, type BrowserWindow } from 'electron'
import sharp from 'sharp'

// Disable libvips' process-global C++ operation cache on the main thread so concurrent
// worker threads using sharp/libvips-cpp cannot race on shared cached operations.
sharp.cache(false)
sharp.concurrency(1)
import { IPC_CHANNELS } from '../../shared/contracts/channels'
import {
  AppInfoSchema,
  DismissJobRequestSchema,
  DismissJobResponseSchema,
  GetActiveJobResponseSchema,
  GetLatestJobResponseSchema,
  JobActionResponseSchema,
  JobIdRequestSchema,
  NavigationTabSchema,
  OnboardingSummaryResponseSchema,
  ScanJobProgressSchema,
  SelectRootsResponseSchema,
  StartScanRequestSchema,
  VaultStatusSchema,
  GetDuplicateGroupsRequestSchema,
  GetDuplicateGroupsResponseSchema,
  GetDuplicateGroupMembersRequestSchema,
  GetDuplicateGroupMembersResponseSchema,
  SetDuplicateReviewRequestSchema,
  SetDuplicateReviewResponseSchema,
  SelectVaultDirectoryResponseSchema,
  InitializeVaultRequestSchema,
  InitializeVaultResponseSchema,
  GetActiveVaultResponseSchema,
  SetActiveVaultRequestSchema,
  SetActiveVaultResponseSchema,
  GetImportCandidatesRequestSchema,
  GetImportCandidatesResponseSchema,
  StartImportRequestSchema,
  StartImportResponseSchema,
  VaultImportProgressSchema,
  GetActiveImportJobResponseSchema,
  GetLatestImportJobResponseSchema,
  VaultImportActionResponseSchema,
  PauseImportRequestSchema,
  ResumeImportRequestSchema,
  CancelImportRequestSchema,
  validatePayload,
  type AppInfo,
  type DismissJobResponse,
  type GetActiveJobResponse,
  type GetLatestJobResponse,
  type JobActionResponse,
  type SelectRootsResponse,
  type VaultStatus,
  type GetDuplicateGroupsResponse,
  type GetDuplicateGroupMembersResponse,
  type SetDuplicateReviewResponse,
  type SelectVaultDirectoryResponse,
  type InitializeVaultResponse,
  type GetActiveVaultResponse,
  type SetActiveVaultResponse,
  type GetImportCandidatesResponse,
  type StartImportResponse,
  type GetActiveImportJobResponse,
  type GetLatestImportJobResponse,
  type VaultImportActionResponse,
  GetPhotosPageRequestSchema,
  GetPhotosPageResponseSchema,
  GetThumbnailRequestSchema,
  ThumbnailResultSchema,
  GetOriginalPhotoRequestSchema,
  OriginalPhotoResultSchema,
  PrepareVideoPlaybackRequestSchema,
  VideoPlaybackResultSchema,
  RevokeVideoTokenRequestSchema,
  OpenInDefaultPlayerRequestSchema,
  OpenInDefaultPlayerResponseSchema,
  CancelThumbnailRequestSchema,
  CancelThumbnailResponseSchema,
  PhotosDiagnosticsResponseSchema,
  ThumbnailPrepProgressSchema,
  type GetPhotosPageResponse,
  type ThumbnailResult,
  type OriginalPhotoResult,
  type VideoPlaybackResult,
  type OpenInDefaultPlayerResponse,
  type CancelThumbnailResponse,
  type PhotosDiagnosticsResponse,
  type ThumbnailPrepProgress,
  SetPhotoAnnotationRequestSchema,
  SetPhotoAnnotationResponseSchema,
  GetPhotoAnnotationRequestSchema,
  GetPhotoAnnotationResponseSchema,
  SetPhotoFavoriteRequestSchema,
  SetPhotoFavoriteResponseSchema,
  CreateCollectionRequestSchema,
  CreateCollectionResponseSchema,
  RenameCollectionRequestSchema,
  RenameCollectionResponseSchema,
  DeleteCollectionRequestSchema,
  DeleteCollectionResponseSchema,
  ListCollectionsRequestSchema,
  ListCollectionsResponseSchema,
  AddCollectionMemberRequestSchema,
  AddCollectionMemberResponseSchema,
  RemoveCollectionMemberRequestSchema,
  RemoveCollectionMemberResponseSchema,
  GetPhotoMembershipsRequestSchema,
  GetPhotoMembershipsResponseSchema,
  ReconcileJournalResponseSchema,
  type SetPhotoAnnotationResponse,
  type GetPhotoAnnotationResponse,
  type SetPhotoFavoriteResponse,
  type CreateCollectionResponse,
  type RenameCollectionResponse,
  type DeleteCollectionResponse,
  type ListCollectionsResponse,
  type AddCollectionMemberResponse,
  type RemoveCollectionMemberResponse,
  type GetPhotoMembershipsResponse,
  type ReconcileJournalResponse,
  SimilarityGetPairsRequestSchema,
  SimilarityGetPairsResponseSchema,
  SimilaritySetDecisionRequestSchema,
  SimilaritySetDecisionResponseSchema,
  type SimilarityAnalysisProgress,
  type SimilarityGetPairsResponse,
  type SimilaritySetDecisionResponse,
  type SimilarityReconcileResponse,
  SemanticModelStatusResponseSchema,
  SemanticIndexProgressResponseSchema,
  SemanticIndexJobItemsRequestSchema,
  SemanticIndexJobItemsResponseSchema,
  type SemanticModelStatusResponse,
  type SemanticIndexProgressResponse,
  type SemanticIndexJobItemsResponse,
  SemanticSearchRequestSchema,
  SemanticSearchResponseSchema,
  SemanticSearchCancelRequestSchema,
  SemanticSearchCancelResponseSchema,
  PickQueryPhotoResponseSchema,
  SearchByPhotoRequestSchema,
  SearchByPhotoResponseSchema,
  type PickQueryPhotoResponse,
  type SearchByPhotoResponse,
  type SemanticSearchResponse,
  type SemanticSearchCancelResponse,
  UnifiedSearchPhotosRequestSchema,
  UnifiedSearchPhotosResponseSchema,
  UnifiedSearchDocumentsRequestSchema,
  UnifiedSearchDocumentsResponseSchema,
  UnifiedSearchCancelRequestSchema,
  UnifiedSearchCancelResponseSchema,
  type UnifiedSearchPhotosResponse,
  type UnifiedSearchDocumentsResponse,
  type UnifiedSearchCancelResponse,
  PhotoMetadataProgressResponseSchema,
  StartPhotoMetadataExtractionRequestSchema,
  GetPhotoMetadataDetailRequestSchema,
  GetPhotoMetadataDetailResponseSchema,
  GetPhotoMetadataFacetsRequestSchema,
  GetPhotoMetadataFacetsResponseSchema,
  GetPhotoMetadataAttentionItemsRequestSchema,
  GetPhotoMetadataAttentionItemsResponseSchema,
  MetadataAwarePhotoSearchRequestSchema,
  MetadataAwarePhotoSearchResponseSchema,
  SavedEventsListResponseSchema,
  UpsertSavedEventRequestSchema,
  SavedEventSchema,
  DeleteSavedRecordRequestSchema,
  SavedPlacesListResponseSchema,
  UpsertSavedPlaceRequestSchema,
  SavedPlaceSchema,
  SetPhotoUserPlaceRequestSchema,
  ClearPhotoUserPlaceRequestSchema,
  PhotoUserPlaceSchema,
  CameraLabelsListResponseSchema,
  UpsertCameraLabelRequestSchema,
  CameraLabelSchema,
  ListSourcesResponseSchema,
  RemoveSourceRequestSchema,
  RemoveSourceResponseSchema,
  TestModeSampleFolderResponseSchema,
  TestModePreviewImportResponseSchema,
  TestModeCopyImportRequestSchema,
  TestModeCopyImportResponseSchema,
  TestModeOpenSourcesResponseSchema,
  type PhotoMetadataProgressResponse,
  type ListSourcesResponse,
  type RemoveSourceResponse,
  type TestModeSampleFolderResponse,
  type TestModePreviewImportResponse,
  type TestModeCopyImportResponse,
  type TestModeOpenSourcesResponse,
  type GetPhotoMetadataDetailResponse,
  type GetPhotoMetadataFacetsResponse,
  type GetPhotoMetadataAttentionItemsResponse,
  type MetadataAwarePhotoSearchResponse,
  type SavedEventsListResponse,
  type SavedEvent,
  type SavedPlacesListResponse,
  type SavedPlace,
  type PhotoUserPlace,
  type CameraLabelsListResponse,
  type CameraLabel
} from '../../shared/validation/ipc-schemas'
import type { CatalogDatabase } from '../services/catalog'
import type { ScanJobCoordinator } from '../services/jobs'
import {
  initializeVault,
  loadVaultIdentity,
  validateVaultSeparation,
  type VaultImportCoordinator
} from '../services/vault'
import type { ThumbnailCoordinator, ThumbnailPrepCoordinator } from '../services/thumbnails'
import type { SimilarityCoordinator } from '../services/similarity'
import type {
  SemanticModelManager,
  SemanticIndexCoordinator,
  SemanticSearchCoordinator
} from '../services/semantic'
import { METADATA_PARSER_RECIPE_VERSION, type PhotoMetadataCoordinator } from '../services/metadata'
import type { DocumentExtractionCoordinator } from '../services/documents'
import type { DocumentClassificationCoordinator } from '../services/documents/classification/coordinator'
import type { DocumentGalleryPreviewCoordinator } from '../services/documents/gallery-preview-coordinator'
import type { DocumentOcrCoordinator, OcrModelManager } from '../services/documents/ocr'
import type {
  DocSemanticModelManager,
  DocumentSearchCoordinator,
  DocumentSemanticCoordinator
} from '../services/documents/semantic'
import { UnifiedSearchCoordinator } from '../services/unified-search'
import { PhotoSearchCoordinator } from '../services/search'
import type { ExportCoordinator } from '../services/export/coordinator'
import type { BackupCoordinator } from '../services/backup/coordinator'
import type { AutoBackupScheduler } from '../services/backup/auto-backup-scheduler'
import type { BackupOperationsCoordinator } from '../services/backup/operations-coordinator'
import type { BackupSelfTestCoordinator } from '../services/backup/self-test-coordinator'
import type { VideoPlaybackCoordinator } from '../services/video'
import type { GoogleDriveAuthService } from '../services/backup/google-drive-auth'
import type { SimulatedGoogleDriveService } from '../services/backup/simulated-google-drive'
import type { UpdateCoordinator } from '../services/updater'
import { resolveReadableFileLocation } from '../services/backup/recovered-file-resolver'
import type { IpcSenderEvent, SenderValidator } from './sender'
import { registerDocumentIpcHandlers } from './document-handlers'
import { registerExportIpcHandlers } from './export-handlers'
import { registerBackupIpcHandlers } from './backup-handlers'
import { getGlobalMainStallTracker } from '../services/observability/main-stall-tracker'
import { registerUpdateIpcHandlers } from './update-handlers'
import {
  registerPeopleIpcHandlers,
  type PeopleModelManagerLike,
  type PeopleRecognitionCoordinatorLike
} from './people-handlers'
import { registerHomeIpcHandlers } from './home-handlers'
import { HomeService } from '../services/home/home-service'
import type { PortraitCropService } from '../services/people/portrait-cache'
import type { AppWorkerBudget } from '../services/worker-budget'
import type { OnnxMediaWorkerClient } from '../services/onnx/media-inference-client'
import {
  globalBackupWorkerLimiter,
  globalFfmpegLimiter,
  globalSnapshotQueryLimiter
} from '../services/subprocess-budget'
import type { TestModeConfig } from '../test-mode'
import { validateSourceRootNotAppInternal } from '../services/discovery/app-exclusions'
import {
  copyExternalTestFolder,
  getTestModeSampleFolderInfo,
  previewExternalTestFolder,
  resolveTestModeSampleFolderPath
} from '../services/test-mode-import'

export interface IpcHandlerOptions {
  readonly validateSender: SenderValidator
  readonly catalog?: CatalogDatabase
  readonly portraitCropService?: PortraitCropService
  readonly peopleModelManager?: PeopleModelManagerLike
  readonly peopleRecognitionCoordinator?: PeopleRecognitionCoordinatorLike
  readonly selectPeopleModelFolder?: () => Promise<string | null>
  readonly coordinator?: ScanJobCoordinator
  readonly vaultCoordinator?: VaultImportCoordinator
  readonly thumbnailCoordinator?: ThumbnailCoordinator
  readonly thumbnailPrepCoordinator?: ThumbnailPrepCoordinator
  readonly similarityCoordinator?: SimilarityCoordinator
  readonly semanticModelManager?: SemanticModelManager
  readonly semanticIndexCoordinator?: SemanticIndexCoordinator
  readonly semanticSearchCoordinator?: SemanticSearchCoordinator
  readonly photoMetadataCoordinator?: PhotoMetadataCoordinator
  readonly documentExtractionCoordinator?: DocumentExtractionCoordinator
  readonly ocrModelManager?: OcrModelManager
  readonly documentOcrCoordinator?: DocumentOcrCoordinator
  readonly docSemanticModelManager?: DocSemanticModelManager
  readonly docSemanticCoordinator?: DocumentSemanticCoordinator
  readonly docSearchCoordinator?: DocumentSearchCoordinator
  readonly unifiedSearchCoordinator?: UnifiedSearchCoordinator
  readonly photoSearchCoordinator?: PhotoSearchCoordinator
  readonly documentClassificationCoordinator?: DocumentClassificationCoordinator
  readonly documentGalleryPreviewCoordinator?: DocumentGalleryPreviewCoordinator
  readonly exportCoordinator?: ExportCoordinator
  readonly backupCoordinator?: BackupCoordinator
  readonly autoBackupScheduler?: AutoBackupScheduler
  readonly backupOperationsCoordinator?: BackupOperationsCoordinator
  readonly backupSelfTestCoordinator?: BackupSelfTestCoordinator
  readonly videoPlaybackCoordinator?: VideoPlaybackCoordinator
  readonly appWorkerBudget?: AppWorkerBudget
  readonly onnxMediaWorkerClient?: OnnxMediaWorkerClient
  readonly googleDriveAuth?: GoogleDriveAuthService
  readonly simulatedGoogleDrive?: SimulatedGoogleDriveService
  readonly updateCoordinator?: UpdateCoordinator
  readonly userDataDir?: string
  readonly testModeConfig?: TestModeConfig
  readonly getMainWindow?: () => BrowserWindow | null
  readonly selectDocSemanticModelDirectory?: () => Promise<string | null>
  readonly selectDirectories?: () => Promise<{ cancelled: boolean; filePaths: string[] }>
  readonly selectVaultDirectory?: () => Promise<{ cancelled: boolean; filePaths: string[] }>
  readonly selectDirectory?: () => Promise<string | null>
  readonly selectOcrModelDirectory?: () => Promise<string | null>
  readonly selectExportDestinationDirectory?: () => Promise<{
    canceled: boolean
    directoryPath: string | null
  }>
  readonly selectBackupDirectory?: (title?: string) => Promise<{
    canceled: boolean
    directoryPath: string | null
  }>
}

export function registerIpcHandlers({
  validateSender,
  catalog,
  portraitCropService,
  peopleModelManager,
  peopleRecognitionCoordinator,
  selectPeopleModelFolder,
  coordinator,
  vaultCoordinator,
  thumbnailCoordinator,
  thumbnailPrepCoordinator,
  similarityCoordinator,
  semanticModelManager,
  semanticIndexCoordinator,
  semanticSearchCoordinator,
  photoMetadataCoordinator,
  documentExtractionCoordinator,
  ocrModelManager,
  documentOcrCoordinator,
  docSemanticModelManager,
  docSemanticCoordinator,
  docSearchCoordinator,
  unifiedSearchCoordinator,
  photoSearchCoordinator,
  documentClassificationCoordinator,
  documentGalleryPreviewCoordinator,
  exportCoordinator,
  backupCoordinator,
  autoBackupScheduler,
  backupOperationsCoordinator,
  backupSelfTestCoordinator,
  videoPlaybackCoordinator,
  appWorkerBudget,
  onnxMediaWorkerClient,
  googleDriveAuth,
  simulatedGoogleDrive,
  updateCoordinator,
  userDataDir,
  testModeConfig,
  getMainWindow,
  selectDirectories,
  selectDocSemanticModelDirectory,
  selectVaultDirectory,
  selectDirectory,
  selectOcrModelDirectory,
  selectExportDestinationDirectory,
  selectBackupDirectory
}: IpcHandlerOptions): void {
  const resolvedUnifiedSearchCoordinator =
    unifiedSearchCoordinator ??
    new UnifiedSearchCoordinator({
      semanticSearchCoordinator: semanticSearchCoordinator ?? null,
      docSearchCoordinator: docSearchCoordinator ?? null
    })

  const resolvedPhotoSearchCoordinator =
    photoSearchCoordinator ??
    (catalog
      ? new PhotoSearchCoordinator({
          catalog,
          unifiedSearchCoordinator: resolvedUnifiedSearchCoordinator,
          semanticModelManager: semanticModelManager ?? null,
          photoMetadataCoordinator: photoMetadataCoordinator ?? null
        })
      : null)

  const queryPhotoTokens = new Map<
    string,
    { readonly filePath: string; readonly fileName: string; readonly previewDataUrl: string | null }
  >()
  const MAX_QUERY_PHOTO_TOKENS = 20

  const handle = <Args extends unknown[], Result>(
    channel: string,
    fn: (...args: Args) => Result | Promise<Result>
  ): void => {
    ipcMain.handle(channel, async (event, ...args) => {
      if (!validateSender(event as IpcSenderEvent)) {
        throw new Error(`Unauthorized IPC sender for ${channel}`)
      }
      const endTrack = getGlobalMainStallTracker().begin(`ipc:${channel}`)
      try {
        return await fn(...(args as Args))
      } finally {
        endTrack()
      }
    })
  }

  const buildExclusionContext = () => {
    const activeVaultPath =
      catalog && !catalog.isClosed() ? (catalog.getActiveVault()?.vaultPath ?? null) : null
    const backupDestinations =
      catalog && !catalog.isClosed()
        ? catalog
            .getBackupRepository()
            .listDestinations({ enabledOnly: false })
            .map((d) => d.targetPath)
            .filter((p): p is string => typeof p === 'string' && p.length > 0)
        : []
    const resolvedUserDataDir =
      userDataDir ?? (typeof app?.getPath === 'function' ? app.getPath('userData') : '')
    const resolvedAppPath = typeof app?.getAppPath === 'function' ? app.getAppPath() : ''
    return {
      userDataDir: resolvedUserDataDir,
      appPath: resolvedAppPath,
      execPath: process.execPath,
      resourcesPath: process.resourcesPath,
      testModeConfig,
      activeVaultPath,
      backupDestinations
    }
  }

  const buildTestModeForbiddenRoots = (): string[] => {
    const appDataDir = typeof app?.getPath === 'function' ? app.getPath('appData') : ''
    const roots: string[] = ['D:\\pv-stage-8d-trial']
    if (appDataDir) {
      roots.unshift(join(appDataDir, 'personal-vault'))
    }
    const homeDir = typeof app?.getPath === 'function' ? app.getPath('home') : ''
    if (homeDir) {
      for (const sub of ['OneDrive', 'Pictures', 'Documents', 'Videos', 'Desktop', 'Downloads']) {
        roots.push(join(homeDir, sub))
      }
    }
    if (typeof app?.getPath === 'function') {
      for (const name of ['pictures', 'documents', 'videos', 'desktop', 'downloads'] as const) {
        try {
          const p = app.getPath(name)
          if (p) roots.push(p)
        } catch {
          // ignore unavailable known folder
        }
      }
    }
    for (const envVar of [
      process.env.OneDrive,
      process.env.OneDriveCommercial,
      process.env.OneDriveConsumer
    ]) {
      if (envVar) roots.push(envVar)
    }
    if (process.env.LOCALAPPDATA) {
      roots.push(join(process.env.LOCALAPPDATA, 'Programs', 'Personal Vault'))
    }
    return Array.from(new Set(roots))
  }

  handle(IPC_CHANNELS.APP_GET_INFO, (): AppInfo => {
    const sampleFolderPath = testModeConfig?.enabled
      ? resolveTestModeSampleFolderPath(testModeConfig)
      : null
    const result = validatePayload(AppInfoSchema, {
      name: testModeConfig?.enabled ? testModeConfig.appName : 'Personal Vault',
      version: app.getVersion(),
      platform: process.platform,
      isPackaged: app.isPackaged,
      ...(testModeConfig?.enabled
        ? {
            testMode: {
              enabled: true,
              rootDir: testModeConfig.rootDir,
              label: testModeConfig.label,
              sampleFolderPath
            }
          }
        : {})
    })
    if (!result.success) throw new Error(`Invalid AppInfo in main process: ${result.error}`)
    return result.data
  })

  handle(IPC_CHANNELS.VAULT_GET_STATUS, (): VaultStatus => {
    const sourceCount = catalog && !catalog.isClosed() ? catalog.countSources() : 0
    const itemCount = catalog && !catalog.isClosed() ? catalog.countFileLocations() : 0
    const result = validatePayload(VaultStatusSchema, {
      sourceCount,
      itemCount,
      isReady: true
    })
    if (!result.success) throw new Error(`Invalid VaultStatus in main process: ${result.error}`)
    return result.data
  })

  handle(IPC_CHANNELS.LIBRARY_GET_ONBOARDING_SUMMARY, () => {
    let photos = 0
    let videos = 0
    let documents = 0
    if (catalog && !catalog.isClosed()) {
      const rows = catalog
        .getRawDb()
        .prepare(
          `SELECT f.category, f.media_kind, COUNT(*) AS cnt
           FROM file_locations f
           JOIN discovery_observations d ON d.file_location_id = f.id AND d.is_current = 1
           GROUP BY f.category, f.media_kind`
        )
        .all() as Array<{ category: string; media_kind: string; cnt: number }>
      for (const r of rows) {
        const cnt = Number(r.cnt ?? 0)
        if (r.category === 'document' || r.media_kind === 'document') documents += cnt
        else if (r.media_kind === 'video') videos += cnt
        else if (r.category === 'photo') photos += cnt
      }
    }
    const result = validatePayload(OnboardingSummaryResponseSchema, {
      photos,
      videos,
      documents
    })
    if (!result.success) {
      throw new Error(`Invalid OnboardingSummaryResponse in main process: ${result.error}`)
    }
    return result.data
  })

  handle(IPC_CHANNELS.NAVIGATE_SET_TAB, (tab: unknown): boolean => {
    return validatePayload(NavigationTabSchema, tab).success
  })

  handle(IPC_CHANNELS.SCAN_SELECT_ROOTS, async (): Promise<SelectRootsResponse> => {
    let cancelled: boolean
    let rootPaths: string[]

    if (selectDirectories) {
      const res = await selectDirectories()
      cancelled = res.cancelled
      rootPaths = res.filePaths
    } else {
      const win = getMainWindow?.() ?? null
      const dialogOpts = {
        title: 'Select Source Folders',
        properties: ['openDirectory', 'multiSelections'] as ('openDirectory' | 'multiSelections')[]
      }
      const res = win
        ? await dialog.showOpenDialog(win, dialogOpts)
        : await dialog.showOpenDialog(dialogOpts)
      cancelled = res.canceled
      rootPaths = res.filePaths
    }

    const result = validatePayload(SelectRootsResponseSchema, {
      cancelled,
      rootPaths
    })
    if (!result.success) throw new Error(`Invalid SelectRootsResponse: ${result.error}`)
    return result.data
  })

  const formatActionResponse = (payload: {
    success: boolean
    job?: unknown
    error?: string
  }): JobActionResponse => {
    const res = validatePayload(JobActionResponseSchema, payload)
    if (!res.success) {
      throw new Error(`Invalid JobActionResponse payload in main: ${res.error}`)
    }
    return res.data
  }

  handle(IPC_CHANNELS.SCAN_START_JOB, async (raw: unknown): Promise<JobActionResponse> => {
    const parsed = validatePayload(StartScanRequestSchema, raw)
    if (!parsed.success) {
      return formatActionResponse({ success: false, error: parsed.error })
    }
    if (!coordinator) {
      return formatActionResponse({ success: false, error: 'ScanJobCoordinator not available' })
    }
    if (testModeConfig?.enabled) {
      try {
        for (const root of parsed.data.roots) {
          testModeConfig.assertPathAllowed(root, 'scan source folder')
        }
      } catch (err) {
        return formatActionResponse({
          success: false,
          error: err instanceof Error ? err.message : String(err)
        })
      }
    }
    const exclusionCtx = buildExclusionContext()
    for (const root of parsed.data.roots) {
      const check = validateSourceRootNotAppInternal(root, exclusionCtx)
      if (!check.ok) {
        return formatActionResponse({ success: false, error: check.message })
      }
    }
    if (catalog && !catalog.isClosed()) {
      const activeVault = catalog.getActiveVault()
      if (activeVault) {
        try {
          validateVaultSeparation(activeVault.vaultPath, parsed.data.roots)
        } catch (err) {
          return formatActionResponse({
            success: false,
            error: err instanceof Error ? err.message : String(err)
          })
        }
      }
    }
    try {
      const job = await coordinator.startScan(parsed.data)
      return formatActionResponse({ success: true, job })
    } catch (err) {
      return formatActionResponse({
        success: false,
        error: err instanceof Error ? err.message : String(err)
      })
    }
  })

  handle(IPC_CHANNELS.SCAN_PAUSE_JOB, async (raw: unknown): Promise<JobActionResponse> => {
    const parsed = validatePayload(JobIdRequestSchema, raw)
    if (!parsed.success) {
      return formatActionResponse({ success: false, error: parsed.error })
    }
    if (!coordinator) {
      return formatActionResponse({ success: false, error: 'ScanJobCoordinator not available' })
    }
    try {
      const job = await coordinator.pauseScan(parsed.data.jobId)
      return formatActionResponse({ success: true, job })
    } catch (err) {
      return formatActionResponse({
        success: false,
        error: err instanceof Error ? err.message : String(err)
      })
    }
  })

  handle(IPC_CHANNELS.SCAN_RESUME_JOB, async (raw: unknown): Promise<JobActionResponse> => {
    const parsed = validatePayload(JobIdRequestSchema, raw)
    if (!parsed.success) {
      return formatActionResponse({ success: false, error: parsed.error })
    }
    if (!coordinator) {
      return formatActionResponse({ success: false, error: 'ScanJobCoordinator not available' })
    }
    if (catalog && !catalog.isClosed()) {
      const existingJob = catalog.getScanJob(parsed.data.jobId)
      if (existingJob) {
        if (testModeConfig?.enabled) {
          try {
            for (const root of existingJob.roots) {
              testModeConfig.assertPathAllowed(root, 'scan source folder')
            }
          } catch (err) {
            return formatActionResponse({
              success: false,
              error: err instanceof Error ? err.message : String(err)
            })
          }
        }
        const exclusionCtx = buildExclusionContext()
        for (const root of existingJob.roots) {
          const check = validateSourceRootNotAppInternal(root, exclusionCtx)
          if (!check.ok) {
            return formatActionResponse({ success: false, error: check.message })
          }
        }
      }
    }
    try {
      const job = await coordinator.resumeScan(parsed.data.jobId)
      return formatActionResponse({ success: true, job })
    } catch (err) {
      return formatActionResponse({
        success: false,
        error: err instanceof Error ? err.message : String(err)
      })
    }
  })

  handle(IPC_CHANNELS.SCAN_CANCEL_JOB, async (raw: unknown): Promise<JobActionResponse> => {
    const parsed = validatePayload(JobIdRequestSchema, raw)
    if (!parsed.success) {
      return formatActionResponse({ success: false, error: parsed.error })
    }
    if (!coordinator) {
      return formatActionResponse({ success: false, error: 'ScanJobCoordinator not available' })
    }
    try {
      const job = await coordinator.cancelScan(parsed.data.jobId)
      return formatActionResponse({ success: true, job })
    } catch (err) {
      return formatActionResponse({
        success: false,
        error: err instanceof Error ? err.message : String(err)
      })
    }
  })

  handle(IPC_CHANNELS.SCAN_GET_ACTIVE_JOB, (): GetActiveJobResponse => {
    const job = coordinator ? coordinator.getActiveJob() : null
    const res = validatePayload(GetActiveJobResponseSchema, { job })
    if (!res.success) throw new Error(res.error)
    return res.data
  })

  handle(IPC_CHANNELS.SCAN_GET_LATEST_JOB, (): GetLatestJobResponse => {
    const job = coordinator ? coordinator.getLatestJob({ unDismissedOnly: true }) : null
    const res = validatePayload(GetLatestJobResponseSchema, { job })
    if (!res.success) throw new Error(res.error)
    return res.data
  })

  handle(IPC_CHANNELS.SCAN_DISMISS_JOB, (raw: unknown): DismissJobResponse => {
    const parsed = validatePayload(DismissJobRequestSchema, raw)
    if (!parsed.success) {
      return DismissJobResponseSchema.parse({ success: false, error: parsed.error })
    }
    if (!coordinator) {
      return DismissJobResponseSchema.parse({
        success: false,
        error: 'ScanJobCoordinator not available'
      })
    }
    try {
      coordinator.dismissScanJob(parsed.data.jobId)
      return DismissJobResponseSchema.parse({ success: true })
    } catch (err) {
      return DismissJobResponseSchema.parse({
        success: false,
        error: err instanceof Error ? err.message : String(err)
      })
    }
  })

  handle(IPC_CHANNELS.DUPLICATES_GET_GROUPS, (raw: unknown): GetDuplicateGroupsResponse => {
    const parsed = validatePayload(GetDuplicateGroupsRequestSchema, raw ?? {})
    if (!parsed.success) {
      throw new Error(`Invalid getDuplicateGroups request: ${parsed.error}`)
    }
    if (!catalog || catalog.isClosed()) {
      return GetDuplicateGroupsResponseSchema.parse({
        items: [],
        totalCount: 0,
        totalLibraryCount: 0,
        unhashedFileCount: 0,
        connectedRoots: [],
        offset: parsed.data.offset ?? 0,
        limit: parsed.data.limit ?? 20,
        hasMore: false
      })
    }
    const result = catalog.getDuplicateGroups(parsed.data)
    const activeFilter = parsed.data.filter ?? 'all'
    const totalLibraryCount =
      activeFilter === 'all' ? result.totalCount : catalog.countAllDuplicateGroups()
    const catalogStats = catalog.getCatalogStats()
    const connectedRoots = catalog
      .listSources({ offset: 0, limit: 100 })
      .items.map((s) => s.rootPath)
    const formatted = {
      items: result.items.map((g) => ({
        sha256: g.sha256,
        byteSize: g.byteSize,
        fileCount: g.fileCount,
        groupSignature: g.groupSignature,
        reviewStatus: g.reviewStatus,
        preferredLocationId: g.preferredLocationId,
        hasStaleDecision: g.hasStaleDecision,
        reviewedAtMs: g.reviewedAtMs,
        previewLocations: g.locations.map((loc) => ({
          id: loc.id,
          sourceId: loc.sourceId,
          originalPath: loc.originalPath,
          normalizedPath: loc.normalizedPath,
          fileName: loc.fileName,
          extension: loc.extension,
          category: loc.category,
          byteSize: loc.byteSize,
          filesystemBirthtimeMs: loc.filesystemBirthtimeMs,
          filesystemMtimeMs: loc.filesystemMtimeMs,
          inferredCaptureTimeMs: loc.inferredCaptureTimeMs,
          firstDiscoveredAtMs: loc.firstDiscoveredAtMs,
          lastSeenAtMs: loc.lastSeenAtMs,
          activeHash: loc.activeHash,
          activeHashVerifiedAtMs: loc.activeHashVerifiedAtMs,
          discoveryObservationId: loc.discoveryObservationId
        })),
        truncatedLocations: g.truncatedLocations
      })),
      totalCount: result.totalCount,
      totalLibraryCount,
      unhashedFileCount: catalogStats.unhashedFiles,
      connectedRoots,
      offset: result.offset,
      limit: result.limit,
      hasMore: result.hasMore
    }
    const validated = validatePayload(GetDuplicateGroupsResponseSchema, formatted)
    if (!validated.success) {
      throw new Error(`Invalid outgoing GetDuplicateGroupsResponse in main: ${validated.error}`)
    }
    return validated.data
  })

  handle(IPC_CHANNELS.DUPLICATES_GET_MEMBERS, (raw: unknown): GetDuplicateGroupMembersResponse => {
    const parsed = validatePayload(GetDuplicateGroupMembersRequestSchema, raw)
    if (!parsed.success) {
      throw new Error(`Invalid getDuplicateGroupMembers request: ${parsed.error}`)
    }
    if (!catalog || catalog.isClosed()) {
      throw new Error('Catalog database is not available')
    }
    const result = catalog.getDuplicateGroupMembers(parsed.data)
    const validated = validatePayload(GetDuplicateGroupMembersResponseSchema, result)
    if (!validated.success) {
      throw new Error(
        `Invalid outgoing GetDuplicateGroupMembersResponse in main: ${validated.error}`
      )
    }
    return validated.data
  })

  handle(IPC_CHANNELS.DUPLICATES_SET_REVIEW, (raw: unknown): SetDuplicateReviewResponse => {
    const parsed = validatePayload(SetDuplicateReviewRequestSchema, raw)
    if (!parsed.success) {
      throw new Error(`Invalid setDuplicateReview request: ${parsed.error}`)
    }
    if (!catalog || catalog.isClosed()) {
      throw new Error('Catalog database is not available')
    }
    const result = catalog.setDuplicateReview(parsed.data)
    const validated = validatePayload(SetDuplicateReviewResponseSchema, result)
    if (!validated.success) {
      throw new Error(`Invalid outgoing SetDuplicateReviewResponse in main: ${validated.error}`)
    }
    return validated.data
  })

  handle(IPC_CHANNELS.SCAN_PROGRESS_EVENT, (): never => {
    throw new Error('Event-only channel cannot be invoked')
  })

  // ==========================================
  // Stage 4: Vault & Verified Import Handlers
  // ==========================================

  handle(IPC_CHANNELS.VAULT_SELECT_DIRECTORY, async (): Promise<SelectVaultDirectoryResponse> => {
    const dialogFn =
      selectVaultDirectory ||
      (async () => {
        const win = getMainWindow ? getMainWindow() : null
        return win
          ? dialog.showOpenDialog(win, {
              title: 'Select Vault Storage Directory',
              properties: ['openDirectory', 'createDirectory']
            })
          : dialog.showOpenDialog({
              title: 'Select Vault Storage Directory',
              properties: ['openDirectory', 'createDirectory']
            })
      })

    const dialogResult = await dialogFn()
    const cancelled =
      'canceled' in dialogResult
        ? (dialogResult as { canceled: boolean }).canceled
        : (dialogResult as { cancelled: boolean }).cancelled
    const filePaths = dialogResult.filePaths
    const selectedDirectory = !cancelled && filePaths.length > 0 ? filePaths[0] : null
    const validated = validatePayload(SelectVaultDirectoryResponseSchema, { selectedDirectory })
    if (!validated.success) {
      throw new Error(`Invalid outgoing SelectVaultDirectoryResponse in main: ${validated.error}`)
    }
    return validated.data
  })

  handle(IPC_CHANNELS.VAULT_INITIALIZE, (raw: unknown): InitializeVaultResponse => {
    if (updateCoordinator?.isInstallPending()) {
      throw new Error('Cannot initialize vault while an application update is installing')
    }
    const parsed = validatePayload(InitializeVaultRequestSchema, raw)
    if (!parsed.success) {
      throw new Error(`Invalid initializeVault request: ${parsed.error}`)
    }
    if (testModeConfig?.enabled) {
      testModeConfig.assertPathAllowed(parsed.data.vaultPath, 'vault folder')
    }
    if (catalog && !catalog.isClosed()) {
      const sourceRoots = catalog.getAllSourceRoots()
      const backupTargets = catalog
        .getBackupRepository()
        .listDestinations({ enabledOnly: false })
        .filter((d) => (d.kind === 'local_fs' || d.kind === 'drive_for_desktop') && d.targetPath)
        .map((d) => d.targetPath!)
      validateVaultSeparation(parsed.data.vaultPath, sourceRoots, backupTargets)
    }
    const identity = initializeVault(parsed.data)
    if (catalog && !catalog.isClosed()) {
      catalog.registerVault({
        vaultId: identity.vaultId,
        vaultPath: parsed.data.vaultPath,
        name: identity.vaultName,
        createdAtMs: identity.createdAtMs
      })
    }
    const validated = validatePayload(InitializeVaultResponseSchema, { vault: identity })
    if (!validated.success) {
      throw new Error(`Invalid outgoing InitializeVaultResponse in main: ${validated.error}`)
    }
    return validated.data
  })

  handle(IPC_CHANNELS.VAULT_GET_ACTIVE, (): GetActiveVaultResponse => {
    if (!catalog || catalog.isClosed()) {
      return { vault: null }
    }
    const active = catalog.getActiveVault()
    const validated = validatePayload(GetActiveVaultResponseSchema, {
      vault: active
        ? {
            vaultId: active.vaultId,
            vaultPath: active.vaultPath,
            name: active.name,
            createdAtMs: active.createdAtMs
          }
        : null
    })
    if (!validated.success) {
      throw new Error(`Invalid outgoing GetActiveVaultResponse in main: ${validated.error}`)
    }
    return validated.data
  })

  handle(IPC_CHANNELS.VAULT_SET_ACTIVE, (raw: unknown): SetActiveVaultResponse => {
    const parsed = validatePayload(SetActiveVaultRequestSchema, raw)
    if (!parsed.success) {
      throw new Error(`Invalid setActiveVault request: ${parsed.error}`)
    }
    if (!catalog || catalog.isClosed()) {
      throw new Error('Catalog database is not available')
    }
    if (testModeConfig?.enabled) {
      testModeConfig.assertPathAllowed(parsed.data.vaultPath, 'vault folder')
    }
    if (updateCoordinator?.isInstallPending()) {
      throw new Error('Wait for the application update to finish before changing the active vault.')
    }
    if (vaultCoordinator?.hasActiveJob()) {
      throw new Error(
        'Wait for the current vault import to finish or cancel it before changing the active vault.'
      )
    }
    const sourceRoots = catalog.getAllSourceRoots()
    const backupTargets = catalog
      .getBackupRepository()
      .listDestinations({ enabledOnly: false })
      .filter((d) => (d.kind === 'local_fs' || d.kind === 'drive_for_desktop') && d.targetPath)
      .map((d) => d.targetPath!)
    validateVaultSeparation(parsed.data.vaultPath, sourceRoots, backupTargets)
    loadVaultIdentity(parsed.data.vaultPath)
    const record = catalog.setActiveVault(parsed.data.vaultPath)
    const validated = validatePayload(SetActiveVaultResponseSchema, {
      vault: {
        vaultId: record.vaultId,
        vaultPath: record.vaultPath,
        name: record.name,
        createdAtMs: record.createdAtMs
      }
    })
    if (!validated.success) {
      throw new Error(`Invalid outgoing SetActiveVaultResponse in main: ${validated.error}`)
    }
    return validated.data
  })

  handle(IPC_CHANNELS.VAULT_GET_IMPORT_CANDIDATES, (raw: unknown): GetImportCandidatesResponse => {
    const parsed = validatePayload(GetImportCandidatesRequestSchema, raw)
    if (!parsed.success) {
      throw new Error(`Invalid getImportCandidates request: ${parsed.error}`)
    }
    if (!catalog || catalog.isClosed()) {
      throw new Error('Catalog database is not available')
    }
    const result = catalog.getImportCandidates(parsed.data)
    const validated = validatePayload(GetImportCandidatesResponseSchema, result)
    if (!validated.success) {
      throw new Error(`Invalid outgoing GetImportCandidatesResponse in main: ${validated.error}`)
    }
    return validated.data
  })

  handle(IPC_CHANNELS.VAULT_START_IMPORT, async (raw: unknown): Promise<StartImportResponse> => {
    const parsed = validatePayload(StartImportRequestSchema, raw)
    if (!parsed.success) {
      throw new Error(`Invalid startImport request: ${parsed.error}`)
    }
    if (!vaultCoordinator) {
      throw new Error('Vault import coordinator is not available')
    }
    const job = await vaultCoordinator.startImport(parsed.data)
    const validated = validatePayload(StartImportResponseSchema, { job })
    if (!validated.success) {
      throw new Error(`Invalid outgoing StartImportResponse in main: ${validated.error}`)
    }
    return validated.data
  })

  handle(
    IPC_CHANNELS.VAULT_PAUSE_IMPORT,
    async (raw: unknown): Promise<VaultImportActionResponse> => {
      const parsed = validatePayload(PauseImportRequestSchema, raw ?? {})
      if (!parsed.success) {
        throw new Error(`Invalid pauseImport request: ${parsed.error}`)
      }
      if (!vaultCoordinator) {
        throw new Error('Vault import coordinator is not available')
      }
      const job = await vaultCoordinator.pauseImport()
      const validated = validatePayload(VaultImportActionResponseSchema, { success: true, job })
      if (!validated.success) {
        throw new Error(`Invalid outgoing VaultImportActionResponse in main: ${validated.error}`)
      }
      return validated.data
    }
  )

  handle(
    IPC_CHANNELS.VAULT_RESUME_IMPORT,
    async (raw: unknown): Promise<VaultImportActionResponse> => {
      const parsed = validatePayload(ResumeImportRequestSchema, raw ?? {})
      if (!parsed.success) {
        throw new Error(`Invalid resumeImport request: ${parsed.error}`)
      }
      if (!vaultCoordinator) {
        throw new Error('Vault import coordinator is not available')
      }
      const job = await vaultCoordinator.resumeImport(parsed.data.jobId)
      const validated = validatePayload(VaultImportActionResponseSchema, { success: true, job })
      if (!validated.success) {
        throw new Error(`Invalid outgoing VaultImportActionResponse in main: ${validated.error}`)
      }
      return validated.data
    }
  )

  handle(
    IPC_CHANNELS.VAULT_CANCEL_IMPORT,
    async (raw: unknown): Promise<VaultImportActionResponse> => {
      const parsed = validatePayload(CancelImportRequestSchema, raw ?? {})
      if (!parsed.success) {
        throw new Error(`Invalid cancelImport request: ${parsed.error}`)
      }
      if (!vaultCoordinator) {
        throw new Error('Vault import coordinator is not available')
      }
      const job = await vaultCoordinator.cancelImport(parsed.data.jobId)
      const validated = validatePayload(VaultImportActionResponseSchema, { success: true, job })
      if (!validated.success) {
        throw new Error(`Invalid outgoing VaultImportActionResponse in main: ${validated.error}`)
      }
      return validated.data
    }
  )

  handle(IPC_CHANNELS.VAULT_GET_ACTIVE_IMPORT, (): GetActiveImportJobResponse => {
    if (!vaultCoordinator) {
      return { job: null }
    }
    const job = vaultCoordinator.getActiveImportJob()
    const validated = validatePayload(GetActiveImportJobResponseSchema, { job })
    if (!validated.success) {
      throw new Error(`Invalid outgoing GetActiveImportJobResponse in main: ${validated.error}`)
    }
    return validated.data
  })

  handle(IPC_CHANNELS.VAULT_GET_LATEST_IMPORT, (): GetLatestImportJobResponse => {
    if (!vaultCoordinator) {
      return { job: null }
    }
    const job = vaultCoordinator.getLatestImportJob()
    const validated = validatePayload(GetLatestImportJobResponseSchema, { job })
    if (!validated.success) {
      throw new Error(`Invalid outgoing GetLatestImportJobResponse in main: ${validated.error}`)
    }
    return validated.data
  })

  handle(IPC_CHANNELS.VAULT_PROGRESS_EVENT, (): never => {
    throw new Error('Event-only channel cannot be invoked')
  })

  handle(IPC_CHANNELS.PHOTOS_GET_PAGE, (raw: unknown): GetPhotosPageResponse => {
    const parsed = validatePayload(GetPhotosPageRequestSchema, raw)
    if (!parsed.success) {
      throw new Error(`Invalid incoming GetPhotosPageRequest in main: ${parsed.error}`)
    }
    if (!catalog) {
      return {
        items: [],
        totalCount: 0,
        offset: parsed.data.offset,
        limit: parsed.data.limit,
        hasMore: false
      }
    }
    const activeRecipe =
      photoMetadataCoordinator?.getParserRecipeVersion() ?? METADATA_PARSER_RECIPE_VERSION
    const subject =
      parsed.data.matchNamedSubjects && parsed.data.filenameQuery
        ? catalog.getPeopleRepository().resolveSubjectSearch(parsed.data.filenameQuery)
        : null
    const filterArgs = {
      category: 'photo' as const,
      ratingFilter: parsed.data.ratingFilter,
      flagFilter: parsed.data.flagFilter,
      onlyFavorites: parsed.data.onlyFavorites,
      collectionId: parsed.data.collectionId,
      orderBy: parsed.data.orderBy,
      parserRecipeVersion: activeRecipe,
      captureDateFrom: parsed.data.captureDateFrom,
      captureDateTo: parsed.data.captureDateTo,
      captureMonth: parsed.data.captureMonth,
      captureDay: parsed.data.captureDay,
      includeUnknownCaptureDate: parsed.data.includeUnknownCaptureDate,
      gpsBounds: parsed.data.gpsBounds,
      userPlaceId: parsed.data.userPlaceId,
      userPlaceLabel: parsed.data.userPlaceLabel,
      cameraNormalized: parsed.data.cameraNormalized,
      onlyUnknownCamera: parsed.data.onlyUnknownCamera,
      lensNormalized: parsed.data.lensNormalized,
      onlyUnknownLens: parsed.data.onlyUnknownLens,
      minWidthPx: parsed.data.minWidthPx,
      minHeightPx: parsed.data.minHeightPx,
      includeUnknownDimensions: parsed.data.includeUnknownDimensions,
      fileTypeBasis: parsed.data.fileTypeBasis,
      fileTypeValue: parsed.data.fileTypeValue,
      onlyUnknownDetectedFormat: parsed.data.onlyUnknownDetectedFormat,
      ...subject,
      filenameQuery: subject ? undefined : parsed.data.filenameQuery
    }
    const res = catalog.queryFileLocations({
      ...filterArgs,
      mediaKindFilter: parsed.data.mediaKindFilter,
      offset: parsed.data.offset,
      limit: parsed.data.limit
    })
    const subjectsByPhoto = catalog
      .getPeopleRepository()
      .getRecognizedSubjectsForPhotos(res.items.map((item) => item.id))
    const itemsWithSubjects = res.items.map((item) => {
      const subjects = subjectsByPhoto.get(item.id)
      return subjects && subjects.length > 0 ? { ...item, recognizedSubjects: subjects } : item
    })
    const mediaCounts = catalog.getVisualLibraryMediaCounts(filterArgs)
    const validated = validatePayload(GetPhotosPageResponseSchema, {
      ...res,
      ...(subject ? { matchedSubjects: true, subjectNotice: subject.subjectNotice } : {}),
      items: itemsWithSubjects,
      photoCount: mediaCounts.photoCount,
      videoCount: mediaCounts.videoCount
    })
    if (!validated.success) {
      throw new Error(`Invalid outgoing GetPhotosPageResponse in main: ${validated.error}`)
    }
    return validated.data
  })

  handle(IPC_CHANNELS.PHOTOS_GET_THUMBNAIL, async (raw: unknown): Promise<ThumbnailResult> => {
    const parsed = validatePayload(GetThumbnailRequestSchema, raw)
    if (!parsed.success) {
      throw new Error(`Invalid incoming GetThumbnailRequest in main: ${parsed.error}`)
    }
    const { locationId, expectedByteSize, expectedMtimeMs, priority } = parsed.data
    if (!thumbnailCoordinator || !catalog) {
      return {
        status: 'missing',
        locationId,
        reason: 'Thumbnail coordinator or catalog unavailable'
      }
    }

    const fileRecord = catalog.getFileLocationById(locationId)
    if (!fileRecord || fileRecord.category !== 'photo') {
      return {
        status: 'missing',
        locationId,
        reason: `Photograph location ID ${locationId} not found in catalog`
      }
    }

    if (fileRecord.mediaKind === 'video') {
      return {
        status: 'unsupported',
        locationId,
        reason: 'Video items display a video tile instead of a photo thumbnail.'
      }
    }

    const resolved = resolveReadableFileLocation(catalog, locationId, {
      verifyPayloadHash: false,
      preferVaultCopy: true
    })
    if (!resolved.ok) {
      const failureResult =
        resolved.errorCode === 'VAULT_COPY_MISSING' && resolved.hasRecordedVaultCopy
          ? {
              status: 'error' as const,
              locationId,
              code: 'VAULT_COPY_MISSING',
              message:
                'The recorded vault copy is missing from the active vault. Your original file path and metadata are preserved.'
            }
          : resolved.errorCode === 'VAULT_COPY_CORRUPT'
            ? {
                status: 'error' as const,
                locationId,
                code: 'VAULT_COPY_CORRUPT',
                message:
                  'The recorded vault copy is corrupt and failed verification. Your original file path and metadata are preserved.'
              }
            : resolved.errorCode === 'VAULT_CONTAINMENT_ERROR'
              ? {
                  status: 'error' as const,
                  locationId,
                  code: 'VAULT_CONTAINMENT_ERROR',
                  message:
                    'The recorded vault copy failed vault safety verification. Your original file path and metadata are preserved.'
                }
              : {
                  status: 'missing' as const,
                  locationId,
                  reason: resolved.errorMessage
                }
      const validatedErr = validatePayload(ThumbnailResultSchema, failureResult)
      if (!validatedErr.success) {
        throw new Error(`Invalid outgoing ThumbnailResult in main: ${validatedErr.error}`)
      }
      return validatedErr.data
    }

    const res = await thumbnailCoordinator.requestThumbnail({
      locationId,
      sourcePath: resolved.filePath,
      expectedByteSize:
        resolved.mode === 'vault_copy'
          ? resolved.expectedByteSize
          : (expectedByteSize ?? resolved.expectedByteSize),
      expectedMtimeMs:
        resolved.mode === 'vault_copy'
          ? resolved.expectedMtimeMs
          : expectedMtimeMs !== undefined
            ? expectedMtimeMs
            : resolved.expectedMtimeMs,
      expectedSha256: resolved.expectedSha256,
      priority,
      consumerType: 'ui',
      approvedRootsOverride: resolved.mode === 'vault_copy' ? resolved.approvedRoots : undefined,
      verifySourceBeforeCacheHit: resolved.mode === 'vault_copy'
    })

    let finalRes: ThumbnailResult = res
    if (
      resolved.mode === 'vault_copy' &&
      res.status === 'error' &&
      res.code === 'SOURCE_MODIFIED'
    ) {
      finalRes = {
        status: 'error',
        locationId,
        code: 'VAULT_COPY_CORRUPT',
        message:
          'The recorded vault copy failed integrity verification (SHA-256 mismatch) and appears corrupt. Your original file path and metadata are preserved.'
      }
    } else if (res.status === 'ready') {
      finalRes = {
        ...res,
        sourceKind:
          resolved.mode === 'vault_copy'
            ? 'vault_copy'
            : res.originalUnavailable
              ? 'cached_preview'
              : 'original'
      }
    }

    const validated = validatePayload(ThumbnailResultSchema, finalRes)
    if (!validated.success) {
      throw new Error(`Invalid outgoing ThumbnailResult in main: ${validated.error}`)
    }
    return validated.data
  })

  const validateOriginalPhotoResult = (result: OriginalPhotoResult): OriginalPhotoResult => {
    const validated = validatePayload(OriginalPhotoResultSchema, result)
    if (!validated.success) {
      throw new Error(`Invalid outgoing OriginalPhotoResult in main: ${validated.error}`)
    }
    return validated.data
  }

  handle(IPC_CHANNELS.PHOTOS_GET_ORIGINAL, async (raw: unknown): Promise<OriginalPhotoResult> => {
    const parsed = validatePayload(GetOriginalPhotoRequestSchema, raw)
    if (!parsed.success) {
      throw new Error(`Invalid incoming GetOriginalPhotoRequest in main: ${parsed.error}`)
    }
    const { locationId } = parsed.data
    if (!thumbnailCoordinator || !catalog) {
      return validateOriginalPhotoResult({
        status: 'missing',
        locationId,
        reason: 'Thumbnail coordinator or catalog unavailable'
      })
    }

    const fileRecord = catalog.getFileLocationById(locationId)
    if (!fileRecord || fileRecord.category !== 'photo') {
      return validateOriginalPhotoResult({
        status: 'missing',
        locationId,
        reason: `Photograph location ID ${locationId} not found in catalog`
      })
    }

    const tryCachedPreviewFallback = async (): Promise<OriginalPhotoResult | null> => {
      const cached = await thumbnailCoordinator.getCachedPreviewForOriginal({
        locationId,
        sourcePath: fileRecord.originalPath,
        expectedByteSize: fileRecord.byteSize,
        expectedMtimeMs: fileRecord.filesystemMtimeMs,
        expectedSha256: fileRecord.activeHash
      })
      if (!cached) return null
      return {
        status: 'ready',
        locationId,
        dataUrl: cached.dataUrl,
        mimeType: cached.mimeType,
        width: cached.width,
        height: cached.height,
        sourceKind: 'cached_preview',
        notice:
          'Cached preview only (not full size). The original file is currently unavailable and no verified vault copy was found. Showing the smaller cached preview instead.'
      }
    }

    const resolved = resolveReadableFileLocation(catalog, locationId, {
      verifyPayloadHash: false,
      preferVaultCopy: true,
      allowVaultCopyFallbackForUnavailableSource: true
    })
    if (!resolved.ok) {
      const isRecordedVaultMissing =
        resolved.errorCode === 'VAULT_COPY_MISSING' && resolved.hasRecordedVaultCopy
      const isCorruptOrContained =
        resolved.errorCode === 'VAULT_COPY_CORRUPT' ||
        resolved.errorCode === 'VAULT_CONTAINMENT_ERROR'
      if (!isCorruptOrContained && !isRecordedVaultMissing) {
        const cachedFallback = await tryCachedPreviewFallback()
        if (cachedFallback) {
          return validateOriginalPhotoResult(cachedFallback)
        }
      }
      if (isCorruptOrContained) {
        return validateOriginalPhotoResult({
          status: resolved.errorCode === 'VAULT_COPY_CORRUPT' ? 'corrupt' : 'error',
          locationId,
          reason:
            resolved.errorCode === 'VAULT_COPY_CORRUPT'
              ? 'The recorded vault copy is corrupt and failed verification. Your original file path and metadata are still preserved in the catalog.'
              : 'The recorded vault copy failed vault safety verification. Your original file path and metadata are still preserved in the catalog.'
        })
      }
      return validateOriginalPhotoResult({
        status: 'missing',
        locationId,
        reason: isRecordedVaultMissing
          ? 'The recorded vault copy is missing from the active vault. Your original file path and metadata are still preserved in the catalog.'
          : 'The original file is currently unavailable and no verified vault copy or cached preview was found.'
      })
    }

    const res = await thumbnailCoordinator.getOriginalPhoto({
      locationId,
      sourcePath: resolved.filePath,
      expectedByteSize: resolved.expectedByteSize,
      expectedMtimeMs: resolved.expectedMtimeMs,
      expectedSha256: resolved.expectedSha256 ?? undefined,
      approvedRootsOverride: resolved.mode === 'vault_copy' ? resolved.approvedRoots : undefined
    })

    if (res.status === 'missing') {
      if (resolved.mode === 'vault_copy') {
        return validateOriginalPhotoResult({
          status: 'missing',
          locationId,
          reason:
            'The recorded vault copy is missing from the active vault. Your original file path and metadata are still preserved in the catalog.'
        })
      }
      const cachedFallback = await tryCachedPreviewFallback()
      if (cachedFallback) {
        return validateOriginalPhotoResult(cachedFallback)
      }
    }

    if (
      resolved.mode === 'vault_copy' &&
      res.status === 'error' &&
      /Source content hash mismatch|Source size mismatch|Source modification time changed|modified during read/i.test(
        res.reason
      )
    ) {
      return validateOriginalPhotoResult({
        status: 'corrupt',
        locationId,
        reason:
          'The recorded vault copy failed integrity verification (SHA-256 mismatch) and appears corrupt. Your original file path and metadata are still preserved in the catalog.'
      })
    }

    if (res.status === 'ready') {
      const sourceKind = resolved.mode === 'vault_copy' ? 'vault_copy' : 'original'
      const originalAvailable = sourceKind === 'vault_copy' && existsSync(resolved.originalPath)
      return validateOriginalPhotoResult({
        ...res,
        sourceKind,
        ...(sourceKind === 'vault_copy'
          ? {
              notice: originalAvailable
                ? 'Showing your verified vault copy.'
                : 'Showing your verified vault copy (original source file is currently unavailable).'
            }
          : {})
      })
    }

    return validateOriginalPhotoResult(res)
  })

  handle(IPC_CHANNELS.MEDIA_PREPARE_VIDEO, async (raw: unknown): Promise<VideoPlaybackResult> => {
    const parsed = validatePayload(PrepareVideoPlaybackRequestSchema, raw)
    if (!parsed.success) {
      throw new Error(`Invalid incoming PrepareVideoPlaybackRequest in main: ${parsed.error}`)
    }
    const { locationId } = parsed.data
    if (testModeConfig?.enabled && catalog && !catalog.isClosed()) {
      const resolved =
        typeof catalog.getLocationReadResolutionContext === 'function'
          ? resolveReadableFileLocation(catalog, locationId, {
              verifyPayloadHash: false,
              preferVaultCopy: true,
              allowVaultCopyFallbackForUnavailableSource: true
            })
          : null
      if (resolved?.ok) {
        testModeConfig.assertPathAllowed(resolved.filePath, 'video playback')
      } else {
        const rec = catalog.getFileLocationById(locationId)
        if (rec) {
          testModeConfig.assertPathAllowed(rec.originalPath, 'video playback')
        }
      }
    }
    const validateVideoResult = (res: VideoPlaybackResult): VideoPlaybackResult => {
      const validated = validatePayload(VideoPlaybackResultSchema, res)
      if (!validated.success) {
        throw new Error(`Invalid outgoing VideoPlaybackResult in main: ${validated.error}`)
      }
      return validated.data
    }
    if (!videoPlaybackCoordinator) {
      return validateVideoResult({
        status: 'error',
        locationId,
        reason: 'Video playback service is unavailable',
        canOpenInDefaultPlayer: false
      })
    }
    const res = await videoPlaybackCoordinator.preparePlayback(locationId)
    return validateVideoResult(res)
  })

  handle(IPC_CHANNELS.MEDIA_REVOKE_VIDEO_TOKEN, (raw: unknown): boolean => {
    const parsed = validatePayload(RevokeVideoTokenRequestSchema, raw)
    if (!parsed.success) {
      throw new Error(`Invalid incoming RevokeVideoTokenRequest in main: ${parsed.error}`)
    }
    return videoPlaybackCoordinator
      ? videoPlaybackCoordinator.revokeToken(parsed.data.token)
      : false
  })

  handle(
    IPC_CHANNELS.MEDIA_OPEN_IN_DEFAULT_PLAYER,
    async (raw: unknown): Promise<OpenInDefaultPlayerResponse> => {
      const parsed = validatePayload(OpenInDefaultPlayerRequestSchema, raw)
      if (!parsed.success) {
        throw new Error(`Invalid incoming OpenInDefaultPlayerRequest in main: ${parsed.error}`)
      }
      if (testModeConfig?.enabled && catalog && !catalog.isClosed()) {
        const resolved =
          typeof catalog.getLocationReadResolutionContext === 'function'
            ? resolveReadableFileLocation(catalog, parsed.data.locationId, {
                verifyPayloadHash: false,
                preferVaultCopy: true,
                allowVaultCopyFallbackForUnavailableSource: true
              })
            : null
        if (resolved?.ok) {
          testModeConfig.assertPathAllowed(resolved.filePath, 'video playback')
        } else {
          const rec = catalog.getFileLocationById(parsed.data.locationId)
          if (rec) {
            testModeConfig.assertPathAllowed(rec.originalPath, 'video playback')
          }
        }
      }
      const res: OpenInDefaultPlayerResponse = videoPlaybackCoordinator
        ? await videoPlaybackCoordinator.openInDefaultPlayer(parsed.data.locationId)
        : {
            ok: false,
            usedTemporaryCopy: false,
            launchedFileName: null,
            error: 'Video playback service is unavailable'
          }
      const validated = validatePayload(OpenInDefaultPlayerResponseSchema, res)
      if (!validated.success) {
        throw new Error(`Invalid outgoing OpenInDefaultPlayerResponse in main: ${validated.error}`)
      }
      return validated.data
    }
  )

  handle(IPC_CHANNELS.PHOTOS_CANCEL_THUMBNAIL, (raw: unknown): CancelThumbnailResponse => {
    const parsed = validatePayload(CancelThumbnailRequestSchema, raw)
    if (!parsed.success) {
      throw new Error(`Invalid cancelThumbnail request: ${parsed.error}`)
    }
    if (!thumbnailCoordinator) {
      return { success: false, locationId: parsed.data.locationId }
    }
    const success = thumbnailCoordinator.cancelRequest(parsed.data.locationId, {
      queuedOnly: parsed.data.queuedOnly,
      consumerType: 'ui'
    })
    const validated = validatePayload(CancelThumbnailResponseSchema, {
      success,
      locationId: parsed.data.locationId
    })
    if (!validated.success) {
      throw new Error(`Invalid outgoing CancelThumbnailResponse: ${validated.error}`)
    }
    return validated.data
  })

  let peakAppLiveWorkersObserved = 0
  handle(IPC_CHANNELS.PHOTOS_GET_DIAGNOSTICS, (): PhotosDiagnosticsResponse => {
    if (!thumbnailCoordinator) {
      return { activeWorkers: 0, queuedJobs: 0, totalDecodes: 0, cacheHits: 0, cacheMisses: 0 }
    }
    const diag = thumbnailCoordinator.getDiagnostics()
    const searchDiag = semanticSearchCoordinator?.getDiagnostics()
    const docDiag = documentExtractionCoordinator?.getDiagnostics()
    const ocrDiag = documentOcrCoordinator?.getDiagnostics()
    const docSemDiag = docSemanticCoordinator?.getDiagnostics?.()
    const docSearchDiag = docSearchCoordinator?.getDiagnostics?.()
    const docClassifyDiag = documentClassificationCoordinator?.getDiagnostics?.()
    const galleryDiag = documentGalleryPreviewCoordinator?.getDiagnostics?.()
    const peopleDiag = peopleRecognitionCoordinator?.getDiagnostics?.()
    const onnxDiag = onnxMediaWorkerClient?.getDiagnostics?.()
    const budgetMetrics = appWorkerBudget?.getMetrics()
    const backupMetrics = globalBackupWorkerLimiter.getMetrics()
    const snapshotMetrics = globalSnapshotQueryLimiter.getMetrics()
    const subprocessMetrics = globalFfmpegLimiter.getSubprocessMetrics()

    const trackedCoordSum =
      (diag.liveWorkers ?? diag.activeWorkers) +
      (searchDiag?.liveWorkers ?? 0) +
      (docDiag?.liveWorkers ?? 0) +
      (ocrDiag?.liveWorkers ?? 0) +
      (docSemDiag?.liveWorkers ?? 0) +
      (docSearchDiag?.liveWorkers ?? 0) +
      (docClassifyDiag?.liveWorkers ?? 0) +
      (galleryDiag?.liveWorkers ?? 0) +
      (peopleDiag?.liveWorkers ?? 0) +
      (onnxDiag?.liveWorkers ?? 0)
    const budgetLive = budgetMetrics ? budgetMetrics.liveWorkers : trackedCoordSum
    const totalAppLiveWorkers =
      Math.max(budgetLive, trackedCoordSum) + backupMetrics.active + snapshotMetrics.active
    peakAppLiveWorkersObserved = Math.max(
      peakAppLiveWorkersObserved,
      totalAppLiveWorkers,
      budgetMetrics?.peakLiveWorkers ?? 0,
      backupMetrics.peak,
      snapshotMetrics.peak
    )

    const combinedDiag = {
      ...diag,
      ...(searchDiag
        ? {
            searchActiveWorkers: searchDiag.activeWorkers,
            searchTerminatingWorkers: searchDiag.terminatingWorkers,
            searchLiveWorkers: searchDiag.liveWorkers,
            searchPendingRequests: searchDiag.pendingRequests,
            searchActiveCalls: searchDiag.activeSearchCalls,
            searchMaxPendingRequests: searchDiag.maxPendingRequests
          }
        : {}),
      ...(docDiag
        ? {
            documentActiveWorkers: docDiag.activeWorkers,
            documentTerminatingWorkers: docDiag.terminatingWorkers,
            documentLiveWorkers: docDiag.liveWorkers
          }
        : {}),
      ...(ocrDiag
        ? {
            ocrActiveWorkers: ocrDiag.activeWorkers,
            ocrTerminatingWorkers: ocrDiag.terminatingWorkers,
            ocrLiveWorkers: ocrDiag.liveWorkers
          }
        : {}),
      totalAppLiveWorkers,
      peakAppLiveWorkers: peakAppLiveWorkersObserved,
      workerBreakdown: {
        budgetLive: budgetMetrics?.liveWorkers ?? trackedCoordSum,
        budgetReserved: budgetMetrics?.reserved ?? 0,
        budgetPeak: budgetMetrics?.peakLiveWorkers ?? trackedCoordSum,
        budgetMaxLive: appWorkerBudget?.getMaxLiveWorkers() ?? 3,
        budgetWaitingInteractive: budgetMetrics?.waitingInteractive ?? 0,
        budgetWaitingBackground: budgetMetrics?.waitingBackground ?? 0,
        thumbnailLive: diag.liveWorkers ?? diag.activeWorkers,
        semanticSearchLive: searchDiag?.liveWorkers ?? 0,
        docExtractionLive: docDiag?.liveWorkers ?? 0,
        docOcrLive: ocrDiag?.liveWorkers ?? 0,
        docSemanticLive: docSemDiag?.liveWorkers ?? 0,
        docSearchLive: docSearchDiag?.liveWorkers ?? 0,
        docClassifyLive: docClassifyDiag?.liveWorkers ?? 0,
        galleryPreviewLive: galleryDiag?.liveWorkers ?? 0,
        peopleRecognitionLive: peopleDiag?.liveWorkers ?? 0,
        onnxMediaLive: onnxDiag?.liveWorkers ?? 0,
        backupWorkersLive: backupMetrics.active,
        backupWorkersPeak: backupMetrics.peak,
        snapshotWorkersLive: snapshotMetrics.active,
        snapshotWorkersPeak: snapshotMetrics.peak
      },
      subprocessMetrics: {
        activeFfmpeg: subprocessMetrics.activeFfmpeg,
        liveFfmpegChildren: subprocessMetrics.liveFfmpegChildren,
        peakFfmpeg: subprocessMetrics.peakFfmpeg,
        totalFfmpegSpawns: subprocessMetrics.totalFfmpegSpawns,
        waitingFfmpeg: subprocessMetrics.waitingFfmpeg,
        maxConcurrentFfmpeg: subprocessMetrics.maxConcurrentFfmpeg
      }
    }
    const validated = validatePayload(PhotosDiagnosticsResponseSchema, combinedDiag)
    if (!validated.success) {
      throw new Error(`Invalid outgoing PhotosDiagnosticsResponse: ${validated.error}`)
    }
    return validated.data
  })

  handle(IPC_CHANNELS.THUMBNAILS_PREP_GET_PROGRESS, (): ThumbnailPrepProgress => {
    const progress: ThumbnailPrepProgress = thumbnailPrepCoordinator
      ? thumbnailPrepCoordinator.getProgress()
      : {
          status: 'idle',
          totalPhotos: 0,
          preparedPhotos: 0,
          unsupportedPhotos: 0,
          unavailablePhotos: 0,
          failedPhotos: 0,
          pendingPhotos: 0
        }
    const validated = validatePayload(ThumbnailPrepProgressSchema, progress)
    if (!validated.success) {
      throw new Error(`Invalid outgoing ThumbnailPrepProgress: ${validated.error}`)
    }
    return validated.data
  })

  handle(IPC_CHANNELS.THUMBNAILS_PREP_PROGRESS_EVENT, (): never => {
    throw new Error('thumbnails:prep-progress-event is an event-only channel')
  })

  handle(IPC_CHANNELS.MEDIA_LIBRARY_UPDATED_EVENT, (): never => {
    throw new Error('media:library-updated-event is an event-only channel')
  })

  // --- Stage 5B: Photo Review & Collections Handlers ---

  handle(IPC_CHANNELS.PHOTOS_SET_ANNOTATION, (raw: unknown): SetPhotoAnnotationResponse => {
    const parsed = validatePayload(SetPhotoAnnotationRequestSchema, raw)
    if (!parsed.success) {
      throw new Error(`Invalid incoming SetPhotoAnnotationRequest in main: ${parsed.error}`)
    }
    if (!catalog) {
      throw new Error('Catalog unavailable')
    }
    const ann = catalog.setPhotoAnnotation({
      fileLocationId: parsed.data.fileLocationId,
      expectedRevision: parsed.data.expectedRevision,
      expectedVersion: parsed.data.expectedVersion,
      rating: parsed.data.rating,
      flag: parsed.data.flag
    })
    const res: SetPhotoAnnotationResponse = {
      success: true,
      annotation: ann,
      persistencePending: ann.persistencePending,
      persistenceError: ann.persistenceError
    }
    const validated = validatePayload(SetPhotoAnnotationResponseSchema, res)
    if (!validated.success) {
      throw new Error(`Invalid outgoing SetPhotoAnnotationResponse in main: ${validated.error}`)
    }
    return validated.data
  })

  handle(IPC_CHANNELS.PHOTOS_GET_ANNOTATION, (raw: unknown): GetPhotoAnnotationResponse => {
    const parsed = validatePayload(GetPhotoAnnotationRequestSchema, raw)
    if (!parsed.success) {
      throw new Error(`Invalid incoming GetPhotoAnnotationRequest in main: ${parsed.error}`)
    }
    if (!catalog) {
      return { annotation: null }
    }
    const ann = catalog.getPhotoAnnotation(parsed.data.fileLocationId)
    const res: GetPhotoAnnotationResponse = {
      annotation: ann
    }
    const validated = validatePayload(GetPhotoAnnotationResponseSchema, res)
    if (!validated.success) {
      throw new Error(`Invalid outgoing GetPhotoAnnotationResponse in main: ${validated.error}`)
    }
    return validated.data
  })

  handle(IPC_CHANNELS.COLLECTIONS_LIST, (raw: unknown): ListCollectionsResponse => {
    const parsed = validatePayload(ListCollectionsRequestSchema, raw)
    if (!parsed.success) {
      throw new Error(`Invalid incoming ListCollectionsRequest in main: ${parsed.error}`)
    }
    if (!catalog) {
      return {
        items: [],
        totalCount: 0,
        offset: parsed.data.offset ?? 0,
        limit: parsed.data.limit ?? 50,
        hasMore: false
      }
    }
    const res = catalog.listCollections({
      offset: parsed.data.offset,
      limit: parsed.data.limit
    })
    const validated = validatePayload(ListCollectionsResponseSchema, res)
    if (!validated.success) {
      throw new Error(`Invalid outgoing ListCollectionsResponse in main: ${validated.error}`)
    }
    return validated.data
  })

  handle(IPC_CHANNELS.COLLECTIONS_CREATE, (raw: unknown): CreateCollectionResponse => {
    const parsed = validatePayload(CreateCollectionRequestSchema, raw)
    if (!parsed.success) {
      throw new Error(`Invalid incoming CreateCollectionRequest in main: ${parsed.error}`)
    }
    if (!catalog) {
      throw new Error('Catalog unavailable')
    }
    const collection = catalog.createCollection({ name: parsed.data.name })
    const res: CreateCollectionResponse = {
      collection,
      persistencePending: collection.persistencePending,
      persistenceError: collection.persistenceError
    }
    const validated = validatePayload(CreateCollectionResponseSchema, res)
    if (!validated.success) {
      throw new Error(`Invalid outgoing CreateCollectionResponse in main: ${validated.error}`)
    }
    return validated.data
  })

  handle(IPC_CHANNELS.COLLECTIONS_RENAME, (raw: unknown): RenameCollectionResponse => {
    const parsed = validatePayload(RenameCollectionRequestSchema, raw)
    if (!parsed.success) {
      throw new Error(`Invalid incoming RenameCollectionRequest in main: ${parsed.error}`)
    }
    if (!catalog) {
      throw new Error('Catalog unavailable')
    }
    const collection = catalog.renameCollection({
      collectionId: parsed.data.collectionId,
      name: parsed.data.name
    })
    const res: RenameCollectionResponse = {
      collection,
      persistencePending: collection.persistencePending,
      persistenceError: collection.persistenceError
    }
    const validated = validatePayload(RenameCollectionResponseSchema, res)
    if (!validated.success) {
      throw new Error(`Invalid outgoing RenameCollectionResponse in main: ${validated.error}`)
    }
    return validated.data
  })

  handle(IPC_CHANNELS.PHOTOS_SET_FAVORITE, (raw: unknown): SetPhotoFavoriteResponse => {
    const parsed = validatePayload(SetPhotoFavoriteRequestSchema, raw)
    if (!parsed.success) {
      throw new Error(`Invalid incoming SetPhotoFavoriteRequest in main: ${parsed.error}`)
    }
    if (!catalog) {
      throw new Error('Catalog unavailable')
    }
    const fav = catalog.setPhotoFavorite({
      fileLocationId: parsed.data.fileLocationId,
      isFavorite: parsed.data.isFavorite
    })
    const validated = validatePayload(SetPhotoFavoriteResponseSchema, fav)
    if (!validated.success) {
      throw new Error(`Invalid outgoing SetPhotoFavoriteResponse in main: ${validated.error}`)
    }
    return validated.data
  })

  handle(IPC_CHANNELS.COLLECTIONS_DELETE, (raw: unknown): DeleteCollectionResponse => {
    const parsed = validatePayload(DeleteCollectionRequestSchema, raw)
    if (!parsed.success) {
      throw new Error(`Invalid incoming DeleteCollectionRequest in main: ${parsed.error}`)
    }
    if (!catalog) {
      throw new Error('Catalog unavailable')
    }
    const delRes = catalog.deleteCollection({
      collectionId: parsed.data.collectionId
    })
    const validated = validatePayload(DeleteCollectionResponseSchema, delRes)
    if (!validated.success) {
      throw new Error(`Invalid outgoing DeleteCollectionResponse in main: ${validated.error}`)
    }
    return validated.data
  })

  handle(IPC_CHANNELS.PHOTOS_RECONCILE_JOURNAL, (): ReconcileJournalResponse => {
    if (!catalog) {
      throw new Error('Catalog unavailable')
    }
    const result = catalog.reconcileJournalWithDatabase()
    const res: ReconcileJournalResponse = {
      success: true,
      reconciledCount: result.reconciledCount
    }
    const validated = validatePayload(ReconcileJournalResponseSchema, res)
    if (!validated.success) {
      throw new Error(`Invalid outgoing ReconcileJournalResponse in main: ${validated.error}`)
    }
    return validated.data
  })

  handle(IPC_CHANNELS.COLLECTIONS_ADD_MEMBER, (raw: unknown): AddCollectionMemberResponse => {
    const parsed = validatePayload(AddCollectionMemberRequestSchema, raw)
    if (!parsed.success) {
      throw new Error(`Invalid incoming AddCollectionMemberRequest in main: ${parsed.error}`)
    }
    if (!catalog) {
      throw new Error('Catalog unavailable')
    }
    const result = catalog.addCollectionMember({
      collectionId: parsed.data.collectionId,
      fileLocationId: parsed.data.fileLocationId,
      expectedRevision: parsed.data.expectedRevision
    })
    const validated = validatePayload(AddCollectionMemberResponseSchema, result)
    if (!validated.success) {
      throw new Error(`Invalid outgoing AddCollectionMemberResponse in main: ${validated.error}`)
    }
    return validated.data
  })

  handle(IPC_CHANNELS.COLLECTIONS_REMOVE_MEMBER, (raw: unknown): RemoveCollectionMemberResponse => {
    const parsed = validatePayload(RemoveCollectionMemberRequestSchema, raw)
    if (!parsed.success) {
      throw new Error(`Invalid incoming RemoveCollectionMemberRequest in main: ${parsed.error}`)
    }
    if (!catalog) {
      throw new Error('Catalog unavailable')
    }
    const result = catalog.removeCollectionMember({
      collectionId: parsed.data.collectionId,
      fileLocationId: parsed.data.fileLocationId,
      expectedRevision: parsed.data.expectedRevision
    })
    const validated = validatePayload(RemoveCollectionMemberResponseSchema, result)
    if (!validated.success) {
      throw new Error(`Invalid outgoing RemoveCollectionMemberResponse in main: ${validated.error}`)
    }
    return validated.data
  })

  handle(
    IPC_CHANNELS.COLLECTIONS_GET_MEMBERSHIPS_FOR_PHOTO,
    (raw: unknown): GetPhotoMembershipsResponse => {
      const parsed = validatePayload(GetPhotoMembershipsRequestSchema, raw)
      if (!parsed.success) {
        throw new Error(`Invalid incoming GetPhotoMembershipsRequest in main: ${parsed.error}`)
      }
      if (!catalog) {
        return { items: [], totalCount: 0, hasMore: false }
      }
      const res = catalog.getCollectionMembershipsForPhoto({
        fileLocationId: parsed.data.fileLocationId,
        offset: parsed.data.offset,
        limit: parsed.data.limit
      })
      const mapped = {
        items: res.items.map((i) => ({
          id: i.id,
          collectionId: i.collectionId,
          collectionName: i.collectionName ?? '',
          fileLocationId: i.fileLocationId,
          createdAtMs: i.createdAtMs
        })),
        totalCount: res.totalCount,
        hasMore: res.hasMore
      }
      const validated = validatePayload(GetPhotoMembershipsResponseSchema, mapped)
      if (!validated.success) {
        throw new Error(`Invalid outgoing GetPhotoMembershipsResponse in main: ${validated.error}`)
      }
      return validated.data
    }
  )

  handle(IPC_CHANNELS.SIMILARITY_START_ANALYSIS, async (): Promise<SimilarityAnalysisProgress> => {
    if (!similarityCoordinator) {
      throw new Error('Similarity coordinator unavailable')
    }
    await similarityCoordinator.startAnalysis()
    return similarityCoordinator.getProgress()
  })

  handle(IPC_CHANNELS.SIMILARITY_CANCEL_ANALYSIS, (): SimilarityAnalysisProgress => {
    if (!similarityCoordinator) {
      throw new Error('Similarity coordinator unavailable')
    }
    similarityCoordinator.cancelAnalysis()
    return similarityCoordinator.getProgress()
  })

  handle(IPC_CHANNELS.SIMILARITY_RESUME_ANALYSIS, async (): Promise<SimilarityAnalysisProgress> => {
    if (!similarityCoordinator) {
      throw new Error('Similarity coordinator unavailable')
    }
    await similarityCoordinator.resumeAnalysis()
    return similarityCoordinator.getProgress()
  })

  handle(IPC_CHANNELS.SIMILARITY_GET_PROGRESS, (): SimilarityAnalysisProgress => {
    if (!similarityCoordinator) {
      return {
        jobId: null,
        status: 'idle',
        algorithmVersion: 'dhash64_v1',
        totalPhotos: 0,
        processedPhotos: 0,
        errorPhotos: 0,
        unsupportedPhotos: 0,
        candidatePairsFound: 0,
        startedAtMs: null,
        updatedAtMs: null,
        completedAtMs: null
      }
    }
    return similarityCoordinator.getProgress()
  })

  handle(IPC_CHANNELS.SIMILARITY_GET_PAIRS, (raw: unknown): SimilarityGetPairsResponse => {
    const parsed = validatePayload(SimilarityGetPairsRequestSchema, raw)
    if (!parsed.success) {
      throw new Error(`Invalid incoming SimilarityGetPairsRequest: ${parsed.error}`)
    }
    if (!catalog) {
      return {
        pairs: [],
        totalCount: 0,
        page: parsed.data.page,
        pageSize: parsed.data.pageSize,
        totalPages: 0
      }
    }
    const res = catalog.getSimilarityCandidatePairs(parsed.data)
    const validated = validatePayload(SimilarityGetPairsResponseSchema, res)
    if (!validated.success) {
      throw new Error(`Invalid outgoing SimilarityGetPairsResponse: ${validated.error}`)
    }
    return validated.data
  })

  handle(IPC_CHANNELS.SIMILARITY_SET_DECISION, (raw: unknown): SimilaritySetDecisionResponse => {
    const parsed = validatePayload(SimilaritySetDecisionRequestSchema, raw)
    if (!parsed.success) {
      throw new Error(`Invalid incoming SimilaritySetDecisionRequest: ${parsed.error}`)
    }
    if (!catalog) {
      throw new Error('Catalog database unavailable')
    }
    const res = catalog.setSimilarityDecision(parsed.data)
    const responsePayload = {
      success: true,
      decision: res.decision,
      version: res.version,
      persistencePending: res.persistencePending ?? false,
      message: res.persistenceError
    }
    const validated = validatePayload(SimilaritySetDecisionResponseSchema, responsePayload)
    if (!validated.success) {
      throw new Error(`Invalid outgoing SimilaritySetDecisionResponse: ${validated.error}`)
    }
    return validated.data
  })

  handle(IPC_CHANNELS.SIMILARITY_RECONCILE, (): SimilarityReconcileResponse => {
    if (!catalog) {
      return { reconciledCount: 0, unresolvedCount: 0 }
    }
    const res = catalog.reconcileJournalWithDatabase()
    return {
      reconciledCount: res.reconciledCount,
      unresolvedCount: 0
    }
  })

  // --- Stage 6B: Semantic Model Provisioning & Resumable Semantic Index ---

  const validateModelStatusOut = (status: unknown): SemanticModelStatusResponse => {
    const validated = validatePayload(SemanticModelStatusResponseSchema, status)
    if (!validated.success) {
      throw new Error(`Invalid outgoing SemanticModelStatusResponse: ${validated.error}`)
    }
    return validated.data
  }

  const validateIndexProgressOut = (progress: unknown): SemanticIndexProgressResponse => {
    const validated = validatePayload(SemanticIndexProgressResponseSchema, progress)
    if (!validated.success) {
      throw new Error(`Invalid outgoing SemanticIndexProgressResponse: ${validated.error}`)
    }
    return validated.data
  }

  handle(IPC_CHANNELS.SEMANTIC_MODEL_GET_STATUS, (): SemanticModelStatusResponse => {
    if (!semanticModelManager) {
      throw new Error('Semantic model manager unavailable')
    }
    return validateModelStatusOut(semanticModelManager.getStatus())
  })

  handle(IPC_CHANNELS.SEMANTIC_MODEL_DOWNLOAD, async (): Promise<SemanticModelStatusResponse> => {
    if (!semanticModelManager) {
      throw new Error('Semantic model manager unavailable')
    }
    const res = await semanticModelManager.downloadModel()
    return validateModelStatusOut(res)
  })

  handle(
    IPC_CHANNELS.SEMANTIC_MODEL_IMPORT,
    async (raw?: unknown): Promise<SemanticModelStatusResponse> => {
      if (raw !== undefined) {
        throw new Error('Renderer cannot supply filesystem paths to semantic:model-import')
      }
      if (!semanticModelManager) {
        throw new Error('Semantic model manager unavailable')
      }

      let chosenDir: string | null = null
      if (selectDirectory) {
        chosenDir = await selectDirectory()
      } else if (
        (!app.isPackaged || testModeConfig?.enabled) &&
        process.env.PV_TEST_MODEL_IMPORT_DIR
      ) {
        chosenDir = process.env.PV_TEST_MODEL_IMPORT_DIR
      } else {
        const win = getMainWindow ? getMainWindow() : null
        const dialogOpts: Electron.OpenDialogOptions = {
          title: 'Select Verified CLIP Model Folder',
          properties: ['openDirectory', 'dontAddToRecent']
        }
        const dialogRes = win
          ? await dialog.showOpenDialog(win, dialogOpts)
          : await dialog.showOpenDialog(dialogOpts)
        if (!dialogRes.canceled && dialogRes.filePaths.length > 0) {
          chosenDir = dialogRes.filePaths[0] ?? null
        }
      }

      if (!chosenDir) {
        return validateModelStatusOut(semanticModelManager.getStatus())
      }

      if (testModeConfig?.enabled) {
        testModeConfig.assertPathAllowed(chosenDir, 'photo search model folder')
      }

      const res = await semanticModelManager.importFromDirectory(chosenDir)
      return validateModelStatusOut(res)
    }
  )

  handle(IPC_CHANNELS.SEMANTIC_MODEL_CANCEL, async (): Promise<SemanticModelStatusResponse> => {
    if (!semanticModelManager) {
      throw new Error('Semantic model manager unavailable')
    }
    const res = await semanticModelManager.cancelProvisioning()
    return validateModelStatusOut(res)
  })

  handle(IPC_CHANNELS.SEMANTIC_INDEX_GET_PROGRESS, (): SemanticIndexProgressResponse => {
    if (!semanticIndexCoordinator) {
      throw new Error('Semantic index coordinator unavailable')
    }
    return validateIndexProgressOut(semanticIndexCoordinator.getStatus())
  })

  handle(IPC_CHANNELS.SEMANTIC_INDEX_START, async (): Promise<SemanticIndexProgressResponse> => {
    if (!semanticIndexCoordinator) {
      throw new Error('Semantic index coordinator unavailable')
    }
    const res = await semanticIndexCoordinator.startIndexing()
    return validateIndexProgressOut(res)
  })

  handle(IPC_CHANNELS.SEMANTIC_INDEX_PAUSE, async (): Promise<SemanticIndexProgressResponse> => {
    if (!semanticIndexCoordinator) {
      throw new Error('Semantic index coordinator unavailable')
    }
    const res = await semanticIndexCoordinator.pauseIndexing()
    return validateIndexProgressOut(res)
  })

  handle(IPC_CHANNELS.SEMANTIC_INDEX_RESUME, async (): Promise<SemanticIndexProgressResponse> => {
    if (!semanticIndexCoordinator) {
      throw new Error('Semantic index coordinator unavailable')
    }
    const res = await semanticIndexCoordinator.resumeIndexing()
    return validateIndexProgressOut(res)
  })

  handle(IPC_CHANNELS.SEMANTIC_INDEX_CANCEL, async (): Promise<SemanticIndexProgressResponse> => {
    if (!semanticIndexCoordinator) {
      throw new Error('Semantic index coordinator unavailable')
    }
    const res = await semanticIndexCoordinator.cancelIndexing()
    return validateIndexProgressOut(res)
  })

  handle(
    IPC_CHANNELS.SEMANTIC_INDEX_GET_ITEMS,
    (raw: unknown = {}): SemanticIndexJobItemsResponse => {
      const parsed = validatePayload(SemanticIndexJobItemsRequestSchema, raw ?? {})
      if (!parsed.success) {
        throw new Error(`Invalid incoming SemanticIndexJobItemsRequest: ${parsed.error}`)
      }
      if (!semanticIndexCoordinator) {
        throw new Error('Semantic index coordinator unavailable')
      }
      const res = semanticIndexCoordinator.listJobItems(parsed.data)
      const validated = validatePayload(SemanticIndexJobItemsResponseSchema, res)
      if (!validated.success) {
        throw new Error(`Invalid outgoing SemanticIndexJobItemsResponse: ${validated.error}`)
      }
      return validated.data
    }
  )

  handle(IPC_CHANNELS.SEMANTIC_MODEL_STATUS_EVENT, (): never => {
    throw new Error('Event-only channel cannot be invoked')
  })

  handle(IPC_CHANNELS.SEMANTIC_INDEX_PROGRESS_EVENT, (): never => {
    throw new Error('Event-only channel cannot be invoked')
  })

  // --- Stage 6D: Natural-Language Photo Search ---

  handle(
    IPC_CHANNELS.SEMANTIC_SEARCH_PHOTOS,
    async (raw: unknown): Promise<SemanticSearchResponse> => {
      const parsed = validatePayload(SemanticSearchRequestSchema, raw)
      if (!parsed.success) {
        throw new Error(`Invalid incoming SemanticSearchRequest: ${parsed.error}`)
      }
      if (!semanticSearchCoordinator) {
        return {
          items: [],
          totalMatched: 0,
          offset: parsed.data.offset,
          limit: parsed.data.limit,
          hasMore: false,
          eligibleCount: 0,
          unindexedCount: 0,
          staleCount: 0,
          corruptCount: 0,
          modelStatus: 'unprovisioned',
          tokenCount: 0,
          truncated: false,
          queryLatencyMs: 0
        }
      }
      const result = await resolvedUnifiedSearchCoordinator.searchPhotosFromTab(parsed.data)
      const validated = validatePayload(SemanticSearchResponseSchema, result)
      if (!validated.success) {
        throw new Error(`Invalid outgoing SemanticSearchResponse: ${validated.error}`)
      }
      return validated.data
    }
  )

  handle(
    IPC_CHANNELS.SEMANTIC_SEARCH_CANCEL,
    async (raw?: unknown): Promise<SemanticSearchCancelResponse> => {
      const parsed = validatePayload(SemanticSearchCancelRequestSchema, raw ?? {})
      if (!parsed.success) {
        throw new Error(`Invalid incoming SemanticSearchCancelRequest: ${parsed.error}`)
      }
      const response: SemanticSearchCancelResponse =
        await resolvedUnifiedSearchCoordinator.cancelPhotosFromTab(parsed.data.ownerGen)
      const validated = validatePayload(SemanticSearchCancelResponseSchema, response)
      if (!validated.success) {
        throw new Error(`Invalid outgoing SemanticSearchCancelResponse: ${validated.error}`)
      }
      return validated.data
    }
  )

  handle(IPC_CHANNELS.SEMANTIC_PICK_QUERY_PHOTO, async (): Promise<PickQueryPhotoResponse> => {
    const overridePath =
      !app.isPackaged || testModeConfig?.enabled
        ? process.env.PV_TEST_QUERY_PHOTO_PATH?.trim() || null
        : null
    let selectedPath: string | null = null
    if (overridePath && existsSync(overridePath)) {
      selectedPath = overridePath
    } else {
      const win = getMainWindow ? getMainWindow() : null
      const dialogOpts: Electron.OpenDialogOptions = {
        title: 'Choose a photo to search with',
        properties: ['openFile'],
        filters: [
          {
            name: 'Photos',
            extensions: ['jpg', 'jpeg', 'png', 'webp', 'heic', 'heif', 'tiff', 'tif', 'gif', 'bmp']
          }
        ]
      }
      const res = win
        ? await dialog.showOpenDialog(win, dialogOpts)
        : await dialog.showOpenDialog(dialogOpts)
      if (!res.canceled && res.filePaths.length > 0) {
        selectedPath = res.filePaths[0] ?? null
      }
    }

    if (!selectedPath) {
      const empty = validatePayload(PickQueryPhotoResponseSchema, {
        canceled: true,
        queryToken: null,
        fileName: null,
        previewDataUrl: null
      })
      if (!empty.success) {
        throw new Error(`Invalid outgoing PickQueryPhotoResponse: ${empty.error}`)
      }
      return empty.data
    }

    if (testModeConfig?.enabled) {
      testModeConfig.assertPathAllowed(selectedPath, 'search photo')
    }

    const MAX_QUERY_PHOTO_BYTES = 50 * 1024 * 1024
    const st = await lstat(selectedPath).catch(() => null)
    if (!st || st.isSymbolicLink() || !st.isFile()) {
      throw new Error('Please choose a valid image file.')
    }
    if (st.size <= 0 || st.size > MAX_QUERY_PHOTO_BYTES) {
      throw new Error('Please choose an image file smaller than 50 MB.')
    }

    let previewDataUrl: string | null = null
    try {
      const previewBuf = await sharp(selectedPath, {
        limitInputPixels: 16_000_000,
        sequentialRead: true
      })
        .rotate()
        .resize(200, 200, { fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality: 80 })
        .toBuffer()
      const candidateUrl = `data:image/jpeg;base64,${previewBuf.toString('base64')}`
      if (candidateUrl.length <= 250_000) {
        previewDataUrl = candidateUrl
      }
    } catch {
      previewDataUrl = null
    }

    const fileName = basename(selectedPath) || 'photo'
    const queryToken = randomUUID()
    if (queryPhotoTokens.size >= MAX_QUERY_PHOTO_TOKENS) {
      const oldest = queryPhotoTokens.keys().next().value
      if (oldest !== undefined) {
        queryPhotoTokens.delete(oldest)
      }
    }
    queryPhotoTokens.set(queryToken, {
      filePath: selectedPath,
      fileName,
      previewDataUrl
    })

    const validated = validatePayload(PickQueryPhotoResponseSchema, {
      canceled: false,
      queryToken,
      fileName,
      previewDataUrl
    })
    if (!validated.success) {
      throw new Error(`Invalid outgoing PickQueryPhotoResponse: ${validated.error}`)
    }
    return validated.data
  })

  handle(
    IPC_CHANNELS.SEMANTIC_SEARCH_BY_PHOTO,
    async (raw: unknown): Promise<SearchByPhotoResponse> => {
      const parsed = validatePayload(SearchByPhotoRequestSchema, raw)
      if (!parsed.success) {
        throw new Error(`Invalid incoming SearchByPhotoRequest: ${parsed.error}`)
      }
      if (testModeConfig?.enabled) {
        if (parsed.data.source.kind === 'external') {
          const tokenEntry = queryPhotoTokens.get(parsed.data.source.queryToken)
          if (tokenEntry) {
            testModeConfig.assertPathAllowed(tokenEntry.filePath, 'search photo')
          }
        } else if (catalog && !catalog.isClosed()) {
          const loc = catalog.getFileLocationById(parsed.data.source.fileLocationId)
          if (loc) {
            testModeConfig.assertPathAllowed(loc.originalPath, 'library search photo')
          }
        }
      }
      if (!semanticSearchCoordinator) {
        const fallbackRef =
          parsed.data.source.kind === 'library'
            ? {
                kind: 'library' as const,
                fileLocationId: parsed.data.source.fileLocationId,
                fileName:
                  catalog?.getFileLocationById(parsed.data.source.fileLocationId)?.fileName ??
                  'Photo'
              }
            : {
                kind: 'external' as const,
                fileName: queryPhotoTokens.get(parsed.data.source.queryToken)?.fileName ?? 'Photo',
                previewDataUrl:
                  queryPhotoTokens.get(parsed.data.source.queryToken)?.previewDataUrl ?? null
              }
        const empty = validatePayload(SearchByPhotoResponseSchema, {
          items: [],
          totalMatched: 0,
          eligibleCount: 0,
          unindexedCount: 0,
          staleCount: 0,
          corruptCount: 0,
          offset: parsed.data.offset,
          limit: parsed.data.limit,
          hasMore: false,
          queryLatencyMs: 0,
          modelStatus: 'unprovisioned',
          reference: fallbackRef
        })
        if (!empty.success) {
          throw new Error(`Invalid outgoing SearchByPhotoResponse: ${empty.error}`)
        }
        return empty.data
      }

      const result = await semanticSearchCoordinator.searchByPhoto(
        parsed.data,
        (token) => queryPhotoTokens.get(token) ?? null
      )
      const validated = validatePayload(SearchByPhotoResponseSchema, result)
      if (!validated.success) {
        throw new Error(`Invalid outgoing SearchByPhotoResponse: ${validated.error}`)
      }
      return validated.data
    }
  )

  handle(
    IPC_CHANNELS.UNIFIED_SEARCH_PHOTOS,
    async (raw: unknown): Promise<UnifiedSearchPhotosResponse> => {
      const parsed = validatePayload(UnifiedSearchPhotosRequestSchema, raw)
      if (!parsed.success) {
        throw new Error(`Invalid incoming UnifiedSearchPhotosRequest: ${parsed.error}`)
      }
      const result = await resolvedUnifiedSearchCoordinator.searchPhotos(parsed.data)
      const validated = validatePayload(UnifiedSearchPhotosResponseSchema, result)
      if (!validated.success) {
        throw new Error(`Invalid outgoing UnifiedSearchPhotosResponse: ${validated.error}`)
      }
      return validated.data
    }
  )

  handle(
    IPC_CHANNELS.UNIFIED_SEARCH_DOCUMENTS,
    async (raw: unknown): Promise<UnifiedSearchDocumentsResponse> => {
      const parsed = validatePayload(UnifiedSearchDocumentsRequestSchema, raw)
      if (!parsed.success) {
        throw new Error(`Invalid incoming UnifiedSearchDocumentsRequest: ${parsed.error}`)
      }
      const result = await resolvedUnifiedSearchCoordinator.searchDocuments(parsed.data)
      const validated = validatePayload(UnifiedSearchDocumentsResponseSchema, result)
      if (!validated.success) {
        throw new Error(`Invalid outgoing UnifiedSearchDocumentsResponse: ${validated.error}`)
      }
      return validated.data
    }
  )

  handle(
    IPC_CHANNELS.UNIFIED_SEARCH_CANCEL,
    async (raw: unknown): Promise<UnifiedSearchCancelResponse> => {
      const parsed = validatePayload(UnifiedSearchCancelRequestSchema, raw)
      if (!parsed.success) {
        throw new Error(`Invalid incoming UnifiedSearchCancelRequest: ${parsed.error}`)
      }
      const result = await resolvedUnifiedSearchCoordinator.cancel(parsed.data)
      const validated = validatePayload(UnifiedSearchCancelResponseSchema, result)
      if (!validated.success) {
        throw new Error(`Invalid outgoing UnifiedSearchCancelResponse: ${validated.error}`)
      }
      return validated.data
    }
  )

  // --- Stage 6C: Photo Metadata Extraction, Provenance & Facet Handlers ---

  const validateMetadataProgressOut = (raw: unknown): PhotoMetadataProgressResponse => {
    const validated = validatePayload(PhotoMetadataProgressResponseSchema, raw)
    if (!validated.success) {
      throw new Error(`Invalid outgoing PhotoMetadataProgressResponse: ${validated.error}`)
    }
    return validated.data
  }

  handle(IPC_CHANNELS.METADATA_GET_PROGRESS, (): PhotoMetadataProgressResponse => {
    if (!photoMetadataCoordinator) {
      throw new Error('Photo metadata coordinator unavailable')
    }
    return validateMetadataProgressOut(photoMetadataCoordinator.getProgress())
  })

  handle(
    IPC_CHANNELS.METADATA_START_EXTRACTION,
    async (raw: unknown = {}): Promise<PhotoMetadataProgressResponse> => {
      const parsed = validatePayload(StartPhotoMetadataExtractionRequestSchema, raw ?? {})
      if (!parsed.success) {
        throw new Error(`Invalid incoming StartPhotoMetadataExtractionRequest: ${parsed.error}`)
      }
      if (!photoMetadataCoordinator) {
        throw new Error('Photo metadata coordinator unavailable')
      }
      const res = await photoMetadataCoordinator.startExtraction(parsed.data)
      return validateMetadataProgressOut(res)
    }
  )

  handle(
    IPC_CHANNELS.METADATA_PAUSE_EXTRACTION,
    async (): Promise<PhotoMetadataProgressResponse> => {
      if (!photoMetadataCoordinator) {
        throw new Error('Photo metadata coordinator unavailable')
      }
      const res = await photoMetadataCoordinator.pauseExtraction()
      return validateMetadataProgressOut(res)
    }
  )

  handle(
    IPC_CHANNELS.METADATA_RESUME_EXTRACTION,
    async (): Promise<PhotoMetadataProgressResponse> => {
      if (!photoMetadataCoordinator) {
        throw new Error('Photo metadata coordinator unavailable')
      }
      const res = await photoMetadataCoordinator.resumeExtraction()
      return validateMetadataProgressOut(res)
    }
  )

  handle(
    IPC_CHANNELS.METADATA_CANCEL_EXTRACTION,
    async (): Promise<PhotoMetadataProgressResponse> => {
      if (!photoMetadataCoordinator) {
        throw new Error('Photo metadata coordinator unavailable')
      }
      const res = await photoMetadataCoordinator.cancelExtraction()
      return validateMetadataProgressOut(res)
    }
  )

  handle(IPC_CHANNELS.METADATA_PROGRESS_EVENT, (): never => {
    throw new Error('Event-only channel cannot be invoked')
  })

  handle(IPC_CHANNELS.METADATA_GET_PHOTO_DETAIL, (raw: unknown): GetPhotoMetadataDetailResponse => {
    const parsed = validatePayload(GetPhotoMetadataDetailRequestSchema, raw)
    if (!parsed.success) {
      throw new Error(`Invalid incoming GetPhotoMetadataDetailRequest: ${parsed.error}`)
    }
    if (!catalog || catalog.isClosed()) {
      return { detail: null }
    }
    const recipe =
      photoMetadataCoordinator?.getParserRecipeVersion() ?? METADATA_PARSER_RECIPE_VERSION
    const detail = catalog.getPhotoTechnicalMetadataDetail(parsed.data.fileLocationId, recipe)
    const validated = validatePayload(GetPhotoMetadataDetailResponseSchema, { detail })
    if (!validated.success) {
      throw new Error(`Invalid outgoing GetPhotoMetadataDetailResponse: ${validated.error}`)
    }
    return validated.data
  })

  handle(IPC_CHANNELS.METADATA_GET_FACETS, (raw: unknown): GetPhotoMetadataFacetsResponse => {
    const parsed = validatePayload(GetPhotoMetadataFacetsRequestSchema, raw)
    if (!parsed.success) {
      throw new Error(`Invalid incoming GetPhotoMetadataFacetsRequest: ${parsed.error}`)
    }
    const recipe =
      photoMetadataCoordinator?.getParserRecipeVersion() ?? METADATA_PARSER_RECIPE_VERSION
    if (!catalog || catalog.isClosed()) {
      return {
        field: parsed.data.field,
        items: [],
        unknownCount: 0,
        unprocessedCount: 0,
        offset: parsed.data.offset,
        limit: parsed.data.limit,
        hasMore: false
      }
    }
    const facets = catalog.getPhotoMetadataFacets({
      field: parsed.data.field,
      parserRecipeVersion: recipe,
      search: parsed.data.search,
      limit: parsed.data.limit,
      offset: parsed.data.offset
    })
    const validated = validatePayload(GetPhotoMetadataFacetsResponseSchema, facets)
    if (!validated.success) {
      throw new Error(`Invalid outgoing GetPhotoMetadataFacetsResponse: ${validated.error}`)
    }
    return validated.data
  })

  handle(
    IPC_CHANNELS.METADATA_GET_ATTENTION_ITEMS,
    (raw: unknown = {}): GetPhotoMetadataAttentionItemsResponse => {
      const parsed = validatePayload(GetPhotoMetadataAttentionItemsRequestSchema, raw ?? {})
      if (!parsed.success) {
        throw new Error(`Invalid incoming GetPhotoMetadataAttentionItemsRequest: ${parsed.error}`)
      }
      const recipe =
        photoMetadataCoordinator?.getParserRecipeVersion() ?? METADATA_PARSER_RECIPE_VERSION
      if (!catalog || catalog.isClosed()) {
        return { items: [], totalCount: 0 }
      }
      const res = catalog.listPhotoMetadataAttentionItems({
        parserRecipeVersion: recipe,
        statuses: parsed.data.statuses,
        limit: parsed.data.limit,
        offset: parsed.data.offset
      })
      const validated = validatePayload(GetPhotoMetadataAttentionItemsResponseSchema, res)
      if (!validated.success) {
        throw new Error(
          `Invalid outgoing GetPhotoMetadataAttentionItemsResponse: ${validated.error}`
        )
      }
      return validated.data
    }
  )

  // --- Offline Metadata-Aware Photo Search & User-Assigned Metadata ---

  handle(
    IPC_CHANNELS.PHOTOS_SEARCH_METADATA_AWARE,
    async (raw: unknown): Promise<MetadataAwarePhotoSearchResponse> => {
      const parsed = validatePayload(MetadataAwarePhotoSearchRequestSchema, raw)
      if (!parsed.success) {
        throw new Error(`Invalid incoming MetadataAwarePhotoSearchRequest: ${parsed.error}`)
      }
      if (!resolvedPhotoSearchCoordinator || !catalog || catalog.isClosed()) {
        return {
          mode: 'metadata_only',
          items: [],
          totalMatched: 0,
          filteredCandidateCount: 0,
          eligibleCount: 0,
          unindexedCount: 0,
          staleCount: 0,
          corruptCount: 0,
          offset: parsed.data.offset,
          limit: parsed.data.limit,
          hasMore: false,
          queryLatencyMs: 0,
          interpretedFilters: {
            place: null,
            date: null,
            camera: null,
            visualTerms: null
          },
          clarification: null,
          visualModelRequired: false,
          modelStatus: 'unprovisioned'
        }
      }
      const res = await resolvedPhotoSearchCoordinator.search(parsed.data)
      const validated = validatePayload(MetadataAwarePhotoSearchResponseSchema, res)
      if (!validated.success) {
        throw new Error(`Invalid outgoing MetadataAwarePhotoSearchResponse: ${validated.error}`)
      }
      return validated.data
    }
  )

  handle(IPC_CHANNELS.SAVED_EVENTS_LIST, (): SavedEventsListResponse => {
    if (!catalog || catalog.isClosed()) {
      return { items: [] }
    }
    const items = catalog.listSavedEvents()
    const validated = validatePayload(SavedEventsListResponseSchema, { items })
    if (!validated.success) {
      throw new Error(`Invalid outgoing SavedEventsListResponse: ${validated.error}`)
    }
    return validated.data
  })

  handle(IPC_CHANNELS.SAVED_EVENTS_UPSERT, (raw: unknown): SavedEvent => {
    const parsed = validatePayload(UpsertSavedEventRequestSchema, raw)
    if (!parsed.success) {
      throw new Error(`Invalid incoming UpsertSavedEventRequest: ${parsed.error}`)
    }
    if (!catalog || catalog.isClosed()) {
      throw new Error('Catalog unavailable')
    }
    const record = catalog.upsertSavedEvent(parsed.data)
    const validated = validatePayload(SavedEventSchema, record)
    if (!validated.success) {
      throw new Error(`Invalid outgoing SavedEvent: ${validated.error}`)
    }
    return validated.data
  })

  handle(IPC_CHANNELS.SAVED_EVENTS_DELETE, (raw: unknown): boolean => {
    const parsed = validatePayload(DeleteSavedRecordRequestSchema, raw)
    if (!parsed.success) {
      throw new Error(`Invalid incoming DeleteSavedRecordRequest: ${parsed.error}`)
    }
    if (!catalog || catalog.isClosed()) {
      return false
    }
    return catalog.deleteSavedEvent(parsed.data.id)
  })

  handle(IPC_CHANNELS.SAVED_PLACES_LIST, (): SavedPlacesListResponse => {
    if (!catalog || catalog.isClosed()) {
      return { items: [] }
    }
    const items = catalog.listSavedPlaces()
    const validated = validatePayload(SavedPlacesListResponseSchema, { items })
    if (!validated.success) {
      throw new Error(`Invalid outgoing SavedPlacesListResponse: ${validated.error}`)
    }
    return validated.data
  })

  handle(IPC_CHANNELS.SAVED_PLACES_UPSERT, (raw: unknown): SavedPlace => {
    const parsed = validatePayload(UpsertSavedPlaceRequestSchema, raw)
    if (!parsed.success) {
      throw new Error(`Invalid incoming UpsertSavedPlaceRequest: ${parsed.error}`)
    }
    if (!catalog || catalog.isClosed()) {
      throw new Error('Catalog unavailable')
    }
    const record = catalog.upsertSavedPlace(parsed.data)
    const validated = validatePayload(SavedPlaceSchema, record)
    if (!validated.success) {
      throw new Error(`Invalid outgoing SavedPlace: ${validated.error}`)
    }
    return validated.data
  })

  handle(IPC_CHANNELS.SAVED_PLACES_DELETE, (raw: unknown): boolean => {
    const parsed = validatePayload(DeleteSavedRecordRequestSchema, raw)
    if (!parsed.success) {
      throw new Error(`Invalid incoming DeleteSavedRecordRequest: ${parsed.error}`)
    }
    if (!catalog || catalog.isClosed()) {
      return false
    }
    return catalog.deleteSavedPlace(parsed.data.id)
  })

  handle(IPC_CHANNELS.PHOTO_USER_PLACE_SET, (raw: unknown): PhotoUserPlace => {
    const parsed = validatePayload(SetPhotoUserPlaceRequestSchema, raw)
    if (!parsed.success) {
      throw new Error(`Invalid incoming SetPhotoUserPlaceRequest: ${parsed.error}`)
    }
    if (!catalog || catalog.isClosed()) {
      throw new Error('Catalog unavailable')
    }
    const record = catalog.setPhotoUserPlace(parsed.data)
    const validated = validatePayload(PhotoUserPlaceSchema, record)
    if (!validated.success) {
      throw new Error(`Invalid outgoing PhotoUserPlace: ${validated.error}`)
    }
    return validated.data
  })

  handle(IPC_CHANNELS.PHOTO_USER_PLACE_CLEAR, (raw: unknown): boolean => {
    const parsed = validatePayload(ClearPhotoUserPlaceRequestSchema, raw)
    if (!parsed.success) {
      throw new Error(`Invalid incoming ClearPhotoUserPlaceRequest: ${parsed.error}`)
    }
    if (!catalog || catalog.isClosed()) {
      return false
    }
    return catalog.clearPhotoUserPlace(parsed.data.fileLocationId)
  })

  handle(IPC_CHANNELS.CAMERA_LABELS_LIST, (): CameraLabelsListResponse => {
    if (!catalog || catalog.isClosed()) {
      return { items: [] }
    }
    const items = catalog.listCameraLabels()
    const validated = validatePayload(CameraLabelsListResponseSchema, { items })
    if (!validated.success) {
      throw new Error(`Invalid outgoing CameraLabelsListResponse: ${validated.error}`)
    }
    return validated.data
  })

  handle(IPC_CHANNELS.CAMERA_LABELS_UPSERT, (raw: unknown): CameraLabel => {
    const parsed = validatePayload(UpsertCameraLabelRequestSchema, raw)
    if (!parsed.success) {
      throw new Error(`Invalid incoming UpsertCameraLabelRequest: ${parsed.error}`)
    }
    if (!catalog || catalog.isClosed()) {
      throw new Error('Catalog unavailable')
    }
    const record = catalog.upsertCameraLabel(parsed.data)
    const validated = validatePayload(CameraLabelSchema, record)
    if (!validated.success) {
      throw new Error(`Invalid outgoing CameraLabel: ${validated.error}`)
    }
    return validated.data
  })

  handle(IPC_CHANNELS.CAMERA_LABELS_DELETE, (raw: unknown): boolean => {
    const parsed = validatePayload(DeleteSavedRecordRequestSchema, raw)
    if (!parsed.success) {
      throw new Error(`Invalid incoming DeleteSavedRecordRequest: ${parsed.error}`)
    }
    if (!catalog || catalog.isClosed()) {
      return false
    }
    return catalog.deleteCameraLabel(parsed.data.id)
  })

  if (photoMetadataCoordinator && getMainWindow) {
    photoMetadataCoordinator.onProgress((progress) => {
      const win = getMainWindow()
      if (win && !win.isDestroyed()) {
        const validated = validatePayload(PhotoMetadataProgressResponseSchema, progress)
        if (validated.success) {
          win.webContents.send(IPC_CHANNELS.METADATA_PROGRESS_EVENT, validated.data)
        }
      }
    })
  }

  if (semanticModelManager && getMainWindow) {
    semanticModelManager.onStatusChange((status) => {
      const win = getMainWindow()
      if (win && !win.isDestroyed()) {
        const validated = validatePayload(SemanticModelStatusResponseSchema, status)
        if (validated.success) {
          win.webContents.send(IPC_CHANNELS.SEMANTIC_MODEL_STATUS_EVENT, validated.data)
        }
      }
    })
  }

  if (semanticIndexCoordinator && getMainWindow) {
    semanticIndexCoordinator.onProgress((progress) => {
      const win = getMainWindow()
      if (win && !win.isDestroyed()) {
        const validated = validatePayload(SemanticIndexProgressResponseSchema, progress)
        if (validated.success) {
          win.webContents.send(IPC_CHANNELS.SEMANTIC_INDEX_PROGRESS_EVENT, validated.data)
        }
      }
    })
  }

  if (vaultCoordinator && getMainWindow) {
    vaultCoordinator.onProgress((progress) => {
      const win = getMainWindow()
      if (win && !win.isDestroyed()) {
        const validated = validatePayload(VaultImportProgressSchema, progress)
        if (validated.success) {
          win.webContents.send(IPC_CHANNELS.VAULT_PROGRESS_EVENT, validated.data)
        } else {
          console.error(
            `Invalid outgoing VaultImportProgress event payload in main: ${validated.error}`
          )
        }
      }
    })
  }

  if (thumbnailPrepCoordinator && getMainWindow) {
    thumbnailPrepCoordinator.onProgress((progress) => {
      const win = getMainWindow()
      if (win && !win.isDestroyed()) {
        const validated = validatePayload(ThumbnailPrepProgressSchema, progress)
        if (validated.success) {
          win.webContents.send(IPC_CHANNELS.THUMBNAILS_PREP_PROGRESS_EVENT, validated.data)
        } else {
          console.error(
            `Invalid outgoing ThumbnailPrepProgress event payload in main: ${validated.error}`
          )
        }
      }
    })
  }

  if (coordinator && getMainWindow) {
    coordinator.onProgress((progress) => {
      const win = getMainWindow()
      if (win && !win.isDestroyed()) {
        const validated = validatePayload(ScanJobProgressSchema, progress)
        if (validated.success) {
          win.webContents.send(IPC_CHANNELS.SCAN_PROGRESS_EVENT, validated.data)
        } else {
          console.error(
            `Invalid outgoing ScanJobProgress event payload in main: ${validated.error}`
          )
        }
      }
    })
  }

  registerDocumentIpcHandlers({
    handle,
    catalog,
    documentExtractionCoordinator,
    ocrModelManager,
    documentOcrCoordinator,
    docSemanticModelManager,
    docSemanticCoordinator,
    docSearchCoordinator,
    unifiedSearchCoordinator: resolvedUnifiedSearchCoordinator,
    documentClassificationCoordinator,
    documentGalleryPreviewCoordinator,
    testModeConfig,
    getMainWindow,
    selectOcrModelDirectory,
    selectDocSemanticModelDirectory
  })

  registerExportIpcHandlers({
    handle,
    exportCoordinator,
    testModeConfig,
    getMainWindow,
    selectDestinationDirectory: selectExportDestinationDirectory
  })

  registerBackupIpcHandlers({
    handle,
    backupCoordinator,
    autoBackupScheduler,
    backupOperationsCoordinator,
    backupSelfTestCoordinator,
    googleDriveAuth,
    simulatedGoogleDrive,
    catalog,
    userDataDir,
    testModeConfig,
    getMainWindow,
    selectBackupDirectory
  })

  registerUpdateIpcHandlers({
    handle,
    updateCoordinator,
    getCurrentVersion: () => app.getVersion(),
    getMainWindow
  })

  registerPeopleIpcHandlers({
    handle,
    getCatalog: () => (catalog && !catalog.isClosed() ? catalog : null),
    getPortraitService: () => portraitCropService ?? null,
    getModelManager: () => peopleModelManager ?? null,
    getRecognitionCoordinator: () => peopleRecognitionCoordinator ?? null,
    selectModelFolder:
      selectPeopleModelFolder ??
      (async () => {
        if (
          (!app.isPackaged || testModeConfig?.enabled) &&
          process.env.PV_TEST_PEOPLE_MODEL_IMPORT_DIR
        ) {
          const envDir = process.env.PV_TEST_PEOPLE_MODEL_IMPORT_DIR
          if (testModeConfig?.enabled) {
            testModeConfig.assertPathAllowed(envDir, 'People & Pets offline model folder')
          }
          return envDir
        }
        const win = getMainWindow?.() ?? null
        const opts = {
          title: 'Select People & Pets Model Folder',
          properties: ['openDirectory'] as ['openDirectory']
        }
        const res = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
        const chosen =
          res.canceled || res.filePaths.length === 0 ? null : (res.filePaths[0] ?? null)
        if (chosen && testModeConfig?.enabled) {
          testModeConfig.assertPathAllowed(chosen, 'People & Pets model import folder')
        }
        return chosen
      }),
    getMainWindow
  })

  const getHomeService = (): HomeService | null => {
    if (!catalog || catalog.isClosed()) return null
    return new HomeService({
      catalog,
      isPeopleModelReady: () => {
        const st = peopleModelManager?.getStatus() as
          { humanReady?: boolean; petReady?: boolean } | undefined
        return Boolean(st?.humanReady || st?.petReady)
      },
      isPeopleRecognitionEnabled: () => {
        if (catalog.isClosed()) return false
        const row = catalog
          .getRawDb()
          .prepare(
            `SELECT 1 WHERE EXISTS (SELECT 1 FROM identity_index_jobs LIMIT 1)
             OR EXISTS (SELECT 1 FROM identity_observations LIMIT 1);`
          )
          .get()
        return Boolean(row)
      },
      isSearchModelReady: () => {
        const st = semanticModelManager?.getStatus() as { state?: string } | undefined
        return st?.state === 'ready'
      }
    })
  }

  registerHomeIpcHandlers({
    handle,
    getHomeService
  })

  handle(IPC_CHANNELS.SOURCES_LIST, (): ListSourcesResponse => {
    if (!catalog || catalog.isClosed()) {
      return ListSourcesResponseSchema.parse({ sources: [] })
    }
    const rows = catalog.listSourcesWithCounts()
    return ListSourcesResponseSchema.parse({
      sources: rows.map((r) => ({
        id: r.id,
        rootPath: r.rootPath,
        folderName: basename(r.rootPath) || r.rootPath,
        itemCount: r.itemCount,
        isAvailable: existsSync(r.rootPath),
        sourceKind: r.sourceKind
      }))
    })
  })

  handle(IPC_CHANNELS.SOURCES_REMOVE, (raw: unknown): RemoveSourceResponse => {
    const parsed = validatePayload(RemoveSourceRequestSchema, raw)
    if (!parsed.success) {
      return RemoveSourceResponseSchema.parse({
        success: false,
        removedSourceId: null,
        error: parsed.error
      })
    }
    if (!catalog || catalog.isClosed()) {
      return RemoveSourceResponseSchema.parse({
        success: false,
        removedSourceId: null,
        error: 'Library catalog is unavailable.'
      })
    }
    const activeScan = coordinator?.getActiveJob()
    if (activeScan && (activeScan.status === 'running' || activeScan.status === 'paused')) {
      return RemoveSourceResponseSchema.parse({
        success: false,
        removedSourceId: null,
        error: 'Wait for the current folder scan to finish or cancel it before removing a folder.'
      })
    }
    if (updateCoordinator?.isInstallPending()) {
      return RemoveSourceResponseSchema.parse({
        success: false,
        removedSourceId: null,
        error: 'Wait for the application update to finish before removing a folder.'
      })
    }
    if (vaultCoordinator?.hasActiveJob()) {
      return RemoveSourceResponseSchema.parse({
        success: false,
        removedSourceId: null,
        error: 'Wait for the current vault import to finish or cancel it before removing a folder.'
      })
    }
    try {
      const removed = catalog.removeSource(parsed.data.sourceId)
      return RemoveSourceResponseSchema.parse({
        success: removed,
        removedSourceId: removed ? parsed.data.sourceId : null,
        ...(removed ? {} : { error: 'That folder is no longer in your library.' })
      })
    } catch (err) {
      return RemoveSourceResponseSchema.parse({
        success: false,
        removedSourceId: null,
        error: err instanceof Error ? err.message : String(err)
      })
    }
  })

  handle(IPC_CHANNELS.TEST_MODE_GET_SAMPLE_FOLDER, (): TestModeSampleFolderResponse => {
    if (!testModeConfig?.enabled) {
      return TestModeSampleFolderResponseSchema.parse({
        available: false,
        sampleDir: null,
        fileCount: 0
      })
    }
    return TestModeSampleFolderResponseSchema.parse(getTestModeSampleFolderInfo(testModeConfig))
  })

  handle(
    IPC_CHANNELS.TEST_MODE_PREVIEW_EXTERNAL_IMPORT,
    async (): Promise<TestModePreviewImportResponse> => {
      if (!testModeConfig?.enabled) {
        return TestModePreviewImportResponseSchema.parse({
          cancelled: true,
          sourcePath: null,
          folderName: null,
          supportedCount: 0,
          skippedCount: 0,
          totalBytes: 0,
          error: 'Test file import is only available in TEST MODE.'
        })
      }
      const win = getMainWindow?.() ?? null
      const dialogOpts = {
        title: 'Choose a folder with test photos or documents',
        properties: ['openDirectory'] as ['openDirectory']
      }
      const picked = win
        ? await dialog.showOpenDialog(win, dialogOpts)
        : await dialog.showOpenDialog(dialogOpts)
      if (picked.canceled || !picked.filePaths[0]) {
        return TestModePreviewImportResponseSchema.parse({
          cancelled: true,
          sourcePath: null,
          folderName: null,
          supportedCount: 0,
          skippedCount: 0,
          totalBytes: 0
        })
      }
      const preview = await previewExternalTestFolder(picked.filePaths[0], {
        testModeConfig,
        forbiddenRoots: buildTestModeForbiddenRoots(),
        activeVaultPath:
          catalog && !catalog.isClosed() ? (catalog.getActiveVault()?.vaultPath ?? null) : null,
        backupDestinations:
          catalog && !catalog.isClosed()
            ? catalog
                .getBackupRepository()
                .listDestinations({ enabledOnly: false })
                .map((d) => d.targetPath)
                .filter((p): p is string => typeof p === 'string' && p.length > 0)
            : []
      })
      if (!preview.ok) {
        return TestModePreviewImportResponseSchema.parse({
          cancelled: false,
          sourcePath: null,
          folderName: null,
          supportedCount: 0,
          skippedCount: 0,
          totalBytes: 0,
          error: preview.error
        })
      }
      return TestModePreviewImportResponseSchema.parse({
        cancelled: false,
        sourcePath: preview.sourcePath,
        folderName: preview.folderName,
        supportedCount: preview.supportedCount,
        skippedCount: preview.skippedCount,
        totalBytes: preview.totalBytes
      })
    }
  )

  handle(
    IPC_CHANNELS.TEST_MODE_COPY_EXTERNAL_IMPORT,
    async (raw: unknown): Promise<TestModeCopyImportResponse> => {
      if (!testModeConfig?.enabled) {
        return TestModeCopyImportResponseSchema.parse({
          success: false,
          destinationDir: null,
          copiedCount: 0,
          skippedCount: 0,
          verifiedHashesCount: 0,
          error: 'Test file import is only available in TEST MODE.'
        })
      }
      const parsed = validatePayload(TestModeCopyImportRequestSchema, raw)
      if (!parsed.success) {
        return TestModeCopyImportResponseSchema.parse({
          success: false,
          destinationDir: null,
          copiedCount: 0,
          skippedCount: 0,
          verifiedHashesCount: 0,
          error: parsed.error
        })
      }
      const result = await copyExternalTestFolder(parsed.data.sourcePath, {
        testModeConfig,
        forbiddenRoots: buildTestModeForbiddenRoots(),
        confirmed: parsed.data.confirmed,
        activeVaultPath:
          catalog && !catalog.isClosed() ? (catalog.getActiveVault()?.vaultPath ?? null) : null,
        backupDestinations:
          catalog && !catalog.isClosed()
            ? catalog
                .getBackupRepository()
                .listDestinations({ enabledOnly: false })
                .map((d) => d.targetPath)
                .filter((p): p is string => typeof p === 'string' && p.length > 0)
            : []
      })
      return TestModeCopyImportResponseSchema.parse(result)
    }
  )

  handle(
    IPC_CHANNELS.TEST_MODE_OPEN_SOURCES_FOLDER,
    async (): Promise<TestModeOpenSourcesResponse> => {
      if (!testModeConfig?.enabled) {
        return TestModeOpenSourcesResponseSchema.parse({
          ok: false,
          error: 'Test photos folder is only available in TEST MODE.'
        })
      }
      const sourcesDir = join(testModeConfig.rootDir, 'sources')
      try {
        testModeConfig.assertPathAllowed(sourcesDir, 'open test sources folder')
      } catch (err) {
        return TestModeOpenSourcesResponseSchema.parse({
          ok: false,
          error: err instanceof Error ? err.message : 'Test sources folder is unavailable.'
        })
      }
      const openErr = await shell.openPath(sourcesDir)
      if (openErr) {
        return TestModeOpenSourcesResponseSchema.parse({ ok: false, error: openErr })
      }
      return TestModeOpenSourcesResponseSchema.parse({ ok: true })
    }
  )
}
