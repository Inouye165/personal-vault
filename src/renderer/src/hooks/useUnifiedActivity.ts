import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { VaultApi } from '../../../preload/index.d'
import type {
  BackupJobRecordDto,
  BackupVerifyProgressEvent
} from '../../../shared/validation/backup-ipc-schemas'
import type {
  DocumentClassificationProgressDto,
  DocumentExtractionProgressDto,
  DocumentOcrProgressDto,
  DocumentSemanticProgressDto
} from '../../../shared/validation/document-schemas'
import type {
  NavigationTab,
  PhotoMetadataProgressResponse,
  ScanJobProgress,
  SemanticIndexProgressResponse,
  VaultImportJobRecord,
  VaultImportProgress
} from '../../../shared/validation/ipc-schemas'
import type { PeopleRecognitionProgressDto } from '../../../shared/validation/people-ipc-schemas'
import type { VideoVisualCoverageDto } from '../../../shared/validation/video-doc-visual-schemas'
import { formatBackupError, stripPosixErrorCodeTags } from '../components/backup/backup-utils'

export type UnifiedActivityTaskStatus =
  | 'waiting'
  | 'working'
  | 'paused'
  | 'completed'
  | 'completed_with_skipped'
  | 'cancelled'
  | 'needs_attention'

export const ACTIVITY_STATUS_LABELS: Record<UnifiedActivityTaskStatus, string> = {
  waiting: 'Waiting',
  working: 'Working',
  paused: 'Paused',
  completed: 'Completed',
  completed_with_skipped: 'Completed with skipped files',
  cancelled: 'Cancelled',
  needs_attention: 'Needs attention'
}

export type UnifiedActivityTaskKind =
  | 'scan'
  | 'import'
  | 'photo_metadata'
  | 'photo_semantic'
  | 'people'
  | 'video'
  | 'doc_extraction'
  | 'doc_ocr'
  | 'doc_semantic'
  | 'doc_classification'
  | 'backup'
  | 'backup_verify'
  | 'backup_restore'
  | 'catalog_recovery'

export type UnifiedActivityAction = 'pause' | 'resume' | 'cancel' | 'retry'

export interface UnifiedActivityTask {
  readonly id: UnifiedActivityTaskKind
  readonly title: string
  readonly status: UnifiedActivityTaskStatus
  readonly statusLabel: string
  readonly detail: string
  /** Measured completed count; null when unknown/unmeasured. */
  readonly completed: number | null
  /** Measured total count; null when unknown/unmeasured. */
  readonly total: number | null
  /** Integer percentage 0..100 ONLY when total > 0 and completed is measured; otherwise null. */
  readonly percent: number | null
  /** True when the task is actively working with unknown total. */
  readonly indeterminate: boolean
  readonly skippedCount: number
  readonly errorMessage: string | null
  readonly updatedAtMs: number
  readonly detailsTab: NavigationTab
  readonly supportsPause: boolean
  readonly supportsResume: boolean
  readonly supportsCancel: boolean
  readonly supportsRetry: boolean
  /** Underlying authoritative job id when required for actions. */
  readonly jobId: string | number | null
}

export interface UnifiedActivityState {
  readonly tasks: readonly UnifiedActivityTask[]
  readonly activeTasks: readonly UnifiedActivityTask[]
  readonly attentionTasks: readonly UnifiedActivityTask[]
  readonly recentTasks: readonly UnifiedActivityTask[]
  readonly activeCount: number
  readonly needsAttentionCount: number
  readonly hasActiveWork: boolean
  readonly isPanelOpen: boolean
  readonly setIsPanelOpen: (open: boolean) => void
  readonly togglePanel: () => void
  readonly refresh: () => Promise<void>
  readonly runAction: (
    taskId: UnifiedActivityTaskKind,
    action: UnifiedActivityAction
  ) => Promise<void>
  readonly pendingActionTaskId: UnifiedActivityTaskKind | null
  readonly actionError: string | null
  readonly clearActionError: () => void
}

/** Optional Batch 1 progress/cancel contracts feature-detected safely at runtime. */
interface OptionalBatch1ProgressEvent {
  readonly jobId?: string | null
  readonly status?: string
  readonly phase?: string
  readonly statusText?: string
  readonly message?: string | null
  readonly errorMessage?: string | null
  readonly completedCount?: number | null
  readonly totalCount?: number | null
  readonly updatedAtMs?: number | null
}

type ExtendedVaultApi = Partial<VaultApi> & {
  onBackupRestoreProgress?: (listener: (event: OptionalBatch1ProgressEvent) => void) => () => void
  cancelBackupRestore?: (jobId?: string) => Promise<unknown>
  onCatalogRecoveryProgress?: (listener: (event: OptionalBatch1ProgressEvent) => void) => () => void
  cancelCatalogRecovery?: (jobId?: string) => Promise<unknown>
}

export const UNIFIED_ACTIVITY_POLL_INTERVAL_MS = 3000

function getApi(override?: Partial<VaultApi>): ExtendedVaultApi | undefined {
  if (override) return override as ExtendedVaultApi
  if (typeof window === 'undefined') return undefined
  return window.api as ExtendedVaultApi | undefined
}

function computeHonestProgress(
  completed: number | null | undefined,
  total: number | null | undefined
): { completed: number | null; total: number | null; percent: number | null } {
  if (
    typeof total !== 'number' ||
    !Number.isFinite(total) ||
    total <= 0 ||
    typeof completed !== 'number' ||
    !Number.isFinite(completed) ||
    completed < 0
  ) {
    return { completed: null, total: null, percent: null }
  }
  const safeCompleted = Math.min(Math.floor(completed), Math.floor(total))
  const safeTotal = Math.floor(total)
  const percent = Math.max(0, Math.min(100, Math.round((safeCompleted / safeTotal) * 100)))
  return { completed: safeCompleted, total: safeTotal, percent }
}

function isFn(value: unknown): boolean {
  return typeof value === 'function'
}

function isActiveStatus(status: UnifiedActivityTaskStatus): boolean {
  return status === 'working' || status === 'waiting'
}

function isOpenTaskStatus(status: UnifiedActivityTaskStatus): boolean {
  return status === 'working' || status === 'waiting' || status === 'paused'
}

function mapSimpleJobStatus(
  status: string,
  skippedCount: number
): UnifiedActivityTaskStatus | null {
  switch (status) {
    case 'idle':
      return null
    case 'waiting':
    case 'queued':
    case 'queued_destination_unavailable':
    case 'retrying':
      return 'waiting'
    case 'running':
    case 'capturing':
    case 'verifying':
    case 'working':
    case 'preparing':
    case 'reading_index':
    case 'checking_catalog':
    case 'checking_files':
      return 'working'
    case 'paused':
      return 'paused'
    case 'cancelled':
      return 'cancelled'
    case 'interrupted':
    case 'failed':
    case 'abandoned':
      return 'needs_attention'
    case 'completed':
      return skippedCount > 0 ? 'completed_with_skipped' : 'completed'
    default:
      return null
  }
}

