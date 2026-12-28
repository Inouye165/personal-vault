import { z } from 'zod'
import { PhotoItemSchema, VideoDurationSourceSchema } from './ipc-schemas'

export const VideoToolCapabilitiesSchema = z.object({
  mediaInspection: z.boolean(),
  videoDecoding: z.boolean(),
  videoConversion: z.boolean(),
  videoRepair: z.boolean(),
  keyframeExtraction: z.boolean()
})

export const VideoToolStatusResponseSchema = z.object({
  available: z.boolean(),
  ffmpegVersion: z.string().nullable(),
  ffprobeVersion: z.string().nullable(),
  source: z.enum(['env', 'bundled', 'managed', 'dev_cache', 'path', 'none']),
  integrityVerified: z.boolean(),
  capabilities: VideoToolCapabilitiesSchema,
  plainSummary: z.string()
})
export type VideoToolStatusResponse = z.infer<typeof VideoToolStatusResponseSchema>

export const VideoCheckIntegrityRequestSchema = z.object({
  locationId: z.number().int().positive()
})

export const VideoIntegrityReportDtoSchema = z.object({
  locationId: z.number().int().positive(),
  detectedFormat: z.string(),
  extensionMismatch: z.boolean(),
  copyVerified: z.boolean(),
  containerReadable: z.boolean(),
  videoStreamDetected: z.boolean(),
  audioStreamDetected: z.boolean(),
  playbackSupported: z.boolean(),
  integrityLevel: z.enum(['not_checked', 'structure_only', 'full_decode']),
  reviewCategory: z.enum([
    'ready_to_play',
    'needs_attention',
    'unsupported_format',
    'possibly_damaged',
    'recovery_available',
    'recovered_copy'
  ]),
  plainSummary: z.string(),
  technicalDetail: z.string().nullable(),
  durationMs: z.number().nullable(),
  widthPx: z.number().nullable(),
  heightPx: z.number().nullable(),
  rotationDeg: z.number().nullable(),
  codecLabel: z.string().nullable(),
  checkedAtMs: z.number()
})
export type VideoIntegrityReportDto = z.infer<typeof VideoIntegrityReportDtoSchema>

export const VideoRecoveryModeSchema = z.enum(['remux', 'playable_copy', 'partial_recovery'])

export const VideoRecoverRequestSchema = z.object({
  locationId: z.number().int().positive(),
  mode: VideoRecoveryModeSchema,
  jobId: z.string().min(1).max(128).optional()
})

export const VideoRecoveryRecordDtoSchema = z.object({
  id: z.number().int().positive(),
  sourceLocationId: z.number().int().positive(),
  mode: VideoRecoveryModeSchema,
  status: z.enum([
    'recovered',
    'playable_copy_created',
    'partial_recovery',
    'unsupported_format',
    'unable_to_recover',
    'ffmpeg_unavailable',
    'cancelled'
  ]),
  derivedPath: z.string().nullable(),
  derivedSha256: z.string().nullable(),
  derivedByteSize: z.number().nullable(),
  durationMs: z.number().nullable(),
  widthPx: z.number().nullable(),
  heightPx: z.number().nullable(),
  videoStreamPreserved: z.boolean().nullable(),
  audioStreamPreserved: z.boolean().nullable(),
  decodeVerified: z.boolean(),
  comparisonNotes: z.string().nullable(),
  plainSummary: z.string(),
  technicalDetail: z.string().nullable(),
  createdAtMs: z.number(),
  matchesCurrentFile: z.boolean().optional()
})
export type VideoRecoveryRecordDto = z.infer<typeof VideoRecoveryRecordDtoSchema>

export const VideoRecoveryHistoryRequestSchema = z.object({
  locationId: z.number().int().positive()
})

export const VideoRecoveryHistoryResponseSchema = z.object({
  records: z.array(VideoRecoveryRecordDtoSchema)
})
export type VideoRecoveryHistoryResponse = z.infer<typeof VideoRecoveryHistoryResponseSchema>

export const VideoCancelOperationRequestSchema = z.object({
  jobId: z.string().min(1).max(128)
})

export const DocVisualCoverageDtoSchema = z.object({
  totalCandidates: z.number().int().nonnegative(),
  indexedDocuments: z.number().int().nonnegative(),
  pendingDocuments: z.number().int().nonnegative(),
  totalEmbeddings: z.number().int().nonnegative()
})
export type DocVisualCoverageDto = z.infer<typeof DocVisualCoverageDtoSchema>

export const DocVisualIndexPendingRequestSchema = z.object({
  limit: z.number().int().min(1).max(100).optional()
})

export const DocVisualIndexPendingResponseSchema = z.object({
  processedDocuments: z.number().int().nonnegative(),
  indexedDocuments: z.number().int().nonnegative(),
  skippedDocuments: z.number().int().nonnegative(),
  truncatedDocuments: z.number().int().nonnegative(),
  embeddingsStored: z.number().int().nonnegative(),
  modelReady: z.boolean(),
  coverage: DocVisualCoverageDtoSchema
})
export type DocVisualIndexPendingResponse = z.infer<typeof DocVisualIndexPendingResponseSchema>

export const DocVisualCancelOperationRequestSchema = z
  .object({
    jobId: z.string().min(1).max(128)
  })
  .strict()

export const DocVisualSearchRequestSchema = z
  .object({
    query: z.string().min(1).max(500),
    limit: z.number().int().min(1).max(100).optional(),
    offset: z.number().int().min(0).max(100_000).optional(),
    minScore: z.number().min(-1).max(1).optional(),
    requestId: z.string().min(1).max(128).optional()
  })
  .strict()

