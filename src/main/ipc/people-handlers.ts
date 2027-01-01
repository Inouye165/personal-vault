import type { BrowserWindow } from 'electron'
import { IPC_CHANNELS } from '../../shared/contracts/channels'
import { validatePayload } from '../../shared/validation/ipc-schemas'
import {
  PeopleActionResponseSchema,
  PeopleAddRelationshipRequestSchema,
  PeopleAssignObservationRequestSchema,
  PeopleBulkConfirmRequestSchema,
  PeopleCreateIdentityRequestSchema,
  PeopleCreateManualObservationRequestSchema,
  PeopleGetAttentionItemsRequestSchema,
  PeopleGetAttentionItemsResponseSchema,
  PeopleGetIdentityDetailResponseSchema,
  PeopleGetIdentityPhotosRequestSchema,
  PeopleGetIdentityPhotosResponseSchema,
  PeopleGetLifeStoryRequestSchema,
  PeopleGetLifeStoryResponseSchema,
  PeopleGetPhotoObservationsRequestSchema,
  PeopleGetPhotoObservationsResponseSchema,
  PeopleGetPortraitRequestSchema,
  PeopleGetPortraitResponseSchema,
  PeopleGetReviewQueueRequestSchema,
  PeopleGetReviewQueueResponseSchema,
  PeopleIdentityIdRequestSchema,
  PeopleListIdentitiesRequestSchema,
  PeopleListIdentitiesResponseSchema,
  PeopleLookupByNameRequestSchema,
  PeopleLookupByNameResponseSchema,
  PeopleMergeIdentitiesRequestSchema,
  PeopleModelStatusSchema,
  PeoplePreviewMergeRequestSchema,
  PeoplePreviewMergeResponseSchema,
  PeopleReclassifyIdentityRequestSchema,
  PeopleRecognitionProgressSchema,
  PeopleRemoveRelationshipRequestSchema,
  PeopleSetExecutionPrefRequestSchema,
  PeopleSetMilestoneOverrideRequestSchema,
  PeopleSetPhotoDateRequestSchema,
  PeopleSplitObservationsRequestSchema,
  PeopleStartRecognitionRequestSchema,
  PeopleUndoResponseSchema,
  PeopleUpdateIdentityRequestSchema,
  PeopleUpdateLifeStoryPrefsRequestSchema,
  LifeStoryPreferencesSchema
} from '../../shared/validation/people-ipc-schemas'
import type { CatalogDatabase } from '../services/catalog/database'
import { LifeStoryService } from '../services/people/life-story-service'
import type { PortraitCropService } from '../services/people/portrait-cache'

export interface PeopleModelManagerLike {
  getStatus: () => unknown
  downloadAllModels: () => Promise<unknown>
  importFromFolder: (folder: string) => Promise<unknown>
  cancelDownload: () => void
  setExecutionProvider: (provider: 'auto' | 'dml' | 'cpu') => void
  onStatus: (cb: (status: unknown) => void) => () => void
}

export interface PeopleRecognitionCoordinatorLike {
  getProgress: () => unknown
  start: (req?: {
    readonly scopeMode?: 'all' | 'human' | 'pet' | 'incremental'
    readonly preferGpu?: boolean
  }) => Promise<unknown>
  pause: () => Promise<unknown>
  getDiagnostics?: () => { readonly liveWorkers: number }
  resume: () => Promise<unknown>
  cancel: () => Promise<unknown>
  recomputeSuggestions: () => number
  embedManualObservationIfReady?: (observationId: string) => Promise<void>
  reembedObservationsInBackground?: (observationIds: readonly string[]) => void
  onProgress: (cb: (progress: unknown) => void) => () => void
}

export type SecureIpcHandle = <Args extends unknown[], Result>(
  channel: string,
  fn: (...args: Args) => Result | Promise<Result>
) => void

export interface RegisterPeopleIpcDeps {
  readonly handle: SecureIpcHandle
  readonly getCatalog: () => CatalogDatabase | null
  readonly getPortraitService: () => PortraitCropService | null
  readonly getModelManager?: () => PeopleModelManagerLike | null
  readonly getRecognitionCoordinator?: () => PeopleRecognitionCoordinatorLike | null
  readonly selectModelFolder?: () => Promise<string | null>
  readonly getMainWindow?: () => BrowserWindow | null
}

