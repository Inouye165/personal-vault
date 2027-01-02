import { z } from 'zod'
import { BackupSnapshotIdSchema } from './backup-snapshot-id'

const BackupSha256HexSchema = z
  .string()
  .regex(/^[0-9a-f]{64}$/i, 'Must be a 64-character hex SHA-256')
const BackupEncryptionModeSchema = z.enum(['none', 'aes-256-gcm-v1'])
const BackupVerificationScopeSchema = z.enum(['full_readback', 'incremental_new_chunks_verified'])

export const BackupDestinationKindSchema = z.enum(['local_fs', 'drive_for_desktop', 'google_drive'])
export type BackupDestinationKindDto = z.infer<typeof BackupDestinationKindSchema>

export const BackupJobStatusSchema = z.enum([
  'queued_destination_unavailable',
  'capturing',
  'running',
  'paused',
  'interrupted',
  'completed',
  'cancelled',
  'failed',
  'abandoned'
])
export type BackupJobStatusDto = z.infer<typeof BackupJobStatusSchema>

export const BackupPauseReasonSchema = z.enum([
  'user_paused',
  'destination_unavailable',
  'daily_budget_exhausted',
  'metered_network',
  'provider_quota'
])
export type BackupPauseReasonDto = z.infer<typeof BackupPauseReasonSchema>

export const BackupDestinationRecordSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1),
    kind: BackupDestinationKindSchema,
    targetPath: z.string().nullable(),
    maxBytesPerSecond: z.number().int().positive().nullable(),
    dailyBudgetBytes: z.number().int().positive().nullable(),
    encryptionMode: BackupEncryptionModeSchema,
    repositoryId: z.string().nullable(),
    isEnabled: z.boolean(),
    lastVerifiedSnapshotId: BackupSnapshotIdSchema.nullable(),
    lastVerifiedAtMs: z.number().int().nonnegative().nullable(),
    lastVerifiedFingerprint: z.string().nullable().optional(),
    verifiedSnapshots: z.record(z.string(), z.number().int().nonnegative()).optional(),
    createdAtMs: z.number().int().nonnegative(),
    updatedAtMs: z.number().int().nonnegative()
  })
  .strict()
export type BackupDestinationRecordDto = z.infer<typeof BackupDestinationRecordSchema>

export const BackupJobRecordSchema = z
  .object({
    id: z.string().min(1),
    destinationId: z.string().min(1),
    snapshotId: BackupSnapshotIdSchema,
    repositoryId: z.string().nullable(),
    status: BackupJobStatusSchema,
    pauseReason: BackupPauseReasonSchema.nullable(),
    stagingDir: z.string().nullable(),
    verificationScope: BackupVerificationScopeSchema.nullable(),
    totalObjectCount: z.number().int().nonnegative(),
    completedObjectCount: z.number().int().nonnegative(),
    writtenChunkCount: z.number().int().nonnegative(),
    reusedChunkCount: z.number().int().nonnegative(),
    totalLogicalBytes: z.number().int().nonnegative(),
    totalStoredBytes: z.number().int().nonnegative(),
    transferredBytes: z.number().int().nonnegative(),
    manifestSha256: z.string().nullable(),
    lastVerifiedFingerprint: z.string().nullable().optional(),
    abandonedFromJobId: z.string().nullable(),
    errorCode: z.string().nullable(),
    errorMessage: z.string().nullable(),
    createdAtMs: z.number().int().nonnegative(),
    startedAtMs: z.number().int().nonnegative().nullable(),
    updatedAtMs: z.number().int().nonnegative(),
    completedAtMs: z.number().int().nonnegative().nullable(),
    verifiedAtMs: z.number().int().nonnegative().nullable().optional()
  })
  .strict()
export type BackupJobRecordDto = z.infer<typeof BackupJobRecordSchema>

export const BackupSelectDirectoryRequestSchema = z
  .object({
    title: z.string().min(1).max(128).optional()
  })
  .strict()
export type BackupSelectDirectoryRequest = z.infer<typeof BackupSelectDirectoryRequestSchema>

export const BackupSelectDirectoryResponseSchema = z
  .object({
    canceled: z.boolean(),
    directoryPath: z.string().min(1).nullable()
  })
  .strict()
export type BackupSelectDirectoryResponse = z.infer<typeof BackupSelectDirectoryResponseSchema>

export const AttachedUsbDriveSchema = z
  .object({
    driveLetter: z.string().min(1),
    volumeLabel: z.string().nullable(),
    friendlyName: z.string().min(1),
    busType: z.enum(['Removable', 'USB', 'Unknown']).default('USB'),
    availableBytes: z.number().int().nonnegative().nullable(),
    totalBytes: z.number().int().nonnegative().nullable(),
    volumeSerial: z.string().nullable(),
    suggestedFolderPath: z.string().min(1),
    suggestedFolderExists: z.boolean()
  })
  .strict()
export type AttachedUsbDriveDto = z.infer<typeof AttachedUsbDriveSchema>

