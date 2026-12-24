import { z } from 'zod'

export const IdentityKindSchema = z.enum(['person', 'pet'])
export type IdentityKind = z.infer<typeof IdentityKindSchema>

export const IdentitySpeciesSchema = z.string().trim().min(1).max(40)
export type IdentitySpecies = z.infer<typeof IdentitySpeciesSchema>

export const BirthdayPrecisionSchema = z.enum(['exact', 'approximate', 'year', 'unknown'])
export type BirthdayPrecision = z.infer<typeof BirthdayPrecisionSchema>

export const BirthdaySpecSchema = z.object({
  precision: BirthdayPrecisionSchema,
  isoDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .nullable()
    .optional(),
  year: z.number().int().min(1800).max(2100).nullable().optional(),
  windowDays: z.number().int().min(1).max(3650).nullable().optional()
})
export type BirthdaySpec = z.infer<typeof BirthdaySpecSchema>

export const NormalizedBboxSchema = z.object({
  x: z.number().min(0).max(1),
  y: z.number().min(0).max(1),
  w: z.number().positive().max(1),
  h: z.number().positive().max(1)
})
export type NormalizedBbox = z.infer<typeof NormalizedBboxSchema>

export const IdentityFilterSchema = z.enum([
  'everyone',
  'people',
  'pets',
  'unnamed',
  'needs_review'
])
export type IdentityFilter = z.infer<typeof IdentityFilterSchema>

export const IdentitySortOrderSchema = z.enum(['oldest_first', 'newest_first'])
export type IdentitySortOrder = z.infer<typeof IdentitySortOrderSchema>

export const IdentityAssignmentStateSchema = z.enum([
  'confirmed',
  'auto_matched',
  'needs_review',
  'unknown'
])
export type IdentityAssignmentState = z.infer<typeof IdentityAssignmentStateSchema>

export const IdentitySubjectKindSchema = z.enum(['human_face', 'pet', 'manual'])
export type IdentitySubjectKind = z.infer<typeof IdentitySubjectKindSchema>

export const IdentityAliasDtoSchema = z.object({
  id: z.number().int().positive(),
  alias: z.string().min(1)
})
export type IdentityAliasDto = z.infer<typeof IdentityAliasDtoSchema>

export const IdentityRelationshipDtoSchema = z.object({
  id: z.number().int().positive(),
  relatedToIdentityId: z.string().nullable(),
  relatedToName: z.string().nullable(),
  label: z.string().min(1)
})
export type IdentityRelationshipDto = z.infer<typeof IdentityRelationshipDtoSchema>

export const IdentitySummaryDtoSchema = z.object({
  id: z.string().min(1),
  kind: IdentityKindSchema,
  species: z.string().min(1),
  displayName: z.string().nullable(),
  isNamed: z.boolean(),
  birthday: BirthdaySpecSchema,
  deathDateIso: z.string().nullable(),
  preferredObservationId: z.string().nullable(),
  preferredFileLocationId: z.number().int().positive().nullable(),
  preferredBbox: NormalizedBboxSchema.nullable(),
  recognitionEnabled: z.boolean(),
  isHidden: z.boolean(),
  isIgnoredUnknown: z.boolean(),
  isPinned: z.boolean().optional(),
  lastViewedAtMs: z.number().int().nonnegative().nullable().optional(),
  photoCount: z.number().int().nonnegative(),
  confirmedCount: z.number().int().nonnegative(),
  needsReviewCount: z.number().int().nonnegative(),
  earliestCaptureDate: z.string().nullable(),
  latestCaptureDate: z.string().nullable(),
  createdAtMs: z.number().int().nonnegative(),
  updatedAtMs: z.number().int().nonnegative()
})
export type IdentitySummaryDto = z.infer<typeof IdentitySummaryDtoSchema>

export const IdentityDetailDtoSchema = IdentitySummaryDtoSchema.extend({
  mismatchedObservationCount: z.number().int().nonnegative().optional(),
  aliases: z.array(IdentityAliasDtoSchema),
  relationships: z.array(IdentityRelationshipDtoSchema)
})
export type IdentityDetailDto = z.infer<typeof IdentityDetailDtoSchema>

