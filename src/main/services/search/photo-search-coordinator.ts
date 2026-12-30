import { performance } from 'node:perf_hooks'
import type { CatalogDatabase } from '../catalog/database'
import type { QueryFileLocationsOptions } from '../catalog/types'
import { METADATA_PARSER_RECIPE_VERSION } from '../metadata/types'
import type { PhotoMetadataCoordinator } from '../metadata/coordinator'
import type { SemanticModelManager } from '../semantic/model-manager'
import type { UnifiedSearchCoordinator } from '../unified-search/unified-search-coordinator'
import { extractSubjectQueryParts, getRecognitionCoverageNotice } from '../people/subject-search'
import type {
  InterpretedSearchFilters,
  MetadataAwarePhotoSearchRequest,
  MetadataAwarePhotoSearchResponse,
  MetadataAwareSearchResultItem,
  PhotoItem,
  SearchClarificationPrompt
} from '../../../shared/validation/ipc-schemas'
import { interpretPhotoQuery } from './photo-query-parser'

export interface PhotoSearchCoordinatorDeps {
  readonly catalog: CatalogDatabase
  readonly unifiedSearchCoordinator: UnifiedSearchCoordinator | null
  readonly semanticModelManager: SemanticModelManager | null
  readonly photoMetadataCoordinator?: PhotoMetadataCoordinator | null
}

function mapModelStateToDto(
  state: string | undefined
): 'ready' | 'unprovisioned' | 'corrupt' | 'error' {
  if (state === 'ready') return 'ready'
  if (state === 'error') return 'error'
  return 'unprovisioned'
}

function buildSqlFilterOptions(
  request: MetadataAwarePhotoSearchRequest,
  filters: InterpretedSearchFilters,
  parserRecipeVersion: string
): QueryFileLocationsOptions {
  const place = filters.place
  const date = filters.date
  const camera = filters.camera
  const subjectIds = filters.subjects?.map((s) => s.identityId)
  const excludeSubjectIds = filters.excludedSubjects?.map((s) => s.identityId)

  return {
    category: 'photo',
    mediaKindFilter: request.mediaKindFilter ?? 'all',
    parserRecipeVersion,
    ratingFilter: request.ratingFilter ?? 'all',
    flagFilter: request.flagFilter ?? 'all',
    collectionId: request.collectionId ?? null,
    captureDateFrom: date?.captureDateFrom ?? request.captureDateFrom ?? null,
    captureDateTo: date?.captureDateTo ?? request.captureDateTo ?? null,
    captureMonth: date?.captureMonth ?? null,
    captureDay: date?.captureDay ?? null,
    includeUnknownCaptureDate: request.includeUnknownCaptureDate ?? false,
    gpsBounds: place?.gpsBounds ?? null,
    userPlaceId: place?.savedPlaceId ?? null,
    userPlaceLabel: place ? place.normalizedLabel : null,
    cameraNormalized: camera?.cameraNormalized ?? request.cameraNormalized ?? null,
    onlyUnknownCamera: request.onlyUnknownCamera ?? false,
    lensNormalized: request.lensNormalized ?? null,
    onlyUnknownLens: request.onlyUnknownLens ?? false,
    minWidthPx: request.minWidthPx ?? null,
    minHeightPx: request.minHeightPx ?? null,
    includeUnknownDimensions: request.includeUnknownDimensions ?? false,
    fileTypeBasis: request.fileTypeBasis ?? 'detected_format',
    fileTypeValue: request.fileTypeValue ?? null,
    onlyUnknownDetectedFormat: request.onlyUnknownDetectedFormat ?? false,
    ...(subjectIds && subjectIds.length > 0 ? { subjectIds } : {}),
    ...(excludeSubjectIds && excludeSubjectIds.length > 0 ? { excludeSubjectIds } : {}),
    ...(filters.excludeOtherDogs ? { excludeOtherDogs: true } : {}),
    ...(filters.excludeOtherSubjects ? { excludeOtherSubjects: true } : {}),
    ...(filters.age ? { subjectAge: { from: filters.age.from, until: filters.age.until } } : {}),
    ...(filters.sortOrder ? { subjectOrder: filters.sortOrder } : {})
  }
}