function mapScanJob(job: ScanJobProgress, api: ExtendedVaultApi): UnifiedActivityTask | null {
  const skippedCount = job.skippedCount + job.errorCount
  const status = mapSimpleJobStatus(job.status, skippedCount)
  if (!status) return null

  const hashingMeasured = job.phase === 'hashing' && job.totalFilesToHash > 0
  const progress = hashingMeasured
    ? computeHonestProgress(job.hashedCount, job.totalFilesToHash)
    : computeHonestProgress(null, null)

  let detail: string
  if (status === 'working') {
    if (job.phase === 'discovery') {
      detail =
        job.discoveredCount > 0
          ? `Found ${job.discoveredCount.toLocaleString()} files so far…`
          : 'Looking through your folders…'
    } else if (progress.completed !== null && progress.total !== null) {
      detail = `Checking ${progress.completed.toLocaleString()} of ${progress.total.toLocaleString()} files`
    } else {
      detail = 'Checking files…'
    }
  } else if (status === 'paused') {
    detail =
      progress.completed !== null && progress.total !== null
        ? `Paused at ${progress.completed.toLocaleString()} of ${progress.total.toLocaleString()} files`
        : 'Paused. Resume whenever you are ready.'
  } else if (status === 'completed_with_skipped') {
    detail = `Finished with ${skippedCount.toLocaleString()} skipped ${skippedCount === 1 ? 'file' : 'files'}.`
  } else if (status === 'completed') {
    detail =
      job.discoveredCount > 0
        ? `Scanned ${job.discoveredCount.toLocaleString()} ${job.discoveredCount === 1 ? 'file' : 'files'}.`
        : 'Scan complete.'
  } else if (status === 'cancelled') {
    detail = 'Stopped before finishing.'
  } else if (job.status === 'interrupted') {
    detail = 'Interrupted when the app closed. Open details to continue.'
  } else {
    detail = job.errorMessage ?? 'Could not finish scanning your folders.'
  }

  return {
    id: 'scan',
    title: 'Folder scan & hashing',
    status,
    statusLabel: ACTIVITY_STATUS_LABELS[status],
    detail,
    completed: progress.completed,
    total: progress.total,
    percent: progress.percent,
    indeterminate: status === 'working' && progress.percent === null,
    skippedCount,
    errorMessage: job.errorMessage ?? null,
    updatedAtMs: job.updatedAtMs ?? Date.now(),
    detailsTab: 'home',
    supportsPause: status === 'working' && isFn(api.pauseScan),
    supportsResume: status === 'paused' && isFn(api.resumeScan),
    supportsCancel: isOpenTaskStatus(status) && isFn(api.cancelScan),
    supportsRetry: false,
    jobId: job.jobId
  }
}

function mapImportRecordOrProgress(
  input: VaultImportProgress | VaultImportJobRecord,
  api: ExtendedVaultApi
): UnifiedActivityTask | null {
  const skippedCount = input.failedFiles
  const status = mapSimpleJobStatus(input.status, skippedCount)
  if (!status) return null

  const jobId = 'jobId' in input ? input.jobId : input.id
  const progress = computeHonestProgress(input.copiedFiles, input.totalFiles)
  const updatedAtMs =
    'completedAtMs' in input && input.completedAtMs
      ? input.completedAtMs
      : 'startedAtMs' in input
        ? input.startedAtMs
        : Date.now()

  let detail: string
  if (status === 'working') {
    detail =
      progress.completed !== null && progress.total !== null
        ? `Copied ${progress.completed.toLocaleString()} of ${progress.total.toLocaleString()} files`
        : 'Copying files into your vault…'
  } else if (status === 'paused') {
    detail = 'Paused. Resume to finish copying.'
  } else if (status === 'completed_with_skipped') {
    detail = `Copied with ${skippedCount.toLocaleString()} skipped ${skippedCount === 1 ? 'file' : 'files'}.`
  } else if (status === 'completed') {
    detail =
      input.verifiedFiles > 0
        ? `Copied and verified ${input.verifiedFiles.toLocaleString()} ${input.verifiedFiles === 1 ? 'file' : 'files'}.`
        : 'Vault copy complete.'
  } else if (status === 'cancelled') {
    detail = 'Stopped before finishing.'
  } else if (input.status === 'interrupted') {
    detail = 'Interrupted when the app closed. Open details to continue.'
  } else {
    detail = input.errorMessage ?? 'Could not finish copying files.'
  }

  return {
    id: 'import',
    title: 'Vault copying',
    status,
    statusLabel: ACTIVITY_STATUS_LABELS[status],
    detail,
    completed: progress.completed,
    total: progress.total,
    percent: progress.percent,
    indeterminate: status === 'working' && progress.percent === null,
    skippedCount,
    errorMessage: input.errorMessage ?? null,
    updatedAtMs,
    detailsTab: 'settings',
    supportsPause: status === 'working' && isFn(api.pauseImport),
    supportsResume: status === 'paused' && isFn(api.resumeImport),
    supportsCancel: isOpenTaskStatus(status) && isFn(api.cancelImport),
    supportsRetry: false,
    jobId
  }
}

function mapPhotoMetadata(
  p: PhotoMetadataProgressResponse,
  api: ExtendedVaultApi
): UnifiedActivityTask | null {
  const skippedCount = p.failedPhotos + p.unsupportedPhotos + p.unavailablePhotos
  const status = mapSimpleJobStatus(p.status, skippedCount)
  if (!status) return null

  const progress = computeHonestProgress(p.processedPhotos, p.totalPhotos)
  const detail =
    status === 'working'
      ? progress.completed !== null && progress.total !== null
        ? `Reading ${progress.completed.toLocaleString()} of ${progress.total.toLocaleString()} photos`
        : 'Reading photo dates and camera details…'
      : status === 'paused'
        ? 'Paused. Your progress is saved.'
        : status === 'completed_with_skipped'
          ? `Finished with ${skippedCount.toLocaleString()} skipped ${skippedCount === 1 ? 'photo' : 'photos'}.`
          : status === 'completed'
            ? 'Photo details are up to date.'
            : status === 'cancelled'
              ? 'Stopped before finishing.'
              : p.status === 'interrupted'
                ? 'Interrupted when the app closed. Try again to continue.'
                : (p.lastError ?? 'Could not finish reading photo details.')

  return {
    id: 'photo_metadata',
    title: 'Photo details extraction',
    status,
    statusLabel: ACTIVITY_STATUS_LABELS[status],
    detail,
    completed: progress.completed,
    total: progress.total,
    percent: progress.percent,
    indeterminate: status === 'working' && progress.percent === null,
    skippedCount,
    errorMessage: p.lastError,
    updatedAtMs: p.updatedAtMs ?? p.completedAtMs ?? p.startedAtMs ?? Date.now(),
    detailsTab: 'photos',
    supportsPause: status === 'working' && isFn(api.pausePhotoMetadataExtraction),
    supportsResume: status === 'paused' && isFn(api.resumePhotoMetadataExtraction),
    supportsCancel: isOpenTaskStatus(status) && isFn(api.cancelPhotoMetadataExtraction),
    supportsRetry: status === 'needs_attention' && isFn(api.startPhotoMetadataExtraction),
    jobId: p.jobId
  }
}