export const IdentityObservationDtoSchema = z.object({
  id: z.string().min(1),
  fileLocationId: z.number().int().positive(),
  discoveryObservationId: z.number().int().positive(),
  mediaKind: z.enum(['photo', 'video']),
  subjectKind: IdentitySubjectKindSchema,
  species: z.string().min(1),
  bbox: NormalizedBboxSchema,
  detectionSource: z.enum(['auto_detector', 'user_manual']),
  detectionConfidence: z.number().nullable(),
  qualityScore: z.number().nullable(),
  identityId: z.string().nullable(),
  identityName: z.string().nullable(),
  identityKind: IdentityKindSchema.nullable(),
  assignmentState: IdentityAssignmentStateSchema,
  suggestedIdentityId: z.string().nullable(),
  suggestedIdentityName: z.string().nullable(),
  suggestionScore: z.number().nullable(),
  suggestionReason: z.string().nullable(),
  clusterId: z.string().nullable(),
  createdAtMs: z.number().int().nonnegative(),
  updatedAtMs: z.number().int().nonnegative()
})
export type IdentityObservationDto = z.infer<typeof IdentityObservationDtoSchema>

export const IdentityPhotoItemDtoSchema = z.object({
  fileLocationId: z.number().int().positive(),
  observationId: z.string().min(1),
  fileName: z.string().min(1),
  originalPath: z.string().min(1),
  byteSize: z.number().int().nonnegative(),
  filesystemMtimeMs: z.number().nullable(),
  sha256: z.string().nullable(),
  captureDate: z.string().nullable(),
  captureDateDisplay: z.string().nullable(),
  dateSource: z.enum(['exif', 'user', 'unknown']),
  assignmentState: IdentityAssignmentStateSchema,
  bbox: NormalizedBboxSchema,
  species: z.string().min(1),
  identityId: z.string().nullable(),
  suggestedIdentityId: z.string().nullable(),
  suggestedIdentityName: z.string().nullable(),
  suggestionScore: z.number().nullable(),
  isFavorite: z.boolean().optional()
})
export type IdentityPhotoItemDto = z.infer<typeof IdentityPhotoItemDtoSchema>

export const PeopleListIdentitiesRequestSchema = z.object({
  filter: IdentityFilterSchema.optional(),
  query: z.string().max(120).optional(),
  includeHidden: z.boolean().optional(),
  offset: z.number().int().nonnegative().optional(),
  limit: z.number().int().min(1).max(200).optional()
})
export type PeopleListIdentitiesRequest = z.infer<typeof PeopleListIdentitiesRequestSchema>

export const PeopleListIdentitiesResponseSchema = z.object({
  items: z.array(IdentitySummaryDtoSchema),
  totalCount: z.number().int().nonnegative(),
  counts: z.object({
    everyone: z.number().int().nonnegative(),
    people: z.number().int().nonnegative(),
    pets: z.number().int().nonnegative(),
    unnamed: z.number().int().nonnegative(),
    needsReview: z.number().int().nonnegative()
  }),
  canUndo: z.boolean().optional()
})
export type PeopleListIdentitiesResponse = z.infer<typeof PeopleListIdentitiesResponseSchema>

export const PeopleIdentityIdRequestSchema = z.object({
  identityId: z.string().min(1).max(128)
})

export const PeopleGetIdentityDetailResponseSchema = z.object({
  identity: IdentityDetailDtoSchema.nullable()
})
export type PeopleGetIdentityDetailResponse = z.infer<typeof PeopleGetIdentityDetailResponseSchema>

export const PeopleCreateIdentityRequestSchema = z.object({
  kind: IdentityKindSchema,
  species: IdentitySpeciesSchema.optional(),
  displayName: z.string().trim().min(1).max(120).nullable().optional(),
  aliases: z.array(z.string().trim().min(1).max(120)).max(25).optional(),
  birthday: BirthdaySpecSchema.optional(),
  deathDateIso: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .nullable()
    .optional(),
  relationships: z
    .array(
      z.object({
        label: z.string().trim().min(1).max(80),
        relatedToIdentityId: z.string().min(1).max(128).nullable().optional()
      })
    )
    .max(25)
    .optional()
})
export type PeopleCreateIdentityRequest = z.infer<typeof PeopleCreateIdentityRequestSchema>

