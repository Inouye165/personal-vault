import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  DocumentClutterFilter,
  DocumentExtensionFacetItem,
  DocumentSummaryItem,
  HydratedDocSearchItemDto,
  InterpretedSearchFilters,
  MetadataAwarePhotoSearchResponse,
  PhotoFileTypeBasis,
  PhotoItem,
  PhotoMetadataFacetItem,
  ResolvedSubjectSelection,
  SearchClarificationPrompt,
  SemanticSearchResultItem,
  UnifiedDocumentFilters,
  UnifiedPhotoFilters,
  UnifiedSearchDocumentsResponse,
  UnifiedSearchModality,
  UnifiedSearchPhotosResponse,
  UnifiedSearchStatus
} from '../../../shared/validation/ipc-schemas'
import {
  hasAnyVisibleInterpretedChip,
  type RemovableInterpretedFilterField
} from '../components/search/SearchFilterChips'
import { getDocumentSearchSetupController } from './document-search-setup'
import { allocateSearchOwnerGen } from './search-owner'
import { mapSearchErrorToUserMessage } from '../utils/processing-errors'
import {
  computeInitialDisplayCounts,
  mergeDocumentMatches,
  mergePhotoMatches,
  type UnifiedDocumentMatch,
  type UnifiedPhotoMatch
} from '../utils/search-results'

export const UNIFIED_SEARCH_PAGE_SIZE = 20
const MAX_DUPLICATE_PREFETCH_PAGES = 3
const ALL_ITEMS_VIEW_STORAGE_KEY = 'pv.allItemsSearch.viewMode'

export type UnifiedModalityPhase = 'idle' | 'loading' | UnifiedSearchStatus
export type UnifiedNamePhase = 'idle' | 'loading' | 'ready' | 'error'
export type UnifiedViewMode = 'gallery' | 'list'

export interface UnifiedPhotoQuickFilters {
  readonly fileTypeBasis: PhotoFileTypeBasis
  readonly fileTypeValue: string | null
  readonly onlyUnknownDetectedFormat: boolean
}

export interface UnifiedDocumentQuickFilters {
  readonly clutterFilter: DocumentClutterFilter
  readonly textSourceKindFilter: 'native' | 'ocr' | null
  readonly extensionFilter: string | null
}

export const DEFAULT_UNIFIED_PHOTO_FILTERS: UnifiedPhotoQuickFilters = {
  fileTypeBasis: 'detected_format',
  fileTypeValue: null,
  onlyUnknownDetectedFormat: false
}

export const DEFAULT_UNIFIED_DOCUMENT_FILTERS: UnifiedDocumentQuickFilters = {
  clutterFilter: 'show_all',
  textSourceKindFilter: null,
  extensionFilter: null
}

function readStoredViewMode(): UnifiedViewMode {
  try {
    const val = window.localStorage?.getItem(ALL_ITEMS_VIEW_STORAGE_KEY)
    return val === 'list' ? 'list' : 'gallery'
  } catch {
    return 'gallery'
  }
}

function writeStoredViewMode(mode: UnifiedViewMode): void {
  try {
    window.localStorage?.setItem(ALL_ITEMS_VIEW_STORAGE_KEY, mode)
  } catch {
    // Ignore storage errors
  }
}

export function hasActivePhotoQuickFilters(filters: UnifiedPhotoQuickFilters): boolean {
  return filters.fileTypeValue !== null || filters.onlyUnknownDetectedFormat
}

export function hasActiveDocumentQuickFilters(filters: UnifiedDocumentQuickFilters): boolean {
  return (
    filters.clutterFilter !== 'show_all' ||
    filters.textSourceKindFilter !== null ||
    filters.extensionFilter !== null
  )
}

function buildPhotoFiltersPayload(
  filters: UnifiedPhotoQuickFilters
): UnifiedPhotoFilters | undefined {
  if (
    filters.fileTypeBasis === 'detected_format' &&
    filters.fileTypeValue === null &&
    !filters.onlyUnknownDetectedFormat
  ) {
    return undefined
  }
  return {
    fileTypeBasis: filters.fileTypeBasis,
    ...(filters.fileTypeValue !== null ? { fileTypeValue: filters.fileTypeValue } : {}),
    ...(filters.onlyUnknownDetectedFormat ? { onlyUnknownDetectedFormat: true } : {})
  }
}

function buildDocumentFiltersPayload(
  filters: UnifiedDocumentQuickFilters
): UnifiedDocumentFilters | undefined {
  if (!hasActiveDocumentQuickFilters(filters)) {
    return undefined
  }
  return {
    ...(filters.clutterFilter !== 'show_all' ? { clutterFilter: filters.clutterFilter } : {}),
    ...(filters.textSourceKindFilter !== null
      ? { textSourceKindFilter: filters.textSourceKindFilter }
      : {}),
    ...(filters.extensionFilter !== null ? { extensionFilter: filters.extensionFilter } : {})
  }
}

function mapRejectedErrorToPhase(
  err: unknown,
  sourceLabel: string
): {
  phase: 'timed_out' | 'error'
  errorMessage: string
  diagnosticDetail: string
} {
  const raw = err instanceof Error ? err.message : String(err)
  const phase = /timed?\s*out|timeout/i.test(raw) ? 'timed_out' : 'error'
  const mapped = mapSearchErrorToUserMessage(err, sourceLabel)
  return { phase, errorMessage: mapped.userMessage, diagnosticDetail: mapped.diagnosticDetail }
}

interface InternalPhotosState {
  readonly matchedSubjects?: boolean
  readonly subjectNotice?: string
  readonly interpretedFilters?: InterpretedSearchFilters | null
  readonly clarification?: SearchClarificationPrompt | null
  readonly semanticPhase: UnifiedModalityPhase
  readonly semanticResponse: UnifiedSearchPhotosResponse | null
  readonly semanticItems: readonly SemanticSearchResultItem[]
  readonly semanticTotal: number
  readonly semanticHasMore: boolean
  readonly semanticErrorMessage: string | null
  readonly namePhase: UnifiedNamePhase
  readonly nameItems: readonly PhotoItem[]
  readonly nameTotal: number
  readonly nameHasMore: boolean
  readonly nameErrorMessage: string | null
  readonly orderedIds: readonly number[]
  readonly displayCap: number | null
  readonly isLoadingMore: boolean
}

interface InternalDocsState {
  readonly semanticPhase: UnifiedModalityPhase
  readonly semanticResponse: UnifiedSearchDocumentsResponse | null
  readonly semanticItems: readonly HydratedDocSearchItemDto[]
  readonly semanticTotal: number
  readonly semanticHasMore: boolean
  readonly semanticErrorMessage: string | null
  readonly namePhase: UnifiedNamePhase
  readonly nameItems: readonly DocumentSummaryItem[]
  readonly nameTotal: number
  readonly nameHasMore: boolean
  readonly nameErrorMessage: string | null
  readonly orderedIds: readonly number[]
  readonly displayCap: number | null
  readonly isLoadingMore: boolean
}

function createIdlePhotosState(): InternalPhotosState {
  return {
    semanticPhase: 'idle',
    semanticResponse: null,
    semanticItems: [],
    semanticTotal: 0,
    semanticHasMore: false,
    semanticErrorMessage: null,
    namePhase: 'idle',
    nameItems: [],
    nameTotal: 0,
    nameHasMore: false,
    nameErrorMessage: null,
    orderedIds: [],
    displayCap: null,
    isLoadingMore: false
  }
}

function createIdleDocsState(): InternalDocsState {
  return {
    semanticPhase: 'idle',
    semanticResponse: null,
    semanticItems: [],
    semanticTotal: 0,
    semanticHasMore: false,
    semanticErrorMessage: null,
    namePhase: 'idle',
    nameItems: [],
    nameTotal: 0,
    nameHasMore: false,
    nameErrorMessage: null,
    orderedIds: [],
    displayCap: null,
    isLoadingMore: false
  }
}

export interface UnifiedPhotosViewState {
  readonly matchedSubjects?: boolean
  readonly subjectNotice?: string
  readonly interpretedFilters?: InterpretedSearchFilters | null
  readonly clarification?: SearchClarificationPrompt | null
  readonly semanticPhase: UnifiedModalityPhase
  readonly semanticResponse: UnifiedSearchPhotosResponse | null
  readonly semanticErrorMessage: string | null
  readonly namePhase: UnifiedNamePhase
  readonly nameErrorMessage: string | null
  readonly mergedItems: readonly UnifiedPhotoMatch[]
  readonly displayedItems: readonly UnifiedPhotoMatch[]
  readonly exactTotal: number | null
  readonly hasMore: boolean
  readonly isLoadingInitial: boolean
  readonly isLoadingMore: boolean
}

export interface UnifiedDocumentsViewState {
  readonly semanticPhase: UnifiedModalityPhase
  readonly semanticResponse: UnifiedSearchDocumentsResponse | null
  readonly semanticErrorMessage: string | null
  readonly namePhase: UnifiedNamePhase
  readonly nameErrorMessage: string | null
  readonly mergedItems: readonly UnifiedDocumentMatch[]
  readonly displayedItems: readonly UnifiedDocumentMatch[]
  readonly exactTotal: number | null
  readonly hasMore: boolean
  readonly isLoadingInitial: boolean
  readonly isLoadingMore: boolean
}

export interface UseUnifiedSearchOptions {
  readonly isSurfaceActive: boolean
}