export const BackupListUsbDrivesRequestSchema = z
  .object({
    forceRefresh: z.boolean().optional()
  })
  .strict()
export type BackupListUsbDrivesRequest = z.infer<typeof BackupListUsbDrivesRequestSchema>

export const BackupListUsbDrivesResponseSchema = z
  .object({
    drives: z.array(AttachedUsbDriveSchema)
  })
  .strict()
export type BackupListUsbDrivesResponse = z.infer<typeof BackupListUsbDrivesResponseSchema>

export const BackupInspectLocalDestinationRequestSchema = z
  .object({
    targetPath: z.string().trim().min(1)
  })
  .strict()
export type BackupInspectLocalDestinationRequest = z.infer<
  typeof BackupInspectLocalDestinationRequestSchema
>

export const BackupLocalRepositoryDetailsSchema = z
  .object({
    repositoryId: z.string().min(1),
    formatVersion: z.number().int().positive(),
    createdAtMs: z.number().int().nonnegative(),
    encryptionMode: BackupEncryptionModeSchema.default('none')
  })
  .strict()
export type BackupLocalRepositoryDetails = z.infer<typeof BackupLocalRepositoryDetailsSchema>

export const BackupInspectLocalDestinationResponseSchema = z
  .object({
    status: z.enum([
      'ready_empty',
      'ready_new',
      'existing_backup',
      'suggest_subfolder',
      'unavailable',
      'read_only',
      'access_denied',
      'overlap',
      'invalid',
      'invalid_repository'
    ]),
    resolvedPath: z.string(),
    isDriveRoot: z.boolean(),
    message: z.string(),
    nextSteps: z.string().nullable().default(null),
    suggestedPath: z.string().nullable().default(null),
    suggestedKind: z
      .enum(['new_folder', 'empty_folder', 'renamed_new_folder', 'existing_backup'])
      .nullable()
      .default(null),
    conflictPath: z.string().nullable().default(null),
    existingRepository: BackupLocalRepositoryDetailsSchema.nullable().default(null),
    rawError: z.string().nullable().default(null)
  })
  .strict()
export type BackupInspectLocalDestinationResponse = z.infer<
  typeof BackupInspectLocalDestinationResponseSchema
>

export const BackupConfigureDestinationRequestSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    kind: z.enum(['local_fs', 'google_drive']).default('local_fs'),
    targetPath: z.string().trim().min(1),
    createDirectory: z.boolean().optional(),
    maxBytesPerSecond: z.number().int().min(65536).nullable().optional(),
    dailyBudgetBytes: z.number().int().min(16777216).nullable().optional(),
    encryptionMode: BackupEncryptionModeSchema.optional(),
    createFolderIfMissing: z.boolean().optional(),
    expectedVolumeSerial: z.string().trim().min(1).nullable().optional()
  })
  .strict()
export type BackupConfigureDestinationRequest = z.input<
  typeof BackupConfigureDestinationRequestSchema
>

export const BackupListDestinationsRequestSchema = z
  .object({
    enabledOnly: z.boolean().optional()
  })
  .strict()
export type BackupListDestinationsRequest = z.infer<typeof BackupListDestinationsRequestSchema>

export const BackupListDestinationsResponseSchema = z.array(BackupDestinationRecordSchema)
export type BackupListDestinationsResponse = z.infer<typeof BackupListDestinationsResponseSchema>

export const BackupSummarySchema = z
  .object({
    hasActiveVault: z.boolean(),
    activeVaultName: z.string().nullable(),
    activeVaultPath: z.string().nullable(),
    vaultFileCount: z.number().int().nonnegative(),
    vaultLogicalBytes: z.number().int().nonnegative(),
    catalogedFileCount: z.number().int().nonnegative(),
    excludedScannedOnlyCount: z.number().int().nonnegative(),
    catalogApproxBytes: z.number().int().nonnegative(),
    annotationsApproxBytes: z.number().int().nonnegative(),
    estimatedTotalBytes: z.number().int().nonnegative(),
    isCatalogOnly: z.boolean(),
    photoCount: z.number().int().nonnegative().optional(),
    videoCount: z.number().int().nonnegative().optional(),
    documentCount: z.number().int().nonnegative().optional(),
    unimportedPhotoCount: z.number().int().nonnegative().optional(),
    unimportedVideoCount: z.number().int().nonnegative().optional(),
    unimportedDocumentCount: z.number().int().nonnegative().optional(),
    unimportedLogicalBytes: z.number().int().nonnegative().optional(),
    unavailableCount: z.number().int().nonnegative().optional(),
    unavailableFileLocationIds: z.array(z.string().min(1)).optional(),
    excludedCount: z.number().int().nonnegative().optional(),
    flaggedRecoveryKeyFiles: z
      .array(
        z
          .object({
            fileName: z.string().min(1),
            filePath: z.string().min(1),
            fileLocationId: z.string().min(1).optional(),
            sha256: z.string().min(1).optional(),
            isInVault: z.boolean(),
            isExcludedFromBackup: z.boolean().optional()
          })
          .strict()
      )
      .optional()
  })
  .strict()