function mapPhotoSemantic(
  p: SemanticIndexProgressResponse,
  api: ExtendedVaultApi
): UnifiedActivityTask | null {
  const skippedCount = p.failedPhotos + p.unsupportedPhotos
  const status = mapSimpleJobStatus(p.status, skippedCount)
  if (!status) return null

  const progress = computeHonestProgress(p.processedPhotos, p.totalPhotos)
  const detail =
    status === 'working'
      ? progress.completed !== null && progress.total !== null
        ? `Preparing ${progress.completed.toLocaleString()} of ${progress.total.toLocaleString()} photos`
        : 'Preparing photos for search…'
      : status === 'paused'
        ? 'Paused. Completed photos are saved.'
        : status === 'completed_with_skipped'
          ? `Prepared with ${skippedCount.toLocaleString()} skipped ${skippedCount === 1 ? 'photo' : 'photos'}.`
          : status === 'completed'
            ? 'Photo search is ready.'
            : status === 'cancelled'
              ? 'Stopped before finishing.'
              : p.status === 'interrupted'
                ? 'Interrupted when the app closed. Try again to continue.'
                : (p.lastError ?? 'Could not finish preparing photo search.')

  return {
    id: 'photo_semantic',
    title: 'Photo search preparation',
    status,
    statusLabel: ACTIVITY_STATUS_LABELS[status],
    detail,
    completed: progress.completed,
    total: progress.total,
    percent: progress.percent,
    indeterminate: status === 'working' && progress.percent === null,
    skippedCount,
    errorMessage: p.lastError,
    updatedAtMs: p.updatedAtMs ?? p.completedAtMs ?? p.startedAtMs ?? Date.now(),
    detailsTab: 'photos',
    supportsPause: status === 'working' && isFn(api.pauseSemanticIndexing),
    supportsResume: status === 'paused' && isFn(api.resumeSemanticIndexing),
    supportsCancel: isOpenTaskStatus(status) && isFn(api.cancelSemanticIndexing),
    supportsRetry: status === 'needs_attention' && isFn(api.startSemanticIndexing),
    jobId: p.jobId
  }
}

function mapPeople(
  p: PeopleRecognitionProgressDto,
  api: ExtendedVaultApi
): UnifiedActivityTask | null {
  const skippedCount = p.failedPhotos + p.unsupportedPhotos
  const status = mapSimpleJobStatus(p.status, skippedCount)
  if (!status) return null

  const progress = computeHonestProgress(p.processedPhotos, p.totalPhotos)
  const detail =
    status === 'working'
      ? progress.completed !== null && progress.total !== null
        ? `Scanning ${progress.completed.toLocaleString()} of ${progress.total.toLocaleString()} photos`
        : 'Looking for people and pets…'
      : status === 'paused'
        ? 'Paused. Your progress is saved.'
        : status === 'completed_with_skipped'
          ? `Finished with ${skippedCount.toLocaleString()} skipped ${skippedCount === 1 ? 'photo' : 'photos'}.`
          : status === 'completed'
            ? 'People & Pets recognition is up to date.'
            : status === 'cancelled'
              ? 'Stopped before finishing.'
              : p.status === 'interrupted'
                ? 'Interrupted when the app closed. Try again to continue.'
                : (p.errorMessage ?? 'Could not finish recognizing people and pets.')

  return {
    id: 'people',
    title: 'People & Pets recognition',
    status,
    statusLabel: ACTIVITY_STATUS_LABELS[status],
    detail,
    completed: progress.completed,
    total: progress.total,
    percent: progress.percent,
    indeterminate: status === 'working' && progress.percent === null,
    skippedCount,
    errorMessage: p.errorMessage,
    updatedAtMs: p.updatedAtMs ?? Date.now(),
    detailsTab: 'people',
    supportsPause: status === 'working' && isFn(api.pausePeopleIndexing),
    supportsResume: status === 'paused' && isFn(api.resumePeopleIndexing),
    supportsCancel: isOpenTaskStatus(status) && isFn(api.cancelPeopleIndexing),
    supportsRetry: status === 'needs_attention' && isFn(api.startPeopleIndexing),
    jobId: p.jobId
  }
}

function mapVideoCoverage(v: VideoVisualCoverageDto): UnifiedActivityTask | null {
  if (v.totalVideos <= 0) return null
  if (v.failedIdentityVideos > 0) {
    return {
      id: 'video',
      title: 'Video processing',
      status: 'needs_attention',
      statusLabel: ACTIVITY_STATUS_LABELS.needs_attention,
      detail: `${v.failedIdentityVideos.toLocaleString()} ${v.failedIdentityVideos === 1 ? 'video' : 'videos'} need attention.`,
      completed: null,
      total: null,
      percent: null,
      indeterminate: false,
      skippedCount: v.failedIdentityVideos,
      errorMessage: null,
      updatedAtMs: Date.now(),
      detailsTab: 'photos',
      supportsPause: false,
      supportsResume: false,
      supportsCancel: false,
      supportsRetry: false,
      jobId: null
    }
  }
  if (v.pendingVideos > 0 && v.indexedVideos > 0) {
    const progress = computeHonestProgress(v.indexedVideos, v.totalVideos)
    return {
      id: 'video',
      title: 'Video processing',
      status: 'waiting',
      statusLabel: ACTIVITY_STATUS_LABELS.waiting,
      detail: `${v.pendingVideos.toLocaleString()} ${v.pendingVideos === 1 ? 'video' : 'videos'} waiting to be processed.`,
      completed: progress.completed,
      total: progress.total,
      percent: progress.percent,
      indeterminate: false,
      skippedCount: 0,
      errorMessage: null,
      updatedAtMs: Date.now(),
      detailsTab: 'photos',
      supportsPause: false,
      supportsResume: false,
      supportsCancel: false,
      supportsRetry: false,
      jobId: null
    }
  }
  return null
}