export class PhotoSearchCoordinator {
  constructor(private readonly deps: PhotoSearchCoordinatorDeps) {}

  async search(
    request: MetadataAwarePhotoSearchRequest
  ): Promise<MetadataAwarePhotoSearchResponse> {
    const t0 = performance.now()
    const offset = request.offset ?? 0
    const limit = request.limit ?? 50
    const parserRecipeVersion =
      this.deps.photoMetadataCoordinator?.getParserRecipeVersion() ?? METADATA_PARSER_RECIPE_VERSION
    const modelStatus = mapModelStateToDto(this.deps.semanticModelManager?.getStatus().state)

    let interpretedFilters: InterpretedSearchFilters
    let clarification: SearchClarificationPrompt | null = null
    let noSubjectResults = false

    const peopleDb = this.deps.catalog.getRawDb()

    if (request.filterOverrides) {
      const ov = request.filterOverrides
      const subjects = ov.subjects && ov.subjects.length > 0 ? ov.subjects : undefined
      const excludedSubjects =
        ov.excludedSubjects && ov.excludedSubjects.length > 0 ? ov.excludedSubjects : undefined
      // Only keep age filter if its subject is still present
      const age =
        ov.age && subjects?.some((s) => s.identityId === ov.age!.subjectId) ? ov.age : null

      let subjectNotice = ov.subjectNotice
      if (offset === 0 && (subjects || ov.excludeOtherDogs || ov.excludeOtherSubjects)) {
        const notes: string[] = []
        if (age) {
          notes.push(
            age.kind === 'puppy'
              ? 'Puppy means under one year old. Only photos with an exact date are shown.'
              : age.kind === 'kitten'
                ? 'Kitten means under one year old. Only photos with an exact date are shown.'
                : 'Only photos with an exact date are shown, up to but excluding the older age.'
          )
        }
        if (ov.sortOrder) {
          notes.push(
            ov.sortOrder === 'asc'
              ? 'Oldest first. Undated photos appear last.'
              : 'Newest first. Undated photos appear last.'
          )
        }
        if (ov.excludeOtherDogs) {
          notes.push(
            'Only photos with no other detected dogs are shown. Recognition can miss dogs.'
          )
        } else if (ov.excludeOtherSubjects) {
          notes.push(
            'Only photos with no other detected people or pets are shown. Recognition can miss someone.'
          )
        }
        const coverage = getRecognitionCoverageNotice(peopleDb, {
          needsHuman: Boolean(subjects?.some((s) => s.kind === 'person')),
          needsPet: Boolean(
            ov.excludeOtherDogs ||
            ov.excludeOtherSubjects ||
            subjects?.some((s) => s.kind === 'pet')
          )
        })
        if (coverage) notes.push(coverage)
        subjectNotice = notes.length > 0 ? notes.join(' ').slice(0, 500) : undefined
      }

      interpretedFilters = {
        place: ov.place ?? null,
        date: ov.date ?? null,
        camera: ov.camera ?? null,
        visualTerms: ov.visualTerms ?? null,
        ...(subjects ? { subjects } : {}),
        ...(excludedSubjects ? { excludedSubjects } : {}),
        ...(subjects && subjects.length >= 2 && ov.together ? { together: true } : {}),
        ...(age ? { age } : {}),
        ...(ov.excludeOtherDogs && subjects ? { excludeOtherDogs: true } : {}),
        ...(ov.excludeOtherSubjects && subjects ? { excludeOtherSubjects: true } : {}),
        ...(ov.sortOrder ? { sortOrder: ov.sortOrder } : {}),
        ...(subjectNotice ? { subjectNotice } : {})
      }
      if (!subjects && excludedSubjects) {
        noSubjectResults = true
      }
    } else {
      const savedEvents = this.deps.catalog.listSavedEvents()
      const savedPlaces = this.deps.catalog.listSavedPlaces()
      const cameraLabels = this.deps.catalog.listCameraLabels()
      const cameraFacets = this.deps.catalog.getPhotoMetadataFacets({
        field: 'camera',
        parserRecipeVersion,
        limit: 200,
        offset: 0
      })

      const subjectParts = extractSubjectQueryParts(
        peopleDb,
        request.queryText ?? '',
        request.resolvedSubjects
      )

      const remainingForMetadata = subjectParts.remainingText.trim()
      const interpreted = remainingForMetadata
        ? interpretPhotoQuery({
            queryText: remainingForMetadata,
            savedEvents,
            savedPlaces,
            knownCameras: cameraFacets.items,
            cameraLabels
          })
        : {
            interpretedFilters: {
              place: null,
              date: null,
              camera: null,
              visualTerms: null
            },
            clarification: null
          }

      const hasSubjectMatch =
        subjectParts.subjects.length > 0 ||
        subjectParts.excludedSubjects.length > 0 ||
        subjectParts.ambiguousGroups.length > 0 ||
        subjectParts.noSubjectResults

      interpretedFilters = {
        place: interpreted.interpretedFilters.place,
        date: interpreted.interpretedFilters.date,
        camera: interpreted.interpretedFilters.camera,
        visualTerms:
          subjectParts.noSubjectResults && subjectParts.ambiguousGroups.length === 0
            ? null
            : interpreted.interpretedFilters.visualTerms,
        ...(subjectParts.subjects.length > 0 ? { subjects: subjectParts.subjects } : {}),
        ...(subjectParts.excludedSubjects.length > 0
          ? { excludedSubjects: subjectParts.excludedSubjects }
          : {}),
        ...(subjectParts.together ? { together: true } : {}),
        ...(subjectParts.age ? { age: subjectParts.age } : {}),
        ...(subjectParts.excludeOtherDogs ? { excludeOtherDogs: true } : {}),
        ...(subjectParts.excludeOtherSubjects ? { excludeOtherSubjects: true } : {}),
        ...(subjectParts.sortOrder ? { sortOrder: subjectParts.sortOrder } : {}),
        ...(subjectParts.subjectNotice ? { subjectNotice: subjectParts.subjectNotice } : {}),
        ...(subjectParts.unsupportedNotice
          ? { unsupportedNotice: subjectParts.unsupportedNotice }
          : {})
      }

      if (subjectParts.ambiguousGroups.length > 0) {
        const terms = subjectParts.ambiguousGroups.map((g) => `"${g.term}"`).join(' and ')
        clarification = {
          kind: 'disambiguate_subjects',
          term: subjectParts.ambiguousGroups[0]!.term,
          message: `More than one person or pet matches ${terms}. Choose who you mean:`,
          options: [],
          subjectGroups: subjectParts.ambiguousGroups
        }
      } else if (hasSubjectMatch && subjectParts.noSubjectResults) {
        noSubjectResults = true
      } else if ('invalidDate' in interpreted && interpreted.invalidDate) {
        noSubjectResults = true
      } else {
        clarification = interpreted.clarification
      }
    }

    if (clarification) {
      return {
        mode: 'needs_clarification',
        items: [],
        totalMatched: 0,
        filteredCandidateCount: 0,
        eligibleCount: 0,
        unindexedCount: 0,
        staleCount: 0,
        corruptCount: 0,
        offset,
        limit,
        hasMore: false,
        queryLatencyMs: performance.now() - t0,
        interpretedFilters,
        clarification,
        visualModelRequired: false,
        modelStatus
      }
    }

    if (noSubjectResults) {
      return {
        mode: 'metadata_only',
        items: [],
        totalMatched: 0,
        filteredCandidateCount: 0,
        eligibleCount: 0,
        unindexedCount: 0,
        staleCount: 0,
        corruptCount: 0,
        offset,
        limit,
        hasMore: false,
        queryLatencyMs: performance.now() - t0,
        interpretedFilters,
        clarification: null,
        visualModelRequired: false,
        modelStatus
      }
    }

    const sqlFilters = buildSqlFilterOptions(request, interpretedFilters, parserRecipeVersion)
    const hasVisualTerms = Boolean(
      interpretedFilters.visualTerms && interpretedFilters.visualTerms.trim().length > 0
    )
    const hasSubjectConstraints = Boolean(
      (interpretedFilters.subjects && interpretedFilters.subjects.length > 0) ||
      (interpretedFilters.excludedSubjects && interpretedFilters.excludedSubjects.length > 0) ||
      interpretedFilters.age ||
      interpretedFilters.excludeOtherDogs ||
      interpretedFilters.excludeOtherSubjects
    )
    const hasParserStructuredFilters = Boolean(
      interpretedFilters.place || interpretedFilters.date || interpretedFilters.camera
    )
    const hasStructuredFilters = Boolean(
      hasSubjectConstraints ||
      hasParserStructuredFilters ||
      request.captureDateFrom ||
      request.captureDateTo ||
      request.cameraNormalized ||
      request.lensNormalized ||
      request.onlyUnknownCamera ||
      request.onlyUnknownLens ||
      request.onlyUnknownDetectedFormat ||
      request.fileTypeValue ||
      request.minWidthPx ||
      request.minHeightPx ||
      request.includeUnknownCaptureDate ||
      request.includeUnknownDimensions ||
      (request.ratingFilter && request.ratingFilter !== 'all') ||
      (request.flagFilter && request.flagFilter !== 'all') ||
      (request.mediaKindFilter && request.mediaKindFilter !== 'all') ||
      request.collectionId
    )

    // Helper for returning SQL-filtered metadata/identity page
    const runMetadataPage = (visualFallback?: InterpretedSearchFilters['visualFallback']) => {
      const page = this.deps.catalog.queryFileLocations({
        ...sqlFilters,
        offset,
        limit
      })
      const subjectsByPhoto = this.deps.catalog
        .getPeopleRepository()
        .getRecognizedSubjectsForPhotos(page.items.map((p) => p.id))
      const items: MetadataAwareSearchResultItem[] = page.items.map((photo, idx) => {
        const subjects = subjectsByPhoto.get(photo.id)
        return {
          photo: (subjects && subjects.length > 0
            ? { ...photo, recognizedSubjects: subjects }
            : photo) as PhotoItem,
          score: null,
          rank: offset + idx + 1,
          matchSource: 'metadata'
        }
      })

      return {
        mode: 'metadata_only' as const,
        items,
        totalMatched: page.totalCount,
        filteredCandidateCount: page.totalCount,
        eligibleCount: page.totalCount,
        unindexedCount: 0,
        staleCount: 0,
        corruptCount: 0,
        offset: page.offset,
        limit: page.limit,
        hasMore: page.hasMore,
        queryLatencyMs: performance.now() - t0,
        interpretedFilters: visualFallback
          ? { ...interpretedFilters, visualFallback }
          : interpretedFilters,
        clarification: null,
        visualModelRequired: visualFallback?.reason === 'model_unavailable',
        modelStatus
      }
    }

    // Path A0: Filename / extension search in Photos tab (works offline even without CLIP)
    const rawTrimmedQuery = (request.queryText ?? '').trim()
    const isFilenameTokenQuery =
      !request.filterOverrides &&
      !hasSubjectConstraints &&
      rawTrimmedQuery.length > 0 &&
      /\.[a-z0-9]{2,5}$/i.test(rawTrimmedQuery)
    if (isFilenameTokenQuery) {
      const filePage = this.deps.catalog.queryFileLocations({
        ...sqlFilters,
        filenameQuery: rawTrimmedQuery,
        offset,
        limit
      })
      if (filePage.totalCount > 0 || modelStatus !== 'ready' || request.bypassVisualModel) {
        const subjectsByPhoto = this.deps.catalog
          .getPeopleRepository()
          .getRecognizedSubjectsForPhotos(filePage.items.map((p) => p.id))
        const items: MetadataAwareSearchResultItem[] = filePage.items.map((photo, idx) => {
          const subjects = subjectsByPhoto.get(photo.id)
          return {
            photo: (subjects && subjects.length > 0
              ? { ...photo, recognizedSubjects: subjects }
              : photo) as PhotoItem,
            score: null,
            rank: offset + idx + 1,
            matchSource: 'metadata'
          }
        })
        return {
          mode: 'metadata_only',
          items,
          totalMatched: filePage.totalCount,
          filteredCandidateCount: filePage.totalCount,
          eligibleCount: filePage.totalCount,
          unindexedCount: 0,
          staleCount: 0,
          corruptCount: 0,
          offset: filePage.offset,
          limit: filePage.limit,
          hasMore: filePage.hasMore,
          queryLatencyMs: performance.now() - t0,
          interpretedFilters,
          clarification: null,
          visualModelRequired: false,
          modelStatus
        }
      }
    }

    // Path A: Pure metadata/identity query or explicit visual-model bypass -> SQL-only execution
    if (!hasVisualTerms || request.bypassVisualModel) {
      return runMetadataPage(null)
    }

    // Early exit when Unified Search only wants to probe whether this query is structured/subject
    if (
      request.onlyIfStructuredOrSubject &&
      !hasParserStructuredFilters &&
      !hasSubjectConstraints
    ) {
      return {
        mode: 'visual_only',
        items: [],
        totalMatched: 0,
        filteredCandidateCount: 0,
        eligibleCount: 0,
        unindexedCount: 0,
        staleCount: 0,
        corruptCount: 0,
        offset,
        limit,
        hasMore: false,
        queryLatencyMs: performance.now() - t0,
        interpretedFilters,
        clarification: null,
        visualModelRequired: modelStatus !== 'ready',
        modelStatus
      }
    }

    // Path B: Visual or Hybrid search — compute SQL-filtered candidate set FIRST before visual model checks / ranking
    const filteredSummary = this.deps.catalog.queryFileLocations({
      ...sqlFilters,
      offset: 0,
      limit: 1
    })
    const filteredCandidateCount = filteredSummary.totalCount
    const mode = hasStructuredFilters ? 'hybrid' : 'visual_only'

    if (filteredCandidateCount === 0) {
      return {
        mode,
        items: [],
        totalMatched: 0,
        filteredCandidateCount: 0,
        eligibleCount: 0,
        unindexedCount: 0,
        staleCount: 0,
        corruptCount: 0,
        offset,
        limit,
        hasMore: false,
        queryLatencyMs: performance.now() - t0,
        interpretedFilters,
        clarification: null,
        visualModelRequired: false,
        modelStatus
      }
    }

    const unevaluatedTerms = interpretedFilters.visualTerms!.trim()

    if (modelStatus !== 'ready' || !this.deps.unifiedSearchCoordinator) {
      // Preserve available identity results immediately when visual search is unavailable
      if (hasSubjectConstraints) {
        return runMetadataPage({
          reason: 'model_unavailable',
          unevaluatedTerms,
          indexedCount: 0,
          totalCandidateCount: filteredCandidateCount
        })
      }
      return {
        mode,
        items: [],
        totalMatched: 0,
        filteredCandidateCount,
        eligibleCount: 0,
        unindexedCount: filteredCandidateCount,
        staleCount: 0,
        corruptCount: 0,
        offset,
        limit,
        hasMore: false,
        queryLatencyMs: performance.now() - t0,
        interpretedFilters,
        clarification: null,
        visualModelRequired: true,
        modelStatus
      }
    }

    // Delegate visual ranking with ALL SQL identity/location/date/camera filters attached so SQL filters
    // narrow the candidate set BEFORE cosine similarity top-K ranking runs.
    const semanticResponse = await this.deps.unifiedSearchCoordinator.searchPhotosFromTab(
      {
        queryText: unevaluatedTerms,
        offset,
        limit,
        minScore: request.minScore ?? 0.0,
        mediaKindFilter: request.mediaKindFilter ?? 'all',
        ratingFilter: request.ratingFilter ?? 'all',
        flagFilter: request.flagFilter ?? 'all',
        collectionId: request.collectionId ?? null,
        captureDateFrom: sqlFilters.captureDateFrom ?? null,
        captureDateTo: sqlFilters.captureDateTo ?? null,
        captureMonth: sqlFilters.captureMonth ?? null,
        captureDay: sqlFilters.captureDay ?? null,
        includeUnknownCaptureDate: sqlFilters.includeUnknownCaptureDate ?? false,
        gpsBounds: sqlFilters.gpsBounds ?? null,
        userPlaceId: sqlFilters.userPlaceId ?? null,
        userPlaceLabel: sqlFilters.userPlaceLabel ?? null,
        cameraNormalized: sqlFilters.cameraNormalized ?? null,
        onlyUnknownCamera: sqlFilters.onlyUnknownCamera ?? false,
        lensNormalized: sqlFilters.lensNormalized ?? null,
        onlyUnknownLens: sqlFilters.onlyUnknownLens ?? false,
        minWidthPx: sqlFilters.minWidthPx ?? null,
        minHeightPx: sqlFilters.minHeightPx ?? null,
        includeUnknownDimensions: sqlFilters.includeUnknownDimensions ?? false,
        fileTypeBasis: sqlFilters.fileTypeBasis ?? 'detected_format',
        fileTypeValue: sqlFilters.fileTypeValue ?? null,
        onlyUnknownDetectedFormat: sqlFilters.onlyUnknownDetectedFormat ?? false,
        ...(sqlFilters.subjectIds ? { subjectIds: [...sqlFilters.subjectIds] } : {}),
        ...(sqlFilters.excludeSubjectIds
          ? { excludeSubjectIds: [...sqlFilters.excludeSubjectIds] }
          : {}),
        ...(sqlFilters.excludeOtherDogs ? { excludeOtherDogs: true } : {}),
        ...(sqlFilters.excludeOtherSubjects ? { excludeOtherSubjects: true } : {}),
        ...(sqlFilters.subjectAge ? { subjectAge: sqlFilters.subjectAge } : {}),
        ...(sqlFilters.subjectOrder ? { subjectOrder: sqlFilters.subjectOrder } : {}),
        ownerGen: request.ownerGen
      },
      request.ownerSurface ?? 'photos-tab'
    )

    // Graceful fallback if none of the subject-filtered candidates have visual embeddings yet
    if (
      hasSubjectConstraints &&
      semanticResponse.eligibleCount === 0 &&
      filteredCandidateCount > 0
    ) {
      return runMetadataPage({
        reason: 'not_indexed',
        unevaluatedTerms,
        indexedCount: 0,
        totalCandidateCount: filteredCandidateCount
      })
    }

    const visualFallback =
      hasSubjectConstraints && semanticResponse.unindexedCount > 0
        ? {
            reason: 'partially_indexed' as const,
            unevaluatedTerms,
            indexedCount: semanticResponse.eligibleCount,
            totalCandidateCount: filteredCandidateCount
          }
        : undefined

    const subjectsByPhoto = this.deps.catalog
      .getPeopleRepository()
      .getRecognizedSubjectsForPhotos(semanticResponse.items.map((item) => item.photo.id))
    const items: MetadataAwareSearchResultItem[] = semanticResponse.items.map((item) => {
      const subjects = subjectsByPhoto.get(item.photo.id)
      return {
        photo:
          subjects && subjects.length > 0
            ? { ...item.photo, recognizedSubjects: subjects }
            : item.photo,
        score: item.score,
        rank: item.rank,
        matchSource: hasStructuredFilters ? 'hybrid' : 'semantic'
      }
    })

    return {
      mode,
      items,
      totalMatched: semanticResponse.totalMatched,
      filteredCandidateCount,
      eligibleCount: semanticResponse.eligibleCount,
      unindexedCount: semanticResponse.unindexedCount,
      staleCount: semanticResponse.staleCount,
      corruptCount: semanticResponse.corruptCount,
      offset: semanticResponse.offset,
      limit: semanticResponse.limit,
      hasMore: semanticResponse.hasMore,
      queryLatencyMs: performance.now() - t0,
      interpretedFilters: visualFallback
        ? { ...interpretedFilters, visualFallback }
        : interpretedFilters,
      clarification: null,
      visualModelRequired: false,
      modelStatus: semanticResponse.modelStatus
    }
  }
}