export type BackupSummaryDto = z.infer<typeof BackupSummarySchema>

export const BackupStartRequestSchema = z
  .object({
    destinationId: z.string().min(1),
    recoverySecret: z.string().min(1).optional()
  })
  .strict()
export type BackupStartRequest = z.infer<typeof BackupStartRequestSchema>

export const BackupJobActionRequestSchema = z
  .object({
    jobId: z.string().min(1),
    recoverySecret: z.string().min(1).optional()
  })
  .strict()
export type BackupJobActionRequest = z.infer<typeof BackupJobActionRequestSchema>

export const BackupJobActionResponseSchema = z
  .object({
    accepted: z.boolean(),
    jobId: z.string().min(1)
  })
  .strict()
export type BackupJobActionResponse = z.infer<typeof BackupJobActionResponseSchema>

export const BackupListJobsRequestSchema = z
  .object({
    destinationId: z.string().min(1).optional(),
    limit: z.number().int().min(1).max(100).optional(),
    offset: z.number().int().min(0).optional()
  })
  .strict()
export type BackupListJobsRequest = z.infer<typeof BackupListJobsRequestSchema>

export const BackupListJobsResponseSchema = z
  .object({
    items: z.array(BackupJobRecordSchema),
    total: z.number().int().nonnegative(),
    limit: z.number().int().positive(),
    offset: z.number().int().nonnegative()
  })
  .strict()
export type BackupListJobsResponse = z.infer<typeof BackupListJobsResponseSchema>

export const BackupRecoveryPointSummarySchema = z
  .object({
    snapshotId: BackupSnapshotIdSchema,
    isComplete: z.boolean(),
    integrityStatus: z
      .enum(['structurally_complete', 'sealed_unverified', 'incomplete'])
      .optional(),
    reasons: z.array(z.string()),
    repositoryId: z.string().nullable(),
    createdAtMs: z.number().int().nonnegative().nullable(),
    completedAtMs: z.number().int().nonnegative().nullable(),
    verificationScope: BackupVerificationScopeSchema.nullable(),
    totalObjectCount: z.number().int().nonnegative().nullable(),
    totalLogicalBytes: z.number().int().nonnegative().nullable(),
    totalStoredBytes: z.number().int().nonnegative().nullable(),
    vaultName: z.string().nullable(),
    vaultCopyCount: z.number().int().nonnegative().nullable()
  })
  .strict()
export type BackupRecoveryPointSummary = z.infer<typeof BackupRecoveryPointSummarySchema>

export const BackupListRecoveryPointsRequestSchema = z
  .object({
    backupRepoDir: z.string().trim().min(1).optional(),
    destinationKind: z.enum(['local_fs', 'google_drive']).default('local_fs'),
    driveFolderId: z.string().trim().min(1).optional(),
    expectedRepositoryId: z.string().uuid().optional()
  })
  .strict()
export type BackupListRecoveryPointsRequest = z.input<typeof BackupListRecoveryPointsRequestSchema>

export const BackupListRecoveryPointsResponseSchema = z
  .object({
    backupRepoDir: z.string().min(1),
    repositoryId: z.string().nullable(),
    recoveryPoints: z.array(BackupRecoveryPointSummarySchema)
  })
  .strict()
export type BackupListRecoveryPointsResponse = z.infer<
  typeof BackupListRecoveryPointsResponseSchema
>

export const BackupVerifyRecoveryPointRequestSchema = z
  .object({
    backupRepoDir: z.string().trim().min(1).optional(),
    snapshotId: z.string().trim().pipe(BackupSnapshotIdSchema),
    destinationKind: z.enum(['local_fs', 'google_drive']).default('local_fs'),
    driveFolderId: z.string().trim().min(1).optional(),
    expectedRepositoryId: z.string().uuid().optional(),
    recoverySecret: z.string().min(1).optional()
  })
  .strict()
export type BackupVerifyRecoveryPointRequest = z.input<
  typeof BackupVerifyRecoveryPointRequestSchema
>

export const BackupVerifyRecoveryPointResponseSchema = z
  .object({
    repositoryId: z.string().min(1),
    snapshotId: BackupSnapshotIdSchema,
    schemaVersion: z.number().int().positive(),
    verifiedObjectCount: z.number().int().nonnegative(),
    verifiedFileCount: z.number().int().nonnegative(),
    hasVault: z.boolean(),
    hasAnnotations: z.boolean(),
    verifiedPhotoCount: z.number().int().nonnegative().optional(),
    verifiedVideoCount: z.number().int().nonnegative().optional(),
    verifiedDocumentCount: z.number().int().nonnegative().optional(),
    verifiedAtMs: z.number().int().nonnegative().optional()
  })
  .strict()
export type BackupVerifyRecoveryPointResponse = z.infer<
  typeof BackupVerifyRecoveryPointResponseSchema
>