function birthdaysEqual(
  a: {
    readonly precision: string
    readonly isoDate?: string | null
    readonly year?: number | null
    readonly windowDays?: number | null
  },
  b: {
    readonly precision: string
    readonly isoDate?: string | null
    readonly year?: number | null
    readonly windowDays?: number | null
  }
): boolean {
  return (
    a.precision === b.precision &&
    (a.isoDate ?? null) === (b.isoDate ?? null) &&
    (a.year ?? null) === (b.year ?? null) &&
    (a.windowDays ?? null) === (b.windowDays ?? null)
  )
}

function validateOut<T>(
  schema: { safeParse: (v: unknown) => { success: boolean; data?: T } },
  value: T
): T {
  const res = schema.safeParse(value)
  if (!res.success || res.data === undefined) {
    throw new Error('Outgoing People & Pets IPC payload failed validation')
  }
  return res.data
}

export function registerPeopleIpcHandlers(deps: RegisterPeopleIpcDeps): void {
  const { handle } = deps

  handle(IPC_CHANNELS.PEOPLE_LIST_IDENTITIES, (rawReq?: unknown) => {
    const parsed = validatePayload(PeopleListIdentitiesRequestSchema, rawReq ?? {})
    if (!parsed.success) throw new Error(parsed.error)
    const catalog = deps.getCatalog()
    if (!catalog) {
      return validateOut(PeopleListIdentitiesResponseSchema, {
        items: [],
        totalCount: 0,
        counts: { everyone: 0, people: 0, pets: 0, unnamed: 0, needsReview: 0 }
      })
    }
    const repo = catalog.getPeopleRepository()
    const res = repo.listIdentities(parsed.data)
    return validateOut(PeopleListIdentitiesResponseSchema, {
      ...res,
      canUndo: repo.hasUndoableAction()
    })
  })

  handle(IPC_CHANNELS.PEOPLE_LOOKUP_BY_NAME, (rawReq?: unknown) => {
    const parsed = validatePayload(PeopleLookupByNameRequestSchema, rawReq)
    if (!parsed.success) throw new Error(parsed.error)
    const catalog = deps.getCatalog()
    if (!catalog) {
      return validateOut(PeopleLookupByNameResponseSchema, { items: [] })
    }
    const items = catalog
      .getPeopleRepository()
      .lookupNamedIdentitiesByName(parsed.data.query, parsed.data.limit)
    return validateOut(PeopleLookupByNameResponseSchema, { items })
  })

  handle(IPC_CHANNELS.PEOPLE_MARK_VIEWED, (rawReq?: unknown) => {
    const parsed = validatePayload(PeopleIdentityIdRequestSchema, rawReq)
    if (!parsed.success) throw new Error(parsed.error)
    const catalog = deps.getCatalog()
    if (!catalog) {
      return validateOut(PeopleActionResponseSchema, {
        success: false,
        canUndo: false,
        error: 'Catalog is unavailable.'
      })
    }
    const repo = catalog.getPeopleRepository()
    repo.markIdentityViewed(parsed.data.identityId)
    return validateOut(PeopleActionResponseSchema, {
      success: true,
      canUndo: repo.hasUndoableAction()
    })
  })

  handle(IPC_CHANNELS.PEOPLE_GET_IDENTITY_DETAIL, (rawReq?: unknown) => {
    const parsed = validatePayload(PeopleIdentityIdRequestSchema, rawReq)
    if (!parsed.success) throw new Error(parsed.error)
    const catalog = deps.getCatalog()
    if (!catalog) {
      return validateOut(PeopleGetIdentityDetailResponseSchema, { identity: null })
    }
    const identity = catalog.getPeopleRepository().getIdentityDetail(parsed.data.identityId)
    return validateOut(PeopleGetIdentityDetailResponseSchema, { identity })
  })

  handle(IPC_CHANNELS.PEOPLE_CREATE_IDENTITY, (rawReq?: unknown) => {
    const parsed = validatePayload(PeopleCreateIdentityRequestSchema, rawReq)
    if (!parsed.success) throw new Error(parsed.error)
    const catalog = deps.getCatalog()
    if (!catalog) {
      return validateOut(PeopleActionResponseSchema, {
        success: false,
        error: 'Catalog is unavailable.'
      })
    }
    const repo = catalog.getPeopleRepository()
    const identity = repo.createIdentity(parsed.data)
    return validateOut(PeopleActionResponseSchema, {
      success: true,
      identity,
      summary: `Created ${identity.displayName || 'profile'}`,
      canUndo: repo.hasUndoableAction()
    })
  })

  handle(IPC_CHANNELS.PEOPLE_UPDATE_IDENTITY, (rawReq?: unknown) => {
    const parsed = validatePayload(PeopleUpdateIdentityRequestSchema, rawReq)
    if (!parsed.success) throw new Error(parsed.error)
    const catalog = deps.getCatalog()
    if (!catalog) {
      return validateOut(PeopleActionResponseSchema, {
        success: false,
        error: 'Catalog is unavailable.'
      })
    }
    const repo = catalog.getPeopleRepository()
    const before = repo.getIdentityDetail(parsed.data.identityId)
    const identity = repo.updateIdentity(parsed.data)
    const newlyNamed = Boolean(before && !before.isNamed && identity.isNamed)
    const birthdayChanged =
      parsed.data.birthday !== undefined &&
      (!before || !birthdaysEqual(before.birthday, identity.birthday))
    const recognitionChanged =
      parsed.data.recognitionEnabled !== undefined &&
      (!before || before.recognitionEnabled !== identity.recognitionEnabled)
    const coordinator = deps.getRecognitionCoordinator?.()
    const updatedSuggestionsCount =
      coordinator && (newlyNamed || birthdayChanged || recognitionChanged)
        ? coordinator.recomputeSuggestions()
        : 0
    const summary =
      before && !before.isNamed && identity.isNamed && identity.displayName
        ? `Named "${identity.displayName}"`
        : before &&
            before.isNamed &&
            identity.isNamed &&
            before.displayName !== identity.displayName &&
            identity.displayName
          ? `Renamed to "${identity.displayName}"`
          : `Updated ${identity.displayName || 'profile'}`
    return validateOut(PeopleActionResponseSchema, {
      success: true,
      identity,
      updatedSuggestionsCount,
      summary,
      canUndo: repo.hasUndoableAction()
    })
  })

  handle(IPC_CHANNELS.PEOPLE_ADD_RELATIONSHIP, (rawReq?: unknown) => {
    const parsed = validatePayload(PeopleAddRelationshipRequestSchema, rawReq)
    if (!parsed.success) throw new Error(parsed.error)
    const catalog = deps.getCatalog()
    if (!catalog) {
      return validateOut(PeopleActionResponseSchema, {
        success: false,
        error: 'Catalog is unavailable.'
      })
    }
    const repo = catalog.getPeopleRepository()
    const identity = repo.addRelationship(parsed.data)
    return validateOut(PeopleActionResponseSchema, {
      success: true,
      identity,
      canUndo: repo.hasUndoableAction()
    })
  })

  handle(IPC_CHANNELS.PEOPLE_REMOVE_RELATIONSHIP, (rawReq?: unknown) => {
    const parsed = validatePayload(PeopleRemoveRelationshipRequestSchema, rawReq)
    if (!parsed.success) throw new Error(parsed.error)
    const catalog = deps.getCatalog()
    if (!catalog) {
      return validateOut(PeopleActionResponseSchema, {
        success: false,
        error: 'Catalog is unavailable.'
      })
    }
    const repo = catalog.getPeopleRepository()
    repo.removeRelationship(parsed.data.relationshipId)
    return validateOut(PeopleActionResponseSchema, {
      success: true,
      canUndo: repo.hasUndoableAction()
    })
  })

  handle(IPC_CHANNELS.PEOPLE_GET_IDENTITY_PHOTOS, (rawReq?: unknown) => {
    const parsed = validatePayload(PeopleGetIdentityPhotosRequestSchema, rawReq)
    if (!parsed.success) throw new Error(parsed.error)
    const catalog = deps.getCatalog()
    if (!catalog) {
      return validateOut(PeopleGetIdentityPhotosResponseSchema, {
        datedPhotos: [],
        unknownDatePhotos: [],
        totalDatedCount: 0,
        totalUnknownDateCount: 0
      })
    }
    const res = catalog.getPeopleRepository().getIdentityPhotos(parsed.data)
    return validateOut(PeopleGetIdentityPhotosResponseSchema, res)
  })

  handle(IPC_CHANNELS.PEOPLE_GET_PHOTO_OBSERVATIONS, (rawReq?: unknown) => {
    const parsed = validatePayload(PeopleGetPhotoObservationsRequestSchema, rawReq)
    if (!parsed.success) throw new Error(parsed.error)
    const catalog = deps.getCatalog()
    if (!catalog) {
      return validateOut(PeopleGetPhotoObservationsResponseSchema, {
        fileLocationId: parsed.data.fileLocationId,
        observations: []
      })
    }
    const observations = catalog
      .getPeopleRepository()
      .getPhotoObservations(parsed.data.fileLocationId)
    return validateOut(PeopleGetPhotoObservationsResponseSchema, {
      fileLocationId: parsed.data.fileLocationId,
      observations: [...observations]
    })
  })

  handle(IPC_CHANNELS.PEOPLE_CREATE_MANUAL_OBSERVATION, async (rawReq?: unknown) => {
    const parsed = validatePayload(PeopleCreateManualObservationRequestSchema, rawReq)
    if (!parsed.success) throw new Error(parsed.error)
    const catalog = deps.getCatalog()
    if (!catalog) {
      return validateOut(PeopleActionResponseSchema, {
        success: false,
        error: 'Catalog is unavailable.'
      })
    }
    const repo = catalog.getPeopleRepository()
    const observation = repo.createManualObservation({
      fileLocationId: parsed.data.fileLocationId,
      subjectKind: parsed.data.subjectKind,
      species: parsed.data.species,
      bbox: parsed.data.bbox,
      identityId: parsed.data.identityId ?? null,
      newIdentity: parsed.data.identityId ? undefined : parsed.data.newIdentity
    })
    const createdIdentity =
      !parsed.data.identityId && parsed.data.newIdentity && observation.identityId
        ? repo.getIdentityDetail(observation.identityId)
        : null
    const coordinator = deps.getRecognitionCoordinator?.()
    if (coordinator && typeof coordinator.embedManualObservationIfReady === 'function') {
      await coordinator.embedManualObservationIfReady(observation.id)
    }
    const updatedSuggestionsCount =
      coordinator && observation.identityId ? coordinator.recomputeSuggestions() : 0
    return validateOut(PeopleActionResponseSchema, {
      success: true,
      observation,
      identity: createdIdentity,
      updatedSuggestionsCount,
      canUndo: repo.hasUndoableAction()
    })
  })

  handle(IPC_CHANNELS.PEOPLE_ASSIGN_OBSERVATION, (rawReq?: unknown) => {
    const parsed = validatePayload(PeopleAssignObservationRequestSchema, rawReq)
    if (!parsed.success) throw new Error(parsed.error)
    const catalog = deps.getCatalog()
    if (!catalog) {
      return validateOut(PeopleActionResponseSchema, {
        success: false,
        error: 'Catalog is unavailable.'
      })
    }
    const repo = catalog.getPeopleRepository()
    const wantsNewIdentity =
      (parsed.data.action === 'confirm' || parsed.data.action === 'reassign') &&
      !parsed.data.identityId &&
      parsed.data.newIdentity
    const observation = repo.assignObservation({
      observationId: parsed.data.observationId,
      action: parsed.data.action,
      identityId: parsed.data.identityId ?? null,
      newIdentity: wantsNewIdentity ? parsed.data.newIdentity : undefined
    })
    const createdIdentity =
      wantsNewIdentity && observation.identityId
        ? repo.getIdentityDetail(observation.identityId)
        : null
    const coordinator = deps.getRecognitionCoordinator?.()
    const updatedSuggestionsCount = coordinator ? coordinator.recomputeSuggestions() : 0
    return validateOut(PeopleActionResponseSchema, {
      success: true,
      observation,
      identity: createdIdentity,
      updatedSuggestionsCount,
      canUndo: repo.hasUndoableAction()
    })
  })

  handle(IPC_CHANNELS.PEOPLE_BULK_CONFIRM, (rawReq?: unknown) => {
    const parsed = validatePayload(PeopleBulkConfirmRequestSchema, rawReq)
    if (!parsed.success) throw new Error(parsed.error)
    const catalog = deps.getCatalog()
    if (!catalog) {
      return validateOut(PeopleActionResponseSchema, {
        success: false,
        error: 'Catalog is unavailable.'
      })
    }
    const repo = catalog.getPeopleRepository()
    const confirmed = repo.bulkConfirmObservations(parsed.data)
    const coordinator = deps.getRecognitionCoordinator?.()
    const updatedSuggestionsCount = coordinator ? coordinator.recomputeSuggestions() : 0
    return validateOut(PeopleActionResponseSchema, {
      success: true,
      updatedSuggestionsCount,
      summary: `Confirmed ${confirmed} photo(s)`,
      canUndo: repo.hasUndoableAction()
    })
  })

  handle(IPC_CHANNELS.PEOPLE_MERGE_IDENTITIES, (rawReq?: unknown) => {
    const parsed = validatePayload(PeopleMergeIdentitiesRequestSchema, rawReq)
    if (!parsed.success) throw new Error(parsed.error)
    const catalog = deps.getCatalog()
    if (!catalog) {
      return validateOut(PeopleActionResponseSchema, {
        success: false,
        error: 'Catalog is unavailable.'
      })
    }
    const repo = catalog.getPeopleRepository()
    const mergeRes = repo.mergeIdentities(parsed.data)
    const { reembedObservationIds, ...identity } = mergeRes
    const coordinator = deps.getRecognitionCoordinator?.()
    if (coordinator && reembedObservationIds && reembedObservationIds.length > 0) {
      coordinator.reembedObservationsInBackground?.(reembedObservationIds)
    }
    const updatedSuggestionsCount = coordinator ? coordinator.recomputeSuggestions() : 0
    return validateOut(PeopleActionResponseSchema, {
      success: true,
      identity,
      updatedSuggestionsCount,
      canUndo: repo.hasUndoableAction()
    })
  })

  handle(IPC_CHANNELS.PEOPLE_PREVIEW_MERGE, (rawReq?: unknown) => {
    const parsed = validatePayload(PeoplePreviewMergeRequestSchema, rawReq)
    if (!parsed.success) throw new Error(parsed.error)
    const catalog = deps.getCatalog()
    if (!catalog) {
      throw new Error('Catalog is unavailable.')
    }
    const preview = catalog.getPeopleRepository().previewIdentityMerge(parsed.data)
    return validateOut(PeoplePreviewMergeResponseSchema, preview)
  })

  handle(IPC_CHANNELS.PEOPLE_RECLASSIFY_IDENTITY, (rawReq?: unknown) => {
    const parsed = validatePayload(PeopleReclassifyIdentityRequestSchema, rawReq)
    if (!parsed.success) throw new Error(parsed.error)
    const catalog = deps.getCatalog()
    if (!catalog) {
      return validateOut(PeopleActionResponseSchema, {
        success: false,
        error: 'Catalog is unavailable.'
      })
    }
    const repo = catalog.getPeopleRepository()
    const { identity, reembedObservationIds } = repo.reclassifyIdentity(parsed.data)
    const coordinator = deps.getRecognitionCoordinator?.()
    if (coordinator && reembedObservationIds.length > 0) {
      coordinator.reembedObservationsInBackground?.(reembedObservationIds)
    }
    const updatedSuggestionsCount = coordinator ? coordinator.recomputeSuggestions() : 0
    return validateOut(PeopleActionResponseSchema, {
      success: true,
      identity,
      updatedSuggestionsCount,
      summary: `Changed ${identity.displayName || 'profile'} to ${identity.kind === 'person' ? 'Person' : identity.species}`,
      canUndo: repo.hasUndoableAction()
    })
  })

  handle(IPC_CHANNELS.PEOPLE_GET_ATTENTION_ITEMS, (rawReq?: unknown) => {
    const parsed = validatePayload(PeopleGetAttentionItemsRequestSchema, rawReq ?? {})
    if (!parsed.success) throw new Error(parsed.error)
    const catalog = deps.getCatalog()
    if (!catalog) {
      return validateOut(PeopleGetAttentionItemsResponseSchema, { items: [], totalCount: 0 })
    }
    const res = catalog.getPeopleRepository().getAttentionItems(parsed.data)
    return validateOut(PeopleGetAttentionItemsResponseSchema, res)
  })

  handle(IPC_CHANNELS.PEOPLE_SPLIT_OBSERVATIONS, (rawReq?: unknown) => {
    const parsed = validatePayload(PeopleSplitObservationsRequestSchema, rawReq)
    if (!parsed.success) throw new Error(parsed.error)
    const catalog = deps.getCatalog()
    if (!catalog) {
      return validateOut(PeopleActionResponseSchema, {
        success: false,
        error: 'Catalog is unavailable.'
      })
    }
    const repo = catalog.getPeopleRepository()
    const res = repo.splitObservationsToNewIdentity(parsed.data)
    const coordinator = deps.getRecognitionCoordinator?.()
    const updatedSuggestionsCount = coordinator ? coordinator.recomputeSuggestions() : 0
    return validateOut(PeopleActionResponseSchema, {
      success: true,
      identity: res.newIdentity,
      updatedSuggestionsCount,
      canUndo: repo.hasUndoableAction()
    })
  })

  handle(IPC_CHANNELS.PEOPLE_DELETE_IDENTITY, (rawReq?: unknown) => {
    const parsed = validatePayload(PeopleIdentityIdRequestSchema, rawReq)
    if (!parsed.success) throw new Error(parsed.error)
    const catalog = deps.getCatalog()
    if (!catalog) {
      return validateOut(PeopleActionResponseSchema, {
        success: false,
        error: 'Catalog is unavailable.'
      })
    }
    const repo = catalog.getPeopleRepository()
    repo.deleteIdentity(parsed.data.identityId)
    const coordinator = deps.getRecognitionCoordinator?.()
    const updatedSuggestionsCount = coordinator ? coordinator.recomputeSuggestions() : 0
    return validateOut(PeopleActionResponseSchema, {
      success: true,
      updatedSuggestionsCount,
      canUndo: repo.hasUndoableAction()
    })
  })

  handle(IPC_CHANNELS.PEOPLE_UNDO_ACTION, () => {
    const catalog = deps.getCatalog()
    if (!catalog) {
      return validateOut(PeopleUndoResponseSchema, {
        undone: false,
        summary: null,
        canUndo: false,
        error: 'Catalog is unavailable.'
      })
    }
    const repo = catalog.getPeopleRepository()
    const res = repo.undoLastAction()
    if (res.undone) {
      deps.getRecognitionCoordinator?.()?.recomputeSuggestions()
    }
    return validateOut(PeopleUndoResponseSchema, {
      ...res,
      canUndo: repo.hasUndoableAction()
    })
  })

  handle(IPC_CHANNELS.PEOPLE_GET_REVIEW_QUEUE, (rawReq?: unknown) => {
    const parsed = validatePayload(PeopleGetReviewQueueRequestSchema, rawReq ?? {})
    if (!parsed.success) throw new Error(parsed.error)
    const catalog = deps.getCatalog()
    if (!catalog) {
      return validateOut(PeopleGetReviewQueueResponseSchema, { items: [], totalCount: 0 })
    }
    const res = catalog.getPeopleRepository().getReviewQueue(parsed.data)
    return validateOut(PeopleGetReviewQueueResponseSchema, res)
  })

  handle(IPC_CHANNELS.PEOPLE_SET_PHOTO_DATE, (rawReq?: unknown) => {
    const parsed = validatePayload(PeopleSetPhotoDateRequestSchema, rawReq)
    if (!parsed.success) throw new Error(parsed.error)
    const catalog = deps.getCatalog()
    if (!catalog) {
      return validateOut(PeopleActionResponseSchema, {
        success: false,
        error: 'Catalog is unavailable.'
      })
    }
    const repo = catalog.getPeopleRepository()
    repo.setPhotoUserDateAnnotation(parsed.data)
    const updatedSuggestionsCount = deps.getRecognitionCoordinator?.()?.recomputeSuggestions() ?? 0
    return validateOut(PeopleActionResponseSchema, {
      success: true,
      updatedSuggestionsCount,
      canUndo: repo.hasUndoableAction()
    })
  })

  handle(IPC_CHANNELS.PEOPLE_GET_PORTRAIT, async (rawReq?: unknown) => {
    const parsed = validatePayload(PeopleGetPortraitRequestSchema, rawReq)
    if (!parsed.success) throw new Error(parsed.error)
    const service = deps.getPortraitService()
    if (!service) {
      return validateOut(PeopleGetPortraitResponseSchema, {
        status: 'unavailable',
        dataUrl: null,
        error: 'Portrait service unavailable'
      })
    }
    const res = await service.getPortraitDataUrl(parsed.data)
    return validateOut(PeopleGetPortraitResponseSchema, res)
  })

  // Stage 3 & Stage 4 Model + Recognition Job Handlers (safe fallback defaults in Stage 2)
  handle(IPC_CHANNELS.PEOPLE_MODEL_STATUS_EVENT, (): never => {
    throw new Error('PEOPLE_MODEL_STATUS_EVENT is a main-to-renderer push event channel')
  })

  handle(IPC_CHANNELS.PEOPLE_INDEX_PROGRESS_EVENT, (): never => {
    throw new Error('PEOPLE_INDEX_PROGRESS_EVENT is a main-to-renderer push event channel')
  })

  handle(IPC_CHANNELS.PEOPLE_MODEL_GET_STATUS, () => {
    const manager = deps.getModelManager?.()
    if (!manager) {
      return validateOut(PeopleModelStatusSchema, {
        state: 'unprovisioned',
        humanReady: false,
        petReady: false,
        totalBytes: 172906400,
        downloadedBytes: 0,
        installDir: null,
        executionProvider: 'auto',
        activeProviderDescription: null,
        error: null,
        details: {
          humanModelLabel: 'Face Detection (YuNet) + Face Recognition (SFace)',
          petModelLabel: 'Animal Detection (RT-DETR) + Pet Features (DINOv2)',
          experimentalPetNote:
            'Pet recognition uses conservative matching for similar-looking dogs and routes uncertain matches to review.'
        }
      })
    }
    return validateOut(PeopleModelStatusSchema, manager.getStatus())
  })

  handle(IPC_CHANNELS.PEOPLE_MODEL_DOWNLOAD, async () => {
    const manager = deps.getModelManager?.()
    if (!manager) {
      throw new Error('People & Pets recognition setup is not available yet.')
    }
    const status = await manager.downloadAllModels()
    return validateOut(PeopleModelStatusSchema, status)
  })

  handle(IPC_CHANNELS.PEOPLE_MODEL_IMPORT, async () => {
    const manager = deps.getModelManager?.()
    if (!manager || !deps.selectModelFolder) {
      throw new Error('Offline model import is unavailable.')
    }
    const folder = await deps.selectModelFolder()
    if (!folder) {
      return validateOut(PeopleModelStatusSchema, manager.getStatus())
    }
    const status = await manager.importFromFolder(folder)
    return validateOut(PeopleModelStatusSchema, status)
  })

  handle(IPC_CHANNELS.PEOPLE_MODEL_CANCEL, () => {
    const manager = deps.getModelManager?.()
    if (manager) {
      manager.cancelDownload()
      return validateOut(PeopleModelStatusSchema, manager.getStatus())
    }
    return validateOut(PeopleModelStatusSchema, {
      state: 'unprovisioned',
      humanReady: false,
      petReady: false,
      totalBytes: 172906400,
      downloadedBytes: 0,
      installDir: null,
      executionProvider: 'auto',
      activeProviderDescription: null,
      error: null,
      details: {
        humanModelLabel: 'Face Detection (YuNet) + Face Recognition (SFace)',
        petModelLabel: 'Animal Detection (RT-DETR) + Pet Features (DINOv2)',
        experimentalPetNote:
          'Pet recognition uses conservative matching for similar-looking dogs and routes uncertain matches to review.'
      }
    })
  })

  handle(IPC_CHANNELS.PEOPLE_MODEL_SET_EXECUTION, (rawReq?: unknown) => {
    const parsed = validatePayload(PeopleSetExecutionPrefRequestSchema, rawReq)
    if (!parsed.success) throw new Error(parsed.error)
    const manager = deps.getModelManager?.()
    if (!manager) {
      throw new Error('People & Pets model manager unavailable.')
    }
    manager.setExecutionProvider(parsed.data.executionProvider)
    return validateOut(PeopleModelStatusSchema, manager.getStatus())
  })

  handle(IPC_CHANNELS.PEOPLE_INDEX_GET_PROGRESS, () => {
    const coordinator = deps.getRecognitionCoordinator?.()
    if (!coordinator) {
      return validateOut(PeopleRecognitionProgressSchema, {
        jobId: null,
        status: 'idle',
        scopeMode: null,
        totalPhotos: 0,
        processedPhotos: 0,
        reusedPhotos: 0,
        analyzedPhotos: 0,
        unsupportedPhotos: 0,
        failedPhotos: 0,
        detectedFaces: 0,
        detectedPets: 0,
        coverageAnalyzed: 0,
        coverageTotalEligible: 0,
        executionProviderUsed: null,
        errorMessage: null,
        updatedAtMs: Date.now()
      })
    }
    return validateOut(PeopleRecognitionProgressSchema, coordinator.getProgress())
  })

  handle(IPC_CHANNELS.PEOPLE_INDEX_START, async (rawReq?: unknown) => {
    const parsed = validatePayload(PeopleStartRecognitionRequestSchema, rawReq ?? {})
    if (!parsed.success) throw new Error(parsed.error)
    const coordinator = deps.getRecognitionCoordinator?.()
    if (!coordinator) {
      throw new Error('Automatic People & Pets recognition is unavailable.')
    }
    const progress = await coordinator.start(parsed.data)
    return validateOut(PeopleRecognitionProgressSchema, progress)
  })

  handle(IPC_CHANNELS.PEOPLE_INDEX_PAUSE, async () => {
    const coordinator = deps.getRecognitionCoordinator?.()
    if (!coordinator) throw new Error('Recognition coordinator unavailable.')
    const progress = await coordinator.pause()
    return validateOut(PeopleRecognitionProgressSchema, progress)
  })

  handle(IPC_CHANNELS.PEOPLE_INDEX_RESUME, async () => {
    const coordinator = deps.getRecognitionCoordinator?.()
    if (!coordinator) throw new Error('Recognition coordinator unavailable.')
    const progress = await coordinator.resume()
    return validateOut(PeopleRecognitionProgressSchema, progress)
  })

  handle(IPC_CHANNELS.PEOPLE_INDEX_CANCEL, async () => {
    const coordinator = deps.getRecognitionCoordinator?.()
    if (!coordinator) throw new Error('Recognition coordinator unavailable.')
    const progress = await coordinator.cancel()
    return validateOut(PeopleRecognitionProgressSchema, progress)
  })

  handle(IPC_CHANNELS.PEOPLE_GET_LIFE_STORY, (rawReq?: unknown) => {
    const parsed = validatePayload(PeopleGetLifeStoryRequestSchema, rawReq)
    if (!parsed.success) throw new Error(parsed.error)
    const catalog = deps.getCatalog()
    if (!catalog) throw new Error('Catalog is unavailable.')
    const service = new LifeStoryService(() => catalog.getRawDb())
    const result = service.getLifeStory(parsed.data)
    if (!result) throw new Error('Person or pet not found.')
    return validateOut(PeopleGetLifeStoryResponseSchema, result)
  })

  handle(IPC_CHANNELS.PEOPLE_UPDATE_LIFE_STORY_PREFS, (rawReq?: unknown) => {
    const parsed = validatePayload(PeopleUpdateLifeStoryPrefsRequestSchema, rawReq)
    if (!parsed.success) throw new Error(parsed.error)
    const catalog = deps.getCatalog()
    if (!catalog) throw new Error('Catalog is unavailable.')
    const service = new LifeStoryService(() => catalog.getRawDb())
    const updated = service.updatePreferences(parsed.data)
    return validateOut(LifeStoryPreferencesSchema, updated)
  })

  handle(IPC_CHANNELS.PEOPLE_SET_MILESTONE_OVERRIDE, (rawReq?: unknown) => {
    const parsed = validatePayload(PeopleSetMilestoneOverrideRequestSchema, rawReq)
    if (!parsed.success) throw new Error(parsed.error)
    const catalog = deps.getCatalog()
    if (!catalog) {
      return validateOut(PeopleActionResponseSchema, {
        success: false,
        error: 'Catalog is unavailable.'
      })
    }
    const service = new LifeStoryService(() => catalog.getRawDb())
    service.setMilestoneOverride(parsed.data)
    return validateOut(PeopleActionResponseSchema, {
      success: true,
      canUndo: catalog.getPeopleRepository().hasUndoableAction()
    })
  })

  const modelManager = deps.getModelManager?.()
  if (modelManager && deps.getMainWindow) {
    modelManager.onStatus((status) => {
      const win = deps.getMainWindow?.()
      if (win && !win.isDestroyed()) {
        const res = PeopleModelStatusSchema.safeParse(status)
        if (res.success) {
          win.webContents.send(IPC_CHANNELS.PEOPLE_MODEL_STATUS_EVENT, res.data)
        }
      }
    })
  }

  const coordinator = deps.getRecognitionCoordinator?.()
  if (coordinator && deps.getMainWindow) {
    coordinator.onProgress((progress) => {
      const win = deps.getMainWindow?.()
      if (win && !win.isDestroyed()) {
        const res = PeopleRecognitionProgressSchema.safeParse(progress)
        if (res.success) {
          win.webContents.send(IPC_CHANNELS.PEOPLE_INDEX_PROGRESS_EVENT, res.data)
        }
      }
    })
  }
}
