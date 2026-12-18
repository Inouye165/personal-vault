import { z } from 'zod'
import { DocumentSummaryItemSchema } from './document-schemas'
import { PhotoItemSchema } from './ipc-schemas'
import { IdentitySummaryDtoSchema } from './people-ipc-schemas'

export const HomeLibraryStateSchema = z.enum([
  'empty',
  'scanning',
  'catalog_only',
  'populated',
  'unavailable_sources',
  'recovered'
])
export type HomeLibraryState = z.infer<typeof HomeLibraryStateSchema>

export const HomeBackupStatusStateSchema = z.enum([
  'not_configured',
  'in_progress',
  'needs_attention',
  'catalog_only_warning',
  'partial_unprotected',
  'protected'
])
export type HomeBackupStatusState = z.infer<typeof HomeBackupStatusStateSchema>

export const HomeBackupStatusSchema = z.object({
  state: HomeBackupStatusStateSchema,
  headline: z.string().min(1),
  detail: z.string().min(1),
  actionLabel: z.string().min(1),
  catalogedItemCount: z.number().int().nonnegative(),
  verifiedVaultCopyCount: z.number().int().nonnegative(),
  backedUpVaultCopyCount: z.number().int().nonnegative(),
  unprotectedItemCount: z.number().int().nonnegative(),
  lastVerifiedAtMs: z.number().int().nonnegative().nullable(),
  hasConfiguredDestination: z.boolean(),
  activeJobProgressText: z.string().nullable()
})
export type HomeBackupStatusDto = z.infer<typeof HomeBackupStatusSchema>

export const HomeSuggestionKindSchema = z.enum([
  'unavailable_source',
  'backup_attention',
  'backup_unprotected',
  'review_people_matches',
  'name_discovered_people',
  'finish_search_setup',
  'unprocessed_media'
])
export type HomeSuggestionKind = z.infer<typeof HomeSuggestionKindSchema>

export const HomeSuggestionSchema = z.object({
  id: z.string().min(1),
  kind: HomeSuggestionKindSchema,
  title: z.string().min(1),
  description: z.string().min(1),
  actionLabel: z.string().min(1),
  critical: z.boolean(),
  dismissible: z.boolean(),
  count: z.number().int().nonnegative().optional()
})
export type HomeSuggestionDto = z.infer<typeof HomeSuggestionSchema>

export const HomePeopleRowSummarySchema = z.object({
  namedIdentities: z.array(IdentitySummaryDtoSchema),
  totalNamedCount: z.number().int().nonnegative(),
  unnamedGroupCount: z.number().int().nonnegative(),
  needsReviewCount: z.number().int().nonnegative(),
  recognitionEnabled: z.boolean(),
  recognitionModelReady: z.boolean()
})
export type HomePeopleRowSummaryDto = z.infer<typeof HomePeopleRowSummarySchema>

export const HomeMediaSortSchema = z.enum(['recently_added', 'date_taken'])
export type HomeMediaSort = z.infer<typeof HomeMediaSortSchema>

export const HomeRecentMediaSummarySchema = z.object({
  items: z.array(PhotoItemSchema).default([]),
  mediaSort: HomeMediaSortSchema.default('recently_added'),
  hasReliableDates: z.boolean().default(false),
  datedItems: z.array(PhotoItemSchema),
  recentlyAddedItems: z.array(PhotoItemSchema),
  totalMediaCount: z.number().int().nonnegative(),
  unknownCaptureDateCount: z.number().int().nonnegative()
})
export type HomeRecentMediaSummaryDto = z.infer<typeof HomeRecentMediaSummarySchema>

export const HomeMemoryKindSchema = z.enum([
  'on_this_day',
  'one_year_ago',
  'five_years_ago',
  'this_month_previous_years',
  'year_in_photos',
  'named_collection',
  'saved_event'
])
export type HomeMemoryKind = z.infer<typeof HomeMemoryKindSchema>

export const HomeMemoryFilterSpecSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('on_this_day'),
    month: z.number().int().min(1).max(12),
    day: z.number().int().min(1).max(31),
    excludeYear: z.number().int().optional()
  }),
  z.object({
    kind: z.literal('exact_year_day'),
    year: z.number().int().min(1826).max(9999),
    month: z.number().int().min(1).max(12),
    day: z.number().int().min(1).max(31)
  }),
  z.object({
    kind: z.literal('month_previous_years'),
    month: z.number().int().min(1).max(12),
    excludeYear: z.number().int()
  }),
  z.object({
    kind: z.literal('year_in_photos'),
    year: z.number().int().min(1826).max(9999)
  }),
  z.object({
    kind: z.literal('collection'),
    collectionId: z.number().int().positive()
  }),
  z.object({
    kind: z.literal('date_range'),
    dateFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    dateTo: z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
  })
])
export type HomeMemoryFilterSpec = z.infer<typeof HomeMemoryFilterSpecSchema>

export const HomeMemoryCardSchema = z.object({
  key: z.string().min(1),
  kind: HomeMemoryKindSchema,
  title: z.string().min(1),
  subtitle: z.string().min(1),
  photoCount: z.number().int().nonnegative(),
  previewPhotoIds: z.array(z.number().int().positive()),
  filterSpec: HomeMemoryFilterSpecSchema
})
export type HomeMemoryCardDto = z.infer<typeof HomeMemoryCardSchema>

export const HomeOverviewRequestSchema = z
  .object({
    nowMs: z.number().int().nonnegative().optional(),
    mediaSort: HomeMediaSortSchema.optional()
  })
  .strict()
export type HomeOverviewRequest = z.infer<typeof HomeOverviewRequestSchema>

export const HomeOverviewResponseSchema = z.object({
  libraryState: HomeLibraryStateSchema,
  sourceCount: z.number().int().nonnegative(),
  itemCount: z.number().int().nonnegative(),
  unavailableSources: z.array(z.string()),
  isRecoveredCatalog: z.boolean(),
  peopleRow: HomePeopleRowSummarySchema,
  recentMedia: HomeRecentMediaSummarySchema,
  backupStatus: HomeBackupStatusSchema,
  suggestions: z.array(HomeSuggestionSchema)
})
export type HomeOverviewResponse = z.infer<typeof HomeOverviewResponseSchema>

export const HomeSecondaryRequestSchema = z
  .object({
    nowMs: z.number().int().nonnegative().optional()
  })
  .strict()
export type HomeSecondaryRequest = z.infer<typeof HomeSecondaryRequestSchema>

export const HomeSecondaryResponseSchema = z.object({
  memories: z.array(HomeMemoryCardSchema),
  recentDocuments: z.array(DocumentSummaryItemSchema),
  totalDocumentCount: z.number().int().nonnegative()
})
export type HomeSecondaryResponse = z.infer<typeof HomeSecondaryResponseSchema>

export const HomeGetMemoryPhotosRequestSchema = z.object({
  filterSpec: HomeMemoryFilterSpecSchema,
  offset: z.number().int().nonnegative().optional().default(0),
  limit: z.number().int().positive().max(200).optional().default(50)
})
export type HomeGetMemoryPhotosRequest = z.input<typeof HomeGetMemoryPhotosRequestSchema>

export const HomeGetMemoryPhotosResponseSchema = z.object({
  items: z.array(PhotoItemSchema),
  totalCount: z.number().int().nonnegative(),
  offset: z.number().int().nonnegative(),
  limit: z.number().int().positive(),
  hasMore: z.boolean()
})
export type HomeGetMemoryPhotosResponse = z.infer<typeof HomeGetMemoryPhotosResponseSchema>

export const HomeDismissMemoryRequestSchema = z.object({
  memoryKey: z.string().min(1).max(160)
})
export type HomeDismissMemoryRequest = z.infer<typeof HomeDismissMemoryRequestSchema>

export const HomeActionSuccessResponseSchema = z.object({
  success: z.boolean()
})
export type HomeActionSuccessResponse = z.infer<typeof HomeActionSuccessResponseSchema>
