export interface MatchingCoreThresholds {
  readonly autoSimilarity: number
  readonly autoMargin: number
  readonly reviewSimilarity: number
  readonly clusterSimilarity: number
}

export interface MatchingCoreDomainAgeConfig {
  readonly rawVisualFloor: number
  readonly maxAgeBoost: number
  readonly lookalikeMarginBump: number
  readonly lookalikeCentroidThreshold: number
}

export interface MatchingCoreAgeAwareConfig {
  readonly maxRefsPerBucket: number
  readonly preBirthGraceDays: number
  readonly human: MatchingCoreDomainAgeConfig
  readonly pet: MatchingCoreDomainAgeConfig
}

export interface MatchingCoreBirthdaySpec {
  readonly precision?: string
  readonly isoDate?: string | null
  readonly year?: number | null
  readonly windowDays?: number | null
}

export interface MatchingCoreDecision {
  readonly identityId: string | null
  readonly assignmentState: 'auto_matched' | 'needs_review' | 'unknown'
  readonly suggestedIdentityId: string | null
  readonly suggestionScore: number | null
  readonly suggestionMargin: number | null
  readonly suggestionReason: string | null
  readonly preBirthConflict: boolean
  readonly bridgeCandidate?: boolean
  readonly lookalikeAmbiguity?: boolean
}

export interface MatchingCoreRefVector {
  readonly identityId?: string
  readonly species: string
  readonly vector: Float32Array
  readonly ageBucket?: string | null
  readonly ageAtPhotoYears?: number | null
  readonly captureDateIso?: string | null
  readonly dateReliable?: boolean
  readonly qualityScore?: number | null
  readonly modelId?: string | null
  readonly preprocessingVersion?: string | null
}

export interface ClusterSeed<T> {
  identityId: string | null
  clusterId: string
  species: string
  vectors: Float32Array[]
  centroid?: Float32Array
  memberObs?: T[]
}

export interface IncrementalCluster<T> {
  identityId: string | null
  clusterId: string
  species: string
  vectors: Float32Array[]
  centroid: Float32Array
  memberObs: T[]
}

export function l2NormalizeFloat32(vec: Float32Array): Float32Array
export function cosineSimilarityNormalized(a: Float32Array, b: Float32Array): number
export function computeMeanNormalized(vectors: readonly Float32Array[]): Float32Array

export function selectBestReferenceObservation<
  T extends {
    readonly qualityScore?: number | null
    readonly detectionConfidence?: number | null
    readonly confidence?: number | null
  }
>(observations: readonly T[]): T | null

export function isSpeciesCompatible(
  subjectKind: 'human_face' | 'pet',
  obsSpecies: string,
  otherSpecies: string
): boolean

export function isEmbeddingCompatible(
  obs: {
    readonly vector: Float32Array
    readonly modelId?: string | null
    readonly preprocessingVersion?: string | null
  },
  ref: {
    readonly vector: Float32Array
    readonly modelId?: string | null
    readonly preprocessingVersion?: string | null
  }
): boolean

export function selectStratifiedReferenceBank<T extends MatchingCoreRefVector>(
  refs: readonly T[],
  maxPerBucket?: number,
  minRefQuality?: number
): T[]

export function computeChronologicalAgeYears(
  captureDateIso: string | null | undefined,
  dateReliable: boolean,
  birthday: MatchingCoreBirthdaySpec | null | undefined
): number | null

export function evaluatePreBirthConflict(
  captureDateIso: string | null | undefined,
  dateReliable: boolean,
  birthday: MatchingCoreBirthdaySpec | null | undefined,
  graceDays?: number
): boolean

export function computeAgeProximityBonus(
  subjectKind: 'human_face' | 'pet',
  obsAgeYears: number | null | undefined,
  refAgeYears: number | null | undefined,
  rawSim: number,
  cfg: MatchingCoreDomainAgeConfig | null | undefined
): number

export function computeLookalikePairs(
  refsByIdentity: ReadonlyMap<string, readonly MatchingCoreRefVector[]>,
  subjectKind: 'human_face' | 'pet',
  centroidThreshold: number
): Map<string, Set<string>>

export function decideObservationMatch(params: {
  readonly subjectKind: 'human_face' | 'pet'
  readonly obs: {
    readonly species: string
    readonly vector: Float32Array
    readonly dateReliable: boolean
    readonly captureDateIso: string | null
    readonly rejectedIdentityIds: readonly string[]
    readonly modelId?: string | null
    readonly preprocessingVersion?: string | null
  }
  readonly refsByIdentity: ReadonlyMap<string, readonly MatchingCoreRefVector[]>
  readonly thresholds: MatchingCoreThresholds
  readonly birthdayByIdentity: ReadonlyMap<string, MatchingCoreBirthdaySpec | null | undefined>
  readonly ageAwareConfig?: MatchingCoreAgeAwareConfig | null
  readonly lookalikePairs?: ReadonlyMap<string, ReadonlySet<string>> | null
}): MatchingCoreDecision

export function resolveSamePhotoSiblingConflicts<
  T extends {
    readonly observationId: string
    readonly identityId: string | null
    readonly assignmentState: string
    readonly suggestedIdentityId: string | null
    readonly suggestionScore: number | null
    readonly suggestionReason: string | null
  }
>(
  decisions: readonly T[],
  obsById: ReadonlyMap<string, { readonly fileLocationId?: number | string | null }>,
  autoMargin: number,
  occupiedPhotoIdentities?: ReadonlySet<string> | null
): T[]

export function clusterObservationsIncremental<
  T extends {
    readonly clusterId?: string | null
    readonly species: string
    readonly vector: Float32Array
    readonly rejectedIdentityIds?: readonly string[]
  }
>(params: {
  readonly subjectKind: 'human_face' | 'pet'
  readonly existingClusters?: readonly ClusterSeed<T>[]
  readonly observations: readonly T[]
  readonly clusterSimilarity: number
  readonly createClusterId: () => string
}): { readonly clusters: IncrementalCluster<T>[] }