function mapDocExtraction(
  p: DocumentExtractionProgressDto,
  api: ExtendedVaultApi
): UnifiedActivityTask | null {
  const skippedCount = p.failedDocuments + p.passwordProtectedDocuments + p.unsupportedDocuments
  const status = mapSimpleJobStatus(p.status, skippedCount)
  if (!status) return null

  const progress = computeHonestProgress(p.processedDocuments, p.totalDocuments)
  const detail =
    status === 'working'
      ? progress.completed !== null && progress.total !== null
        ? `Reading ${progress.completed.toLocaleString()} of ${progress.total.toLocaleString()} documents`
        : 'Reading text inside your documents…'
      : status === 'paused'
        ? 'Paused. Completed documents are saved.'
        : status === 'completed_with_skipped'
          ? `Finished with ${skippedCount.toLocaleString()} skipped ${skippedCount === 1 ? 'document' : 'documents'}.`
          : status === 'completed'
            ? 'Document text is ready.'
            : status === 'cancelled'
              ? 'Stopped before finishing.'
              : p.status === 'interrupted'
                ? 'Interrupted when the app closed. Try again to continue.'
                : (p.lastError ?? 'Could not finish reading document text.')

  return {
    id: 'doc_extraction',
    title: 'Document text extraction',
    status,
    statusLabel: ACTIVITY_STATUS_LABELS[status],
    detail,
    completed: progress.completed,
    total: progress.total,
    percent: progress.percent,
    indeterminate: status === 'working' && progress.percent === null,
    skippedCount,
    errorMessage: p.lastError,
    updatedAtMs: p.updatedAtMs ?? p.completedAtMs ?? p.startedAtMs ?? Date.now(),
    detailsTab: 'documents',
    supportsPause: status === 'working' && isFn(api.pauseDocumentExtraction),
    supportsResume: status === 'paused' && isFn(api.resumeDocumentExtraction),
    supportsCancel: isOpenTaskStatus(status) && isFn(api.cancelDocumentExtraction),
    supportsRetry: status === 'needs_attention' && isFn(api.startDocumentExtraction),
    jobId: p.jobId
  }
}

function mapDocOcr(p: DocumentOcrProgressDto, api: ExtendedVaultApi): UnifiedActivityTask | null {
  const skippedCount = p.failedItems + p.passwordProtectedItems + p.unsupportedItems
  const status = mapSimpleJobStatus(p.status, skippedCount)
  if (!status) return null

  const progress = computeHonestProgress(p.processedItems, p.totalItems)
  const detail =
    status === 'working'
      ? progress.completed !== null && progress.total !== null
        ? `Reading ${progress.completed.toLocaleString()} of ${progress.total.toLocaleString()} scanned documents`
        : 'Reading scanned pages…'
      : status === 'paused'
        ? 'Paused. Completed pages are saved.'
        : status === 'completed_with_skipped'
          ? `Finished with ${skippedCount.toLocaleString()} skipped ${skippedCount === 1 ? 'document' : 'documents'}.`
          : status === 'completed'
            ? 'Scanned pages have been read.'
            : status === 'cancelled'
              ? 'Stopped before finishing.'
              : p.status === 'interrupted'
                ? 'Interrupted when the app closed. Try again to continue.'
                : (p.lastError ?? 'Could not finish reading scanned pages.')

  return {
    id: 'doc_ocr',
    title: 'Reading scanned pages',
    status,
    statusLabel: ACTIVITY_STATUS_LABELS[status],
    detail,
    completed: progress.completed,
    total: progress.total,
    percent: progress.percent,
    indeterminate: status === 'working' && progress.percent === null,
    skippedCount,
    errorMessage: p.lastError,
    updatedAtMs: p.updatedAtMs ?? p.completedAtMs ?? p.startedAtMs ?? Date.now(),
    detailsTab: 'documents',
    supportsPause: status === 'working' && isFn(api.pauseDocumentOcr),
    supportsResume: status === 'paused' && isFn(api.resumeDocumentOcr),
    supportsCancel: isOpenTaskStatus(status) && isFn(api.cancelDocumentOcr),
    supportsRetry: status === 'needs_attention' && isFn(api.startDocumentOcr),
    jobId: p.jobId
  }
}

function mapDocSemantic(
  p: DocumentSemanticProgressDto,
  api: ExtendedVaultApi
): UnifiedActivityTask | null {
  const skippedCount = p.failedItems
  const status = mapSimpleJobStatus(p.status, skippedCount)
  if (!status) return null

  const progress = computeHonestProgress(p.processedItems, p.totalItems)
  const detail =
    status === 'working'
      ? progress.completed !== null && progress.total !== null
        ? `Preparing ${progress.completed.toLocaleString()} of ${progress.total.toLocaleString()} documents`
        : 'Preparing documents for search…'
      : status === 'paused'
        ? 'Paused. Completed documents are saved.'
        : status === 'completed_with_skipped'
          ? `Prepared with ${skippedCount.toLocaleString()} skipped ${skippedCount === 1 ? 'document' : 'documents'}.`
          : status === 'completed'
            ? 'Document search is ready.'
            : status === 'cancelled'
              ? 'Stopped before finishing.'
              : p.status === 'interrupted'
                ? 'Interrupted when the app closed. Try again to continue.'
                : (p.lastError ?? 'Could not finish preparing document search.')

  return {
    id: 'doc_semantic',
    title: 'Document search preparation',
    status,
    statusLabel: ACTIVITY_STATUS_LABELS[status],
    detail,
    completed: progress.completed,
    total: progress.total,
    percent: progress.percent,
    indeterminate: status === 'working' && progress.percent === null,
    skippedCount,
    errorMessage: p.lastError,
    updatedAtMs: p.updatedAtMs ?? p.completedAtMs ?? p.startedAtMs ?? Date.now(),
    detailsTab: 'documents',
    supportsPause: status === 'working' && isFn(api.pauseDocumentSemanticIndexing),
    supportsResume: status === 'paused' && isFn(api.resumeDocumentSemanticIndexing),
    supportsCancel: isOpenTaskStatus(status) && isFn(api.cancelDocumentSemanticIndexing),
    supportsRetry: status === 'needs_attention' && isFn(api.startDocumentSemanticIndexing),
    jobId: p.jobId
  }
}

