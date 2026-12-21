import { ipcMain } from 'electron'
import { z } from 'zod'
import { IPC_CHANNELS } from '../../shared/contracts/channels'
import { validatePayload } from '../../shared/validation/ipc-schemas'
import {
  DocVisualCoverageDtoSchema,
  DocVisualIndexPendingRequestSchema,
  DocVisualIndexPendingResponseSchema,
  DocVisualSearchRequestSchema,
  DocVisualSearchResponseSchema,
  VideoCancelOperationRequestSchema,
  VideoCheckIntegrityRequestSchema,
  VideoIntegrityReportDtoSchema,
  VideoRecoverRequestSchema,
  VideoRecoveryHistoryRequestSchema,
  VideoRecoveryHistoryResponseSchema,
  VideoRecoveryRecordDtoSchema,
  VideoToolStatusResponseSchema
} from '../../shared/validation/video-doc-visual-schemas'
import type { DocumentVisualSearchCoordinator } from '../services/documents/visual-search-coordinator'
import type { VideoRecoveryService } from '../services/video/video-recovery-service'
import type { SenderValidator } from './sender'

export interface RegisterVideoDocVisualHandlersOptions {
  readonly validateSender: SenderValidator
  readonly videoRecoveryService: VideoRecoveryService
  readonly documentVisualSearchCoordinator: DocumentVisualSearchCoordinator
}

export function registerVideoDocVisualHandlers(
  options: RegisterVideoDocVisualHandlersOptions
): void {
  const { validateSender, videoRecoveryService, documentVisualSearchCoordinator } = options

  const assertAuthorized = (event: Parameters<SenderValidator>[0], channel: string): void => {
    if (!validateSender(event)) {
      throw new Error(`Unauthorized IPC sender for ${channel}`)
    }
  }

  ipcMain.handle(IPC_CHANNELS.VIDEO_GET_TOOL_STATUS, async (event) => {
    assertAuthorized(event, IPC_CHANNELS.VIDEO_GET_TOOL_STATUS)
    const raw = await videoRecoveryService.getToolStatus()
    const validated = validatePayload(VideoToolStatusResponseSchema, raw)
    if (!validated.success) throw new Error(`Invalid VideoToolStatusResponse: ${validated.error}`)
    return validated.data
  })

  ipcMain.handle(IPC_CHANNELS.VIDEO_CHECK_INTEGRITY, async (event, payload: unknown) => {
    assertAuthorized(event, IPC_CHANNELS.VIDEO_CHECK_INTEGRITY)
    const parsed = validatePayload(VideoCheckIntegrityRequestSchema, payload)
    if (!parsed.success) throw new Error(`Invalid VideoCheckIntegrityRequest: ${parsed.error}`)
    const raw = await videoRecoveryService.checkIntegrity(parsed.data.locationId)
    const validated = validatePayload(VideoIntegrityReportDtoSchema, raw)
    if (!validated.success) throw new Error(`Invalid VideoIntegrityReportDto: ${validated.error}`)
    return validated.data
  })

  ipcMain.handle(IPC_CHANNELS.VIDEO_RECOVER, async (event, payload: unknown) => {
    assertAuthorized(event, IPC_CHANNELS.VIDEO_RECOVER)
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
    const raw = videoRecoveryService.cancelOperation(parsed.data.jobId)
    const validated = validatePayload(z.boolean(), raw)
    if (!validated.success) throw new Error(`Invalid cancel response: ${validated.error}`)
    return validated.data
  })

  ipcMain.handle(IPC_CHANNELS.DOC_VISUAL_GET_COVERAGE, async (event) => {
    assertAuthorized(event, IPC_CHANNELS.DOC_VISUAL_GET_COVERAGE)
    const raw = documentVisualSearchCoordinator.getCoverage()
    const validated = validatePayload(DocVisualCoverageDtoSchema, raw)
    if (!validated.success) throw new Error(`Invalid DocVisualCoverageDto: ${validated.error}`)
    return validated.data
  })

  ipcMain.handle(IPC_CHANNELS.DOC_VISUAL_INDEX_PENDING, async (event, payload: unknown) => {
    assertAuthorized(event, IPC_CHANNELS.DOC_VISUAL_INDEX_PENDING)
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

  ipcMain.handle(IPC_CHANNELS.DOC_VISUAL_SEARCH, async (event, payload: unknown) => {
    assertAuthorized(event, IPC_CHANNELS.DOC_VISUAL_SEARCH)
    const parsed = validatePayload(DocVisualSearchRequestSchema, payload)
    if (!parsed.success) throw new Error(`Invalid DocVisualSearchRequest: ${parsed.error}`)
    const res = await documentVisualSearchCoordinator.searchByText(parsed.data.query, {
      limit: parsed.data.limit,
      minScore: parsed.data.minScore
    })
    const raw = {
      modelReady: res.modelReady,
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