export const PeopleUpdateIdentityRequestSchema = z.object({
  identityId: z.string().min(1).max(128),
  kind: IdentityKindSchema.optional(),
  species: IdentitySpeciesSchema.optional(),
  displayName: z.string().trim().min(1).max(120).nullable().optional(),
  aliases: z.array(z.string().trim().min(1).max(120)).max(25).optional(),
  birthday: BirthdaySpecSchema.optional(),
  deathDateIso: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .nullable()
    .optional(),
  preferredObservationId: z.string().min(1).max(128).nullable().optional(),
  recognitionEnabled: z.boolean().optional(),
  isHidden: z.boolean().optional(),
  isIgnoredUnknown: z.boolean().optional(),
  isPinned: z.boolean().optional(),
  seedReferenceObservationId: z.string().min(1).max(128).optional()
})
export type PeopleUpdateIdentityRequest = z.infer<typeof PeopleUpdateIdentityRequestSchema>

export const PeopleAddRelationshipRequestSchema = z.object({
  identityId: z.string().min(1).max(128),
  label: z.string().trim().min(1).max(80),
  relatedToIdentityId: z.string().min(1).max(128).nullable().optional()
})
export type PeopleAddRelationshipRequest = z.infer<typeof PeopleAddRelationshipRequestSchema>

export const PeopleRemoveRelationshipRequestSchema = z.object({
  relationshipId: z.number().int().positive()
})

export const PeopleGetIdentityPhotosRequestSchema = z.object({
  identityId: z.string().min(1).max(128),
  sortOrder: IdentitySortOrderSchema.optional(),
  confirmedOnly: z.boolean().optional(),
  offset: z.number().int().nonnegative().optional(),
  limit: z.number().int().min(1).max(200).optional()
})
export type PeopleGetIdentityPhotosRequest = z.infer<typeof PeopleGetIdentityPhotosRequestSchema>

export const PeopleGetIdentityPhotosResponseSchema = z.object({
  datedPhotos: z.array(IdentityPhotoItemDtoSchema),
  unknownDatePhotos: z.array(IdentityPhotoItemDtoSchema),
  totalDatedCount: z.number().int().nonnegative(),
  totalUnknownDateCount: z.number().int().nonnegative()
})
export type PeopleGetIdentityPhotosResponse = z.infer<typeof PeopleGetIdentityPhotosResponseSchema>

export const PeopleGetPhotoObservationsRequestSchema = z.object({
  fileLocationId: z.number().int().positive()
})

export const PeopleGetPhotoObservationsResponseSchema = z.object({
  fileLocationId: z.number().int().positive(),
  observations: z.array(IdentityObservationDtoSchema)
})
export type PeopleGetPhotoObservationsResponse = z.infer<
  typeof PeopleGetPhotoObservationsResponseSchema
>

export const PeopleCreateManualObservationRequestSchema = z.object({
  fileLocationId: z.number().int().positive(),
  subjectKind: IdentitySubjectKindSchema.optional(),
  species: IdentitySpeciesSchema,
  bbox: NormalizedBboxSchema,
  identityId: z.string().min(1).max(128).nullable().optional(),
  newIdentity: z
    .object({
      kind: IdentityKindSchema,
      species: IdentitySpeciesSchema.optional(),
      displayName: z.string().trim().min(1).max(120)
    })
    .optional()
})
export type PeopleCreateManualObservationRequest = z.infer<
  typeof PeopleCreateManualObservationRequestSchema
>

export const PeopleAssignObservationRequestSchema = z.object({
  observationId: z.string().min(1).max(128),
  action: z.enum(['confirm', 'reject', 'reassign', 'unassign', 'unsure']),
  identityId: z.string().min(1).max(128).nullable().optional(),
  newIdentity: z
    .object({
      kind: IdentityKindSchema,
      species: IdentitySpeciesSchema.optional(),
      displayName: z.string().trim().min(1).max(120)
    })
    .optional()
})
export type PeopleAssignObservationRequest = z.infer<typeof PeopleAssignObservationRequestSchema>

export const PeopleBulkConfirmRequestSchema = z.object({
  observationIds: z.array(z.string().min(1).max(128)).min(1).max(200),
  identityId: z.string().min(1).max(128)
})
export type PeopleBulkConfirmRequest = z.infer<typeof PeopleBulkConfirmRequestSchema>