function mapDocClassification(
  p: DocumentClassificationProgressDto,
  api: ExtendedVaultApi
): UnifiedActivityTask | null {
  const skippedCount = p.failedItems
  const status = mapSimpleJobStatus(p.status, skippedCount)
  if (!status) return null

  const progress = computeHonestProgress(p.processedItems, p.totalItems)
  const detail =
    status === 'working'
      ? progress.completed !== null && progress.total !== null
        ? `Organizing ${progress.completed.toLocaleString()} of ${progress.total.toLocaleString()} documents`
        : 'Organizing documents…'
      : status === 'paused'
        ? 'Paused. Your progress is saved.'
        : status === 'completed_with_skipped'
          ? `Finished with ${skippedCount.toLocaleString()} skipped ${skippedCount === 1 ? 'document' : 'documents'}.`
          : status === 'completed'
            ? 'Documents are organized.'
            : status === 'cancelled'
              ? 'Stopped before finishing.'
              : p.status === 'interrupted'
                ? 'Interrupted when the app closed. Try again to continue.'
                : (p.lastError ?? 'Could not finish organizing documents.')

  return {
    id: 'doc_classification',
    title: 'Document organization',
    status,
    statusLabel: ACTIVITY_STATUS_LABELS[status],
    detail,
    completed: progress.completed,
    total: progress.total,
    percent: progress.percent,
    indeterminate: status === 'working' && progress.percent === null,
    skippedCount,
    errorMessage: p.lastError,
    updatedAtMs: p.updatedAtMs ?? p.completedAtMs ?? p.startedAtMs ?? Date.now(),
    detailsTab: 'documents',
    supportsPause: status === 'working' && isFn(api.pauseDocumentClassification),
    supportsResume: status === 'paused' && isFn(api.resumeDocumentClassification),
    supportsCancel: isOpenTaskStatus(status) && isFn(api.cancelDocumentClassification),
    supportsRetry: status === 'needs_attention' && isFn(api.startDocumentClassification),
    jobId: p.jobId
  }
}

function mapBackupJob(job: BackupJobRecordDto, api: ExtendedVaultApi): UnifiedActivityTask | null {
  const status = mapSimpleJobStatus(job.status, 0)
  if (!status) return null

  const progress = computeHonestProgress(job.completedObjectCount, job.totalObjectCount)
  let detail: string
  if (job.status === 'queued_destination_unavailable') {
    detail = 'Waiting for backup destination to connect.'
  } else if (status === 'working') {
    detail =
      progress.completed !== null && progress.total !== null
        ? `Backing up ${progress.completed.toLocaleString()} of ${progress.total.toLocaleString()} items`
        : 'Backing up your library…'
  } else if (status === 'paused') {
    detail = 'Paused. Resume to finish backing up.'
  } else if (status === 'completed') {
    detail = 'Backup completed.'
  } else if (status === 'cancelled') {
    detail = 'Backup was cancelled.'
  } else if (job.status === 'interrupted') {
    detail = 'Interrupted when the app closed. Open Backup & Restore to resume.'
  } else {
    detail = job.errorMessage
      ? formatBackupError(stripPosixErrorCodeTags(job.errorMessage)).message
      : 'Backup needs attention.'
  }

  return {
    id: 'backup',
    title: 'Backup',
    status,
    statusLabel: ACTIVITY_STATUS_LABELS[status],
    detail,
    completed: progress.completed,
    total: progress.total,
    percent: progress.percent,
    indeterminate: status === 'working' && progress.percent === null,
    skippedCount: 0,
    errorMessage: job.errorMessage,
    updatedAtMs: job.updatedAtMs ?? job.completedAtMs ?? job.startedAtMs ?? Date.now(),
    detailsTab: 'backup',
    supportsPause: status === 'working' && isFn(api.pauseBackup),
    supportsResume: (status === 'paused' || job.status === 'interrupted') && isFn(api.resumeBackup),
    supportsCancel: isOpenTaskStatus(status) && isFn(api.cancelBackup),
    supportsRetry: false,
    jobId: job.id
  }
}

function mapBackupVerifyEvent(event: BackupVerifyProgressEvent): UnifiedActivityTask {
  const status: UnifiedActivityTaskStatus =
    event.phase === 'completed'
      ? 'completed'
      : event.phase === 'failed'
        ? 'needs_attention'
        : event.phase === 'retrying'
          ? 'waiting'
          : 'working'
  const progress = computeHonestProgress(event.completedCount, event.totalCount)

  return {
    id: 'backup_verify',
    title: 'Backup verification',
    status,
    statusLabel: ACTIVITY_STATUS_LABELS[status],
    detail: event.statusText,
    completed: progress.completed,
    total: progress.total,
    percent: progress.percent,
    indeterminate: status === 'working' && progress.percent === null,
    skippedCount: 0,
    errorMessage: status === 'needs_attention' ? event.statusText : null,
    updatedAtMs: Date.now(),
    detailsTab: 'backup',
    supportsPause: false,
    supportsResume: false,
    supportsCancel: false,
    supportsRetry: false,
    jobId: event.snapshotId
  }
}

function mapOptionalBatch1Event(
  id: 'backup_restore' | 'catalog_recovery',
  title: string,
  event: OptionalBatch1ProgressEvent,
  cancelFn: unknown
): UnifiedActivityTask | null {
  const rawStatus = event.status ?? event.phase ?? 'working'
  const status = mapSimpleJobStatus(rawStatus, 0)
  if (!status) return null

  const progress = computeHonestProgress(event.completedCount, event.totalCount)
  const detail =
    event.statusText ??
    event.message ??
    (status === 'working'
      ? 'Working…'
      : status === 'completed'
        ? 'Completed.'
        : status === 'cancelled'
          ? 'Cancelled.'
          : status === 'needs_attention'
            ? (event.errorMessage ?? 'Needs attention.')
            : 'Waiting…')

  return {
    id,
    title,
    status,
    statusLabel: ACTIVITY_STATUS_LABELS[status],
    detail,
    completed: progress.completed,
    total: progress.total,
    percent: progress.percent,
    indeterminate: status === 'working' && progress.percent === null,
    skippedCount: 0,
    errorMessage: event.errorMessage ?? null,
    updatedAtMs: event.updatedAtMs ?? Date.now(),
    detailsTab: 'backup',
    supportsPause: false,
    supportsResume: false,
    supportsCancel: isOpenTaskStatus(status) && isFn(cancelFn),
    supportsRetry: false,
    jobId: event.jobId ?? null
  }
}

function sortTasksByRecency(tasks: UnifiedActivityTask[]): UnifiedActivityTask[] {
  return [...tasks].sort((a, b) => b.updatedAtMs - a.updatedAtMs)
}

export interface UseUnifiedActivityOptions {
  readonly externalScanJob?: ScanJobProgress | null
  readonly subscribeScanProgress?: boolean
}