export const BackupRestoreRequestSchema = z
  .object({
    backupRepoDir: z.string().trim().min(1).optional(),
    snapshotId: z.string().trim().pipe(BackupSnapshotIdSchema),
    targetProfileDir: z.string().trim().min(1).optional(),
    targetVaultDir: z.string().trim().min(1).nullable().optional(),
    destinationKind: z.enum(['local_fs', 'google_drive']).default('local_fs'),
    driveFolderId: z.string().trim().min(1).optional(),
    expectedRepositoryId: z.string().uuid().optional(),
    recoverySecret: z.string().min(1).optional(),
    sourceLabel: z.string().trim().min(1).nullable().optional(),
    backupDateMs: z.number().int().positive().nullable().optional()
  })
  .strict()
export type BackupRestoreRequest = z.input<typeof BackupRestoreRequestSchema>

export const BackupRestoreResponseSchema = z
  .object({
    restoreJobId: z.string().min(1),
    repositoryId: z.string().min(1),
    snapshotId: BackupSnapshotIdSchema,
    restoredProfilePath: z.string().min(1),
    restoredVaultPath: z.string().nullable(),
    catalogSha256: BackupSha256HexSchema,
    verifiedFileCount: z.number().int().nonnegative(),
    restoredAtMs: z.number().int().nonnegative(),
    backupDateMs: z.number().int().positive().nullable().optional(),
    sourceLabel: z.string().nullable().optional(),
    recoveredPhotoCount: z.number().int().nonnegative().optional(),
    recoveredVideoCount: z.number().int().nonnegative().optional(),
    recoveredDocumentCount: z.number().int().nonnegative().optional()
  })
  .strict()
export type BackupRestoreResponse = z.infer<typeof BackupRestoreResponseSchema>

export const RecoveredLibraryEntrySchema = z
  .object({
    restoreJobId: z.string().min(1),
    snapshotId: BackupSnapshotIdSchema,
    restoredProfilePath: z.string().min(1),
    restoredVaultPath: z.string().nullable(),
    verifiedFileCount: z.number().int().nonnegative(),
    restoredAtMs: z.number().int().positive(),
    backupDateMs: z.number().int().positive().nullable().optional(),
    sourceLabel: z.string().nullable().optional(),
    recoveredLibraryLabel: z.string().min(1),
    recoveredPhotoCount: z.number().int().nonnegative().optional(),
    recoveredVideoCount: z.number().int().nonnegative().optional(),
    recoveredDocumentCount: z.number().int().nonnegative().optional()
  })
  .strict()
export type RecoveredLibraryEntryDto = z.infer<typeof RecoveredLibraryEntrySchema>

export const BackupListRecoveredLibrariesResponseSchema = z
  .object({
    defaultRestoreBaseDir: z.string().min(1),
    libraries: z.array(RecoveredLibraryEntrySchema)
  })
  .strict()
export type BackupListRecoveredLibrariesResponse = z.infer<
  typeof BackupListRecoveredLibrariesResponseSchema
>

export const BackupProgressEventSchema = z
  .object({
    job: BackupJobRecordSchema
  })
  .strict()
export type BackupProgressEvent = z.infer<typeof BackupProgressEventSchema>

export const BackupRecoverCatalogRequestSchema = z
  .object({
    sourceVaultDir: z.string().trim().min(1),
    targetProfileDir: z.string().trim().min(1)
  })
  .strict()
export type BackupRecoverCatalogRequest = z.infer<typeof BackupRecoverCatalogRequestSchema>

export const BackupRecoverCatalogResponseSchema = z
  .object({
    recoveryJobId: z.string().min(1),
    vaultId: z.string().min(1),
    vaultName: z.string().min(1),
    sourceVaultDir: z.string().min(1),
    targetProfileDir: z.string().min(1),
    catalogPath: z.string().min(1),
    catalogSha256: BackupSha256HexSchema,
    recoveredVaultCopies: z.number().int().nonnegative(),
    recoveredSources: z.number().int().nonnegative(),
    recoveredFileLocations: z.number().int().nonnegative(),
    recoveredObservations: z.number().int().nonnegative(),
    historicalObservations: z.number().int().nonnegative(),
    recoveredAtMs: z.number().int().nonnegative(),
    currentVersionSelectionNote: z.literal('inferred_from_manifest_evidence'),
    omittedDataCategories: z.array(z.string().min(1))
  })
  .strict()
export type BackupRecoverCatalogResponse = z.infer<typeof BackupRecoverCatalogResponseSchema>

export const BackupGoogleDriveAuthStatusSchema = z
  .object({
    status: z.enum(['disconnected', 'connected', 'expired']),
    accountEmail: z.string().nullable(),
    accountDisplayName: z.string().nullable(),
    lastError: z.string().nullable(),
    isConfigured: z.boolean().optional(),
    isFeatureEnabled: z.boolean().optional(),
    isSimulated: z.boolean().optional(),
    realDriveBlockedReason: z.string().nullable().optional()
  })
  .strict()
export type BackupGoogleDriveAuthStatusDto = z.infer<typeof BackupGoogleDriveAuthStatusSchema>