export const PeopleMergeIdentitiesRequestSchema = z.object({
  sourceIdentityId: z.string().min(1).max(128),
  targetIdentityId: z.string().min(1).max(128),
  excludeObservationIds: z.array(z.string().min(1).max(128)).max(500).optional(),
  targetKind: IdentityKindSchema.optional(),
  targetSpecies: IdentitySpeciesSchema.optional()
})
export type PeopleMergeIdentitiesRequest = z.infer<typeof PeopleMergeIdentitiesRequestSchema>

export const PeoplePreviewMergeRequestSchema = z.object({
  sourceIdentityId: z.string().min(1).max(128),
  targetIdentityId: z.string().min(1).max(128),
  limit: z.number().int().min(1).max(500).optional()
})
export type PeoplePreviewMergeRequest = z.infer<typeof PeoplePreviewMergeRequestSchema>

export const PeoplePreviewMergeItemDtoSchema = z.object({
  observationId: z.string().min(1),
  fileLocationId: z.number().int().positive(),
  fileName: z.string().min(1),
  bbox: NormalizedBboxSchema,
  captureDate: z.string().nullable(),
  assignmentState: IdentityAssignmentStateSchema,
  subjectKind: IdentitySubjectKindSchema,
  alreadyInTarget: z.boolean()
})
export type PeoplePreviewMergeItemDto = z.infer<typeof PeoplePreviewMergeItemDtoSchema>

export const PeoplePreviewMergeResponseSchema = z.object({
  source: IdentityDetailDtoSchema,
  target: IdentityDetailDtoSchema,
  isCrossKind: z.boolean(),
  totalSourceObservations: z.number().int().nonnegative(),
  duplicatePhotoCount: z.number().int().nonnegative(),
  items: z.array(PeoplePreviewMergeItemDtoSchema)
})
export type PeoplePreviewMergeResponse = z.infer<typeof PeoplePreviewMergeResponseSchema>

export const PeopleReclassifyIdentityRequestSchema = z.object({
  identityId: z.string().min(1).max(128),
  kind: IdentityKindSchema,
  species: IdentitySpeciesSchema.optional()
})
export type PeopleReclassifyIdentityRequest = z.infer<typeof PeopleReclassifyIdentityRequestSchema>

export const PeopleGetAttentionItemsRequestSchema = z.object({
  limit: z.number().int().min(1).max(500).optional(),
  offset: z.number().int().nonnegative().optional()
})
export type PeopleGetAttentionItemsRequest = z.infer<typeof PeopleGetAttentionItemsRequestSchema>

export const PeopleAttentionItemDtoSchema = z.object({
  fileLocationId: z.number().int().positive(),
  fileName: z.string().min(1),
  originalPath: z.string().min(1),
  status: z.enum(['error', 'unsupported']),
  errorCode: z.string().nullable(),
  errorMessage: z.string().nullable(),
  analyzedAtMs: z.number().int().nonnegative()
})
export type PeopleAttentionItemDto = z.infer<typeof PeopleAttentionItemDtoSchema>

export const PeopleGetAttentionItemsResponseSchema = z.object({
  items: z.array(PeopleAttentionItemDtoSchema),
  totalCount: z.number().int().nonnegative()
})
export type PeopleGetAttentionItemsResponse = z.infer<typeof PeopleGetAttentionItemsResponseSchema>

export const PeopleSplitObservationsRequestSchema = z.object({
  observationIds: z.array(z.string().min(1).max(128)).min(1).max(500),
  kind: IdentityKindSchema,
  species: IdentitySpeciesSchema.optional(),
  displayName: z.string().trim().min(1).max(120).nullable().optional()
})
export type PeopleSplitObservationsRequest = z.infer<typeof PeopleSplitObservationsRequestSchema>

export const PeopleActionResponseSchema = z.object({
  success: z.boolean(),
  identity: IdentityDetailDtoSchema.nullable().optional(),
  observation: IdentityObservationDtoSchema.nullable().optional(),
  updatedSuggestionsCount: z.number().int().nonnegative().optional(),
  summary: z.string().optional(),
  canUndo: z.boolean().optional(),
  error: z.string().optional()
})
export type PeopleActionResponse = z.infer<typeof PeopleActionResponseSchema>