export interface UseUnifiedSearchResult {
  readonly hasActiveSearch: boolean
  readonly submittedQuery: string
  readonly modality: UnifiedSearchModality
  readonly viewMode: UnifiedViewMode
  readonly photoFilters: UnifiedPhotoQuickFilters
  readonly documentFilters: UnifiedDocumentQuickFilters
  readonly photos: UnifiedPhotosViewState
  readonly documents: UnifiedDocumentsViewState
  readonly combined: {
    readonly displayedCount: number
    readonly exactTotal: number | null
    readonly isLoadingInitial: boolean
  }
  readonly docExtensionFacets: readonly DocumentExtensionFacetItem[]
  readonly photoFileTypeFacets: readonly PhotoMetadataFacetItem[]
  readonly isSearchingAny: boolean
  readonly hasAnyQuickFilter: boolean
  readonly statusAnnouncement: string
  readonly submitSearch: (query: string) => void
  readonly clearSearch: () => void
  readonly setModality: (modality: UnifiedSearchModality) => void
  readonly setViewMode: (mode: UnifiedViewMode) => void
  readonly updatePhotoFilters: (patch: Partial<UnifiedPhotoQuickFilters>) => void
  readonly updateDocumentFilters: (patch: Partial<UnifiedDocumentQuickFilters>) => void
  readonly resetQuickFilters: () => void
  readonly showMorePhotos: () => void
  readonly showMoreDocuments: () => void
  readonly retryPhotos: () => void
  readonly retryDocuments: () => void
  readonly selectDisambiguatedSubjects: (selections: ResolvedSubjectSelection[]) => void
  readonly removeSubjectFilter: (identityId: string, role: 'include' | 'exclude') => void
  readonly clearInterpretedFilter: (field: RemovableInterpretedFilterField) => void
  readonly updateInterpretedFilters: (next: InterpretedSearchFilters) => void
}

function summarizeViewState(
  label: 'Photos' | 'Documents',
  displayedCount: number,
  semanticPhase: UnifiedModalityPhase,
  namePhase: UnifiedNamePhase,
  exactTotal: number | null
): string {
  if (semanticPhase === 'loading' || namePhase === 'loading') {
    if (displayedCount === 0) return `Searching ${label.toLowerCase()}.`
  }
  const countText =
    exactTotal !== null ? `${exactTotal}` : displayedCount > 0 ? `at least ${displayedCount}` : '0'
  if (semanticPhase === 'ready' || namePhase === 'ready') {
    if (displayedCount > 0) {
      return `${label}: ${countText} ${countText === '1' ? 'match' : 'matches'} ready.`
    }
    if (semanticPhase === 'ready' && namePhase === 'ready') {
      return `${label}: no matches found.`
    }
  }
  if (semanticPhase === 'unprovisioned') {
    return label === 'Photos'
      ? 'Photo content search is optional.'
      : 'Document content search is optional.'
  }
  if (semanticPhase === 'corrupt') return `${label} content search needs setup again.`
  if (semanticPhase === 'timed_out') return `${label} search timed out.`
  if (semanticPhase === 'overloaded') return `${label} search queue is busy.`
  if (semanticPhase === 'cancelled') return `${label} search was cancelled.`
  if (semanticPhase === 'error' || namePhase === 'error') return `${label} search failed.`
  return ''
}

function needsSetupRefresh(phase: UnifiedModalityPhase): boolean {
  return phase === 'unprovisioned' || phase === 'corrupt'
}