export const BackupGoogleDrivePrepareDefaultDestinationResponseSchema = z
  .object({
    destination: BackupDestinationRecordSchema,
    folderName: z.string().min(1),
    reusedExisting: z.boolean(),
    writeCheckPassed: z.boolean()
  })
  .strict()
export type BackupGoogleDrivePrepareDefaultDestinationResponse = z.infer<
  typeof BackupGoogleDrivePrepareDefaultDestinationResponseSchema
>

export const BackupSaveRecoveryKeyFileRequestSchema = z
  .object({
    recoveryKey: z.string().min(1),
    destinationName: z.string().min(1).optional()
  })
  .strict()
export type BackupSaveRecoveryKeyFileRequest = z.infer<
  typeof BackupSaveRecoveryKeyFileRequestSchema
>

export const BackupRecoveryKeySaveWarningSchema = z.enum([
  'temporary_location',
  'scanned_folder',
  'file_already_exists',
  'same_computer'
])
export type BackupRecoveryKeySaveWarning = z.infer<typeof BackupRecoveryKeySaveWarningSchema>

export const BackupSaveRecoveryKeyFileResponseSchema = z
  .object({
    canceled: z.boolean(),
    filePath: z.string().min(1).nullable(),
    warnings: z.array(BackupRecoveryKeySaveWarningSchema).optional()
  })
  .strict()
export type BackupSaveRecoveryKeyFileResponse = z.infer<
  typeof BackupSaveRecoveryKeyFileResponseSchema
>

export const BackupInspectCopyFolderRequestSchema = z
  .object({
    folderPath: z.string().trim().min(1).optional(),
    estimatedBytes: z.number().int().nonnegative().optional()
  })
  .strict()
export type BackupInspectCopyFolderRequest = z.infer<typeof BackupInspectCopyFolderRequestSchema>

export const BackupInspectCopyFolderResponseSchema = z
  .object({
    targetFolderPath: z.string().min(1),
    recommendedFolderPath: z.string().min(1),
    availableBytes: z.number().int().nonnegative().nullable(),
    estimatedBytes: z.number().int().nonnegative(),
    fitsEstimatedBytes: z.boolean().nullable(),
    isWritable: z.boolean(),
    isProtectedSystemFolder: z.boolean(),
    isInsideSourceFolder: z.boolean(),
    samePhysicalDriveAsOriginals: z.enum(['yes', 'no', 'unknown']),
    isRemovableStorage: z.enum(['yes', 'no', 'unknown']),
    physicalDriveDetail: z.string().nullable(),
    warnings: z.array(z.string()),
    blockingReason: z.string().nullable()
  })
  .strict()
export type BackupInspectCopyFolderResponse = z.infer<typeof BackupInspectCopyFolderResponseSchema>

export const BackupShowItemInFolderRequestSchema = z
  .object({
    filePath: z.string().trim().min(1)
  })
  .strict()
export type BackupShowItemInFolderRequest = z.infer<typeof BackupShowItemInFolderRequestSchema>

export const BackupShowItemInFolderResponseSchema = z
  .object({
    shown: z.boolean()
  })
  .strict()
export type BackupShowItemInFolderResponse = z.infer<typeof BackupShowItemInFolderResponseSchema>

export const BackupOpenRecoveredLibraryRequestSchema = z
  .object({
    restoredProfilePath: z.string().trim().min(1)
  })
  .strict()
export type BackupOpenRecoveredLibraryRequest = z.infer<
  typeof BackupOpenRecoveredLibraryRequestSchema
>

export const BackupOpenRecoveredLibraryResponseSchema = z
  .object({
    launched: z.boolean(),
    restoredProfilePath: z.string().min(1)
  })
  .strict()
export type BackupOpenRecoveredLibraryResponse = z.infer<
  typeof BackupOpenRecoveredLibraryResponseSchema
>

export const BackupGoogleDriveFolderSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1)
  })
  .strict()
export type BackupGoogleDriveFolderDto = z.infer<typeof BackupGoogleDriveFolderSchema>

export const BackupGoogleDriveListFoldersRequestSchema = z
  .object({
    parentId: z.string().trim().min(1).optional()
  })
  .strict()
export type BackupGoogleDriveListFoldersRequest = z.infer<
  typeof BackupGoogleDriveListFoldersRequestSchema
>

export const BackupGoogleDriveListFoldersResponseSchema = z.array(BackupGoogleDriveFolderSchema)
export type BackupGoogleDriveListFoldersResponse = z.infer<
  typeof BackupGoogleDriveListFoldersResponseSchema
>

export const BackupGoogleDriveCreateFolderRequestSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    parentId: z.string().trim().min(1).optional()
  })
  .strict()
export type BackupGoogleDriveCreateFolderRequest = z.infer<
  typeof BackupGoogleDriveCreateFolderRequestSchema
>

export const BackupGoogleDriveVerifyDestinationAccessRequestSchema = z
  .object({
    folderId: z.string().trim().min(1)
  })
  .strict()