export const PeopleUndoResponseSchema = z.object({
  undone: z.boolean(),
  summary: z.string().nullable(),
  canUndo: z.boolean().optional(),
  error: z.string().optional()
})
export type PeopleUndoResponse = z.infer<typeof PeopleUndoResponseSchema>

export const PeopleLookupByNameRequestSchema = z.object({
  query: z.string().trim().min(1).max(120),
  limit: z.number().int().min(1).max(20).optional()
})
export type PeopleLookupByNameRequest = z.infer<typeof PeopleLookupByNameRequestSchema>

export const PeopleLookupMatchDtoSchema = IdentitySummaryDtoSchema.extend({
  matchedAlias: z.string().nullable()
})
export type PeopleLookupMatchDto = z.infer<typeof PeopleLookupMatchDtoSchema>

export const PeopleLookupByNameResponseSchema = z.object({
  items: z.array(PeopleLookupMatchDtoSchema)
})
export type PeopleLookupByNameResponse = z.infer<typeof PeopleLookupByNameResponseSchema>

export const PeopleGetReviewQueueRequestSchema = z.object({
  identityId: z.string().min(1).max(128).optional(),
  kind: IdentityKindSchema.optional(),
  offset: z.number().int().nonnegative().optional(),
  limit: z.number().int().min(1).max(100).optional()
})
export type PeopleGetReviewQueueRequest = z.infer<typeof PeopleGetReviewQueueRequestSchema>

export const PeopleReviewQueueItemSchema = z.object({
  observation: IdentityObservationDtoSchema,
  fileName: z.string().min(1),
  originalPath: z.string().min(1),
  captureDateDisplay: z.string().nullable()
})
export type PeopleReviewQueueItem = z.infer<typeof PeopleReviewQueueItemSchema>

export const PeopleGetReviewQueueResponseSchema = z.object({
  items: z.array(PeopleReviewQueueItemSchema),
  totalCount: z.number().int().nonnegative()
})
export type PeopleGetReviewQueueResponse = z.infer<typeof PeopleGetReviewQueueResponseSchema>

export const PeopleSetPhotoDateRequestSchema = z.object({
  fileLocationId: z.number().int().positive(),
  datePrecision: z.enum(['exact', 'month', 'year', 'range', 'unreliable_exif']),
  dateFrom: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .nullable()
    .optional(),
  dateTo: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .nullable()
    .optional(),
  displayLabel: z.string().trim().max(120).nullable().optional(),
  note: z.string().trim().max(300).nullable().optional()
})
export type PeopleSetPhotoDateRequest = z.infer<typeof PeopleSetPhotoDateRequestSchema>

export const PeopleGetPortraitRequestSchema = z.object({
  fileLocationId: z.number().int().positive(),
  bbox: NormalizedBboxSchema,
  sizePx: z.number().int().min(64).max(512).optional()
})
export type PeopleGetPortraitRequest = z.infer<typeof PeopleGetPortraitRequestSchema>

export const PeopleGetPortraitResponseSchema = z.object({
  status: z.enum(['ok', 'unsupported', 'unavailable', 'error']),
  dataUrl: z.string().nullable(),
  error: z.string().optional()
})
export type PeopleGetPortraitResponse = z.infer<typeof PeopleGetPortraitResponseSchema>

// Stage 3 & Stage 4: Model Provisioning & Recognition Job Schemas
export const PeopleModelStateSchema = z.enum([
  'unprovisioned',
  'downloading',
  'verifying',
  'ready',
  'error'
])
export type PeopleModelState = z.infer<typeof PeopleModelStateSchema>

export const PeopleModelStatusSchema = z.object({
  state: PeopleModelStateSchema,
  humanReady: z.boolean(),
  petReady: z.boolean(),
  totalBytes: z.number().int().nonnegative(),
  downloadedBytes: z.number().int().nonnegative(),
  installDir: z.string().nullable(),
  executionProvider: z.enum(['auto', 'dml', 'cpu']),
  activeProviderDescription: z.string().nullable(),
  error: z.string().nullable(),
  details: z.object({
    humanModelLabel: z.string(),
    petModelLabel: z.string(),
    experimentalPetNote: z.string()
  })
})
export type PeopleModelStatusDto = z.infer<typeof PeopleModelStatusSchema>

