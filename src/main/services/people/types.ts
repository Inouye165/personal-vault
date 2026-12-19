import type {
  BirthdaySpec,
  IdentityAssignmentState,
  IdentityDetailDto,
  IdentityFilter,
  IdentityKind,
  IdentityObservationDto,
  IdentityPhotoItemDto,
  IdentitySortOrder,
  IdentitySubjectKind,
  IdentitySummaryDto,
  NormalizedBbox,
  PeopleListIdentitiesResponse,
  PeopleLookupMatchDto,
  PeopleReviewQueueItem
} from '../../../shared/validation/people-ipc-schemas'

export type {
  BirthdaySpec,
  IdentityAssignmentState,
  IdentityDetailDto,
  IdentityFilter,
  IdentityKind,
  IdentityObservationDto,
  IdentityPhotoItemDto,
  IdentitySortOrder,
  IdentitySubjectKind,
  IdentitySummaryDto,
  NormalizedBbox,
  PeopleListIdentitiesResponse,
  PeopleLookupMatchDto,
  PeopleReviewQueueItem
}

export interface CreateIdentityInput {
  readonly kind: IdentityKind
  readonly species?: string
  readonly displayName?: string | null
  readonly aliases?: readonly string[]
  readonly birthday?: BirthdaySpec
  readonly deathDateIso?: string | null
  readonly relationships?: readonly {
    readonly label: string
    readonly relatedToIdentityId?: string | null
  }[]
  readonly isNamed?: boolean
}

export interface UpdateIdentityInput {
  readonly identityId: string
  readonly kind?: IdentityKind
  readonly species?: string
  readonly displayName?: string | null
  readonly aliases?: readonly string[]
  readonly birthday?: BirthdaySpec
  readonly deathDateIso?: string | null
  readonly preferredObservationId?: string | null
  readonly recognitionEnabled?: boolean
  readonly isHidden?: boolean
  readonly isIgnoredUnknown?: boolean
  readonly isPinned?: boolean
  readonly seedReferenceObservationId?: string
}

export interface InlineNewIdentityInput {
  readonly kind: IdentityKind
  readonly species?: string
  readonly displayName: string
}

export interface CreateManualObservationInput {
  readonly fileLocationId: number
  readonly subjectKind?: IdentitySubjectKind
  readonly species: string
  readonly bbox: NormalizedBbox
  readonly identityId?: string | null
  readonly newIdentity?: InlineNewIdentityInput
}

export interface CreateAutoObservationInput {
  readonly fileLocationId: number
  readonly discoveryObservationId: number
  readonly contentSha256: string | null
  readonly contentRevision: string
  readonly subjectKind: 'human_face' | 'pet'
  readonly species: string
  readonly bbox: NormalizedBbox
  readonly landmarks?: readonly [number, number][] | null
  readonly detectorModelId: string
  readonly detectorVersion: string
  readonly detectionConfidence: number
  readonly qualityScore: number | null
  readonly embedding?: {
    readonly modelId: string
    readonly modelCommit: string
    readonly modelManifestSha256: string
    readonly preprocessingVersion: string
    readonly vector: Float32Array
  } | null
}

export interface AssignObservationInput {
  readonly observationId: string
  readonly action: 'confirm' | 'reject' | 'reassign' | 'unassign' | 'unsure'
  readonly identityId?: string | null
  readonly newIdentity?: InlineNewIdentityInput
}

export interface IdentityReferenceVector {
  readonly observationId: string
  readonly fileLocationId?: number
  readonly identityId: string
  readonly kind: IdentityKind
  readonly species: string
  readonly ageBucket: string
  readonly ageAtPhotoYears?: number | null
  readonly vector: Float32Array
  readonly captureTimeMs: number | null
  readonly captureDateIso?: string | null
  readonly dateReliable?: boolean
  readonly qualityScore?: number | null
  readonly modelId?: string | null
  readonly preprocessingVersion?: string | null
}

export interface PendingMatchObservation {
  readonly observationId: string
  readonly fileLocationId: number
  readonly subjectKind: IdentitySubjectKind
  readonly species: string
  readonly assignmentState: IdentityAssignmentState
  readonly identityId: string | null
  readonly clusterId: string | null
  readonly vector: Float32Array
  readonly captureDateIso: string | null
  readonly dateReliable: boolean
  readonly modelId?: string | null
  readonly preprocessingVersion?: string | null
  readonly rejectedIdentityIds: readonly string[]
}

export interface MatchUpdateDecision {
  readonly observationId: string
  readonly identityId: string | null
  readonly assignmentState: IdentityAssignmentState
  readonly suggestedIdentityId: string | null
  readonly suggestionScore: number | null
  readonly suggestionMargin: number | null
  readonly suggestionReason: string | null
  readonly clusterId?: string | null
}

export interface IdentityJobItemRecord {
  readonly id: number
  readonly jobId: string
  readonly fileLocationId: number
  readonly originalPath: string
  readonly discoveryObservationId: number
  readonly expectedByteSize: number
  readonly expectedMtimeMs: number | null
  readonly status: 'pending' | 'processed' | 'reused' | 'unsupported' | 'failed'
}

export interface IdentityIndexJobRecord {
  readonly id: string
  readonly status: 'running' | 'paused' | 'cancelled' | 'interrupted' | 'failed' | 'completed'
  readonly scopeMode: 'all' | 'human' | 'pet' | 'incremental'
  readonly humanModelVersion: string | null
  readonly petModelVersion: string | null
  readonly totalPhotos: number
  readonly processedPhotos: number
  readonly reusedPhotos: number
  readonly analyzedPhotos: number
  readonly unsupportedPhotos: number
  readonly failedPhotos: number
  readonly detectedFaces: number
  readonly detectedPets: number
  readonly errorMessage: string | null
  readonly startedAtMs: number
  readonly updatedAtMs: number
  readonly completedAtMs: number | null
}

export interface WorkerDetectedSubject {
  readonly subjectKind: 'human_face' | 'pet'
  readonly species: string
  readonly bbox: NormalizedBbox
  readonly landmarks?: readonly [number, number][] | null
  readonly detectorModelId?: string
  readonly detectorVersion?: string
  readonly modelId?: string
  readonly modelCommit?: string
  readonly modelManifestSha256?: string
  readonly preprocessingVersion?: string
  readonly confidence: number
  readonly qualityScore: number | null
  readonly vector: Float32Array
}

export interface WorkerAnalyzeRequest {
  readonly filePath: string
  readonly expectedByteSize: number
  readonly expectedMtimeMs: number | null
  readonly expectedSha256: string | null
  readonly approvedRoots: readonly string[]
  readonly yunetPath: string | null
  readonly sfacePath: string | null
  readonly rtdetrPath: string | null
  readonly dinov2Path: string | null
  readonly executionProvider: 'auto' | 'dml' | 'cpu'
  readonly manualBox?: {
    readonly subjectKind: 'human_face' | 'pet'
    readonly species: string
    readonly bbox: NormalizedBbox
  } | null
}

export interface WorkerAnalyzeResult {
  readonly status: 'ok' | 'unsupported' | 'error'
  readonly executionProviderUsed: string | null
  readonly computedSha256?: string | null
  readonly subjects: readonly WorkerDetectedSubject[]
  readonly errorCode?: string
  readonly errorMessage?: string
}