export type BackupGoogleDriveVerifyDestinationAccessRequest = z.infer<
  typeof BackupGoogleDriveVerifyDestinationAccessRequestSchema
>

export const BackupGoogleDriveVerifyDestinationAccessResponseSchema = z
  .object({
    accessible: z.boolean(),
    folderName: z.string().nullable().optional(),
    reasonCode: z
      .enum(['ok', 'not_connected', 'access_denied', 'rate_limited', 'unknown'])
      .optional(),
    message: z.string().nullable().optional()
  })
  .strict()
export type BackupGoogleDriveVerifyDestinationAccessResponse = z.infer<
  typeof BackupGoogleDriveVerifyDestinationAccessResponseSchema
>

export const BackupLocationTypeSchema = z.enum([
  'google_drive',
  'usb_drive',
  'file_server',
  'local_folder',
  'unknown'
])
export type BackupLocationTypeDto = z.infer<typeof BackupLocationTypeSchema>

export const BackupFreshnessStatusSchema = z.enum([
  'up_to_date',
  'changes_to_back_up',
  'never_backed_up',
  'disconnected',
  'unknown'
])
export type BackupFreshnessStatusDto = z.infer<typeof BackupFreshnessStatusSchema>

export const BackupDestinationStatusSchema = z
  .object({
    destinationId: z.string().min(1),
    name: z.string().min(1),
    kind: BackupDestinationKindSchema,
    targetPath: z.string().nullable(),
    encryptionMode: BackupEncryptionModeSchema,
    locationType: BackupLocationTypeSchema,
    displayLabel: z.string().min(1),
    folderName: z.string(),
    driveLetter: z.string().nullable(),
    driveLabel: z.string().nullable(),
    isConnected: z.boolean(),
    freshnessStatus: BackupFreshnessStatusSchema,
    lastVerifiedSnapshotId: BackupSnapshotIdSchema.nullable(),
    lastVerifiedAtMs: z.number().int().nonnegative().nullable(),
    latestJobId: z.string().nullable(),
    latestJobStatus: BackupJobStatusSchema.nullable(),
    latestJobErrorCode: z.string().nullable(),
    latestJobErrorMessage: z.string().nullable(),
    deviceMismatchReason: z.string().nullable().optional()
  })
  .strict()
export type BackupDestinationStatusDto = z.infer<typeof BackupDestinationStatusSchema>

export const BackupGetDestinationStatusesResponseSchema = z.array(BackupDestinationStatusSchema)
export type BackupGetDestinationStatusesResponse = z.infer<
  typeof BackupGetDestinationStatusesResponseSchema
>

export const BackupSetVaultCopyExclusionRequestSchema = z
  .object({
    sha256: BackupSha256HexSchema,
    excluded: z.boolean(),
    fileName: z.string().trim().min(1).max(260).optional()
  })
  .strict()
export type BackupSetVaultCopyExclusionRequest = z.infer<
  typeof BackupSetVaultCopyExclusionRequestSchema
>

export const BackupSetVaultCopyExclusionResponseSchema = z
  .object({
    excluded: z.boolean(),
    sha256: BackupSha256HexSchema
  })
  .strict()
export type BackupSetVaultCopyExclusionResponse = z.infer<
  typeof BackupSetVaultCopyExclusionResponseSchema
>

export const BackupCheckRecoveryKeyReasonCodeSchema = z.enum([
  'ok',
  'wrong_key',
  'storage_unavailable',
  'backup_damaged',
  'unknown'
])
export type BackupCheckRecoveryKeyReasonCode = z.infer<
  typeof BackupCheckRecoveryKeyReasonCodeSchema
>

export const BackupCheckRecoveryKeyRequestSchema = z
  .object({
    backupRepoDir: z.string().trim().min(1).optional(),
    snapshotId: z.string().trim().pipe(BackupSnapshotIdSchema),
    destinationKind: z.enum(['local_fs', 'google_drive']).default('local_fs'),
    driveFolderId: z.string().trim().min(1).optional(),
    expectedRepositoryId: z.string().uuid().optional(),
    recoverySecret: z.string().min(1).optional()
  })
  .strict()
export type BackupCheckRecoveryKeyRequest = z.input<typeof BackupCheckRecoveryKeyRequestSchema>

export const BackupCheckRecoveryKeyResponseSchema = z
  .object({
    valid: z.boolean(),
    encryptionMode: BackupEncryptionModeSchema.nullable(),
    vaultName: z.string().nullable(),
    vaultCopyCount: z.number().int().nonnegative().nullable(),
    reasonCode: BackupCheckRecoveryKeyReasonCodeSchema,
    message: z.string().nullable(),
    diagnosticDetail: z.string().nullable().optional()
  })
  .strict()
export type BackupCheckRecoveryKeyResponse = z.infer<typeof BackupCheckRecoveryKeyResponseSchema>