export const PeopleJobStatusSchema = z.enum([
  'idle',
  'running',
  'paused',
  'cancelled',
  'interrupted',
  'failed',
  'completed'
])
export type PeopleJobStatus = z.infer<typeof PeopleJobStatusSchema>

export const PeopleRecognitionProgressSchema = z.object({
  jobId: z.string().nullable(),
  status: PeopleJobStatusSchema,
  scopeMode: z.enum(['all', 'human', 'pet', 'incremental']).nullable(),
  totalPhotos: z.number().int().nonnegative(),
  processedPhotos: z.number().int().nonnegative(),
  reusedPhotos: z.number().int().nonnegative(),
  analyzedPhotos: z.number().int().nonnegative(),
  unsupportedPhotos: z.number().int().nonnegative(),
  failedPhotos: z.number().int().nonnegative(),
  detectedFaces: z.number().int().nonnegative(),
  detectedPets: z.number().int().nonnegative(),
  coverageAnalyzed: z.number().int().nonnegative(),
  coverageTotalEligible: z.number().int().nonnegative(),
  executionProviderUsed: z.string().nullable(),
  errorMessage: z.string().nullable(),
  updatedAtMs: z.number().int().nonnegative()
})
export type PeopleRecognitionProgressDto = z.infer<typeof PeopleRecognitionProgressSchema>

export const PeopleStartRecognitionRequestSchema = z.object({
  scopeMode: z.enum(['all', 'human', 'pet', 'incremental']).optional(),
  preferGpu: z.boolean().optional()
})
export type PeopleStartRecognitionRequest = z.infer<typeof PeopleStartRecognitionRequestSchema>

export const PeopleSetExecutionPrefRequestSchema = z.object({
  executionProvider: z.enum(['auto', 'dml', 'cpu'])
})
export type PeopleSetExecutionPrefRequest = z.infer<typeof PeopleSetExecutionPrefRequestSchema>

// --- Stage 7: Life Story, Watch Them Grow, Then & Now & Slideshow ---

export const LifeStoryViewModeSchema = z.enum(['timeline', 'milestones', 'then_and_now'])
export type LifeStoryViewMode = z.infer<typeof LifeStoryViewModeSchema>

export const LifeStoryGroupingSchema = z.enum([
  'earliest',
  'latest',
  'year',
  'month',
  'age',
  'life_stage'
])
export type LifeStoryGrouping = z.infer<typeof LifeStoryGroupingSchema>

export const LifeStoryPreferencesSchema = z.object({
  viewMode: LifeStoryViewModeSchema,
  grouping: LifeStoryGroupingSchema,
  confirmedOnly: z.boolean(),
  dateFrom: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .nullable(),
  dateTo: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .nullable(),
  ageMinMonths: z.number().int().min(0).max(2400).nullable(),
  ageMaxMonths: z.number().int().min(0).max(2400).nullable(),
  slideshowIntervalMs: z.number().int().min(1000).max(30_000),
  slideshowRepeat: z.boolean(),
  slideshowShowCaptions: z.boolean()
})
export type LifeStoryPreferencesDto = z.infer<typeof LifeStoryPreferencesSchema>

export const LifeStoryPhotoSchema = z.object({
  observationId: z.string().min(1),
  fileLocationId: z.number().int().positive(),
  fileName: z.string().min(1),
  originalPath: z.string().min(1),
  mediaKind: z.enum(['photo', 'video']),
  byteSize: z.number().int().nonnegative(),
  mtimeMs: z.number().nullable(),
  bbox: NormalizedBboxSchema,
  assignmentState: z.enum(['confirmed', 'auto_matched']),
  isFavorite: z.boolean(),
  rating: z.number().int().min(1).max(5).nullable(),
  flag: z.enum(['none', 'pick', 'reject']),
  captureDate: z.string().nullable(),
  captureDateDisplay: z.string().nullable(),
  dateSource: z.enum(['exif', 'user_exact', 'user_approx', 'unreliable_exif', 'unknown']),
  ageMonths: z.number().nullable(),
  ageLabel: z.string().nullable(),
  lifeStage: z.string().nullable(),
  displayWidthPx: z.number().int().positive().nullable(),
  displayHeightPx: z.number().int().positive().nullable(),
  qualityScore: z.number().nullable(),
  detectionConfidence: z.number().nullable()
})
export type LifeStoryPhotoDto = z.infer<typeof LifeStoryPhotoSchema>

