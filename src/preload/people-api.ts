import type { IpcRenderer } from 'electron'
import { IPC_CHANNELS } from '../shared/contracts/channels.js'
import {
  LifeStoryPreferencesSchema,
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
  type LifeStoryPreferencesDto,
  type PeopleActionResponse,
  type PeopleAddRelationshipRequest,
  type PeopleAssignObservationRequest,
  type PeopleBulkConfirmRequest,
  type PeopleCreateIdentityRequest,
  type PeopleCreateManualObservationRequest,
  type PeopleGetAttentionItemsRequest,
  type PeopleGetAttentionItemsResponse,
  type PeopleGetIdentityDetailResponse,
  type PeopleGetIdentityPhotosRequest,
  type PeopleGetIdentityPhotosResponse,
  type PeopleGetLifeStoryRequest,
  type PeopleGetLifeStoryResponse,
  type PeopleGetPhotoObservationsResponse,
  type PeopleGetPortraitRequest,
  type PeopleGetPortraitResponse,
  type PeopleGetReviewQueueRequest,
  type PeopleGetReviewQueueResponse,
  type PeopleListIdentitiesRequest,
  type PeopleListIdentitiesResponse,
  type PeopleLookupByNameRequest,
  type PeopleLookupByNameResponse,
  type PeopleMergeIdentitiesRequest,
  type PeopleModelStatusDto,
  type PeoplePreviewMergeRequest,
  type PeoplePreviewMergeResponse,
  type PeopleReclassifyIdentityRequest,
  type PeopleRecognitionProgressDto,
  type PeopleSetExecutionPrefRequest,
  type PeopleSetMilestoneOverrideRequest,
  type PeopleSetPhotoDateRequest,
  type PeopleSplitObservationsRequest,
  type PeopleStartRecognitionRequest,
  type PeopleUndoResponse,
  type PeopleUpdateIdentityRequest,
  type PeopleUpdateLifeStoryPrefsRequest
} from '../shared/validation/people-ipc-schemas.js'

export interface PeopleApi {
  listIdentities: (req?: PeopleListIdentitiesRequest) => Promise<PeopleListIdentitiesResponse>
  lookupNamedIdentities: (req: PeopleLookupByNameRequest) => Promise<PeopleLookupByNameResponse>
  markIdentityViewed: (identityId: string) => Promise<PeopleActionResponse>
  getIdentityDetail: (identityId: string) => Promise<PeopleGetIdentityDetailResponse>
  createIdentity: (req: PeopleCreateIdentityRequest) => Promise<PeopleActionResponse>
  updateIdentity: (req: PeopleUpdateIdentityRequest) => Promise<PeopleActionResponse>
  addRelationship: (req: PeopleAddRelationshipRequest) => Promise<PeopleActionResponse>
  removeRelationship: (relationshipId: number) => Promise<PeopleActionResponse>
  getIdentityPhotos: (
    req: PeopleGetIdentityPhotosRequest
  ) => Promise<PeopleGetIdentityPhotosResponse>
  getPhotoObservations: (fileLocationId: number) => Promise<PeopleGetPhotoObservationsResponse>
  createManualObservation: (
    req: PeopleCreateManualObservationRequest
  ) => Promise<PeopleActionResponse>
  assignObservation: (req: PeopleAssignObservationRequest) => Promise<PeopleActionResponse>
  bulkConfirmObservations: (req: PeopleBulkConfirmRequest) => Promise<PeopleActionResponse>
  mergeIdentities: (req: PeopleMergeIdentitiesRequest) => Promise<PeopleActionResponse>
  previewIdentityMerge: (req: PeoplePreviewMergeRequest) => Promise<PeoplePreviewMergeResponse>
  reclassifyIdentity: (req: PeopleReclassifyIdentityRequest) => Promise<PeopleActionResponse>
  getPeopleAttentionItems: (
    req?: PeopleGetAttentionItemsRequest
  ) => Promise<PeopleGetAttentionItemsResponse>
  splitObservations: (req: PeopleSplitObservationsRequest) => Promise<PeopleActionResponse>
  deleteIdentity: (identityId: string) => Promise<PeopleActionResponse>
  undoPeopleAction: () => Promise<PeopleUndoResponse>
  getPeopleReviewQueue: (req?: PeopleGetReviewQueueRequest) => Promise<PeopleGetReviewQueueResponse>
  setPhotoUserDate: (req: PeopleSetPhotoDateRequest) => Promise<PeopleActionResponse>
  getIdentityPortrait: (req: PeopleGetPortraitRequest) => Promise<PeopleGetPortraitResponse>
  getPeopleModelStatus: () => Promise<PeopleModelStatusDto>
  downloadPeopleModels: () => Promise<PeopleModelStatusDto>
  importPeopleModelsFromFolder: () => Promise<PeopleModelStatusDto>
  cancelPeopleModelDownload: () => Promise<PeopleModelStatusDto>
  setPeopleExecutionProvider: (req: PeopleSetExecutionPrefRequest) => Promise<PeopleModelStatusDto>
  onPeopleModelStatus: (cb: (status: PeopleModelStatusDto) => void) => () => void
  getPeopleIndexProgress: () => Promise<PeopleRecognitionProgressDto>
  startPeopleIndexing: (
    req?: PeopleStartRecognitionRequest
  ) => Promise<PeopleRecognitionProgressDto>
  pausePeopleIndexing: () => Promise<PeopleRecognitionProgressDto>
  resumePeopleIndexing: () => Promise<PeopleRecognitionProgressDto>
  cancelPeopleIndexing: () => Promise<PeopleRecognitionProgressDto>
  onPeopleIndexProgress: (cb: (progress: PeopleRecognitionProgressDto) => void) => () => void
  getIdentityLifeStory: (req: PeopleGetLifeStoryRequest) => Promise<PeopleGetLifeStoryResponse>
  updateLifeStoryPreferences: (
    req: PeopleUpdateLifeStoryPrefsRequest
  ) => Promise<LifeStoryPreferencesDto>
  setMilestoneOverride: (req: PeopleSetMilestoneOverrideRequest) => Promise<PeopleActionResponse>
}

