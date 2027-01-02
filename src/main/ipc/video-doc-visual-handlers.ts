import { ipcMain } from 'electron'
import { join } from 'node:path'
import { z } from 'zod'
import { IPC_CHANNELS } from '../../shared/contracts/channels'
import { VideoPlaybackResultSchema, validatePayload } from '../../shared/validation/ipc-schemas'
import {
  DocVisualCancelOperationRequestSchema,
  DocVisualCoverageDtoSchema,
  DocVisualIndexPendingRequestSchema,
  DocVisualIndexPendingResponseSchema,
  DocVisualSearchRequestSchema,
  DocVisualSearchResponseSchema,
  VideoCancelOperationRequestSchema,
  VideoCheckIntegrityRequestSchema,
  VideoIndexPendingRequestSchema,
  VideoIndexPendingResponseSchema,
  VideoIntegrityReportDtoSchema,
  VideoPrepareDerivedPlaybackRequestSchema,
  VideoRecoverRequestSchema,
  VideoRecoveryHistoryRequestSchema,
  VideoRecoveryHistoryResponseSchema,
  VideoRecoveryRecordDtoSchema,
  VideoSearchRequestSchema,
  VideoSearchResponseSchema,
  VideoToolStatusResponseSchema,
  VideoVisualCoverageDtoSchema
} from '../../shared/validation/video-doc-visual-schemas'
import type { CatalogDatabase } from '../services/catalog/database'
import type { DocumentVisualSearchCoordinator } from '../services/documents/visual-search-coordinator'
import type { VideoPlaybackCoordinator } from '../services/video/coordinator'
import type { VideoRecoveryService } from '../services/video/video-recovery-service'
import type { VideoVisualIndexService } from '../services/video/video-visual-index-service'
import { getGlobalMainStallTracker } from '../services/observability/main-stall-tracker'
import type { SenderValidator } from './sender'

export interface RegisterVideoDocVisualHandlersOptions {
  readonly validateSender: SenderValidator
  readonly videoRecoveryService: VideoRecoveryService
  readonly videoVisualIndexService: VideoVisualIndexService
  readonly videoPlaybackCoordinator: VideoPlaybackCoordinator
  readonly documentVisualSearchCoordinator: DocumentVisualSearchCoordinator
  readonly catalog?: CatalogDatabase
  readonly userDataDir: string
}