export const LifeStoryGroupSchema = z.object({
  key: z.string().min(1),
  label: z.string().min(1),
  photos: z.array(LifeStoryPhotoSchema)
})
export type LifeStoryGroupDto = z.infer<typeof LifeStoryGroupSchema>

export const LifeStoryGapSchema = z.object({
  fromDate: z.string(),
  toDate: z.string(),
  daysApart: z.number().int().nonnegative(),
  label: z.string()
})
export type LifeStoryGapDto = z.infer<typeof LifeStoryGapSchema>

export const MilestoneSlotSchema = z.object({
  slotKey: z.string().min(1),
  slotLabel: z.string().min(1),
  selected: LifeStoryPhotoSchema,
  selectionReason: z.string().min(1),
  isManualOverride: z.boolean(),
  candidateCount: z.number().int().positive(),
  alternatives: z.array(LifeStoryPhotoSchema)
})
export type MilestoneSlotDto = z.infer<typeof MilestoneSlotSchema>

export const PeopleGetLifeStoryRequestSchema = z
  .object({
    identityId: z.string().min(1).max(128),
    confirmedOnly: z.boolean().optional(),
    grouping: LifeStoryGroupingSchema.optional(),
    dateFrom: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .nullable()
      .optional(),
    dateTo: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .nullable()
      .optional(),
    ageMinMonths: z.number().int().min(0).max(2400).nullable().optional(),
    ageMaxMonths: z.number().int().min(0).max(2400).nullable().optional()
  })
  .strict()
export type PeopleGetLifeStoryRequest = z.infer<typeof PeopleGetLifeStoryRequestSchema>

export const PeopleGetLifeStoryResponseSchema = z.object({
  identityId: z.string().min(1),
  displayName: z.string(),
  kind: IdentityKindSchema,
  species: IdentitySpeciesSchema,
  birthday: BirthdaySpecSchema,
  preferences: LifeStoryPreferencesSchema,
  datedPhotos: z.array(LifeStoryPhotoSchema),
  unknownDatePhotos: z.array(LifeStoryPhotoSchema),
  groups: z.array(LifeStoryGroupSchema),
  milestones: z.array(MilestoneSlotSchema),
  excludedMilestoneFileIds: z.array(z.number().int().positive()),
  gaps: z.array(LifeStoryGapSchema),
  thenAndNowDefault: z
    .object({
      thenPhoto: LifeStoryPhotoSchema.nullable(),
      nowPhoto: LifeStoryPhotoSchema.nullable(),
      spanLabel: z.string().nullable()
    })
    .nullable(),
  coverageNotice: z.string().nullable()
})
export type PeopleGetLifeStoryResponse = z.infer<typeof PeopleGetLifeStoryResponseSchema>

export const PeopleUpdateLifeStoryPrefsRequestSchema = z
  .object({
    identityId: z.string().min(1).max(128),
    viewMode: LifeStoryViewModeSchema.optional(),
    grouping: LifeStoryGroupingSchema.optional(),
    confirmedOnly: z.boolean().optional(),
    dateFrom: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .nullable()
      .optional(),
    dateTo: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .nullable()
      .optional(),
    ageMinMonths: z.number().int().min(0).max(2400).nullable().optional(),
    ageMaxMonths: z.number().int().min(0).max(2400).nullable().optional(),
    slideshowIntervalMs: z.number().int().min(1000).max(30_000).optional(),
    slideshowRepeat: z.boolean().optional(),
    slideshowShowCaptions: z.boolean().optional()
  })
  .strict()
export type PeopleUpdateLifeStoryPrefsRequest = z.infer<
  typeof PeopleUpdateLifeStoryPrefsRequestSchema
>

export const PeopleSetMilestoneOverrideRequestSchema = z
  .object({
    identityId: z.string().min(1).max(128),
    action: z.enum(['select', 'exclude', 'restore_slot', 'restore_all']),
    slotKey: z.string().min(1).max(64).optional(),
    fileLocationId: z.number().int().positive().optional()
  })
  .strict()
export type PeopleSetMilestoneOverrideRequest = z.infer<
  typeof PeopleSetMilestoneOverrideRequestSchema
>