export const BackupVerifyProgressEventSchema = z
  .object({
    snapshotId: z.string().min(1),
    phase: z.enum([
      'preparing',
      'reading_index',
      'checking_catalog',
      'checking_files',
      'retrying',
      'completed',
      'cancelled',
      'failed'
    ]),
    statusText: z.string().min(1),
    unit: z.enum(['unknown', 'photos', 'items', 'bytes']),
    completedCount: z.number().int().nonnegative(),
    totalCount: z.number().int().positive().nullable(),
    verifiedBytes: z.number().int().nonnegative(),
    totalBytes: z.number().int().positive().nullable(),
    retryAttempt: z.number().int().positive().nullable().optional(),
    retryDelayMs: z.number().int().nonnegative().nullable().optional()
  })
  .strict()
export type BackupVerifyProgressEvent = z.infer<typeof BackupVerifyProgressEventSchema>

export const BackupRestoreProgressEventSchema = z
  .object({
    snapshotId: z.string().min(1),
    phase: z.enum([
      'preparing',
      'checking_space',
      'restoring_files',
      'restoring_catalog',
      'restoring_annotations',
      'verifying',
      'publishing',
      'completed',
      'cancelled',
      'failed'
    ]),
    statusText: z.string().min(1),
    completedCount: z.number().int().nonnegative(),
    totalCount: z.number().int().positive().nullable(),
    restoredBytes: z.number().int().nonnegative(),
    totalBytes: z.number().int().positive().nullable()
  })
  .strict()
export type BackupRestoreProgressEvent = z.infer<typeof BackupRestoreProgressEventSchema>

export const CatalogRecoveryProgressEventSchema = z
  .object({
    phase: z.enum([
      'preparing',
      'verifying_vault',
      'building_catalog',
      'checking_space',
      'publishing',
      'completed',
      'cancelled',
      'failed'
    ]),
    statusText: z.string().min(1),
    completedCount: z.number().int().nonnegative(),
    totalCount: z.number().int().positive().nullable()
  })
  .strict()
export type CatalogRecoveryProgressEvent = z.infer<typeof CatalogRecoveryProgressEventSchema>

export const BackupCancelOperationRequestSchema = z
  .object({
    id: z.string().trim().min(1).optional()
  })
  .strict()
export type BackupCancelOperationRequest = z.input<typeof BackupCancelOperationRequestSchema>

export const BackupCancelOperationResponseSchema = z
  .object({
    cancelled: z.boolean(),
    cleanedUp: z.boolean(),
    message: z.string().min(1)
  })
  .strict()
export type BackupCancelOperationResponse = z.infer<typeof BackupCancelOperationResponseSchema>

export const BackupSelfTestRequestSchema = z
  .object({
    backupRepoDir: z.string().trim().min(1).optional(),
    snapshotId: z.string().trim().pipe(BackupSnapshotIdSchema),
    destinationKind: z.enum(['local_fs', 'google_drive']).default('local_fs'),
    driveFolderId: z.string().trim().min(1).optional(),
    expectedRepositoryId: z.string().uuid().optional(),
    recoverySecret: z.string().min(1).optional()
  })
  .strict()
export type BackupSelfTestRequest = z.input<typeof BackupSelfTestRequestSchema>

export const BackupSelfTestOutcomeSchema = z.enum([
  'full_restore_test',
  'sample_restore_test',
  'incomplete',
  'failed',
  'cancelled'
])
export type BackupSelfTestOutcome = z.infer<typeof BackupSelfTestOutcomeSchema>

export const BackupSelfTestProgressEventSchema = z
  .object({
    runId: z.string().min(1),
    snapshotId: BackupSnapshotIdSchema,
    phase: z.enum([
      'checking_space',
      'restoring_files',
      'restoring_catalog',
      'restoring_annotations',
      'publishing',
      'verifying',
      'cleaning_up'
    ]),
    statusText: z.string().min(1),
    completedCount: z.number().int().nonnegative(),
    totalCount: z.number().int().nonnegative().nullable(),
    restoredBytes: z.number().int().nonnegative(),
    totalBytes: z.number().int().nonnegative()
  })
  .strict()
export type BackupSelfTestProgressEvent = z.infer<typeof BackupSelfTestProgressEventSchema>

export const BackupCancelSelfTestRequestSchema = z
  .object({
    runId: z.string().min(1).optional()
  })
  .strict()
export type BackupCancelSelfTestRequest = z.input<typeof BackupCancelSelfTestRequestSchema>

export const BackupCancelSelfTestResponseSchema = z
  .object({
    cancelled: z.boolean(),
    runId: z.string().min(1).nullable(),
    message: z.string().min(1)
  })
  .strict()
export type BackupCancelSelfTestResponse = z.infer<typeof BackupCancelSelfTestResponseSchema>