export const DocVisualSearchMatchDtoSchema = z.object({
  fileLocationId: z.number().int().positive(),
  originalPath: z.string(),
  originalFilename: z.string(),
  extension: z.string(),
  sourceKind: z.enum(['pdf_page', 'docx_image']),
  pageNumber: z.number().int().positive().nullable(),
  imageRef: z.string(),
  provenanceLabel: z.string()
})
export type DocVisualSearchMatchDto = z.infer<typeof DocVisualSearchMatchDtoSchema>

export const DocVisualSearchResponseSchema = z.object({
  modelReady: z.boolean(),
  matches: z.array(DocVisualSearchMatchDtoSchema),
  totalCount: z.number().int().nonnegative().optional(),
  offset: z.number().int().nonnegative().optional(),
  limit: z.number().int().positive().optional(),
  hasMore: z.boolean().optional(),
  cancelled: z.boolean().optional(),
  coverage: DocVisualCoverageDtoSchema
})
export type DocVisualSearchResponse = z.infer<typeof DocVisualSearchResponseSchema>

export const VideoVisualCoverageDtoSchema = z.object({
  totalVideos: z.number().int().nonnegative(),
  indexedVideos: z.number().int().nonnegative(),
  pendingVideos: z.number().int().nonnegative(),
  totalKeyframes: z.number().int().nonnegative(),
  pendingIdentityVideos: z.number().int().nonnegative().default(0),
  failedIdentityVideos: z.number().int().nonnegative().default(0),
  pendingHumanVideos: z.number().int().nonnegative().default(0),
  pendingPetVideos: z.number().int().nonnegative().default(0),
  unhashedVideoCount: z.number().int().nonnegative().optional()
})
export type VideoVisualCoverageDto = z.infer<typeof VideoVisualCoverageDtoSchema>

export const VideoIndexPendingRequestSchema = z.object({
  limit: z.number().int().min(1).max(50).optional(),
  maxFramesPerVideo: z.number().int().min(1).max(12).optional()
})

export const VideoIndexPendingResponseSchema = z.object({
  processedVideos: z.number().int().nonnegative(),
  indexedVideos: z.number().int().nonnegative(),
  skippedVideos: z.number().int().nonnegative(),
  keyframesStored: z.number().int().nonnegative(),
  duplicatesSuppressed: z.number().int().nonnegative(),
  toolsAvailable: z.boolean(),
  modelReady: z.boolean(),
  coverage: VideoVisualCoverageDtoSchema
})
export type VideoIndexPendingResponse = z.infer<typeof VideoIndexPendingResponseSchema>

export const VideoSearchRequestSchema = z
  .object({
    query: z.string().min(1).max(500),
    limit: z.number().int().min(1).max(100).optional(),
    offset: z.number().int().min(0).max(100_000).optional(),
    minScore: z.number().min(-1).max(1).optional(),
    requestId: z.string().min(1).max(128).optional(),
    selectedIdentityIds: z.array(z.string().min(1).max(128)).max(20).optional()
  })
  .strict()

export const VideoAmbiguousIdentityCandidateSchema = z.object({
  identityId: z.string().min(1),
  displayName: z.string(),
  species: z.string(),
  videoCount: z.number().int().nonnegative(),
  distinguishingHint: z.string()
})
export type VideoAmbiguousIdentityCandidate = z.infer<typeof VideoAmbiguousIdentityCandidateSchema>

export const VideoAmbiguousIdentityGroupSchema = z.object({
  term: z.string(),
  candidates: z.array(VideoAmbiguousIdentityCandidateSchema)
})
export type VideoAmbiguousIdentityGroup = z.infer<typeof VideoAmbiguousIdentityGroupSchema>

export const VideoSearchMatchDtoSchema = z.object({
  fileLocationId: z.number().int().positive(),
  originalFilename: z.string(),
  originalPath: z.string(),
  durationMs: z.number().nullable(),
  durationSource: VideoDurationSourceSchema.optional(),
  bestTimestampMs: z.number().nullable(),
  matchReason: z.string(),
  score: z.number().optional(),
  dateSource: z.enum(['capture_date', 'filesystem_mtime_fallback']).nullable().optional(),
  inspectionState: z
    .enum(['not_checked', 'healthy', 'needs_attention', 'damaged', 'unsupported'])
    .optional(),
  mediaItem: PhotoItemSchema.optional()
})
export type VideoSearchMatchDto = z.infer<typeof VideoSearchMatchDtoSchema>

export const VideoSearchResponseSchema = z.object({
  modelReady: z.boolean(),
  matches: z.array(VideoSearchMatchDtoSchema),
  totalCount: z.number().int().nonnegative().optional(),
  offset: z.number().int().nonnegative().optional(),
  limit: z.number().int().positive().optional(),
  hasMore: z.boolean().optional(),
  cancelled: z.boolean().optional(),
  dateBasisNotice: z.string().nullable().optional(),
  pendingHashNotice: z.string().nullable().optional(),
  ambiguousIdentities: z.array(VideoAmbiguousIdentityGroupSchema).optional(),
  coverage: VideoVisualCoverageDtoSchema.optional()
})
export type VideoSearchResponse = z.infer<typeof VideoSearchResponseSchema>

export const VideoPrepareDerivedPlaybackRequestSchema = z.object({
  locationId: z.number().int().positive(),
  recoveryId: z.number().int().positive()
})
