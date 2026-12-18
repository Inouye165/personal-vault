export interface MatchingCoreThresholds {
  readonly autoSimilarity: number
  readonly autoMargin: number
  readonly reviewSimilarity: number
  readonly clusterSimilarity: number
}

export interface MatchingCoreBirthdaySpec {
  readonly precision?: string
  readonly isoDate?: string | null
}

export interface MatchingCoreDecision {
  readonly identityId: string | null
  readonly assignmentState: 'auto_matched' | 'needs_review' | 'unknown'
  readonly suggestedIdentityId: string | null
  readonly suggestionScore: number | null
  readonly suggestionMargin: number | null
  readonly suggestionReason: string | null
  readonly preBirthConflict: boolean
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

export function decideObservationMatch(params: {
  readonly subjectKind: 'human_face' | 'pet'
  readonly obs: {
    readonly species: string
    readonly vector: Float32Array
    readonly dateReliable: boolean
    readonly captureDateIso: string | null
    readonly rejectedIdentityIds: readonly string[]
  }
  readonly refsByIdentity: ReadonlyMap<
    string,
    readonly {
      readonly identityId?: string
      readonly species: string
      readonly vector: Float32Array
    }[]
  >
  readonly thresholds: MatchingCoreThresholds
  readonly birthdayByIdentity: ReadonlyMap<string, MatchingCoreBirthdaySpec | null | undefined>
}): MatchingCoreDecision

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