export function useUnifiedSearch({
  isSurfaceActive
}: UseUnifiedSearchOptions): UseUnifiedSearchResult {
  const [hasActiveSearch, setHasActiveSearch] = useState(false)
  const [submittedQuery, setSubmittedQuery] = useState('')
  const [modality, setModalityState] = useState<UnifiedSearchModality>('all')
  const [viewMode, setViewModeState] = useState<UnifiedViewMode>(readStoredViewMode)
  const [photoFilters, setPhotoFiltersState] = useState<UnifiedPhotoQuickFilters>(
    DEFAULT_UNIFIED_PHOTO_FILTERS
  )
  const [documentFilters, setDocumentFiltersState] = useState<UnifiedDocumentQuickFilters>(
    DEFAULT_UNIFIED_DOCUMENT_FILTERS
  )
  const [photosState, setPhotosState] = useState<InternalPhotosState>(createIdlePhotosState)
  const [docsState, setDocsState] = useState<InternalDocsState>(createIdleDocsState)

  const [docExtensionFacets, setDocExtensionFacets] = useState<
    readonly DocumentExtensionFacetItem[]
  >([])
  const [photoFileTypeFacets, setPhotoFileTypeFacets] = useState<readonly PhotoMetadataFacetItem[]>(
    []
  )

  const isMountedRef = useRef(true)
  const photosOwnerGenRef = useRef<number | null>(null)
  const documentsOwnerGenRef = useRef<number | null>(null)
  const queryGenRef = useRef(0)
  const photosPageGenRef = useRef(0)
  const documentsPageGenRef = useRef(0)
  const activeQueryRef = useRef('')
  const modalityRef = useRef<UnifiedSearchModality>('all')
  const photoFiltersRef = useRef<UnifiedPhotoQuickFilters>(DEFAULT_UNIFIED_PHOTO_FILTERS)
  const documentFiltersRef = useRef<UnifiedDocumentQuickFilters>(DEFAULT_UNIFIED_DOCUMENT_FILTERS)
  const photosStateRef = useRef<InternalPhotosState>(photosState)
  const docsStateRef = useRef<InternalDocsState>(docsState)
  const filterOverridesRef = useRef<InterpretedSearchFilters | null>(null)
  const resolvedSubjectsRef = useRef<ResolvedSubjectSelection[] | null>(null)
  const docFacetsGenRef = useRef(0)
  const photoFacetsGenRef = useRef(0)
  const pendingRefreshRef = useRef<{ photos: boolean; documents: boolean }>({
    photos: false,
    documents: false
  })
  const isSurfaceActiveRef = useRef(isSurfaceActive)

  useEffect(() => {
    photosStateRef.current = photosState
  }, [photosState])

  useEffect(() => {
    docsStateRef.current = docsState
  }, [docsState])

  useEffect(() => {
    isSurfaceActiveRef.current = isSurfaceActive
  }, [isSurfaceActive])

  const setViewMode = useCallback((mode: UnifiedViewMode) => {
    setViewModeState(mode)
    writeStoredViewMode(mode)
  }, [])

  const sendCancelUnified = useCallback(
    (ownerGen: number, targetModality: UnifiedSearchModality = 'all') => {
      try {
        const result = window.api?.cancelUnifiedSearch?.({
          ownerSurface: 'unified',
          ownerGen,
          modality: targetModality
        })
        void result?.catch?.(() => {})
      } catch {
        // Ignore bridge errors during teardown
      }
    },
    []
  )

  const cancelActiveOwners = useCallback(
    (targetModality: UnifiedSearchModality = 'all') => {
      const photosGen = targetModality !== 'documents' ? photosOwnerGenRef.current : null
      const docsGen = targetModality !== 'photos' ? documentsOwnerGenRef.current : null

      if (targetModality !== 'documents') {
        photosOwnerGenRef.current = null
      }
      if (targetModality !== 'photos') {
        documentsOwnerGenRef.current = null
      }

      if (photosGen !== null && docsGen !== null) {
        if (photosGen === docsGen) {
          sendCancelUnified(photosGen, 'all')
        } else {
          sendCancelUnified(photosGen, 'photos')
          sendCancelUnified(docsGen, 'documents')
        }
        return
      }

      if (photosGen !== null) {
        sendCancelUnified(photosGen, targetModality === 'all' ? 'all' : 'photos')
      } else if (docsGen !== null) {
        sendCancelUnified(docsGen, targetModality === 'all' ? 'all' : 'documents')
      }
    },
    [sendCancelUnified]
  )

  const fetchPhotosStreams = useCallback(
    (initialOptions: {
      readonly query: string
      readonly ownerGen: number
      readonly queryGen: number
      readonly pageGen: number
      readonly filters: UnifiedPhotoQuickFilters
      readonly reset: boolean
      readonly fetchSemantic: boolean
      readonly fetchName: boolean
      readonly semanticOffset: number
      readonly nameOffset: number
      readonly duplicatePrefetchLeft?: number
      readonly initialMergedCount?: number
    }) => {
      const runBatch = (options: typeof initialOptions) => {
        const {
          query,
          ownerGen,
          queryGen,
          pageGen,
          filters,
          reset,
          fetchSemantic,
          fetchName,
          semanticOffset,
          nameOffset,
          duplicatePrefetchLeft = 0,
          initialMergedCount
        } = options

        const filenameTrimmed = query.trim().slice(0, 200)
        const searchSemanticFn = window.api?.searchUnifiedPhotos
        const getPhotosPageFn = window.api?.getPhotosPage
        const searchMetaFn = window.api?.searchPhotosMetadataAware

        const shouldRunMetaAware =
          reset &&
          typeof searchMetaFn === 'function' &&
          (query.trim().length > 0 || filterOverridesRef.current !== null)

        const applyMetaAwareResult = (res: MetadataAwarePhotoSearchResponse): boolean => {
          const isSubjectOrStructured = Boolean(
            filterOverridesRef.current !== null ||
            res.clarification ||
            res.interpretedFilters.place ||
            res.interpretedFilters.date ||
            res.interpretedFilters.camera ||
            (res.interpretedFilters.subjects && res.interpretedFilters.subjects.length > 0) ||
            (res.interpretedFilters.excludedSubjects &&
              res.interpretedFilters.excludedSubjects.length > 0) ||
            res.interpretedFilters.age ||
            res.interpretedFilters.excludeOtherDogs ||
            res.interpretedFilters.excludeOtherSubjects ||
            res.interpretedFilters.unsupportedNotice ||
            res.interpretedFilters.visualFallback
          )
          if (!isSubjectOrStructured) return false
          // Do NOT call cancelUnifiedSearch here: the serial probe/override path has not
          // launched a concurrent searchUnifiedPhotos stream, and retiring ownerGen would
          // break subsequent Show more / Retry calls on hybrid queries.
          const items = res.items.map((item) => item.photo)
          setPhotosState((prev) => ({
            ...prev,
            matchedSubjects: true,
            subjectNotice: res.interpretedFilters.subjectNotice,
            interpretedFilters: res.interpretedFilters,
            clarification: res.clarification ?? null,
            namePhase: 'ready',
            nameItems: items,
            nameTotal: res.totalMatched,
            nameHasMore: res.hasMore,
            nameErrorMessage: null,
            orderedIds: items.map((item) => item.id),
            semanticPhase: 'ready',
            semanticResponse: null,
            semanticErrorMessage: null,
            semanticItems: [],
            semanticHasMore: false,
            semanticTotal: 0,
            isLoadingMore: false
          }))
          return true
        }

        if (
          shouldRunMetaAware &&
          (filterOverridesRef.current !== null || resolvedSubjectsRef.current !== null)
        ) {
          setPhotosState((prev) => ({
            ...createIdlePhotosState(),
            interpretedFilters: filterOverridesRef.current ?? prev.interpretedFilters,
            semanticPhase: 'loading',
            namePhase: 'loading'
          }))
          void searchMetaFn({
            queryText: query,
            ...(filterOverridesRef.current ? { filterOverrides: filterOverridesRef.current } : {}),
            ...(resolvedSubjectsRef.current?.length
              ? { resolvedSubjects: resolvedSubjectsRef.current }
              : {}),
            offset: 0,
            limit: UNIFIED_SEARCH_PAGE_SIZE,
            fileTypeBasis: filters.fileTypeBasis,
            fileTypeValue: filters.fileTypeValue,
            onlyUnknownDetectedFormat: filters.onlyUnknownDetectedFormat,
            ownerSurface: 'unified',
            ownerGen
          })
            .then((res) => {
              if (
                !isMountedRef.current ||
                queryGen !== queryGenRef.current ||
                pageGen !== photosPageGenRef.current
              ) {
                return
              }
              applyMetaAwareResult(res)
            })
            .catch((err: unknown) => {
              if (
                !isMountedRef.current ||
                queryGen !== queryGenRef.current ||
                pageGen !== photosPageGenRef.current
              ) {
                return
              }
              setPhotosState((prev) => ({
                ...prev,
                semanticPhase: 'error',
                namePhase: 'error',
                nameErrorMessage: mapSearchErrorToUserMessage(err, 'photo search').userMessage
              }))
            })
          return
        }

        const runSemanticAndNameStreams = () => {
          const semPromise: Promise<void> =
            fetchSemantic && typeof searchSemanticFn === 'function'
              ? searchSemanticFn({
                  query,
                  ownerSurface: 'unified',
                  ownerGen,
                  offset: semanticOffset,
                  limit: UNIFIED_SEARCH_PAGE_SIZE,
                  photoFilters: buildPhotoFiltersPayload(filters)
                })
                  .then((res) => {
                    if (
                      !isMountedRef.current ||
                      queryGen !== queryGenRef.current ||
                      pageGen !== photosPageGenRef.current
                    ) {
                      return
                    }
                    setPhotosState((prev) => {
                      if (prev.matchedSubjects) return prev
                      if (res.status === 'ready') {
                        if (!res.result) {
                          return {
                            ...prev,
                            semanticPhase: 'error',
                            semanticErrorMessage:
                              'Photo search did not finish properly. Try again.'
                          }
                        }
                        if (res.result.modelStatus !== 'ready') {
                          return {
                            ...prev,
                            semanticPhase: res.result.modelStatus,
                            semanticResponse: res,
                            semanticErrorMessage: res.errorMessage
                              ? mapSearchErrorToUserMessage(res.errorMessage, 'photo search')
                                  .userMessage
                              : null
                          }
                        }
                        const nextSemItems =
                          semanticOffset === 0
                            ? res.result.items
                            : [...prev.semanticItems, ...res.result.items]
                        const merged = mergePhotoMatches({
                          previousOrderedIds: prev.orderedIds,
                          nameItems: prev.nameItems,
                          semanticItems: nextSemItems,
                          nameTotal: prev.nameTotal,
                          nameHasMore: prev.nameHasMore,
                          semanticTotal: res.result.totalMatched,
                          semanticHasMore: res.result.hasMore
                        })
                        return {
                          ...prev,
                          semanticPhase: 'ready',
                          semanticResponse: res,
                          semanticItems: nextSemItems,
                          semanticTotal: res.result.totalMatched,
                          semanticHasMore: res.result.hasMore,
                          semanticErrorMessage: null,
                          orderedIds: merged.orderedIds
                        }
                      }
                      return {
                        ...prev,
                        semanticPhase: res.status,
                        semanticResponse: res,
                        semanticErrorMessage: res.errorMessage
                          ? mapSearchErrorToUserMessage(res.errorMessage, 'photo search')
                              .userMessage
                          : null
                      }
                    })
                  })
                  .catch((err: unknown) => {
                    if (
                      !isMountedRef.current ||
                      queryGen !== queryGenRef.current ||
                      pageGen !== photosPageGenRef.current
                    ) {
                      return
                    }
                    const mapped = mapRejectedErrorToPhase(err, 'photo search')
                    setPhotosState((prev) =>
                      prev.matchedSubjects
                        ? prev
                        : {
                            ...prev,
                            semanticPhase: mapped.phase,
                            semanticErrorMessage: mapped.errorMessage
                          }
                    )
                  })
              : Promise.resolve()

          const namePromise: Promise<void> =
            fetchName && typeof getPhotosPageFn === 'function' && filenameTrimmed.length > 0
              ? getPhotosPageFn({
                  offset: nameOffset,
                  limit: UNIFIED_SEARCH_PAGE_SIZE,
                  mediaKindFilter: 'all',
                  ratingFilter: 'all',
                  flagFilter: 'all',
                  collectionId: null,
                  captureDateFrom: null,
                  captureDateTo: null,
                  captureMonth: null,
                  captureDay: null,
                  includeUnknownCaptureDate: false,
                  gpsBounds: null,
                  userPlaceId: null,
                  userPlaceLabel: null,
                  cameraNormalized: null,
                  onlyUnknownCamera: false,
                  lensNormalized: null,
                  onlyUnknownLens: false,
                  minWidthPx: null,
                  minHeightPx: null,
                  includeUnknownDimensions: false,
                  fileTypeBasis: filters.fileTypeBasis,
                  fileTypeValue: filters.fileTypeValue,
                  onlyUnknownDetectedFormat: filters.onlyUnknownDetectedFormat,
                  matchNamedSubjects: query.trim().length <= 200,
                  filenameQuery: filenameTrimmed
                })
                  .then((res) => {
                    if (
                      !isMountedRef.current ||
                      queryGen !== queryGenRef.current ||
                      pageGen !== photosPageGenRef.current
                    ) {
                      return
                    }
                    if (res.matchedSubjects) {
                      if (photosOwnerGenRef.current === ownerGen) {
                        photosOwnerGenRef.current = null
                      }
                      void window.api
                        ?.cancelUnifiedSearch?.({
                          ownerSurface: 'unified',
                          ownerGen,
                          modality: 'photos'
                        })
                        ?.catch(() => {})
                    }
                    setPhotosState((prev) => {
                      if (prev.matchedSubjects) return prev
                      const nextNameItems =
                        nameOffset === 0 ? res.items : [...prev.nameItems, ...res.items]
                      const hasMore =
                        typeof res.hasMore === 'boolean'
                          ? res.hasMore
                          : nextNameItems.length < res.totalCount
                      if (res.matchedSubjects) {
                        return {
                          ...prev,
                          matchedSubjects: true,
                          subjectNotice: res.subjectNotice,
                          namePhase: 'ready',
                          nameItems: nextNameItems,
                          nameTotal: res.totalCount,
                          nameHasMore: hasMore,
                          nameErrorMessage: null,
                          orderedIds: nextNameItems.map((item) => item.id),
                          semanticPhase: 'ready',
                          semanticResponse: null,
                          semanticErrorMessage: null,
                          semanticItems: [],
                          semanticHasMore: false,
                          semanticTotal: 0
                        }
                      }
                      const merged = mergePhotoMatches({
                        previousOrderedIds: prev.orderedIds,
                        nameItems: nextNameItems,
                        semanticItems: prev.semanticItems,
                        nameTotal: res.totalCount,
                        nameHasMore: hasMore,
                        semanticTotal: prev.semanticTotal,
                        semanticHasMore: prev.semanticHasMore
                      })
                      return {
                        ...prev,
                        namePhase: 'ready',
                        nameItems: nextNameItems,
                        nameTotal: res.totalCount,
                        nameHasMore: hasMore,
                        nameErrorMessage: null,
                        orderedIds: merged.orderedIds
                      }
                    })
                  })
                  .catch((err: unknown) => {
                    if (
                      !isMountedRef.current ||
                      queryGen !== queryGenRef.current ||
                      pageGen !== photosPageGenRef.current
                    ) {
                      return
                    }
                    setPhotosState((prev) =>
                      prev.matchedSubjects
                        ? prev
                        : {
                            ...prev,
                            namePhase: 'error',
                            nameErrorMessage: mapSearchErrorToUserMessage(
                              err,
                              'photo filename search'
                            ).userMessage
                          }
                    )
                  })
              : Promise.resolve()

          void Promise.all([semPromise, namePromise]).then(() => {
            if (
              !isMountedRef.current ||
              queryGen !== queryGenRef.current ||
              pageGen !== photosPageGenRef.current
            ) {
              return
            }
            const cur = photosStateRef.current
            const baseCount = initialMergedCount ?? cur.orderedIds.length
            const needMoreForDuplicates =
              !reset &&
              duplicatePrefetchLeft > 0 &&
              cur.orderedIds.length <= baseCount &&
              (cur.semanticHasMore || cur.nameHasMore)
            if (needMoreForDuplicates) {
              runBatch({
                query,
                ownerGen,
                queryGen,
                pageGen,
                filters,
                reset: false,
                fetchSemantic: cur.semanticHasMore,
                fetchName: cur.nameHasMore,
                semanticOffset: cur.semanticItems.length,
                nameOffset: cur.nameItems.length,
                duplicatePrefetchLeft: duplicatePrefetchLeft - 1,
                initialMergedCount: baseCount
              })
              return
            }
            setPhotosState((prev) => ({ ...prev, isLoadingMore: false }))
          })
        }

        setPhotosState((prev) => {
          const base = reset ? createIdlePhotosState() : prev
          const semMissing = fetchSemantic && typeof searchSemanticFn !== 'function'
          return {
            ...base,
            semanticPhase: semMissing ? 'error' : fetchSemantic ? 'loading' : base.semanticPhase,
            semanticErrorMessage: semMissing
              ? 'Photo content search is not available right now. Filename matches still work.'
              : fetchSemantic
                ? null
                : base.semanticErrorMessage,
            namePhase: fetchName
              ? typeof getPhotosPageFn === 'function'
                ? 'loading'
                : 'ready'
              : base.namePhase,
            nameErrorMessage: fetchName ? null : base.nameErrorMessage,
            isLoadingMore: !reset && (fetchSemantic || fetchName)
          }
        })

        // Probe metadata/subject parser FIRST when enabled so Unified Search never self-cancels
        // or double-runs CLIP against a structured/subject query.
        if (shouldRunMetaAware) {
          void searchMetaFn({
            queryText: query,
            offset: 0,
            limit: UNIFIED_SEARCH_PAGE_SIZE,
            fileTypeBasis: filters.fileTypeBasis,
            fileTypeValue: filters.fileTypeValue,
            onlyUnknownDetectedFormat: filters.onlyUnknownDetectedFormat,
            ownerSurface: 'unified',
            onlyIfStructuredOrSubject: true,
            ownerGen
          })
            .then((res) => {
              if (
                !isMountedRef.current ||
                queryGen !== queryGenRef.current ||
                pageGen !== photosPageGenRef.current
              ) {
                return
              }
              if (applyMetaAwareResult(res)) {
                return
              }
              runSemanticAndNameStreams()
            })
            .catch(() => {
              if (
                !isMountedRef.current ||
                queryGen !== queryGenRef.current ||
                pageGen !== photosPageGenRef.current
              ) {
                return
              }
              runSemanticAndNameStreams()
            })
          return
        }

        runSemanticAndNameStreams()
      }

      runBatch(initialOptions)
    },
    []
  )

  const fetchDocumentsStreams = useCallback(
    (initialOptions: {
      readonly query: string
      readonly ownerGen: number
      readonly queryGen: number
      readonly pageGen: number
      readonly filters: UnifiedDocumentQuickFilters
      readonly reset: boolean
      readonly fetchSemantic: boolean
      readonly fetchName: boolean
      readonly semanticOffset: number
      readonly nameOffset: number
      readonly duplicatePrefetchLeft?: number
      readonly initialMergedCount?: number
    }) => {
      const runBatch = (options: typeof initialOptions) => {
        const {
          query,
          ownerGen,
          queryGen,
          pageGen,
          filters,
          reset,
          fetchSemantic,
          fetchName,
          semanticOffset,
          nameOffset,
          duplicatePrefetchLeft = 0,
          initialMergedCount
        } = options

        const filenameTrimmed = query.trim().slice(0, 200)
        const searchSemanticFn = window.api?.searchUnifiedDocuments
        const getDocsPageFn = window.api?.getDocumentsPage
        const canRunName =
          fetchName &&
          filters.textSourceKindFilter === null &&
          typeof getDocsPageFn === 'function' &&
          filenameTrimmed.length > 0

        setDocsState((prev) => {
          const base = reset ? createIdleDocsState() : prev
          const semMissing = fetchSemantic && typeof searchSemanticFn !== 'function'
          return {
            ...base,
            semanticPhase: semMissing ? 'error' : fetchSemantic ? 'loading' : base.semanticPhase,
            semanticErrorMessage: semMissing
              ? 'Document content search is not available right now. Filename matches still work.'
              : fetchSemantic
                ? null
                : base.semanticErrorMessage,
            namePhase: canRunName ? 'loading' : fetchName ? 'ready' : base.namePhase,
            nameErrorMessage: fetchName ? null : base.nameErrorMessage,
            isLoadingMore: !reset && (fetchSemantic || canRunName)
          }
        })

        const semPromise: Promise<void> =
          fetchSemantic && typeof searchSemanticFn === 'function'
            ? searchSemanticFn({
                query,
                ownerSurface: 'unified',
                ownerGen,
                offset: semanticOffset,
                limit: UNIFIED_SEARCH_PAGE_SIZE,
                documentFilters: buildDocumentFiltersPayload(filters)
              })
                .then((res) => {
                  if (
                    !isMountedRef.current ||
                    queryGen !== queryGenRef.current ||
                    pageGen !== documentsPageGenRef.current
                  ) {
                    return
                  }
                  setDocsState((prev) => {
                    if (res.status === 'ready') {
                      if (!res.result) {
                        return {
                          ...prev,
                          semanticPhase: 'error',
                          semanticErrorMessage:
                            'Document search did not finish properly. Try again.'
                        }
                      }
                      const nextSemItems =
                        semanticOffset === 0
                          ? res.result.items
                          : [...prev.semanticItems, ...res.result.items]
                      const merged = mergeDocumentMatches({
                        previousOrderedIds: prev.orderedIds,
                        nameItems: prev.nameItems,
                        semanticItems: nextSemItems,
                        nameTotal: prev.nameTotal,
                        nameHasMore: prev.nameHasMore,
                        semanticTotal: res.result.totalMatched,
                        semanticHasMore: res.result.hasMore
                      })
                      return {
                        ...prev,
                        semanticPhase: 'ready',
                        semanticResponse: res,
                        semanticItems: nextSemItems,
                        semanticTotal: res.result.totalMatched,
                        semanticHasMore: res.result.hasMore,
                        semanticErrorMessage: null,
                        orderedIds: merged.orderedIds
                      }
                    }
                    return {
                      ...prev,
                      semanticPhase: res.status,
                      semanticResponse: res,
                      semanticErrorMessage: res.errorMessage
                        ? mapSearchErrorToUserMessage(res.errorMessage, 'document search')
                            .userMessage
                        : null
                    }
                  })
                })
                .catch((err: unknown) => {
                  if (
                    !isMountedRef.current ||
                    queryGen !== queryGenRef.current ||
                    pageGen !== documentsPageGenRef.current
                  ) {
                    return
                  }
                  const mapped = mapRejectedErrorToPhase(err, 'document search')
                  setDocsState((prev) => ({
                    ...prev,
                    semanticPhase: mapped.phase,
                    semanticErrorMessage: mapped.errorMessage
                  }))
                })
            : Promise.resolve()

        const namePromise: Promise<void> = canRunName
          ? getDocsPageFn({
              offset: nameOffset,
              limit: UNIFIED_SEARCH_PAGE_SIZE,
              filenameQuery: filenameTrimmed,
              extensionFilter: filters.extensionFilter,
              clutterFilter: filters.clutterFilter
            })
              .then((res) => {
                if (
                  !isMountedRef.current ||
                  queryGen !== queryGenRef.current ||
                  pageGen !== documentsPageGenRef.current
                ) {
                  return
                }
                setDocsState((prev) => {
                  const nextNameItems =
                    nameOffset === 0 ? res.items : [...prev.nameItems, ...res.items]
                  const hasMore = nextNameItems.length < res.totalCount
                  const merged = mergeDocumentMatches({
                    previousOrderedIds: prev.orderedIds,
                    nameItems: nextNameItems,
                    semanticItems: prev.semanticItems,
                    nameTotal: res.totalCount,
                    nameHasMore: hasMore,
                    semanticTotal: prev.semanticTotal,
                    semanticHasMore: prev.semanticHasMore
                  })
                  return {
                    ...prev,
                    namePhase: 'ready',
                    nameItems: nextNameItems,
                    nameTotal: res.totalCount,
                    nameHasMore: hasMore,
                    nameErrorMessage: null,
                    orderedIds: merged.orderedIds
                  }
                })
              })
              .catch((err: unknown) => {
                if (
                  !isMountedRef.current ||
                  queryGen !== queryGenRef.current ||
                  pageGen !== documentsPageGenRef.current
                ) {
                  return
                }
                setDocsState((prev) => ({
                  ...prev,
                  namePhase: 'error',
                  nameErrorMessage: mapSearchErrorToUserMessage(err, 'document filename search')
                    .userMessage
                }))
              })
          : Promise.resolve()

        void Promise.all([semPromise, namePromise]).then(() => {
          if (
            !isMountedRef.current ||
            queryGen !== queryGenRef.current ||
            pageGen !== documentsPageGenRef.current
          ) {
            return
          }
          const cur = docsStateRef.current
          const baseCount = initialMergedCount ?? cur.orderedIds.length
          const canFetchNameMore = filters.textSourceKindFilter === null && cur.nameHasMore
          const needMoreForDuplicates =
            !reset &&
            duplicatePrefetchLeft > 0 &&
            cur.orderedIds.length <= baseCount &&
            (cur.semanticHasMore || canFetchNameMore)
          if (needMoreForDuplicates) {
            runBatch({
              query,
              ownerGen,
              queryGen,
              pageGen,
              filters,
              reset: false,
              fetchSemantic: cur.semanticHasMore,
              fetchName: canFetchNameMore,
              semanticOffset: cur.semanticItems.length,
              nameOffset: cur.nameItems.length,
              duplicatePrefetchLeft: duplicatePrefetchLeft - 1,
              initialMergedCount: baseCount
            })
            return
          }
          setDocsState((prev) => ({ ...prev, isLoadingMore: false }))
        })
      }

      runBatch(initialOptions)
    },
    []
  )

  const dispatchPhotosOnly = useCallback(
    (query: string, nextPhotoFilters: UnifiedPhotoQuickFilters) => {
      pendingRefreshRef.current.photos = false
      const queryGen = queryGenRef.current
      const photosPageGen = ++photosPageGenRef.current
      const ownerGen = allocateSearchOwnerGen()
      photosOwnerGenRef.current = ownerGen
      fetchPhotosStreams({
        query,
        ownerGen,
        queryGen,
        pageGen: photosPageGen,
        filters: nextPhotoFilters,
        reset: true,
        fetchSemantic: true,
        fetchName: true,
        semanticOffset: 0,
        nameOffset: 0
      })
    },
    [fetchPhotosStreams]
  )

  const dispatchDocumentsOnly = useCallback(
    (query: string, nextDocFilters: UnifiedDocumentQuickFilters) => {
      pendingRefreshRef.current.documents = false
      const queryGen = queryGenRef.current
      const docsPageGen = ++documentsPageGenRef.current
      const ownerGen = allocateSearchOwnerGen()
      documentsOwnerGenRef.current = ownerGen
      fetchDocumentsStreams({
        query,
        ownerGen,
        queryGen,
        pageGen: docsPageGen,
        filters: nextDocFilters,
        reset: true,
        fetchSemantic: true,
        fetchName: true,
        semanticOffset: 0,
        nameOffset: 0
      })
    },
    [fetchDocumentsStreams]
  )

  const dispatchQueryForCurrentState = useCallback(
    (
      query: string,
      nextModality: UnifiedSearchModality,
      nextPhotoFilters: UnifiedPhotoQuickFilters,
      nextDocFilters: UnifiedDocumentQuickFilters
    ) => {
      pendingRefreshRef.current = { photos: false, documents: false }
      const queryGen = ++queryGenRef.current
      const photosPageGen = ++photosPageGenRef.current
      const docsPageGen = ++documentsPageGenRef.current
      const ownerGen = allocateSearchOwnerGen()

      if (nextModality === 'all' || nextModality === 'photos') {
        photosOwnerGenRef.current = ownerGen
        fetchPhotosStreams({
          query,
          ownerGen,
          queryGen,
          pageGen: photosPageGen,
          filters: nextPhotoFilters,
          reset: true,
          fetchSemantic: true,
          fetchName: true,
          semanticOffset: 0,
          nameOffset: 0
        })
      } else {
        photosOwnerGenRef.current = null
        setPhotosState(createIdlePhotosState())
      }

      if (nextModality === 'all' || nextModality === 'documents') {
        documentsOwnerGenRef.current = ownerGen
        fetchDocumentsStreams({
          query,
          ownerGen,
          queryGen,
          pageGen: docsPageGen,
          filters: nextDocFilters,
          reset: true,
          fetchSemantic: true,
          fetchName: true,
          semanticOffset: 0,
          nameOffset: 0
        })
      } else {
        documentsOwnerGenRef.current = null
        setDocsState(createIdleDocsState())
      }
    },
    [fetchDocumentsStreams, fetchPhotosStreams]
  )

  useEffect(() => {
    isMountedRef.current = true
    return () => {
      isMountedRef.current = false
      queryGenRef.current += 1
      photosPageGenRef.current += 1
      documentsPageGenRef.current += 1
      cancelActiveOwners('all')
    }
  }, [cancelActiveOwners])

  // Cancel active unified search when leaving All Items; refresh when returning after setup
  const prevSurfaceActiveRef = useRef(isSurfaceActive)
  useEffect(() => {
    const wasActive = prevSurfaceActiveRef.current
    prevSurfaceActiveRef.current = isSurfaceActive
    if (!wasActive && isSurfaceActive && activeQueryRef.current) {
      const refreshPhotos =
        modalityRef.current !== 'documents' &&
        (pendingRefreshRef.current.photos ||
          needsSetupRefresh(photosStateRef.current.semanticPhase))
      const refreshDocs =
        modalityRef.current !== 'photos' &&
        (pendingRefreshRef.current.documents ||
          needsSetupRefresh(docsStateRef.current.semanticPhase))
      if (refreshPhotos || refreshDocs) {
        queueMicrotask(() => {
          if (!isMountedRef.current || !activeQueryRef.current || !isSurfaceActiveRef.current) {
            return
          }
          if (refreshPhotos && refreshDocs) {
            dispatchQueryForCurrentState(
              activeQueryRef.current,
              modalityRef.current,
              photoFiltersRef.current,
              documentFiltersRef.current
            )
          } else if (refreshPhotos) {
            dispatchPhotosOnly(activeQueryRef.current, photoFiltersRef.current)
          } else if (refreshDocs) {
            dispatchDocumentsOnly(activeQueryRef.current, documentFiltersRef.current)
          }
        })
      }
      return
    }
    if (wasActive && !isSurfaceActive) {
      queryGenRef.current += 1
      photosPageGenRef.current += 1
      documentsPageGenRef.current += 1
      cancelActiveOwners('all')
      queueMicrotask(() => {
        if (!isMountedRef.current || isSurfaceActiveRef.current) return
        setPhotosState((prev) => ({
          ...prev,
          semanticPhase: prev.semanticPhase === 'loading' ? 'cancelled' : prev.semanticPhase,
          semanticErrorMessage:
            prev.semanticPhase === 'loading'
              ? 'Search paused while viewing another tab.'
              : prev.semanticErrorMessage,
          namePhase: prev.namePhase === 'loading' ? 'idle' : prev.namePhase,
          isLoadingMore: false
        }))
        setDocsState((prev) => ({
          ...prev,
          semanticPhase: prev.semanticPhase === 'loading' ? 'cancelled' : prev.semanticPhase,
          semanticErrorMessage:
            prev.semanticPhase === 'loading'
              ? 'Search paused while viewing another tab.'
              : prev.semanticErrorMessage,
          namePhase: prev.namePhase === 'loading' ? 'idle' : prev.namePhase,
          isLoadingMore: false
        }))
      })
    }
  }, [
    cancelActiveOwners,
    dispatchDocumentsOnly,
    dispatchPhotosOnly,
    dispatchQueryForCurrentState,
    isSurfaceActive
  ])

  // Refresh open search on setup/indexing completion (immediately if active, or upon return)
  useEffect(() => {
    if (!hasActiveSearch) return
    const triggerRefreshForModality = (target: 'photos' | 'documents') => {
      if (!activeQueryRef.current) return
      if (target === 'photos' && modalityRef.current === 'documents') return
      if (target === 'documents' && modalityRef.current === 'photos') return
      if (!isSurfaceActiveRef.current) {
        pendingRefreshRef.current[target] = true
        return
      }
      if (target === 'photos') {
        dispatchPhotosOnly(activeQueryRef.current, photoFiltersRef.current)
      } else {
        dispatchDocumentsOnly(activeQueryRef.current, documentFiltersRef.current)
      }
    }

    let prevPhotoModelState: string | null = null
    let prevDocModelState: string | null = null
    let prevSetupCompletedRun: boolean | null = null

    const unsubPhotoIndex = window.api?.onSemanticIndexProgress?.((progress) => {
      if (progress.status === 'completed') triggerRefreshForModality('photos')
    })
    const unsubPhotoModel = window.api?.onSemanticModelStatus?.((status) => {
      const prev = prevPhotoModelState
      prevPhotoModelState = status.state
      if (status.state === 'ready' && prev !== null && prev !== 'ready') {
        triggerRefreshForModality('photos')
      }
    })
    const unsubDocIndex = window.api?.onDocumentSemanticProgress?.((progress) => {
      if (progress.status === 'completed') triggerRefreshForModality('documents')
    })
    const unsubDocModel = window.api?.onDocSemanticModelStatus?.((status) => {
      const prev = prevDocModelState
      prevDocModelState = status.state
      if (status.state === 'ready' && prev !== null && prev !== 'ready') {
        triggerRefreshForModality('documents')
      }
    })
    const setupController = getDocumentSearchSetupController()
    prevSetupCompletedRun = setupController.getSnapshot().completedRun
    const unsubSetup = setupController.subscribe((snapshot) => {
      const prev = prevSetupCompletedRun
      prevSetupCompletedRun = snapshot.completedRun
      if (snapshot.completedRun && prev === false) {
        triggerRefreshForModality('documents')
      }
    })

    return () => {
      unsubPhotoIndex?.()
      unsubPhotoModel?.()
      unsubDocIndex?.()
      unsubDocModel?.()
      unsubSetup?.()
    }
  }, [dispatchDocumentsOnly, dispatchPhotosOnly, hasActiveSearch])

  useEffect(() => {
    if (!isSurfaceActive || !hasActiveSearch) return
    const getExtFacets = window.api?.getDocumentExtensionFacets
    if (typeof getExtFacets !== 'function') return
    const gen = ++docFacetsGenRef.current
    void getExtFacets({ limit: 50, offset: 0 })
      .then((res) => {
        if (!isMountedRef.current || gen !== docFacetsGenRef.current) return
        setDocExtensionFacets(res.items)
      })
      .catch(() => {})
  }, [isSurfaceActive, hasActiveSearch])

  useEffect(() => {
    if (!isSurfaceActive || !hasActiveSearch) return
    const getPhotoFacets = window.api?.getPhotoMetadataFacets
    if (typeof getPhotoFacets !== 'function') return
    const gen = ++photoFacetsGenRef.current
    void getPhotoFacets({
      field: photoFilters.fileTypeBasis,
      limit: 50,
      offset: 0
    })
      .then((res) => {
        if (!isMountedRef.current || gen !== photoFacetsGenRef.current) return
        setPhotoFileTypeFacets(res.items)
      })
      .catch(() => {})
  }, [isSurfaceActive, hasActiveSearch, photoFilters.fileTypeBasis])

  const submitSearch = useCallback(
    (rawQuery: string) => {
      const trimmed = rawQuery.trim()
      if (!trimmed) return
      activeQueryRef.current = trimmed
      filterOverridesRef.current = null
      resolvedSubjectsRef.current = null
      setSubmittedQuery(trimmed)
      setHasActiveSearch(true)
      dispatchQueryForCurrentState(
        trimmed,
        modalityRef.current,
        photoFiltersRef.current,
        documentFiltersRef.current
      )
    },
    [dispatchQueryForCurrentState]
  )

  const clearSearch = useCallback(() => {
    queryGenRef.current += 1
    photosPageGenRef.current += 1
    documentsPageGenRef.current += 1
    pendingRefreshRef.current = { photos: false, documents: false }
    activeQueryRef.current = ''
    filterOverridesRef.current = null
    resolvedSubjectsRef.current = null
    setHasActiveSearch(false)
    setSubmittedQuery('')
    setPhotosState(createIdlePhotosState())
    setDocsState(createIdleDocsState())
    cancelActiveOwners('all')
  }, [cancelActiveOwners])

  const setModality = useCallback(
    (nextModality: UnifiedSearchModality) => {
      if (nextModality === modalityRef.current) return
      modalityRef.current = nextModality
      setModalityState(nextModality)

      if (!activeQueryRef.current) return

      if (nextModality === 'photos') {
        cancelActiveOwners('documents')
      } else if (nextModality === 'documents') {
        cancelActiveOwners('photos')
      }

      dispatchQueryForCurrentState(
        activeQueryRef.current,
        nextModality,
        photoFiltersRef.current,
        documentFiltersRef.current
      )
    },
    [cancelActiveOwners, dispatchQueryForCurrentState]
  )

  const updatePhotoFilters = useCallback(
    (patch: Partial<UnifiedPhotoQuickFilters>) => {
      const next: UnifiedPhotoQuickFilters = { ...photoFiltersRef.current, ...patch }
      photoFiltersRef.current = next
      setPhotoFiltersState(next)
      if (!activeQueryRef.current || modalityRef.current === 'documents') return
      dispatchQueryForCurrentState(
        activeQueryRef.current,
        modalityRef.current,
        next,
        documentFiltersRef.current
      )
    },
    [dispatchQueryForCurrentState]
  )

  const updateDocumentFilters = useCallback(
    (patch: Partial<UnifiedDocumentQuickFilters>) => {
      const next: UnifiedDocumentQuickFilters = { ...documentFiltersRef.current, ...patch }
      documentFiltersRef.current = next
      setDocumentFiltersState(next)
      if (!activeQueryRef.current || modalityRef.current === 'photos') return
      dispatchQueryForCurrentState(
        activeQueryRef.current,
        modalityRef.current,
        photoFiltersRef.current,
        next
      )
    },
    [dispatchQueryForCurrentState]
  )

  const resetQuickFilters = useCallback(() => {
    modalityRef.current = 'all'
    photoFiltersRef.current = DEFAULT_UNIFIED_PHOTO_FILTERS
    documentFiltersRef.current = DEFAULT_UNIFIED_DOCUMENT_FILTERS
    setModalityState('all')
    setPhotoFiltersState(DEFAULT_UNIFIED_PHOTO_FILTERS)
    setDocumentFiltersState(DEFAULT_UNIFIED_DOCUMENT_FILTERS)
    if (!activeQueryRef.current) return
    dispatchQueryForCurrentState(
      activeQueryRef.current,
      'all',
      DEFAULT_UNIFIED_PHOTO_FILTERS,
      DEFAULT_UNIFIED_DOCUMENT_FILTERS
    )
  }, [dispatchQueryForCurrentState])

  const mergedPhotos = useMemo(
    () =>
      mergePhotoMatches({
        previousOrderedIds: photosState.orderedIds,
        nameItems: photosState.nameItems,
        semanticItems: photosState.semanticItems,
        nameTotal: photosState.nameTotal,
        nameHasMore: photosState.nameHasMore,
        semanticTotal: photosState.semanticTotal,
        semanticHasMore: photosState.semanticHasMore
      }),
    [
      photosState.nameHasMore,
      photosState.nameItems,
      photosState.nameTotal,
      photosState.orderedIds,
      photosState.semanticHasMore,
      photosState.semanticItems,
      photosState.semanticTotal
    ]
  )

  const mergedDocuments = useMemo(
    () =>
      mergeDocumentMatches({
        previousOrderedIds: docsState.orderedIds,
        nameItems: docsState.nameItems,
        semanticItems: docsState.semanticItems,
        nameTotal: docsState.nameTotal,
        nameHasMore: docsState.nameHasMore,
        semanticTotal: docsState.semanticTotal,
        semanticHasMore: docsState.semanticHasMore
      }),
    [
      docsState.nameHasMore,
      docsState.nameItems,
      docsState.nameTotal,
      docsState.orderedIds,
      docsState.semanticHasMore,
      docsState.semanticItems,
      docsState.semanticTotal
    ]
  )

  const initialCounts = useMemo(
    () =>
      computeInitialDisplayCounts(
        modality === 'documents' ? 0 : mergedPhotos.items.length,
        modality === 'photos' ? 0 : mergedDocuments.items.length,
        UNIFIED_SEARCH_PAGE_SIZE
      ),
    [mergedDocuments.items.length, mergedPhotos.items.length, modality]
  )

  const photoCap = photosState.displayCap ?? initialCounts.photos
  const docCap = docsState.displayCap ?? initialCounts.documents

  const displayedPhotoItems = useMemo(
    () => mergedPhotos.items.slice(0, photoCap),
    [mergedPhotos.items, photoCap]
  )
  const displayedDocItems = useMemo(
    () => mergedDocuments.items.slice(0, docCap),
    [mergedDocuments.items, docCap]
  )

  const photosHasMore =
    modality !== 'documents' &&
    (displayedPhotoItems.length < mergedPhotos.items.length ||
      photosState.semanticHasMore ||
      photosState.nameHasMore)

  const docsHasMore =
    modality !== 'photos' &&
    (displayedDocItems.length < mergedDocuments.items.length ||
      docsState.semanticHasMore ||
      (documentFilters.textSourceKindFilter === null && docsState.nameHasMore))

  const showMorePhotos = useCallback(() => {
    const query = activeQueryRef.current
    if (!query || modalityRef.current === 'documents') return
    const cur = photosStateRef.current
    if (cur.isLoadingMore) return

    const curCounts = computeInitialDisplayCounts(
      cur.orderedIds.length,
      modalityRef.current === 'photos' ? 0 : docsStateRef.current.orderedIds.length,
      UNIFIED_SEARCH_PAGE_SIZE
    )
    const currentPhotoCap = cur.displayCap ?? curCounts.photos
    const nextPhotoCap = currentPhotoCap + UNIFIED_SEARCH_PAGE_SIZE
    const docFreezeCap = docsStateRef.current.displayCap ?? curCounts.documents

    setPhotosState((prev) => ({ ...prev, displayCap: nextPhotoCap }))
    if (modalityRef.current === 'all' && docsStateRef.current.displayCap === null) {
      setDocsState((prev) => ({ ...prev, displayCap: docFreezeCap }))
    }

    const needSemantic = cur.semanticHasMore && cur.orderedIds.length < nextPhotoCap
    const needName = cur.nameHasMore && cur.orderedIds.length < nextPhotoCap
    if (!needSemantic && !needName) return

    const queryGen = queryGenRef.current
    const pageGen = ++photosPageGenRef.current
    const ownerGen =
      photosOwnerGenRef.current ?? (photosOwnerGenRef.current = allocateSearchOwnerGen())

    if (cur.interpretedFilters && typeof window.api?.searchPhotosMetadataAware === 'function') {
      setPhotosState((prev) => ({ ...prev, isLoadingMore: true }))
      void window.api
        .searchPhotosMetadataAware({
          queryText: query,
          filterOverrides: filterOverridesRef.current ?? cur.interpretedFilters,
          ...(resolvedSubjectsRef.current?.length
            ? { resolvedSubjects: resolvedSubjectsRef.current }
            : {}),
          offset: cur.nameItems.length,
          limit: UNIFIED_SEARCH_PAGE_SIZE,
          fileTypeBasis: photoFiltersRef.current.fileTypeBasis,
          fileTypeValue: photoFiltersRef.current.fileTypeValue,
          onlyUnknownDetectedFormat: photoFiltersRef.current.onlyUnknownDetectedFormat,
          ownerSurface: 'unified',
          ownerGen
        })
        .then((res) => {
          if (
            !isMountedRef.current ||
            queryGen !== queryGenRef.current ||
            pageGen !== photosPageGenRef.current
          ) {
            return
          }
          const morePhotos = res.items.map((i) => i.photo)
          setPhotosState((prev) => {
            const combined = [...prev.nameItems, ...morePhotos]
            const seen = new Set<number>()
            const deduped = combined.filter((p) =>
              seen.has(p.id) ? false : (seen.add(p.id), true)
            )
            return {
              ...prev,
              nameItems: deduped,
              nameTotal: res.totalMatched,
              nameHasMore: res.hasMore,
              orderedIds: deduped.map((p) => p.id),
              isLoadingMore: false
            }
          })
        })
        .catch(() => {
          if (
            !isMountedRef.current ||
            queryGen !== queryGenRef.current ||
            pageGen !== photosPageGenRef.current
          ) {
            return
          }
          setPhotosState((prev) => ({
            ...prev,
            nameErrorMessage:
              'Could not load more photos right now. Your shown results are still available.',
            isLoadingMore: false
          }))
        })
      return
    }

    fetchPhotosStreams({
      query,
      ownerGen,
      queryGen,
      pageGen,
      filters: photoFiltersRef.current,
      reset: false,
      fetchSemantic: needSemantic,
      fetchName: needName,
      semanticOffset: cur.semanticItems.length,
      nameOffset: cur.nameItems.length,
      duplicatePrefetchLeft: MAX_DUPLICATE_PREFETCH_PAGES,
      initialMergedCount: cur.orderedIds.length
    })
  }, [fetchPhotosStreams])

  const showMoreDocuments = useCallback(() => {
    const query = activeQueryRef.current
    if (!query || modalityRef.current === 'photos') return
    const cur = docsStateRef.current
    if (cur.isLoadingMore) return

    const curCounts = computeInitialDisplayCounts(
      modalityRef.current === 'documents' ? 0 : photosStateRef.current.orderedIds.length,
      cur.orderedIds.length,
      UNIFIED_SEARCH_PAGE_SIZE
    )
    const currentDocCap = cur.displayCap ?? curCounts.documents
    const nextDocCap = currentDocCap + UNIFIED_SEARCH_PAGE_SIZE
    const photoFreezeCap = photosStateRef.current.displayCap ?? curCounts.photos

    setDocsState((prev) => ({ ...prev, displayCap: nextDocCap }))
    if (modalityRef.current === 'all' && photosStateRef.current.displayCap === null) {
      setPhotosState((prev) => ({ ...prev, displayCap: photoFreezeCap }))
    }

    const canName = documentFiltersRef.current.textSourceKindFilter === null && cur.nameHasMore
    const needSemantic = cur.semanticHasMore && cur.orderedIds.length < nextDocCap
    const needName = canName && cur.orderedIds.length < nextDocCap
    if (!needSemantic && !needName) return

    const queryGen = queryGenRef.current
    const pageGen = ++documentsPageGenRef.current
    const ownerGen =
      documentsOwnerGenRef.current ?? (documentsOwnerGenRef.current = allocateSearchOwnerGen())
    fetchDocumentsStreams({
      query,
      ownerGen,
      queryGen,
      pageGen,
      filters: documentFiltersRef.current,
      reset: false,
      fetchSemantic: needSemantic,
      fetchName: needName,
      semanticOffset: cur.semanticItems.length,
      nameOffset: cur.nameItems.length,
      duplicatePrefetchLeft: MAX_DUPLICATE_PREFETCH_PAGES,
      initialMergedCount: cur.orderedIds.length
    })
  }, [fetchDocumentsStreams])

  const retryPhotos = useCallback(() => {
    const query = activeQueryRef.current
    if (!query || modalityRef.current === 'documents') return
    const cur = photosStateRef.current
    const queryGen = queryGenRef.current
    const pageGen = ++photosPageGenRef.current
    if (photosOwnerGenRef.current === null || cur.semanticPhase === 'cancelled') {
      photosOwnerGenRef.current = allocateSearchOwnerGen()
    }
    const ownerGen = photosOwnerGenRef.current ?? allocateSearchOwnerGen()
    photosOwnerGenRef.current = ownerGen
    if (cur.interpretedFilters && typeof window.api?.searchPhotosMetadataAware === 'function') {
      setPhotosState((prev) => ({
        ...prev,
        nameErrorMessage: null,
        semanticPhase: 'loading',
        namePhase: 'loading'
      }))
      void window.api
        .searchPhotosMetadataAware({
          queryText: query,
          filterOverrides: filterOverridesRef.current ?? cur.interpretedFilters,
          ...(resolvedSubjectsRef.current?.length
            ? { resolvedSubjects: resolvedSubjectsRef.current }
            : {}),
          offset: 0,
          limit: UNIFIED_SEARCH_PAGE_SIZE,
          fileTypeBasis: photoFiltersRef.current.fileTypeBasis,
          fileTypeValue: photoFiltersRef.current.fileTypeValue,
          onlyUnknownDetectedFormat: photoFiltersRef.current.onlyUnknownDetectedFormat,
          ownerSurface: 'unified',
          ownerGen
        })
        .then((res) => {
          if (
            !isMountedRef.current ||
            queryGen !== queryGenRef.current ||
            pageGen !== photosPageGenRef.current
          ) {
            return
          }
          const items = res.items.map((item) => item.photo)
          setPhotosState((prev) => ({
            ...prev,
            matchedSubjects: true,
            subjectNotice: res.interpretedFilters.subjectNotice,
            interpretedFilters: res.interpretedFilters,
            clarification: res.clarification ?? null,
            namePhase: 'ready',
            nameItems: items,
            nameTotal: res.totalMatched,
            nameHasMore: res.hasMore,
            nameErrorMessage: null,
            orderedIds: items.map((item) => item.id),
            semanticPhase: 'ready',
            semanticResponse: null,
            semanticErrorMessage: null,
            semanticItems: [],
            semanticHasMore: false,
            semanticTotal: 0,
            isLoadingMore: false
          }))
        })
        .catch((err: unknown) => {
          if (
            !isMountedRef.current ||
            queryGen !== queryGenRef.current ||
            pageGen !== photosPageGenRef.current
          ) {
            return
          }
          setPhotosState((prev) => ({
            ...prev,
            semanticPhase: 'error',
            namePhase: 'error',
            nameErrorMessage: mapSearchErrorToUserMessage(err, 'photo search').userMessage,
            isLoadingMore: false
          }))
        })
      return
    }
    const shouldRetrySem =
      cur.semanticPhase === 'idle' ||
      cur.semanticPhase === 'timed_out' ||
      cur.semanticPhase === 'overloaded' ||
      cur.semanticPhase === 'cancelled' ||
      cur.semanticPhase === 'error'
    const shouldRetryName = cur.namePhase === 'idle' || cur.namePhase === 'error'
    fetchPhotosStreams({
      query,
      ownerGen,
      queryGen,
      pageGen,
      filters: photoFiltersRef.current,
      reset: false,
      fetchSemantic: !cur.matchedSubjects && (shouldRetrySem || !shouldRetryName),
      fetchName: shouldRetryName,
      semanticOffset: cur.semanticItems.length,
      nameOffset: cur.nameItems.length
    })
  }, [fetchPhotosStreams])

  const retryDocuments = useCallback(() => {
    const query = activeQueryRef.current
    if (!query || modalityRef.current === 'photos') return
    const cur = docsStateRef.current
    const queryGen = queryGenRef.current
    const pageGen = ++documentsPageGenRef.current
    if (documentsOwnerGenRef.current === null || cur.semanticPhase === 'cancelled') {
      documentsOwnerGenRef.current = allocateSearchOwnerGen()
    }
    const ownerGen = documentsOwnerGenRef.current
    const shouldRetrySem =
      cur.semanticPhase === 'idle' ||
      cur.semanticPhase === 'timed_out' ||
      cur.semanticPhase === 'overloaded' ||
      cur.semanticPhase === 'cancelled' ||
      cur.semanticPhase === 'error'
    const shouldRetryName = cur.namePhase === 'idle' || cur.namePhase === 'error'
    fetchDocumentsStreams({
      query,
      ownerGen,
      queryGen,
      pageGen,
      filters: documentFiltersRef.current,
      reset: false,
      fetchSemantic: shouldRetrySem || !shouldRetryName,
      fetchName: shouldRetryName,
      semanticOffset: cur.semanticItems.length,
      nameOffset: cur.nameItems.length
    })
  }, [fetchDocumentsStreams])

  const updateInterpretedFilters = useCallback(
    (next: InterpretedSearchFilters) => {
      filterOverridesRef.current = next
      // Do NOT bump queryGenRef here — only photos are refreshing; bumping shared
      // queryGenRef would silently stall any in-flight Documents search.
      const queryGen = queryGenRef.current
      const pageGen = ++photosPageGenRef.current
      const ownerGen = allocateSearchOwnerGen()
      photosOwnerGenRef.current = ownerGen
      fetchPhotosStreams({
        query: activeQueryRef.current,
        ownerGen,
        queryGen,
        pageGen,
        filters: photoFiltersRef.current,
        reset: true,
        fetchSemantic: true,
        fetchName: false,
        semanticOffset: 0,
        nameOffset: 0
      })
    },
    [fetchPhotosStreams]
  )

  const clearInterpretedFilter = useCallback(
    (field: RemovableInterpretedFilterField) => {
      const curr = photosStateRef.current.interpretedFilters
      if (!curr) {
        clearSearch()
        return
      }
      const next: InterpretedSearchFilters = { ...curr }
      if (field === 'place' || field === 'date' || field === 'camera' || field === 'visualTerms') {
        next[field] = null
      } else if (field === 'age') {
        delete next.age
      } else if (field === 'excludeOtherDogs') {
        delete next.excludeOtherDogs
      } else if (field === 'excludeOtherSubjects') {
        delete next.excludeOtherSubjects
      } else if (field === 'sortOrder') {
        delete next.sortOrder
      } else if (field === 'together') {
        delete next.together
      }
      if (!hasAnyVisibleInterpretedChip(next)) {
        clearSearch()
        return
      }
      updateInterpretedFilters(next)
    },
    [clearSearch, updateInterpretedFilters]
  )

  const removeSubjectFilter = useCallback(
    (identityId: string, role: 'include' | 'exclude') => {
      const curr = photosStateRef.current.interpretedFilters
      if (!curr) {
        clearSearch()
        return
      }
      const next: InterpretedSearchFilters = { ...curr }
      if (role === 'include') {
        const remaining = (curr.subjects ?? []).filter((s) => s.identityId !== identityId)
        next.subjects = remaining.length > 0 ? remaining : undefined
        if (remaining.length < 2) delete next.together
        if (next.age && next.age.subjectId === identityId) delete next.age
        if (!remaining.length) {
          delete next.excludeOtherDogs
          delete next.excludeOtherSubjects
        }
      } else {
        const remaining = (curr.excludedSubjects ?? []).filter((s) => s.identityId !== identityId)
        next.excludedSubjects = remaining.length > 0 ? remaining : undefined
      }
      if (!hasAnyVisibleInterpretedChip(next)) {
        clearSearch()
        return
      }
      updateInterpretedFilters(next)
    },
    [clearSearch, updateInterpretedFilters]
  )

  const selectDisambiguatedSubjects = useCallback(
    (selections: ResolvedSubjectSelection[]) => {
      resolvedSubjectsRef.current = selections
      filterOverridesRef.current = null
      // Do NOT bump queryGenRef here — only photos are refreshing; bumping shared
      // queryGenRef would silently stall any in-flight Documents search.
      const queryGen = queryGenRef.current
      const pageGen = ++photosPageGenRef.current
      const ownerGen = allocateSearchOwnerGen()
      photosOwnerGenRef.current = ownerGen
      fetchPhotosStreams({
        query: activeQueryRef.current,
        ownerGen,
        queryGen,
        pageGen,
        filters: photoFiltersRef.current,
        reset: true,
        fetchSemantic: true,
        fetchName: false,
        semanticOffset: 0,
        nameOffset: 0
      })
    },
    [fetchPhotosStreams]
  )

  const photosView: UnifiedPhotosViewState = useMemo(
    () => ({
      matchedSubjects: photosState.matchedSubjects,
      subjectNotice: photosState.subjectNotice,
      interpretedFilters: photosState.interpretedFilters ?? null,
      clarification: photosState.clarification ?? null,
      semanticPhase: photosState.semanticPhase,
      semanticResponse: photosState.semanticResponse,
      semanticErrorMessage: photosState.semanticErrorMessage,
      namePhase: photosState.namePhase,
      nameErrorMessage: photosState.nameErrorMessage,
      mergedItems: mergedPhotos.items,
      displayedItems: displayedPhotoItems,
      exactTotal: mergedPhotos.exactTotal,
      hasMore: photosHasMore,
      isLoadingInitial:
        !photosState.isLoadingMore &&
        (photosState.semanticPhase === 'loading' || photosState.namePhase === 'loading') &&
        mergedPhotos.items.length === 0,
      isLoadingMore: photosState.isLoadingMore
    }),
    [
      displayedPhotoItems,
      mergedPhotos.exactTotal,
      mergedPhotos.items,
      photosHasMore,
      photosState.matchedSubjects,
      photosState.subjectNotice,
      photosState.interpretedFilters,
      photosState.clarification,
      photosState.isLoadingMore,
      photosState.nameErrorMessage,
      photosState.namePhase,
      photosState.semanticErrorMessage,
      photosState.semanticPhase,
      photosState.semanticResponse
    ]
  )

  const documentsView: UnifiedDocumentsViewState = useMemo(
    () => ({
      semanticPhase: docsState.semanticPhase,
      semanticResponse: docsState.semanticResponse,
      semanticErrorMessage: docsState.semanticErrorMessage,
      namePhase: docsState.namePhase,
      nameErrorMessage: docsState.nameErrorMessage,
      mergedItems: mergedDocuments.items,
      displayedItems: displayedDocItems,
      exactTotal: mergedDocuments.exactTotal,
      hasMore: docsHasMore,
      isLoadingInitial:
        !docsState.isLoadingMore &&
        (docsState.semanticPhase === 'loading' || docsState.namePhase === 'loading') &&
        mergedDocuments.items.length === 0,
      isLoadingMore: docsState.isLoadingMore
    }),
    [
      displayedDocItems,
      docsHasMore,
      docsState.isLoadingMore,
      docsState.nameErrorMessage,
      docsState.namePhase,
      docsState.semanticErrorMessage,
      docsState.semanticPhase,
      docsState.semanticResponse,
      mergedDocuments.exactTotal,
      mergedDocuments.items
    ]
  )

  const photosActive = modality !== 'documents'
  const docsActive = modality !== 'photos'
  const isPhotosBusy =
    photosActive && (photosState.semanticPhase === 'loading' || photosState.namePhase === 'loading')
  const isDocsBusy =
    docsActive && (docsState.semanticPhase === 'loading' || docsState.namePhase === 'loading')
  const isSearchingAny = isPhotosBusy || isDocsBusy

  const combinedExactTotal = useMemo(() => {
    if (isPhotosBusy || isDocsBusy) return null
    const pTotal = photosActive ? mergedPhotos.exactTotal : 0
    const dTotal = docsActive ? mergedDocuments.exactTotal : 0
    if (pTotal === null || dTotal === null) return null
    return pTotal + dTotal
  }, [
    docsActive,
    isDocsBusy,
    isPhotosBusy,
    mergedDocuments.exactTotal,
    mergedPhotos.exactTotal,
    photosActive
  ])

  const combinedDisplayedCount =
    (photosActive ? displayedPhotoItems.length : 0) + (docsActive ? displayedDocItems.length : 0)

  const hasAnyQuickFilter =
    modality !== 'all' ||
    hasActivePhotoQuickFilters(photoFilters) ||
    hasActiveDocumentQuickFilters(documentFilters)

  const statusAnnouncement = useMemo(() => {
    if (!hasActiveSearch) return ''
    const parts: string[] = []
    if (photosActive) {
      const msg = summarizeViewState(
        'Photos',
        displayedPhotoItems.length,
        photosState.semanticPhase,
        photosState.namePhase,
        mergedPhotos.exactTotal
      )
      if (msg) parts.push(msg)
    }
    if (docsActive) {
      const msg = summarizeViewState(
        'Documents',
        displayedDocItems.length,
        docsState.semanticPhase,
        docsState.namePhase,
        mergedDocuments.exactTotal
      )
      if (msg) parts.push(msg)
    }
    return parts.join(' ')
  }, [
    displayedDocItems.length,
    displayedPhotoItems.length,
    docsActive,
    docsState.namePhase,
    docsState.semanticPhase,
    hasActiveSearch,
    mergedDocuments.exactTotal,
    mergedPhotos.exactTotal,
    photosActive,
    photosState.namePhase,
    photosState.semanticPhase
  ])

  return {
    hasActiveSearch,
    submittedQuery,
    modality,
    viewMode,
    photoFilters,
    documentFilters,
    photos: photosView,
    documents: documentsView,
    combined: {
      displayedCount: combinedDisplayedCount,
      exactTotal: combinedExactTotal,
      isLoadingInitial: isSearchingAny && combinedDisplayedCount === 0
    },
    docExtensionFacets,
    photoFileTypeFacets,
    isSearchingAny,
    hasAnyQuickFilter,
    statusAnnouncement,
    submitSearch,
    clearSearch,
    setModality,
    setViewMode,
    updatePhotoFilters,
    updateDocumentFilters,
    resetQuickFilters,
    showMorePhotos,
    showMoreDocuments,
    retryPhotos,
    retryDocuments,
    selectDisambiguatedSubjects,
    removeSubjectFilter,
    clearInterpretedFilter,
    updateInterpretedFilters
  }
}
