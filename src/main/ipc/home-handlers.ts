import { IPC_CHANNELS } from '../../shared/contracts/channels'
import { validatePayload } from '../../shared/validation/ipc-schemas'
import {
  HomeActionSuccessResponseSchema,
  HomeDismissMemoryRequestSchema,
  HomeGetMemoryPhotosRequestSchema,
  HomeGetMemoryPhotosResponseSchema,
  HomeOverviewRequestSchema,
  HomeOverviewResponseSchema,
  HomeSecondaryRequestSchema,
  HomeSecondaryResponseSchema
} from '../../shared/validation/home-ipc-schemas'
import type { HomeService } from '../services/home/home-service'
import type { SecureIpcHandle } from './people-handlers'

export interface RegisterHomeIpcDeps {
  readonly handle: SecureIpcHandle
  readonly getHomeService: () => HomeService | null
}

function validateOut<T>(
  schema: { safeParse: (v: unknown) => { success: boolean; data?: T } },
  value: T,
  label: string
): T {
  const res = schema.safeParse(value)
  if (!res.success || res.data === undefined) {
    throw new Error(`Outgoing Home IPC payload failed validation (${label})`)
  }
  return res.data
}

export function registerHomeIpcHandlers(deps: RegisterHomeIpcDeps): void {
  const { handle } = deps

  handle(IPC_CHANNELS.HOME_GET_OVERVIEW, async (rawReq?: unknown) => {
    const parsed = validatePayload(HomeOverviewRequestSchema, rawReq ?? {})
    if (!parsed.success) throw new Error(parsed.error)
    const service = deps.getHomeService()
    if (!service) {
      return validateOut(
        HomeOverviewResponseSchema,
        {
          libraryState: 'empty',
          sourceCount: 0,
          itemCount: 0,
          unavailableSources: [],
          isRecoveredCatalog: false,
          peopleRow: {
            namedIdentities: [],
            totalNamedCount: 0,
            unnamedGroupCount: 0,
            needsReviewCount: 0,
            recognitionEnabled: false,
            recognitionModelReady: false
          },
          recentMedia: {
            items: [],
            mediaSort: 'recently_added',
            hasReliableDates: false,
            datedItems: [],
            recentlyAddedItems: [],
            totalMediaCount: 0,
            unknownCaptureDateCount: 0
          },
          backupStatus: {
            state: 'not_configured',
            headline: 'Set up a backup',
            detail: 'Add photos and documents to start building your protected library.',
            actionLabel: 'Set up a backup',
            catalogedItemCount: 0,
            verifiedVaultCopyCount: 0,
            backedUpVaultCopyCount: 0,
            unprotectedItemCount: 0,
            lastVerifiedAtMs: null,
            hasConfiguredDestination: false,
            activeJobProgressText: null
          },
          suggestions: []
        },
        'homeGetOverview'
      )
    }
    const res = await service.getOverview(parsed.data)
    return validateOut(HomeOverviewResponseSchema, res, 'homeGetOverview')
  })

  handle(IPC_CHANNELS.HOME_GET_SECONDARY, async (rawReq?: unknown) => {
    const parsed = validatePayload(HomeSecondaryRequestSchema, rawReq ?? {})
    if (!parsed.success) throw new Error(parsed.error)
    const service = deps.getHomeService()
    if (!service) {
      return validateOut(
        HomeSecondaryResponseSchema,
        {
          memories: [],
          recentDocuments: [],
          totalDocumentCount: 0
        },
        'homeGetSecondary'
      )
    }
    const res = await service.getSecondary(parsed.data)
    return validateOut(HomeSecondaryResponseSchema, res, 'homeGetSecondary')
  })

  handle(IPC_CHANNELS.HOME_GET_MEMORY_PHOTOS, (rawReq?: unknown) => {
    const parsed = validatePayload(HomeGetMemoryPhotosRequestSchema, rawReq)
    if (!parsed.success) throw new Error(parsed.error)
    const service = deps.getHomeService()
    if (!service) {
      return validateOut(
        HomeGetMemoryPhotosResponseSchema,
        {
          items: [],
          totalCount: 0,
          offset: parsed.data.offset,
          limit: parsed.data.limit,
          hasMore: false
        },
        'homeGetMemoryPhotos'
      )
    }
    const res = service.getMemoryPhotos(parsed.data)
    return validateOut(HomeGetMemoryPhotosResponseSchema, res, 'homeGetMemoryPhotos')
  })

  handle(IPC_CHANNELS.HOME_DISMISS_MEMORY, (rawReq?: unknown) => {
    const parsed = validatePayload(HomeDismissMemoryRequestSchema, rawReq)
    if (!parsed.success) throw new Error(parsed.error)
    const service = deps.getHomeService()
    if (service) {
      service.dismissMemory(parsed.data.memoryKey)
    }
    return validateOut(
      HomeActionSuccessResponseSchema,
      { success: Boolean(service) },
      'homeDismissMemory'
    )
  })

  handle(IPC_CHANNELS.HOME_RESTORE_MEMORIES, () => {
    const service = deps.getHomeService()
    if (service) {
      service.restoreDismissedMemories()
    }
    return validateOut(
      HomeActionSuccessResponseSchema,
      { success: Boolean(service) },
      'homeRestoreMemories'
    )
  })
}