export const BackupSelfTestResultSchema = z
  .object({
    passed: z.boolean(),
    cancelled: z.boolean().optional(),
    outcome: BackupSelfTestOutcomeSchema.optional(),
    verificationScope: BackupSelfTestOutcomeSchema.optional(),
    snapshotId: BackupSnapshotIdSchema,
    repositoryId: z.string().min(1).nullable(),
    verifiedFileCount: z.number().int().nonnegative(),
    catalogOpenedReadOnly: z.boolean(),
    catalogIntegrityOk: z.boolean(),
    catalogTableCount: z.number().int().nonnegative(),
    catalogHashMatched: z.boolean(),
    hasVault: z.boolean(),
    hasAnnotations: z.boolean(),
    durationMs: z.number().int().nonnegative(),
    cleanupVerified: z.boolean(),
    cleanupError: z.string().nullable(),
    failureCode: z.string().nullable(),
    failureReason: z.string().nullable()
  })
  .strict()
export type BackupSelfTestResult = z.infer<typeof BackupSelfTestResultSchema>

export const BackupAutoScheduleStateSchema = z.enum([
  'disabled',
  'idle_protected',
  'idle_unprotected',
  'scheduled',
  'running',
  'pending_after_active',
  'waiting_for_key',
  'retry_backoff',
  'disconnected'
])
export type BackupAutoScheduleState = z.infer<typeof BackupAutoScheduleStateSchema>

export const BackupStorageOverviewRequestSchema = z
  .object({
    destinationId: z.string().min(1).optional()
  })
  .strict()
export type BackupStorageOverviewRequest = z.infer<typeof BackupStorageOverviewRequestSchema>

export const BackupStorageOverviewResponseSchema = z
  .object({
    destinationId: z.string().nullable(),
    freshnessStatus: z.enum([
      'up_to_date',
      'changes_to_back_up',
      'never_backed_up',
      'disconnected',
      'unknown'
    ]),
    lastSuccessfulBackupAtMs: z.number().int().nonnegative().nullable(),
    lastVerifiedAtMs: z.number().int().nonnegative().nullable(),
    recoveryPointCount: z.number().int().nonnegative(),
    repositoryPhysicalBytes: z.number().int().nonnegative().nullable(),
    destinationFreeBytes: z.number().int().nonnegative().nullable(),
    destinationTotalBytes: z.number().int().nonnegative().nullable(),
    scheduleState: BackupAutoScheduleStateSchema,
    nextScheduledAtMs: z.number().int().nonnegative().nullable(),
    needsAttention: z.boolean(),
    attentionMessage: z.string().nullable(),
    retentionMode: z.enum(['keep_all', 'gfs_tiered']),
    isEncrypted: z.boolean()
  })
  .strict()
export type BackupStorageOverviewDto = z.infer<typeof BackupStorageOverviewResponseSchema>

export const BackupRetentionPolicySchema = z
  .object({
    mode: z.enum(['keep_all', 'gfs_tiered']).default('keep_all'),
    keepRecentCount: z.number().int().min(1).max(1000).default(5),
    keepDailyDays: z.number().int().min(0).max(3650).default(30),
    keepWeeklyWeeks: z.number().int().min(0).max(520).default(12),
    keepMonthlyMonths: z.number().int().min(0).max(240).default(12),
    protectedSnapshotIds: z.array(BackupSnapshotIdSchema).default([])
  })
  .strict()
export type BackupRetentionPolicyDto = z.infer<typeof BackupRetentionPolicySchema>

export const BackupPreviewRetentionRequestSchema = z
  .object({
    backupRepoDir: z.string().trim().min(1),
    policy: BackupRetentionPolicySchema.optional(),
    recoverySecret: z.string().min(1).optional()
  })
  .strict()
export type BackupPreviewRetentionRequest = z.input<typeof BackupPreviewRetentionRequestSchema>

export const BackupRetentionSnapshotEntrySchema = z
  .object({
    snapshotId: BackupSnapshotIdSchema,
    createdAtMs: z.number().int().nonnegative(),
    isComplete: z.boolean(),
    isVerified: z.boolean(),
    isEncrypted: z.boolean(),
    decision: z.enum(['retain', 'remove']),
    reasons: z.array(
      z.enum([
        'keep_all_policy',
        'newest_verified',
        'manually_protected',
        'recent_window',
        'daily_tier',
        'weekly_tier',
        'monthly_tier',
        'incomplete_or_unreadable'
      ])
    ),
    exclusiveReclaimableBytes: z.number().int().nonnegative()
  })
  .strict()

export const BackupPreviewRetentionResponseSchema = z
  .object({
    backupRepoDir: z.string().min(1),
    policy: BackupRetentionPolicySchema,
    recoveryPointCount: z.number().int().nonnegative(),
    totalPhysicalBytes: z.number().int().nonnegative(),
    estimatedReclaimableBytes: z.number().int().nonnegative(),
    reclaimableUncertain: z.boolean(),
    canSafelyPrune: z.boolean(),
    blockingReason: z.string().nullable(),
    retainedCount: z.number().int().nonnegative(),
    proposedRemovalCount: z.number().int().nonnegative(),
    retainedSnapshots: z.array(BackupRetentionSnapshotEntrySchema),
    proposedRemovalSnapshots: z.array(BackupRetentionSnapshotEntrySchema)
  })
  .strict()
export type BackupPreviewRetentionResponse = z.infer<typeof BackupPreviewRetentionResponseSchema>