function parseOut<T>(
  schema: { safeParse: (v: unknown) => { success: boolean; data?: T } },
  raw: unknown,
  label: string
): T {
  const res = schema.safeParse(raw)
  if (!res.success || res.data === undefined) {
    throw new Error(`Invalid IPC response received in preload for ${label}`)
  }
  return res.data
}

function parseIn<T>(
  schema: { safeParse: (v: unknown) => { success: boolean; data?: T } },
  raw: unknown,
  label: string
): T {
  const res = schema.safeParse(raw)
  if (!res.success || res.data === undefined) {
    throw new Error(`Invalid IPC request passed to preload for ${label}`)
  }
  return res.data
}

export function createPeopleApi(ipcRenderer: IpcRenderer): PeopleApi {
  return {
    listIdentities: async (req = {}) => {
      const valid = parseIn(PeopleListIdentitiesRequestSchema, req, 'listIdentities')
      const res = await ipcRenderer.invoke(IPC_CHANNELS.PEOPLE_LIST_IDENTITIES, valid)
      return parseOut(PeopleListIdentitiesResponseSchema, res, 'listIdentities')
    },
    lookupNamedIdentities: async (req) => {
      const valid = parseIn(PeopleLookupByNameRequestSchema, req, 'lookupNamedIdentities')
      const res = await ipcRenderer.invoke(IPC_CHANNELS.PEOPLE_LOOKUP_BY_NAME, valid)
      return parseOut(PeopleLookupByNameResponseSchema, res, 'lookupNamedIdentities')
    },
    markIdentityViewed: async (identityId) => {
      const valid = parseIn(PeopleIdentityIdRequestSchema, { identityId }, 'markIdentityViewed')
      const res = await ipcRenderer.invoke(IPC_CHANNELS.PEOPLE_MARK_VIEWED, valid)
      return parseOut(PeopleActionResponseSchema, res, 'markIdentityViewed')
    },
    getIdentityDetail: async (identityId) => {
      const valid = parseIn(PeopleIdentityIdRequestSchema, { identityId }, 'getIdentityDetail')
      const res = await ipcRenderer.invoke(IPC_CHANNELS.PEOPLE_GET_IDENTITY_DETAIL, valid)
      return parseOut(PeopleGetIdentityDetailResponseSchema, res, 'getIdentityDetail')
    },
    createIdentity: async (req) => {
      const valid = parseIn(PeopleCreateIdentityRequestSchema, req, 'createIdentity')
      const res = await ipcRenderer.invoke(IPC_CHANNELS.PEOPLE_CREATE_IDENTITY, valid)
      return parseOut(PeopleActionResponseSchema, res, 'createIdentity')
    },
    updateIdentity: async (req) => {
      const valid = parseIn(PeopleUpdateIdentityRequestSchema, req, 'updateIdentity')
      const res = await ipcRenderer.invoke(IPC_CHANNELS.PEOPLE_UPDATE_IDENTITY, valid)
      return parseOut(PeopleActionResponseSchema, res, 'updateIdentity')
    },
    addRelationship: async (req) => {
      const valid = parseIn(PeopleAddRelationshipRequestSchema, req, 'addRelationship')
      const res = await ipcRenderer.invoke(IPC_CHANNELS.PEOPLE_ADD_RELATIONSHIP, valid)
      return parseOut(PeopleActionResponseSchema, res, 'addRelationship')
    },
    removeRelationship: async (relationshipId) => {
      const valid = parseIn(
        PeopleRemoveRelationshipRequestSchema,
        { relationshipId },
        'removeRelationship'
      )
      const res = await ipcRenderer.invoke(IPC_CHANNELS.PEOPLE_REMOVE_RELATIONSHIP, valid)
      return parseOut(PeopleActionResponseSchema, res, 'removeRelationship')
    },
    getIdentityPhotos: async (req) => {
      const valid = parseIn(PeopleGetIdentityPhotosRequestSchema, req, 'getIdentityPhotos')
      const res = await ipcRenderer.invoke(IPC_CHANNELS.PEOPLE_GET_IDENTITY_PHOTOS, valid)
      return parseOut(PeopleGetIdentityPhotosResponseSchema, res, 'getIdentityPhotos')
    },
    getPhotoObservations: async (fileLocationId) => {
      const valid = parseIn(
        PeopleGetPhotoObservationsRequestSchema,
        { fileLocationId },
        'getPhotoObservations'
      )
      const res = await ipcRenderer.invoke(IPC_CHANNELS.PEOPLE_GET_PHOTO_OBSERVATIONS, valid)
      return parseOut(PeopleGetPhotoObservationsResponseSchema, res, 'getPhotoObservations')
    },
    createManualObservation: async (req) => {
      const valid = parseIn(
        PeopleCreateManualObservationRequestSchema,
        req,
        'createManualObservation'
      )
      const res = await ipcRenderer.invoke(IPC_CHANNELS.PEOPLE_CREATE_MANUAL_OBSERVATION, valid)
      return parseOut(PeopleActionResponseSchema, res, 'createManualObservation')
    },
    assignObservation: async (req) => {
      const valid = parseIn(PeopleAssignObservationRequestSchema, req, 'assignObservation')
      const res = await ipcRenderer.invoke(IPC_CHANNELS.PEOPLE_ASSIGN_OBSERVATION, valid)
      return parseOut(PeopleActionResponseSchema, res, 'assignObservation')
    },
    bulkConfirmObservations: async (req) => {
      const valid = parseIn(PeopleBulkConfirmRequestSchema, req, 'bulkConfirmObservations')
      const res = await ipcRenderer.invoke(IPC_CHANNELS.PEOPLE_BULK_CONFIRM, valid)
      return parseOut(PeopleActionResponseSchema, res, 'bulkConfirmObservations')
    },
    mergeIdentities: async (req) => {
      const valid = parseIn(PeopleMergeIdentitiesRequestSchema, req, 'mergeIdentities')
      const res = await ipcRenderer.invoke(IPC_CHANNELS.PEOPLE_MERGE_IDENTITIES, valid)
      return parseOut(PeopleActionResponseSchema, res, 'mergeIdentities')
    },
    previewIdentityMerge: async (req) => {
      const valid = parseIn(PeoplePreviewMergeRequestSchema, req, 'previewIdentityMerge')
      const res = await ipcRenderer.invoke(IPC_CHANNELS.PEOPLE_PREVIEW_MERGE, valid)
      return parseOut(PeoplePreviewMergeResponseSchema, res, 'previewIdentityMerge')
    },
    reclassifyIdentity: async (req) => {
      const valid = parseIn(PeopleReclassifyIdentityRequestSchema, req, 'reclassifyIdentity')
      const res = await ipcRenderer.invoke(IPC_CHANNELS.PEOPLE_RECLASSIFY_IDENTITY, valid)
      return parseOut(PeopleActionResponseSchema, res, 'reclassifyIdentity')
    },
    getPeopleAttentionItems: async (req = {}) => {
      const valid = parseIn(PeopleGetAttentionItemsRequestSchema, req, 'getPeopleAttentionItems')
      const res = await ipcRenderer.invoke(IPC_CHANNELS.PEOPLE_GET_ATTENTION_ITEMS, valid)
      return parseOut(PeopleGetAttentionItemsResponseSchema, res, 'getPeopleAttentionItems')
    },
    splitObservations: async (req) => {
      const valid = parseIn(PeopleSplitObservationsRequestSchema, req, 'splitObservations')
      const res = await ipcRenderer.invoke(IPC_CHANNELS.PEOPLE_SPLIT_OBSERVATIONS, valid)
      return parseOut(PeopleActionResponseSchema, res, 'splitObservations')
    },
    deleteIdentity: async (identityId) => {
      const valid = parseIn(PeopleIdentityIdRequestSchema, { identityId }, 'deleteIdentity')
      const res = await ipcRenderer.invoke(IPC_CHANNELS.PEOPLE_DELETE_IDENTITY, valid)
      return parseOut(PeopleActionResponseSchema, res, 'deleteIdentity')
    },
    undoPeopleAction: async () => {
      const res = await ipcRenderer.invoke(IPC_CHANNELS.PEOPLE_UNDO_ACTION)
      return parseOut(PeopleUndoResponseSchema, res, 'undoPeopleAction')
    },
    getPeopleReviewQueue: async (req = {}) => {
      const valid = parseIn(PeopleGetReviewQueueRequestSchema, req, 'getPeopleReviewQueue')
      const res = await ipcRenderer.invoke(IPC_CHANNELS.PEOPLE_GET_REVIEW_QUEUE, valid)
      return parseOut(PeopleGetReviewQueueResponseSchema, res, 'getPeopleReviewQueue')
    },
    setPhotoUserDate: async (req) => {
      const valid = parseIn(PeopleSetPhotoDateRequestSchema, req, 'setPhotoUserDate')
      const res = await ipcRenderer.invoke(IPC_CHANNELS.PEOPLE_SET_PHOTO_DATE, valid)
      return parseOut(PeopleActionResponseSchema, res, 'setPhotoUserDate')
    },
    getIdentityPortrait: async (req) => {
      const valid = parseIn(PeopleGetPortraitRequestSchema, req, 'getIdentityPortrait')
      const res = await ipcRenderer.invoke(IPC_CHANNELS.PEOPLE_GET_PORTRAIT, valid)
      return parseOut(PeopleGetPortraitResponseSchema, res, 'getIdentityPortrait')
    },
    getPeopleModelStatus: async () => {
      const res = await ipcRenderer.invoke(IPC_CHANNELS.PEOPLE_MODEL_GET_STATUS)
      return parseOut(PeopleModelStatusSchema, res, 'getPeopleModelStatus')
    },
    downloadPeopleModels: async () => {
      const res = await ipcRenderer.invoke(IPC_CHANNELS.PEOPLE_MODEL_DOWNLOAD)
      return parseOut(PeopleModelStatusSchema, res, 'downloadPeopleModels')
    },
    importPeopleModelsFromFolder: async () => {
      const res = await ipcRenderer.invoke(IPC_CHANNELS.PEOPLE_MODEL_IMPORT)
      return parseOut(PeopleModelStatusSchema, res, 'importPeopleModelsFromFolder')
    },
    cancelPeopleModelDownload: async () => {
      const res = await ipcRenderer.invoke(IPC_CHANNELS.PEOPLE_MODEL_CANCEL)
      return parseOut(PeopleModelStatusSchema, res, 'cancelPeopleModelDownload')
    },
    setPeopleExecutionProvider: async (req) => {
      const valid = parseIn(PeopleSetExecutionPrefRequestSchema, req, 'setPeopleExecutionProvider')
      const res = await ipcRenderer.invoke(IPC_CHANNELS.PEOPLE_MODEL_SET_EXECUTION, valid)
      return parseOut(PeopleModelStatusSchema, res, 'setPeopleExecutionProvider')
    },
    onPeopleModelStatus: (cb) => {
      const listener = (_event: Electron.IpcRendererEvent, payload: unknown) => {
        const res = PeopleModelStatusSchema.safeParse(payload)
        if (res.success) cb(res.data)
      }
      ipcRenderer.on(IPC_CHANNELS.PEOPLE_MODEL_STATUS_EVENT, listener)
      return () => {
        ipcRenderer.removeListener(IPC_CHANNELS.PEOPLE_MODEL_STATUS_EVENT, listener)
      }
    },
    getPeopleIndexProgress: async () => {
      const res = await ipcRenderer.invoke(IPC_CHANNELS.PEOPLE_INDEX_GET_PROGRESS)
      return parseOut(PeopleRecognitionProgressSchema, res, 'getPeopleIndexProgress')
    },
    startPeopleIndexing: async (req = {}) => {
      const valid = parseIn(PeopleStartRecognitionRequestSchema, req, 'startPeopleIndexing')
      const res = await ipcRenderer.invoke(IPC_CHANNELS.PEOPLE_INDEX_START, valid)
      return parseOut(PeopleRecognitionProgressSchema, res, 'startPeopleIndexing')
    },
    pausePeopleIndexing: async () => {
      const res = await ipcRenderer.invoke(IPC_CHANNELS.PEOPLE_INDEX_PAUSE)
      return parseOut(PeopleRecognitionProgressSchema, res, 'pausePeopleIndexing')
    },
    resumePeopleIndexing: async () => {
      const res = await ipcRenderer.invoke(IPC_CHANNELS.PEOPLE_INDEX_RESUME)
      return parseOut(PeopleRecognitionProgressSchema, res, 'resumePeopleIndexing')
    },
    cancelPeopleIndexing: async () => {
      const res = await ipcRenderer.invoke(IPC_CHANNELS.PEOPLE_INDEX_CANCEL)
      return parseOut(PeopleRecognitionProgressSchema, res, 'cancelPeopleIndexing')
    },
    onPeopleIndexProgress: (cb) => {
      const listener = (_event: Electron.IpcRendererEvent, payload: unknown) => {
        const res = PeopleRecognitionProgressSchema.safeParse(payload)
        if (res.success) cb(res.data)
      }
      ipcRenderer.on(IPC_CHANNELS.PEOPLE_INDEX_PROGRESS_EVENT, listener)
      return () => {
        ipcRenderer.removeListener(IPC_CHANNELS.PEOPLE_INDEX_PROGRESS_EVENT, listener)
      }
    },
    getIdentityLifeStory: async (req) => {
      const valid = parseIn(PeopleGetLifeStoryRequestSchema, req, 'getIdentityLifeStory')
      const res = await ipcRenderer.invoke(IPC_CHANNELS.PEOPLE_GET_LIFE_STORY, valid)
      return parseOut(PeopleGetLifeStoryResponseSchema, res, 'getIdentityLifeStory')
    },
    updateLifeStoryPreferences: async (req) => {
      const valid = parseIn(
        PeopleUpdateLifeStoryPrefsRequestSchema,
        req,
        'updateLifeStoryPreferences'
      )
      const res = await ipcRenderer.invoke(IPC_CHANNELS.PEOPLE_UPDATE_LIFE_STORY_PREFS, valid)
      return parseOut(LifeStoryPreferencesSchema, res, 'updateLifeStoryPreferences')
    },
    setMilestoneOverride: async (req) => {
      const valid = parseIn(PeopleSetMilestoneOverrideRequestSchema, req, 'setMilestoneOverride')
      const res = await ipcRenderer.invoke(IPC_CHANNELS.PEOPLE_SET_MILESTONE_OVERRIDE, valid)
      return parseOut(PeopleActionResponseSchema, res, 'setMilestoneOverride')
    }
  }
}