export function useUnifiedActivity(
  apiOverride?: Partial<VaultApi>,
  options?: UseUnifiedActivityOptions
): UnifiedActivityState {
  const subscribeScanProgress = options?.subscribeScanProgress !== false
  const externalScanJob = options?.externalScanJob
  const [taskMap, setTaskMap] = useState<
    Partial<Record<UnifiedActivityTaskKind, UnifiedActivityTask>>
  >({})
  const [isPanelOpen, setIsPanelOpen] = useState(false)
  const [pendingActionTaskId, setPendingActionTaskId] = useState<UnifiedActivityTaskKind | null>(
    null
  )
  const [actionError, setActionError] = useState<string | null>(null)

  const inFlightRef = useRef<Promise<void> | null>(null)
  const mountedRef = useRef(true)
  const apiRef = useRef<ExtendedVaultApi | undefined>(getApi(apiOverride))

  useEffect(() => {
    apiRef.current = getApi(apiOverride)
  }, [apiOverride])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const upsertTask = useCallback((task: UnifiedActivityTask | null) => {
    if (!mountedRef.current) return
    if (!task) return
    setTaskMap((prev) => ({ ...prev, [task.id]: task }))
  }, [])

  const refresh = useCallback((): Promise<void> => {
    if (inFlightRef.current) {
      return inFlightRef.current
    }
    const api = apiRef.current
    if (!api) return Promise.resolve()

    const run = async () => {
      const updates: Array<[UnifiedActivityTaskKind, UnifiedActivityTask | null]> = []

      const tasks: Promise<void>[] = []

      if (typeof api.getActiveScanJob === 'function') {
        const getActiveScanJob = api.getActiveScanJob
        tasks.push(
          Promise.resolve()
            .then(async () => {
              const activeRes = await getActiveScanJob()
              if (activeRes?.job) {
                updates.push(['scan', mapScanJob(activeRes.job, api)])
                return
              }
              if (typeof api.getLatestScanJob === 'function') {
                const latestRes = await api.getLatestScanJob()
                updates.push(['scan', latestRes?.job ? mapScanJob(latestRes.job, api) : null])
              }
            })
            .catch(() => {})
        )
      }

      if (typeof api.getActiveImportJob === 'function') {
        const getActiveImportJob = api.getActiveImportJob
        tasks.push(
          Promise.resolve()
            .then(async () => {
              const activeRes = await getActiveImportJob()
              if (activeRes?.job) {
                updates.push(['import', mapImportRecordOrProgress(activeRes.job, api)])
                return
              }
              if (typeof api.getLatestImportJob === 'function') {
                const latestRes = await api.getLatestImportJob()
                updates.push([
                  'import',
                  latestRes?.job ? mapImportRecordOrProgress(latestRes.job, api) : null
                ])
              }
            })
            .catch(() => {})
        )
      }

      if (typeof api.getPhotoMetadataProgress === 'function') {
        const getPhotoMetadataProgress = api.getPhotoMetadataProgress
        tasks.push(
          Promise.resolve()
            .then(async () => {
              const res = await getPhotoMetadataProgress()
              if (res) updates.push(['photo_metadata', mapPhotoMetadata(res, api)])
            })
            .catch(() => {})
        )
      }

      if (typeof api.getSemanticIndexProgress === 'function') {
        const getSemanticIndexProgress = api.getSemanticIndexProgress
        tasks.push(
          Promise.resolve()
            .then(async () => {
              const res = await getSemanticIndexProgress()
              if (res) updates.push(['photo_semantic', mapPhotoSemantic(res, api)])
            })
            .catch(() => {})
        )
      }

      if (typeof api.getPeopleIndexProgress === 'function') {
        const getPeopleIndexProgress = api.getPeopleIndexProgress
        tasks.push(
          Promise.resolve()
            .then(async () => {
              const res = await getPeopleIndexProgress()
              if (res) updates.push(['people', mapPeople(res, api)])
            })
            .catch(() => {})
        )
      }

      if (typeof api.getVideoVisualCoverage === 'function') {
        const getVideoVisualCoverage = api.getVideoVisualCoverage
        tasks.push(
          Promise.resolve()
            .then(async () => {
              const res = await getVideoVisualCoverage()
              if (res) updates.push(['video', mapVideoCoverage(res)])
            })
            .catch(() => {})
        )
      }

      if (typeof api.getDocumentExtractionProgress === 'function') {
        const getDocumentExtractionProgress = api.getDocumentExtractionProgress
        tasks.push(
          Promise.resolve()
            .then(async () => {
              const res = await getDocumentExtractionProgress()
              if (res) updates.push(['doc_extraction', mapDocExtraction(res, api)])
            })
            .catch(() => {})
        )
      }

      if (typeof api.getDocumentOcrProgress === 'function') {
        const getDocumentOcrProgress = api.getDocumentOcrProgress
        tasks.push(
          Promise.resolve()
            .then(async () => {
              const res = await getDocumentOcrProgress()
              if (res) updates.push(['doc_ocr', mapDocOcr(res, api)])
            })
            .catch(() => {})
        )
      }

      if (typeof api.getDocumentSemanticProgress === 'function') {
        const getDocumentSemanticProgress = api.getDocumentSemanticProgress
        tasks.push(
          Promise.resolve()
            .then(async () => {
              const res = await getDocumentSemanticProgress()
              if (res) updates.push(['doc_semantic', mapDocSemantic(res, api)])
            })
            .catch(() => {})
        )
      }

      if (typeof api.getDocumentClassificationProgress === 'function') {
        const getDocumentClassificationProgress = api.getDocumentClassificationProgress
        tasks.push(
          Promise.resolve()
            .then(async () => {
              const res = await getDocumentClassificationProgress()
              if (res) updates.push(['doc_classification', mapDocClassification(res, api)])
            })
            .catch(() => {})
        )
      }

      if (typeof api.getActiveBackupJob === 'function') {
        const getActiveBackupJob = api.getActiveBackupJob
        tasks.push(
          Promise.resolve()
            .then(async () => {
              const activeJob = await getActiveBackupJob()
              if (activeJob) {
                updates.push(['backup', mapBackupJob(activeJob, api)])
                return
              }
              if (typeof api.listBackupJobs === 'function') {
                const list = await api.listBackupJobs({ limit: 1 })
                const latest = list?.items?.[0]
                if (latest) {
                  updates.push(['backup', mapBackupJob(latest, api)])
                }
              }
            })
            .catch(() => {})
        )
      }

      await Promise.all(tasks)

      if (!mountedRef.current || updates.length === 0) return
      setTaskMap((prev) => {
        const next = { ...prev }
        let changed = false
        for (const [id, task] of updates) {
          if (task) {
            next[id] = task
            changed = true
          } else if (id === 'video' && next.video) {
            delete next.video
            changed = true
          }
        }
        return changed ? next : prev
      })
    }

    const promise = run().finally(() => {
      inFlightRef.current = null
    })
    inFlightRef.current = promise
    return promise
  }, [])

  // Subscribe to push events (primary driver) and perform one initial refresh.
  useEffect(() => {
    const api = getApi(apiOverride)
    if (!api) return

    const unsubscribers: Array<() => void> = []
    const register = (unsub: unknown) => {
      if (typeof unsub === 'function') unsubscribers.push(unsub as () => void)
    }

    if (subscribeScanProgress && typeof api.onScanProgress === 'function') {
      register(api.onScanProgress((progress) => upsertTask(mapScanJob(progress, api))))
    }
    if (typeof api.onImportProgress === 'function') {
      register(
        api.onImportProgress((progress) => upsertTask(mapImportRecordOrProgress(progress, api)))
      )
    }
    if (typeof api.onPhotoMetadataProgress === 'function') {
      register(
        api.onPhotoMetadataProgress((progress) => upsertTask(mapPhotoMetadata(progress, api)))
      )
    }
    if (typeof api.onSemanticIndexProgress === 'function') {
      register(
        api.onSemanticIndexProgress((progress) => upsertTask(mapPhotoSemantic(progress, api)))
      )
    }
    if (typeof api.onPeopleIndexProgress === 'function') {
      register(api.onPeopleIndexProgress((progress) => upsertTask(mapPeople(progress, api))))
    }
    if (typeof api.onDocumentExtractionProgress === 'function') {
      register(
        api.onDocumentExtractionProgress((progress) => upsertTask(mapDocExtraction(progress, api)))
      )
    }
    if (typeof api.onDocumentOcrProgress === 'function') {
      register(api.onDocumentOcrProgress((progress) => upsertTask(mapDocOcr(progress, api))))
    }
    if (typeof api.onDocumentSemanticProgress === 'function') {
      register(
        api.onDocumentSemanticProgress((progress) => upsertTask(mapDocSemantic(progress, api)))
      )
    }
    if (typeof api.onDocumentClassificationProgress === 'function') {
      register(
        api.onDocumentClassificationProgress((progress) =>
          upsertTask(mapDocClassification(progress, api))
        )
      )
    }
    if (typeof api.onBackupProgress === 'function') {
      register(
        api.onBackupProgress((event) => {
          if (event?.job) upsertTask(mapBackupJob(event.job, api))
        })
      )
    }
    if (typeof api.onBackupVerifyProgress === 'function') {
      register(api.onBackupVerifyProgress((event) => upsertTask(mapBackupVerifyEvent(event))))
    }
    if (typeof api.onBackupRestoreProgress === 'function') {
      register(
        api.onBackupRestoreProgress((event) =>
          upsertTask(
            mapOptionalBatch1Event(
              'backup_restore',
              'Backup restore',
              event,
              api.cancelBackupRestore
            )
          )
        )
      )
    }
    if (typeof api.onCatalogRecoveryProgress === 'function') {
      register(
        api.onCatalogRecoveryProgress((event) =>
          upsertTask(
            mapOptionalBatch1Event(
              'catalog_recovery',
              'Catalog recovery',
              event,
              api.cancelCatalogRecovery
            )
          )
        )
      )
    }

    void refresh()

    return () => {
      for (const unsub of unsubscribers) {
        try {
          unsub()
        } catch {
          // Ignore unsubscribe errors from mocks/teardown
        }
      }
    }
  }, [apiOverride, refresh, subscribeScanProgress, upsertTask])

  const allTasks = useMemo(() => {
    const merged: Record<string, UnifiedActivityTask> = { ...taskMap }
    if (!subscribeScanProgress) {
      const api = getApi(apiOverride)
      if (!externalScanJob) {
        delete merged.scan
      } else if (api) {
        const mapped = mapScanJob(externalScanJob, api)
        if (mapped) merged.scan = mapped
      }
    }
    return sortTasksByRecency(Object.values(merged))
  }, [apiOverride, externalScanJob, subscribeScanProgress, taskMap])

  const activeTasks = useMemo(() => allTasks.filter((t) => isOpenTaskStatus(t.status)), [allTasks])
  const attentionTasks = useMemo(
    () => allTasks.filter((t) => t.status === 'needs_attention'),
    [allTasks]
  )
  const recentTasks = useMemo(
    () =>
      allTasks.filter(
        (t) =>
          t.status === 'completed' ||
          t.status === 'completed_with_skipped' ||
          t.status === 'cancelled'
      ),
    [allTasks]
  )

  const activeCount = useMemo(
    () => allTasks.filter((t) => isActiveStatus(t.status)).length,
    [allTasks]
  )
  const hasActiveWork = activeCount > 0
  const needsAttentionCount = attentionTasks.length

  // Bounded polling ONLY when panel is open OR work is actively waiting/working, and tab is visible.
  useEffect(() => {
    const shouldPoll = isPanelOpen || hasActiveWork
    if (!shouldPoll) return

    let timer: ReturnType<typeof setInterval> | null = null

    const startTimer = () => {
      if (timer !== null) return
      if (typeof document !== 'undefined' && document.hidden) return
      timer = setInterval(() => {
        if (typeof document !== 'undefined' && document.hidden) return
        void refresh()
      }, UNIFIED_ACTIVITY_POLL_INTERVAL_MS)
    }

    const stopTimer = () => {
      if (timer !== null) {
        clearInterval(timer)
        timer = null
      }
    }

    const handleVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.hidden) {
        stopTimer()
      } else {
        void refresh()
        startTimer()
      }
    }

    startTimer()
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibilityChange)
    }

    return () => {
      stopTimer()
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibilityChange)
      }
    }
  }, [isPanelOpen, hasActiveWork, refresh])

  const runAction = useCallback(
    async (taskId: UnifiedActivityTaskKind, action: UnifiedActivityAction) => {
      const api = apiRef.current
      const task = taskMap[taskId]
      if (!api || !task) return

      setActionError(null)
      setPendingActionTaskId(taskId)

      try {
        switch (taskId) {
          case 'scan': {
            if (typeof task.jobId !== 'number') return
            if (action === 'pause' && typeof api.pauseScan === 'function') {
              await api.pauseScan(task.jobId)
            } else if (action === 'resume' && typeof api.resumeScan === 'function') {
              await api.resumeScan(task.jobId)
            } else if (action === 'cancel' && typeof api.cancelScan === 'function') {
              await api.cancelScan(task.jobId)
            }
            break
          }
          case 'import': {
            const req = typeof task.jobId === 'string' ? { jobId: task.jobId } : undefined
            if (action === 'pause' && typeof api.pauseImport === 'function') {
              await api.pauseImport(req)
            } else if (action === 'resume' && typeof api.resumeImport === 'function') {
              await api.resumeImport(req)
            } else if (action === 'cancel' && typeof api.cancelImport === 'function') {
              await api.cancelImport(req)
            }
            break
          }
          case 'photo_metadata': {
            if (action === 'pause' && typeof api.pausePhotoMetadataExtraction === 'function') {
              await api.pausePhotoMetadataExtraction()
            } else if (
              action === 'resume' &&
              typeof api.resumePhotoMetadataExtraction === 'function'
            ) {
              await api.resumePhotoMetadataExtraction()
            } else if (
              action === 'cancel' &&
              typeof api.cancelPhotoMetadataExtraction === 'function'
            ) {
              await api.cancelPhotoMetadataExtraction()
            } else if (
              action === 'retry' &&
              typeof api.startPhotoMetadataExtraction === 'function'
            ) {
              await api.startPhotoMetadataExtraction({ retryFailed: true, retryUnavailable: true })
            }
            break
          }
          case 'photo_semantic': {
            if (action === 'pause' && typeof api.pauseSemanticIndexing === 'function') {
              await api.pauseSemanticIndexing()
            } else if (action === 'resume' && typeof api.resumeSemanticIndexing === 'function') {
              await api.resumeSemanticIndexing()
            } else if (action === 'cancel' && typeof api.cancelSemanticIndexing === 'function') {
              await api.cancelSemanticIndexing()
            } else if (action === 'retry' && typeof api.startSemanticIndexing === 'function') {
              await api.startSemanticIndexing()
            }
            break
          }
          case 'people': {
            if (action === 'pause' && typeof api.pausePeopleIndexing === 'function') {
              await api.pausePeopleIndexing()
            } else if (action === 'resume' && typeof api.resumePeopleIndexing === 'function') {
              await api.resumePeopleIndexing()
            } else if (action === 'cancel' && typeof api.cancelPeopleIndexing === 'function') {
              await api.cancelPeopleIndexing()
            } else if (action === 'retry' && typeof api.startPeopleIndexing === 'function') {
              await api.startPeopleIndexing()
            }
            break
          }
          case 'doc_extraction': {
            if (action === 'pause' && typeof api.pauseDocumentExtraction === 'function') {
              await api.pauseDocumentExtraction()
            } else if (action === 'resume' && typeof api.resumeDocumentExtraction === 'function') {
              await api.resumeDocumentExtraction()
            } else if (action === 'cancel' && typeof api.cancelDocumentExtraction === 'function') {
              await api.cancelDocumentExtraction()
            } else if (action === 'retry' && typeof api.startDocumentExtraction === 'function') {
              await api.startDocumentExtraction({ scope: 'all', retryFailed: true })
            }
            break
          }
          case 'doc_ocr': {
            if (action === 'pause' && typeof api.pauseDocumentOcr === 'function') {
              await api.pauseDocumentOcr()
            } else if (action === 'resume' && typeof api.resumeDocumentOcr === 'function') {
              await api.resumeDocumentOcr()
            } else if (action === 'cancel' && typeof api.cancelDocumentOcr === 'function') {
              await api.cancelDocumentOcr()
            } else if (action === 'retry' && typeof api.startDocumentOcr === 'function') {
              await api.startDocumentOcr({ scope: 'ocr_needed', retryFailed: true })
            }
            break
          }
          case 'doc_semantic': {
            if (action === 'pause' && typeof api.pauseDocumentSemanticIndexing === 'function') {
              await api.pauseDocumentSemanticIndexing()
            } else if (
              action === 'resume' &&
              typeof api.resumeDocumentSemanticIndexing === 'function'
            ) {
              await api.resumeDocumentSemanticIndexing()
            } else if (
              action === 'cancel' &&
              typeof api.cancelDocumentSemanticIndexing === 'function'
            ) {
              await api.cancelDocumentSemanticIndexing()
            } else if (
              action === 'retry' &&
              typeof api.startDocumentSemanticIndexing === 'function'
            ) {
              await api.startDocumentSemanticIndexing({ scope: 'unindexed_or_stale' })
            }
            break
          }
          case 'doc_classification': {
            if (action === 'pause' && typeof api.pauseDocumentClassification === 'function') {
              await api.pauseDocumentClassification()
            } else if (
              action === 'resume' &&
              typeof api.resumeDocumentClassification === 'function'
            ) {
              await api.resumeDocumentClassification()
            } else if (
              action === 'cancel' &&
              typeof api.cancelDocumentClassification === 'function'
            ) {
              await api.cancelDocumentClassification()
            } else if (
              action === 'retry' &&
              typeof api.startDocumentClassification === 'function'
            ) {
              await api.startDocumentClassification({ scope: 'unclassified_or_stale' })
            }
            break
          }
          case 'backup': {
            if (typeof task.jobId !== 'string') return
            if (action === 'pause' && typeof api.pauseBackup === 'function') {
              await api.pauseBackup(task.jobId)
            } else if (action === 'resume' && typeof api.resumeBackup === 'function') {
              await api.resumeBackup(task.jobId)
            } else if (action === 'cancel' && typeof api.cancelBackup === 'function') {
              await api.cancelBackup(task.jobId)
            }
            break
          }
          case 'backup_restore': {
            if (action === 'cancel' && typeof api.cancelBackupRestore === 'function') {
              await api.cancelBackupRestore(typeof task.jobId === 'string' ? task.jobId : undefined)
            }
            break
          }
          case 'catalog_recovery': {
            if (action === 'cancel' && typeof api.cancelCatalogRecovery === 'function') {
              await api.cancelCatalogRecovery(
                typeof task.jobId === 'string' ? task.jobId : undefined
              )
            }
            break
          }
          case 'video':
          case 'backup_verify':
            return
        }
        await refresh()
      } catch {
        if (mountedRef.current) {
          setActionError(`Could not ${action} ${task.title.toLowerCase()}. Please try again.`)
        }
      } finally {
        if (mountedRef.current) {
          setPendingActionTaskId(null)
        }
      }
    },
    [refresh, taskMap]
  )

  const togglePanel = useCallback(() => {
    setIsPanelOpen((prev) => !prev)
  }, [])

  const clearActionError = useCallback(() => {
    setActionError(null)
  }, [])

  return {
    tasks: allTasks,
    activeTasks,
    attentionTasks,
    recentTasks,
    activeCount,
    needsAttentionCount,
    hasActiveWork,
    isPanelOpen,
    setIsPanelOpen,
    togglePanel,
    refresh,
    runAction,
    pendingActionTaskId,
    actionError,
    clearActionError
  }
}