export function registerVideoDocVisualHandlers(
  options: RegisterVideoDocVisualHandlersOptions
): void {
  const {
    validateSender,
    videoRecoveryService,
    videoVisualIndexService,
    videoPlaybackCoordinator,
    documentVisualSearchCoordinator,
    catalog,
    userDataDir
  } = options

  const assertAuthorized = (event: Parameters<SenderValidator>[0], channel: string): void => {
    if (!validateSender(event)) {
      throw new Error(`Unauthorized IPC sender for ${channel}`)
    }
  }

  const activeVideoSearches = new Map<string, AbortController>()
  const activeDocVisualSearches = new Map<string, AbortController>()
  const handleTracked = <Args extends unknown[], Result>(
    channel: string,
    fn: (event: Electron.IpcMainInvokeEvent, ...args: Args) => Promise<Result> | Result
  ): void => {
    ipcMain.handle(channel, async (event, ...args) => {
      assertAuthorized(event, channel)
      const endTrack = getGlobalMainStallTracker().begin(`ipc:${channel}`)
      try {
        return await fn(event, ...(args as Args))
      } finally {
        endTrack()
      }
    })
  }

  ipcMain.handle(IPC_CHANNELS.VIDEO_GET_TOOL_STATUS, async (event) => {
    assertAuthorized(event, IPC_CHANNELS.VIDEO_GET_TOOL_STATUS)
    const raw = await videoRecoveryService.getToolStatus()
    const validated = validatePayload(VideoToolStatusResponseSchema, raw)
    if (!validated.success) throw new Error(`Invalid VideoToolStatusResponse: ${validated.error}`)
    return validated.data
  })

  handleTracked(IPC_CHANNELS.VIDEO_CHECK_INTEGRITY, async (_event, payload: unknown) => {
    const parsed = validatePayload(VideoCheckIntegrityRequestSchema, payload)
    if (!parsed.success) throw new Error(`Invalid VideoCheckIntegrityRequest: ${parsed.error}`)
    const raw = await videoRecoveryService.checkIntegrity(parsed.data.locationId)
    const validated = validatePayload(VideoIntegrityReportDtoSchema, raw)
    if (!validated.success) throw new Error(`Invalid VideoIntegrityReportDto: ${validated.error}`)
    return validated.data
  })

  handleTracked(IPC_CHANNELS.VIDEO_RECOVER, async (_event, payload: unknown) => {
    const parsed = validatePayload(VideoRecoverRequestSchema, payload)
    if (!parsed.success) throw new Error(`Invalid VideoRecoverRequest: ${parsed.error}`)
    const raw = await videoRecoveryService.recoverVideo(
      parsed.data.locationId,
      parsed.data.mode,
      parsed.data.jobId
    )
    const validated = validatePayload(VideoRecoveryRecordDtoSchema, raw)
    if (!validated.success) throw new Error(`Invalid VideoRecoveryRecordDto: ${validated.error}`)
    return validated.data
  })

  ipcMain.handle(IPC_CHANNELS.VIDEO_GET_RECOVERY_HISTORY, async (event, payload: unknown) => {
    assertAuthorized(event, IPC_CHANNELS.VIDEO_GET_RECOVERY_HISTORY)
    const parsed = validatePayload(VideoRecoveryHistoryRequestSchema, payload)
    if (!parsed.success) throw new Error(`Invalid VideoRecoveryHistoryRequest: ${parsed.error}`)
    const raw = { records: videoRecoveryService.getRecoveryHistory(parsed.data.locationId) }
    const validated = validatePayload(VideoRecoveryHistoryResponseSchema, raw)
    if (!validated.success)
      throw new Error(`Invalid VideoRecoveryHistoryResponse: ${validated.error}`)
    return validated.data
  })

  ipcMain.handle(IPC_CHANNELS.VIDEO_CANCEL_OPERATION, async (event, payload: unknown) => {
    assertAuthorized(event, IPC_CHANNELS.VIDEO_CANCEL_OPERATION)
    const parsed = validatePayload(VideoCancelOperationRequestSchema, payload)
    if (!parsed.success) throw new Error(`Invalid VideoCancelOperationRequest: ${parsed.error}`)
    const { jobId } = parsed.data
    let raw: boolean
    if (jobId === 'video-search') {
      for (const controller of activeVideoSearches.values()) {
        controller.abort()
      }
      activeVideoSearches.clear()
      raw = true
    } else if (activeVideoSearches.has(jobId)) {
      activeVideoSearches.get(jobId)?.abort()
      activeVideoSearches.delete(jobId)
      raw = true
    } else {
      raw = videoRecoveryService.cancelOperation(jobId)
    }
    const validated = validatePayload(z.boolean(), raw)
    if (!validated.success) throw new Error(`Invalid cancel response: ${validated.error}`)
    return validated.data
  })

  ipcMain.handle(IPC_CHANNELS.VIDEO_GET_VISUAL_COVERAGE, async (event) => {
    assertAuthorized(event, IPC_CHANNELS.VIDEO_GET_VISUAL_COVERAGE)
    const raw = videoVisualIndexService.getCoverage()
    const validated = validatePayload(VideoVisualCoverageDtoSchema, raw)
    if (!validated.success) throw new Error(`Invalid VideoVisualCoverageDto: ${validated.error}`)
    return validated.data
  })

  handleTracked(IPC_CHANNELS.VIDEO_INDEX_PENDING, async (_event, payload: unknown) => {
    const parsed = validatePayload(VideoIndexPendingRequestSchema, payload ?? {})
    if (!parsed.success) throw new Error(`Invalid VideoIndexPendingRequest: ${parsed.error}`)
    videoVisualIndexService.resetIdentityRetryState()
    const raw = await videoVisualIndexService.indexPendingVideos({
      limit: parsed.data.limit,
      maxFramesPerVideo: parsed.data.maxFramesPerVideo
    })
    const validated = validatePayload(VideoIndexPendingResponseSchema, raw)
    if (!validated.success) throw new Error(`Invalid VideoIndexPendingResponse: ${validated.error}`)
    return validated.data
  })

  handleTracked(IPC_CHANNELS.VIDEO_SEARCH, async (_event, payload: unknown) => {
    const parsed = validatePayload(VideoSearchRequestSchema, payload)
    if (!parsed.success) throw new Error(`Invalid VideoSearchRequest: ${parsed.error}`)
    const requestKey = parsed.data.requestId ?? 'video-search'
    const isFreshQuery = (parsed.data.offset ?? 0) === 0
    if (isFreshQuery) {
      for (const controller of activeVideoSearches.values()) {
        controller.abort()
      }
      activeVideoSearches.clear()
    } else {
      activeVideoSearches.get(requestKey)?.abort()
    }
    const controller = new AbortController()
    activeVideoSearches.set(requestKey, controller)
    let res
    try {
      res = await videoVisualIndexService.searchVideos(parsed.data.query, {
        limit: parsed.data.limit,
        offset: parsed.data.offset,
        minScore: parsed.data.minScore,
        signal: controller.signal,
        selectedIdentityIds: parsed.data.selectedIdentityIds
      })
    } finally {
      if (activeVideoSearches.get(requestKey) === controller) {
        activeVideoSearches.delete(requestKey)
      }
    }
    const hydratedById = catalog
      ? catalog.getFileLocationsByIds(res.matches.map((m) => m.fileLocationId))
      : new Map()
    const raw = {
      modelReady: res.modelReady,
      totalCount: res.totalCount,
      offset: res.offset,
      limit: res.limit,
      hasMore: res.hasMore,
      cancelled: res.cancelled,
      dateBasisNotice: res.dateBasisNotice ?? null,
      pendingHashNotice: res.pendingHashNotice ?? null,
      ambiguousIdentities: res.ambiguousIdentities,
      coverage: videoVisualIndexService.getCoverage(),
      matches: res.matches.map((m) => {
        const record = hydratedById.get(m.fileLocationId)
        const mediaItem =
          record && record.category === 'photo'
            ? {
                id: record.id,
                sourceId: record.sourceId,
                originalPath: record.originalPath,
                fileName: record.fileName,
                extension: record.extension,
                category: 'photo' as const,
                mediaKind: record.mediaKind,
                videoContainer: record.videoContainer,
                videoCodec: record.videoCodec,
                audioCodec: record.audioCodec,
                videoDurationMs: record.videoDurationMs,
                videoDurationSource: record.videoDurationSource,
                videoWidthPx: record.videoWidthPx,
                videoHeightPx: record.videoHeightPx,
                videoStructureError: record.videoStructureError,
                discoveryObservationId: record.discoveryObservationId,
                byteSize: record.byteSize,
                filesystemBirthtimeMs: record.filesystemBirthtimeMs,
                filesystemMtimeMs: record.filesystemMtimeMs,
                inferredCaptureTimeMs: record.inferredCaptureTimeMs,
                firstDiscoveredAtMs: record.firstDiscoveredAtMs,
                lastSeenAtMs: record.lastSeenAtMs,
                activeHash: record.activeHash,
                activeHashVerifiedAtMs: record.activeHashVerifiedAtMs,
                rating: record.rating,
                flag: record.flag,
                isFavorite: record.isFavorite,
                annotationVersion: record.annotationVersion
              }
            : undefined
        return {
          fileLocationId: m.fileLocationId,
          originalFilename: m.originalFilename,
          originalPath: m.originalPath,
          durationMs: m.durationMs,
          durationSource: m.durationSource,
          bestTimestampMs: m.bestTimestampMs,
          matchReason: m.matchReason,
          score: m.score,
          dateSource: m.dateSource ?? null,
          inspectionState: m.inspectionState,
          ...(mediaItem ? { mediaItem } : {})
        }
      })
    }
    const validated = validatePayload(VideoSearchResponseSchema, raw)
    if (!validated.success) throw new Error(`Invalid VideoSearchResponse: ${validated.error}`)
    return validated.data
  })

  handleTracked(IPC_CHANNELS.VIDEO_PREPARE_DERIVED_PLAYBACK, async (_event, payload: unknown) => {
    const parsed = validatePayload(VideoPrepareDerivedPlaybackRequestSchema, payload)
    if (!parsed.success)
      throw new Error(`Invalid VideoPrepareDerivedPlaybackRequest: ${parsed.error}`)
    const record = await videoRecoveryService.ensureDerivedCopyAvailable(
      parsed.data.locationId,
      parsed.data.recoveryId
    )
    if (
      !record ||
      !record.derivedPath ||
      !record.derivedSha256 ||
      !record.derivedByteSize ||
      !record.decodeVerified
    ) {
      const errRes = {
        status: 'error' as const,
        locationId: parsed.data.locationId,
        reason: 'That recovered video copy could not be loaded or recreated from your vault.',
        canOpenInDefaultPlayer: false
      }
      const validated = validatePayload(VideoPlaybackResultSchema, errRes)
      if (!validated.success) throw new Error(`Invalid VideoPlaybackResult: ${validated.error}`)
      return validated.data
    }
    const raw = await videoPlaybackCoordinator.prepareDerivedPlayback({
      locationId: parsed.data.locationId,
      derivedPath: record.derivedPath,
      derivedMediaDir: join(userDataDir, 'derived-media'),
      expectedSha256: record.derivedSha256,
      expectedByteSize: record.derivedByteSize
    })
    const validated = validatePayload(VideoPlaybackResultSchema, raw)
    if (!validated.success) throw new Error(`Invalid VideoPlaybackResult: ${validated.error}`)
    return validated.data
  })

  ipcMain.handle(IPC_CHANNELS.DOC_VISUAL_GET_COVERAGE, async (event) => {
    assertAuthorized(event, IPC_CHANNELS.DOC_VISUAL_GET_COVERAGE)
    const raw = documentVisualSearchCoordinator.getCoverage()
    const validated = validatePayload(DocVisualCoverageDtoSchema, raw)
    if (!validated.success) throw new Error(`Invalid DocVisualCoverageDto: ${validated.error}`)
    return validated.data
  })

  handleTracked(IPC_CHANNELS.DOC_VISUAL_INDEX_PENDING, async (_event, payload: unknown) => {
    const parsed = validatePayload(DocVisualIndexPendingRequestSchema, payload ?? {})
    if (!parsed.success) throw new Error(`Invalid DocVisualIndexPendingRequest: ${parsed.error}`)
    const raw = await documentVisualSearchCoordinator.indexPendingDocuments({
      limit: parsed.data.limit
    })
    const validated = validatePayload(DocVisualIndexPendingResponseSchema, raw)
    if (!validated.success)
      throw new Error(`Invalid DocVisualIndexPendingResponse: ${validated.error}`)
    return validated.data
  })

  ipcMain.handle(IPC_CHANNELS.DOC_VISUAL_CANCEL_OPERATION, async (event, payload: unknown) => {
    assertAuthorized(event, IPC_CHANNELS.DOC_VISUAL_CANCEL_OPERATION)
    const parsed = validatePayload(DocVisualCancelOperationRequestSchema, payload)
    if (!parsed.success) throw new Error(`Invalid DocVisualCancelOperationRequest: ${parsed.error}`)
    const { jobId } = parsed.data
    let cancelled = false
    if (jobId === 'doc-visual-search') {
      cancelled = activeDocVisualSearches.size > 0
      for (const controller of activeDocVisualSearches.values()) {
        controller.abort()
      }
      activeDocVisualSearches.clear()
    } else if (activeDocVisualSearches.has(jobId)) {
      activeDocVisualSearches.get(jobId)?.abort()
      activeDocVisualSearches.delete(jobId)
      cancelled = true
    }
    const validated = validatePayload(z.boolean(), cancelled)
    if (!validated.success) throw new Error(`Invalid cancel response: ${validated.error}`)
    return validated.data
  })

  handleTracked(IPC_CHANNELS.DOC_VISUAL_SEARCH, async (_event, payload: unknown) => {
    const parsed = validatePayload(DocVisualSearchRequestSchema, payload)
    if (!parsed.success) throw new Error(`Invalid DocVisualSearchRequest: ${parsed.error}`)
    const requestKey = parsed.data.requestId ?? 'doc-visual-search'
    const isFreshQuery = (parsed.data.offset ?? 0) === 0
    if (isFreshQuery) {
      for (const controller of activeDocVisualSearches.values()) {
        controller.abort()
      }
      activeDocVisualSearches.clear()
    } else {
      activeDocVisualSearches.get(requestKey)?.abort()
    }
    const controller = new AbortController()
    activeDocVisualSearches.set(requestKey, controller)
    let res
    try {
      res = await documentVisualSearchCoordinator.searchByText(parsed.data.query, {
        limit: parsed.data.limit,
        offset: parsed.data.offset,
        minScore: parsed.data.minScore,
        signal: controller.signal
      })
    } finally {
      if (activeDocVisualSearches.get(requestKey) === controller) {
        activeDocVisualSearches.delete(requestKey)
      }
    }
    const raw = {
      modelReady: res.modelReady,
      totalCount: res.totalCount,
      offset: res.offset,
      limit: res.limit,
      hasMore: res.hasMore,
      cancelled: res.cancelled,
      coverage: res.coverage,
      matches: res.matches.map((m) => ({
        fileLocationId: m.fileLocationId,
        originalPath: m.originalPath,
        originalFilename: m.originalFilename,
        extension: m.extension,
        sourceKind: m.sourceKind,
        pageNumber: m.pageNumber,
        imageRef: m.imageRef,
        provenanceLabel: m.provenanceLabel
      }))
    }
    const validated = validatePayload(DocVisualSearchResponseSchema, raw)
    if (!validated.success) throw new Error(`Invalid DocVisualSearchResponse: ${validated.error}`)
    return validated.data
  })
}
